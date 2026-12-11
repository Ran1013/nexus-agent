import type { ModelRole, ProviderConfig, Settings } from '@nexus/protocol';
import {
  LlmError,
  isAbortError,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmStreamRequest,
} from './types.js';

/**
 * V5：多模型角色路由与故障自动回退。
 *
 * 三个角色槽位：
 * - `primary`：会话主模型（默认承担全部执行类任务）；
 * - `fast`：只读子 Agent / 上下文压缩 / 自动复盘；
 * - `reasoning`：`/plan` 规划生成阶段。
 *
 * 一个备用槽位：`fallback`（主模型 429 / 5xx / 网络超时时自动切换一次）。
 */

export interface ModelRouterOptions {
  /** 读取当前设置（路由配置 + 兼容旧字段）。 */
  getSettings: () => Settings;
  /** 读取 Provider 配置表（用于校验槽位指向的 Provider 是否存在且启用）。 */
  getProviders: () => Record<string, ProviderConfig>;
  /** 构造 Provider 实例（测试可注入离线 Fake Provider）。 */
  createProvider: (providerId: string) => LlmProvider | null;
  /** 路由告警回调（槽位失效回落等）。 */
  onWarning?: (message: string) => void;
}

/** 一次解析后的模型目标。 */
export interface ResolvedModel {
  providerId: string;
  modelId: string;
  provider: LlmProvider;
  /** 命中的角色槽位。 */
  role: ModelRole;
  /** 槽位未命中（或 Provider 失效）而回落到主模型。 */
  fellBack: boolean;
}

/** 一次调用最终落到哪个模型（用于写入用量账本）。 */
export interface RoutedUsageInfo {
  providerId: string;
  modelId: string;
  role: ModelRole;
  /** 触发故障回退时的原目标模型标识（如 "openai/gpt-4o"）。 */
  fallbackFrom?: string;
}

/** 会话主模型（用于角色解析的 primary 兜底）。 */
export interface SessionPrimaryModel {
  providerId: string | null;
  modelId: string | null;
}

/** 网络层错误码（无 HTTP status 的传输异常）。 */
const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** 网络层错误文案特征（fetch 失败 / 超时等）。 */
const NETWORK_ERROR_PATTERNS = [
  'fetch failed',
  'network error',
  'network request failed',
  'socket hang up',
  'timed out',
  'timeout',
  'econnreset',
  'econnrefused',
  'etimedout',
];

/**
 * 判断一个错误是否允许触发故障回退。
 *
 * 铁律：
 * - 用户主动取消（Abort）**绝不**回退；
 * - `400 / 401 / 403 / 404` 等客户端错误**绝不**回退（重试也不会变好）；
 * - `429` 与 `5xx`（服务端故障）允许回退；
 * - 无 HTTP status 的网络 / 超时异常允许回退。
 */
export function isFallbackEligibleError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof LlmError && err.status !== undefined) {
    return err.status === 429 || (err.status >= 500 && err.status <= 599);
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && NETWORK_ERROR_CODES.has(code)) return true;
    const message = err.message.toLowerCase();
    if (NETWORK_ERROR_PATTERNS.some((pattern) => message.includes(pattern))) return true;
  }
  return false;
}

export class ModelRouter {
  private readonly options: ModelRouterOptions;

  constructor(options: ModelRouterOptions) {
    this.options = options;
  }

  /* --------------------------- 角色解析 --------------------------- */

  /**
   * 解析某个角色槽位对应的模型。
   *
   * @param role 角色槽位。
   * @param sessionPrimary 会话主模型（primary 槽位的优先来源）。
   */
  resolve(role: ModelRole, sessionPrimary?: SessionPrimaryModel | null): ResolvedModel | null {
    if (role === 'primary') {
      return this.resolvePrimary(sessionPrimary);
    }
    if (role === 'fast') {
      const slot = this.options.getSettings().modelRouting?.fast ?? null;
      const resolved = this.resolveSlot(slot, 'fast');
      if (resolved) return resolved;
      // 向后兼容：旧字段 auxiliaryProviderId / auxiliaryModelId 等价于 fast 槽位
      const legacy = this.resolveLegacyAuxiliary();
      if (legacy) return legacy;
      const primary = this.resolvePrimary(sessionPrimary);
      return primary ? { ...primary, role: 'fast', fellBack: true } : null;
    }
    // reasoning
    const slot = this.options.getSettings().modelRouting?.reasoning ?? null;
    const resolved = this.resolveSlot(slot, 'reasoning');
    if (resolved) return resolved;
    const primary = this.resolvePrimary(sessionPrimary);
    return primary ? { ...primary, role: 'reasoning', fellBack: true } : null;
  }

  /** 解析备用槽位（仅在配置了且与主目标不同的时候才启用）。 */
  resolveFallback(): ResolvedModel | null {
    const slot = this.options.getSettings().modelRouting?.fallback ?? null;
    if (!slot) return null;
    return this.resolveSlot(slot, 'primary');
  }

