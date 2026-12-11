import { describe, expect, it } from 'vitest';
import type { ProviderConfig, Settings } from '@nexus/protocol';
import {
  ModelRouter,
  isFallbackEligibleError,
  type RoutedUsageInfo,
} from '../src/llm/ModelRouter.js';
import { LlmError, LlmAbortError, type LlmProvider, type LlmStreamChunk } from '../src/llm/types.js';

/* ------------------------------------------------------------------ */
/* 测试脚手架                                                           */
/* ------------------------------------------------------------------ */

/** 可编程的离线 Mock Provider。 */
class MockProvider implements LlmProvider {
  readonly requests: string[] = [];

  constructor(
    readonly id: string,
    private readonly behavior: (model: string, index: number) => LlmStreamChunk[] | Error,
  ) {}

  async *streamChat(
    req: { model: string },
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamChunk> {
    const index = this.requests.length;
    this.requests.push(req.model);
    const outcome = this.behavior(req.model, index);
    if (outcome instanceof Error) throw outcome;
    for (const chunk of outcome) {
      if (signal.aborted) return;
      yield chunk;
    }
  }
}

function providerConfig(id: string, enabled = true): ProviderConfig {
  return {
    id,
    name: id,
    protocol: 'openai',
    baseUrl: `https://example.invalid/${id}`,
    headers: {},
    models: [{ id: `${id}-model` }],
    enabled,
  };
}

function baseSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    defaultProviderId: 'main',
    defaultModelId: 'main-model',
    defaultPermissionPreset: 'workspace-write',
    stepBudget: 24,
    seatbeltEnabled: true,
    defaultMaxRounds: 50,
    distillEnabled: true,
    distillMinToolCalls: 8,
    auxiliaryProviderId: null,
    auxiliaryModelId: null,
    checkpointsEnabled: true,
    checkpointMaxPerProject: 20,
    checkpointMaxFileSizeMb: 10,
    checkpointMaxTotalSizeMb: 500,
    modelRouting: { fast: null, reasoning: null, fallback: null },
    budget: {
      sessionCostLimitUsd: null,
      sessionTokenLimit: null,
      dailyCostLimitUsd: null,
      warningThreshold: 0.8,
    },
    ...overrides,
  };
}

interface RouterFixture {
  router: ModelRouter;
  providers: Record<string, ProviderConfig>;
  warnings: string[];
  calls: { providerId: string; model: string }[];
  usage: RoutedUsageInfo[];
}

/** 构造一个完全离线的路由器测试台。 */
function makeRouter(options: {
  settings?: Partial<Settings>;
  providerConfigs?: Record<string, ProviderConfig>;
  behaviors?: Record<string, (model: string, index: number) => LlmStreamChunk[] | Error>;
}): RouterFixture {
  const providers = options.providerConfigs ?? {
    main: providerConfig('main'),
    fast: providerConfig('fast'),
    smart: providerConfig('smart'),
    spare: providerConfig('spare'),
    off: providerConfig('off', false),
  };
  const settings = baseSettings(options.settings);
  const warnings: string[] = [];
  const calls: { providerId: string; model: string }[] = [];
  const usage: RoutedUsageInfo[] = [];

  const router = new ModelRouter({
    getSettings: () => settings,
    getProviders: () => providers,
    createProvider: (providerId) => {
      const config = providers[providerId];
      if (!config) return null;
      const behavior = options.behaviors?.[providerId] ?? (() => [
        { type: 'text', text: `ok:${providerId}` },
      ]);
      const mock = new MockProvider(providerId, behavior);
      return {
        id: providerId,
        async *streamChat(req, signal) {
          calls.push({ providerId, model: req.model });
          for await (const chunk of mock.streamChat(req, signal)) yield chunk;
        },
      };
    },
    onWarning: (message) => warnings.push(message),
  });

  return {
    router,
    providers,
    warnings,
    calls,
    usage: usage as RoutedUsageInfo[],
  };
}

/** 收集一次流式调用的所有分片。 */
async function collect(
  stream: AsyncIterable<LlmStreamChunk>,
): Promise<LlmStreamChunk[]> {
  const out: LlmStreamChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

/* ------------------------------------------------------------------ */
/* 用例                                                                 */
/* ------------------------------------------------------------------ */

describe('V5 M1：多模型角色路由与故障自动回退', () => {
  it('角色解析：primary / fast / reasoning 各自命中对应槽位', () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: { providerId: 'fast', modelId: 'fast-model' },
          reasoning: { providerId: 'smart', modelId: 'smart-model' },
          fallback: null,
        },
      },
    });
    const sessionPrimary = { providerId: 'main', modelId: 'main-model' };

    const primary = f.router.resolve('primary', sessionPrimary);
    expect(primary?.providerId).toBe('main');
    expect(primary?.modelId).toBe('main-model');

    const fast = f.router.resolve('fast', sessionPrimary);
    expect(fast?.providerId).toBe('fast');
    expect(fast?.modelId).toBe('fast-model');

    const reasoning = f.router.resolve('reasoning', sessionPrimary);
    expect(reasoning?.providerId).toBe('smart');
    expect(reasoning?.modelId).toBe('smart-model');
  });

  it('角色解析：槽位未配置时自动回落主模型', () => {
    const f = makeRouter({});
    const sessionPrimary = { providerId: 'main', modelId: 'main-model' };

    const fast = f.router.resolve('fast', sessionPrimary);
    expect(fast?.providerId).toBe('main');
    expect(fast?.modelId).toBe('main-model');
    expect(fast?.fellBack).toBe(true);

    const reasoning = f.router.resolve('reasoning', sessionPrimary);
    expect(reasoning?.providerId).toBe('main');
    expect(reasoning?.fellBack).toBe(true);
  });

  it('角色解析：槽位指向不存在的 Provider 时记录告警并回落主模型', () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: { providerId: 'ghost', modelId: 'x' },
          reasoning: null,
          fallback: null,
        },
      },
    });
    const fast = f.router.resolve('fast', { providerId: 'main', modelId: 'main-model' });
    expect(fast?.providerId).toBe('main');
    expect(f.warnings.length).toBeGreaterThan(0);
    expect(f.warnings.join('\n')).toContain('ghost');
  });

  it('角色解析：槽位指向被禁用的 Provider 时记录告警并回落主模型', () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: { providerId: 'off', modelId: 'off-model' },
          reasoning: null,
          fallback: null,
        },
      },
    });
    const fast = f.router.resolve('fast', { providerId: 'main', modelId: 'main-model' });
    expect(fast?.providerId).toBe('main');
    expect(f.warnings.join('\n')).toContain('off');
  });

  it('向后兼容：旧 auxiliaryProviderId / auxiliaryModelId 等价于 fast 槽位', () => {
    const f = makeRouter({
      settings: { auxiliaryProviderId: 'fast', auxiliaryModelId: 'legacy-fast-model' },
    });
    const fast = f.router.resolve('fast', { providerId: 'main', modelId: 'main-model' });
    expect(fast?.providerId).toBe('fast');
    expect(fast?.modelId).toBe('legacy-fast-model');
    expect(fast?.fellBack).toBe(false);
  });

  it('故障回退：主模型 429 自动切换 fallback 并记录 fallbackFrom', async () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: null,
          reasoning: null,
          fallback: { providerId: 'spare', modelId: 'spare-model' },
        },
      },
      behaviors: {
        main: () => new LlmError('rate limited', 429),
        spare: () => [{ type: 'text', text: '备用模型已接管' }],
      },
    });

    const targets: RoutedUsageInfo[] = [];
    const chunks = await collect(
      f.router.streamWithFallback({
        role: 'primary',
        sessionPrimary: { providerId: 'main', modelId: 'main-model' },
        request: { messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
        onTarget: (info) => targets.push(info),
      }),
    );

    expect(chunks.some((c) => c.type === 'text' && c.text === '备用模型已接管')).toBe(true);
    expect(f.calls.map((c) => c.providerId)).toEqual(['main', 'spare']);
    const last = targets[targets.length - 1];
    expect(last?.providerId).toBe('spare');
    expect(last?.modelId).toBe('spare-model');
    expect(last?.fallbackFrom).toBe('main/main-model');
  });

  it('故障回退：主模型 503 自动切换 fallback', async () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: null,
          reasoning: null,
          fallback: { providerId: 'spare', modelId: 'spare-model' },
        },
      },
      behaviors: {
        main: () => new LlmError('service unavailable', 503),
        spare: () => [{ type: 'text', text: 'spare ok' }],
      },
    });
    const chunks = await collect(
      f.router.streamWithFallback({
        role: 'primary',
        sessionPrimary: { providerId: 'main', modelId: 'main-model' },
        request: { messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      }),
    );
    expect(chunks.some((c) => c.type === 'text' && c.text === 'spare ok')).toBe(true);
    expect(f.calls.map((c) => c.providerId)).toEqual(['main', 'spare']);
  });

  it('故障回退：401 鉴权错误绝不触发回退', async () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: null,
          reasoning: null,
          fallback: { providerId: 'spare', modelId: 'spare-model' },
        },
      },
      behaviors: {
        main: () => new LlmError('unauthorized', 401),
        spare: () => [{ type: 'text', text: 'spare ok' }],
      },
    });
    await expect(
      collect(
        f.router.streamWithFallback({
          role: 'primary',
          sessionPrimary: { providerId: 'main', modelId: 'main-model' },
          request: { messages: [{ role: 'user', content: 'hi' }] },
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toThrow(/unauthorized/);
    expect(f.calls.map((c) => c.providerId)).toEqual(['main']);
  });

  it('故障回退：用户主动 Abort 绝不触发回退', async () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: null,
          reasoning: null,
          fallback: { providerId: 'spare', modelId: 'spare-model' },
        },
      },
      behaviors: {
        main: () => new LlmAbortError(),
        spare: () => [{ type: 'text', text: 'spare ok' }],
      },
    });
    await expect(
      collect(
        f.router.streamWithFallback({
          role: 'primary',
          sessionPrimary: { providerId: 'main', modelId: 'main-model' },
          request: { messages: [{ role: 'user', content: 'hi' }] },
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toThrow();
    expect(f.calls.map((c) => c.providerId)).toEqual(['main']);
  });

  it('故障回退：已输出文本后断流绝不半途切流', async () => {
    const providers: Record<string, ProviderConfig> = {
      main: providerConfig('main'),
      spare: providerConfig('spare'),
    };
    const router = new ModelRouter({
      getSettings: () =>
        baseSettings({
          modelRouting: {
            fast: null,
            reasoning: null,
            fallback: { providerId: 'spare', modelId: 'spare-model' },
          },
        }),
      getProviders: () => providers,
      createProvider: (providerId) => ({
        id: providerId,
        async *streamChat() {
          if (providerId === 'main') {
            yield { type: 'text', text: '半截输出' };
            throw new LlmError('stream broke', 503);
          }
          yield { type: 'text', text: 'spare ok' };
        },
      }),
    });

    await expect(
      collect(
        router.streamWithFallback({
          role: 'primary',
          sessionPrimary: { providerId: 'main', modelId: 'main-model' },
          request: { messages: [{ role: 'user', content: 'hi' }] },
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toThrow(/stream broke/);
  });

  it('故障回退：未配置 fallback 时错误原样抛出', async () => {
    const f = makeRouter({
      behaviors: { main: () => new LlmError('rate limited', 429) },
    });
    await expect(
      collect(
        f.router.streamWithFallback({
          role: 'primary',
          sessionPrimary: { providerId: 'main', modelId: 'main-model' },
          request: { messages: [{ role: 'user', content: 'hi' }] },
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toThrow(/rate limited/);
    expect(f.calls.map((c) => c.providerId)).toEqual(['main']);
  });

  it('故障回退：网络超时（无 HTTP status）允许回退', async () => {
    const f = makeRouter({
      settings: {
        modelRouting: {
          fast: null,
          reasoning: null,
          fallback: { providerId: 'spare', modelId: 'spare-model' },
        },
      },
      behaviors: {
        main: () => Object.assign(new Error('fetch failed'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
        spare: () => [{ type: 'text', text: 'spare ok' }],
      },
    });
    const chunks = await collect(
      f.router.streamWithFallback({
        role: 'primary',
        sessionPrimary: { providerId: 'main', modelId: 'main-model' },
        request: { messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      }),
    );
    expect(chunks.some((c) => c.type === 'text' && c.text === 'spare ok')).toBe(true);
  });

  it('isFallbackEligibleError：4xx 不回退、5xx/429/网络错误回退、Abort 不回退', () => {
    expect(isFallbackEligibleError(new LlmError('bad', 400))).toBe(false);
    expect(isFallbackEligibleError(new LlmError('auth', 401))).toBe(false);
    expect(isFallbackEligibleError(new LlmError('forbidden', 403))).toBe(false);
    expect(isFallbackEligibleError(new LlmError('missing', 404))).toBe(false);
    expect(isFallbackEligibleError(new LlmError('rate', 429))).toBe(true);
    expect(isFallbackEligibleError(new LlmError('srv', 500))).toBe(true);
    expect(isFallbackEligibleError(new LlmError('gw', 502))).toBe(true);
    expect(isFallbackEligibleError(new LlmError('busy', 503))).toBe(true);
    expect(isFallbackEligibleError(new LlmError('gw', 504))).toBe(true);
    expect(isFallbackEligibleError(new LlmAbortError())).toBe(false);
    expect(isFallbackEligibleError(new Error('fetch failed'))).toBe(true);
    expect(isFallbackEligibleError(new Error('普通错误'))).toBe(false);
  });
});