  private resolvePrimary(sessionPrimary?: SessionPrimaryModel | null): ResolvedModel | null {
    const settings = this.options.getSettings();
    // 会话主模型优先；会话绑定的 Provider 被删除时回落到全局默认模型配置。
    const candidates: { providerId: string | null; modelId: string | null }[] = [
      { providerId: sessionPrimary?.providerId ?? null, modelId: sessionPrimary?.modelId ?? null },
      { providerId: settings.defaultProviderId, modelId: settings.defaultModelId },
    ];
    for (const candidate of candidates) {
      if (!candidate.providerId || !candidate.modelId) continue;
      const provider = this.buildProvider(candidate.providerId);
      if (!provider) continue;
      return {
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        provider,
        role: 'primary',
        fellBack: false,
      };
    }
    return null;
  }

  /** 解析一个显式槽位（Provider 不存在或被禁用时返回 null，由调用方回落）。 */
  private resolveSlot(
    slot: { providerId: string; modelId: string } | null,
    role: ModelRole,
  ): ResolvedModel | null {
    if (!slot) return null;
    const providers = this.options.getProviders();
    const config = providers[slot.providerId];
    if (!config) {
      this.warn(`模型路由槽位「${role}」指向的 Provider ${slot.providerId} 不存在，已回落到主模型。`);
      return null;
    }
    if (config.enabled === false) {
      this.warn(`模型路由槽位「${role}」指向的 Provider ${slot.providerId} 已被禁用，已回落到主模型。`);
      return null;
    }
    const provider = this.buildProvider(slot.providerId);
    if (!provider) {
      this.warn(`模型路由槽位「${role}」的 Provider ${slot.providerId} 无法构造，已回落到主模型。`);
      return null;
    }
    return {
      providerId: slot.providerId,
      modelId: slot.modelId,
      provider,
      role,
      fellBack: false,
    };
  }

  /** 兼容旧字段 `auxiliaryProviderId / auxiliaryModelId`（等价于 fast 槽位）。 */
  private resolveLegacyAuxiliary(): ResolvedModel | null {
    const settings = this.options.getSettings();
    const providerId = settings.auxiliaryProviderId;
    const modelId = settings.auxiliaryModelId;
    if (!providerId || !modelId) return null;
    const providers = this.options.getProviders();
    const config = providers[providerId];
    if (!config || config.enabled === false) return null;
    const provider = this.buildProvider(providerId);
    if (!provider) return null;
    return { providerId, modelId, provider, role: 'fast', fellBack: false };
  }

  private buildProvider(providerId: string): LlmProvider | null {
    try {
      return this.options.createProvider(providerId);
    } catch {
      return null;
    }
  }

  private warn(message: string): void {
    this.options.onWarning?.(message);
  }

  /* --------------------------- 容错执行 --------------------------- */

  /**
   * 带故障回退的流式调用。
   *
   * 铁律：
   * - 只有在**尚未产出任何 text / reasoning / tool_call** 时才允许切换备用模型；
   * - 回退最多发生一次（绝不递归死循环）；
   * - `4xx` 与用户取消绝不触发回退；
   * - 回退成功后通过 `onTarget` 回报最终模型与 `fallbackFrom`。
   */
  async *streamWithFallback(params: {
    role: ModelRole;
    sessionPrimary?: SessionPrimaryModel | null;
    request: Omit<LlmStreamRequest, 'model'>;
    signal: AbortSignal;
    /** 最终生效模型（回退发生时会带上 fallbackFrom）。 */
    onTarget?: (info: RoutedUsageInfo) => void;
  }): AsyncGenerator<LlmStreamChunk> {
    const target = this.resolve(params.role, params.sessionPrimary);
    if (!target) {
      throw new Error('尚未配置可用模型，无法发起请求。');
    }

    const fallback = this.resolveFallback();
    const fallbackUsable =
      fallback !== null &&
      (fallback.providerId !== target.providerId || fallback.modelId !== target.modelId);

    let produced = false;
    // 先上报主目标：这样 usage chunk 到达时调用方已经知道「当前是哪个模型」。
    params.onTarget?.({
      providerId: target.providerId,
      modelId: target.modelId,
      role: params.role,
    });
    try {
      for await (const chunk of this.streamOne(target, params.request, params.signal)) {
        if (chunk.type === 'text' || chunk.type === 'reasoning' || chunk.type === 'tool_call') {
          produced = true;
        }
        yield chunk;
      }
      return;
    } catch (err) {
      // 用户取消绝不回退
      if (isAbortError(err) || params.signal.aborted) throw err;
      // 已产出内容后断流：绝不半途切流（否则两段输出会错乱）
      if (produced) throw err;
      if (!fallbackUsable || !isFallbackEligibleError(err)) throw err;

      const fallbackTarget = fallback as ResolvedModel;
      const fallbackFrom = `${target.providerId}/${target.modelId}`;
      params.onTarget?.({
        providerId: fallbackTarget.providerId,
        modelId: fallbackTarget.modelId,
        role: params.role,
        fallbackFrom,
      });
      for await (const chunk of this.streamOne(fallbackTarget, params.request, params.signal)) {
        yield chunk;
      }
    }
  }

  private async *streamOne(
    target: ResolvedModel,
    request: Omit<LlmStreamRequest, 'model'>,
    signal: AbortSignal,
  ): AsyncGenerator<LlmStreamChunk> {
    const stream = target.provider.streamChat(
      { ...request, model: target.modelId },
      signal,
    );
    for await (const chunk of stream) {
      yield chunk;
    }
  }
}
