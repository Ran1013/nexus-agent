import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VoiceService, MAX_TTS_TEXT_CHARS, MAX_VOICE_AUDIO_BYTES } from '../src/voice/VoiceService.js';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { MockFeishuTransport } from '../src/channels/feishu/FeishuTransport.js';
import { parseMessageContent } from '../src/channels/feishu/SdkFeishuTransport.js';
import { RoutingLlmProvider, textChunk, doneChunk } from './helpers/FakeLlmProvider.js';
import type { ProviderConfig, Settings } from '@nexus/protocol';

/**
 * V8 M4：OpenAI 兼容语音服务 + 飞书聊天直收文档。
 *
 * 全部离线：语音走注入的 Mock fetch，飞书走 Mock 传输层。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'openai-main',
    name: 'OpenAI 兼容',
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'whisper-1' }],
    enabled: true,
    apiKey: 'sk-test-key-123456',
    headers: {},
    ...overrides,
  } as ProviderConfig;
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    voice: {
      enabled: true,
      pitch: 1,
      voiceName: null,
      sttProviderId: null,
      sttModel: 'whisper-1',
      ttsProviderId: null,
      ttsModel: 'tts-1',
      ttsVoice: 'alloy',
      fallbackBrowserSpeech: true,
    },
    ...overrides,
  } as Settings;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/* --------------------------- 语音服务 --------------------------- */

describe('V8 M4：VoiceService（离线 Mock fetch）', () => {
  it('transcribe：调用 /audio/transcriptions 并返回文本与所用 Provider', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider()],
      fetchImpl: (async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return jsonResponse({ text: '今天天气不错' });
      }) as unknown as typeof fetch,
    });

    const result = await service.transcribe({
      audio: Buffer.from('fake-audio'),
      mime: 'audio/webm',
      filename: 'clip.webm',
      lang: 'zh',
    });

    expect(result.text).toBe('今天天气不错');
    expect(result.providerId).toBe('openai-main');
    expect(result.model).toBe('whisper-1');
    expect(calls[0]?.url).toBe('https://api.example.com/v1/audio/transcriptions');
    const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-test-key-123456');
  });

  it('transcribe：音频超过 20 MB 直接拦截（不发起任何请求）', async () => {
    let called = false;
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider()],
      fetchImpl: (async () => {
        called = true;
        return jsonResponse({});
      }) as unknown as typeof fetch,
    });

    const huge = Buffer.alloc(MAX_VOICE_AUDIO_BYTES + 1);
    await expect(service.transcribe({ audio: huge })).rejects.toThrow(/上限/);
    expect(called).toBe(false);
  });

  it('transcribe：空音频被拒', async () => {
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider()],
    });
    await expect(service.transcribe({ audio: Buffer.alloc(0) })).rejects.toThrow(/为空/);
  });

  it('transcribe：未配置可用 Provider 时给出中文提示（400 语义）', async () => {
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider({ enabled: false })],
    });
    await expect(service.transcribe({ audio: Buffer.from('x') })).rejects.toThrow(/语音识别/);
  });

  it('transcribe：Provider 存在但没有 apiKey 时给出明确提示', async () => {
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider({ apiKey: '' })],
    });
    await expect(service.transcribe({ audio: Buffer.from('x') })).rejects.toThrow(/API Key/);
  });

  it('transcribe：上游报错时脱敏，绝不回显密钥', async () => {
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider()],
      fetchImpl: (async () =>
        new Response('invalid key sk-leaked-abcdef123456', { status: 401 })) as unknown as typeof fetch,
    });
    await expect(service.transcribe({ audio: Buffer.from('x') })).rejects.toThrow(
      /\[REDACTED\]/,
    );
    await expect(service.transcribe({ audio: Buffer.from('x') })).rejects.not.toThrow(
      /sk-leaked-abcdef123456/,
    );
  });

  it('synthesize：调用 /audio/speech 并返回音频字节', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider()],
      fetchImpl: (async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }) as unknown as typeof fetch,
    });

    const result = await service.synthesize({ text: '你好世界', voice: 'nova', rate: 1.2 });
    expect(result.contentType).toBe('audio/mpeg');
    expect(result.audio.length).toBe(4);
    expect(result.model).toBe('tts-1');
    expect(calls[0]?.url).toBe('https://api.example.com/v1/audio/speech');
    const body = JSON.parse(String((calls[0]?.init?.body as string) ?? '{}')) as Record<string, unknown>;
    expect(body.input).toBe('你好世界');
    expect(body.voice).toBe('nova');
    expect(body.speed).toBe(1.2);
  });

  it('synthesize：文本为空或超长被拒', async () => {
    const service = new VoiceService({
      getSettings: () => settings(),
      getProviders: () => [provider()],
    });
    await expect(service.synthesize({ text: '   ' })).rejects.toThrow(/不能为空/);
    await expect(service.synthesize({ text: 'a'.repeat(MAX_TTS_TEXT_CHARS + 1) })).rejects.toThrow(
      /上限/,
    );
  });

  it('resolveProvider：设置里指定 Provider id 时优先使用该 Provider', () => {
    const service = new VoiceService({
      getSettings: () =>
        settings({
          voice: {
            enabled: true,
            pitch: 1,
            voiceName: null,
            sttProviderId: 'second',
            sttModel: 'whisper-1',
            ttsProviderId: null,
            ttsModel: 'tts-1',
            ttsVoice: 'alloy',
            fallbackBrowserSpeech: true,
          },
        } as Partial<Settings>),
      getProviders: () => [
        provider({ id: 'first' }),
        provider({ id: 'second', apiKey: 'sk-second-12345678' }),
      ],
    });
    expect(service.resolveProvider('stt').provider.id).toBe('second');
    // 未指定时自动挑选首个可用的 openai 协议 Provider
    expect(service.resolveProvider('tts').provider.id).toBe('first');
  });
});

/* --------------------------- 飞书聊天直收文档 --------------------------- */

const ALLOWED = 'ou_allowed_1';

async function makeHost(): Promise<{
  host: HarnessHost;
  transport: MockFeishuTransport;
}> {
  const stateRoot = tempDir('nexus-v8-m4-state-');
  const workspace = tempDir('nexus-v8-m4-ws-');
  const transport = new MockFeishuTransport();
  const provider = new RoutingLlmProvider(() => [textChunk('已收到文档'), doneChunk()]);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
    feishuTransportFactory: () => transport,
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'danger-full-access',
    defaultMaxRounds: 5,
  });
  host.config.writeProvider({
    id: 'fake',
    name: 'Fake',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'fake-model', supportsVision: true }],
    enabled: true,
    headers: {},
  });
  host.config.writeChannelsConfig({
    enabled: true,
    domain: 'feishu',
    appId: 'cli_test',
    appSecret: 'secret-test',
    allowedOpenIds: [ALLOWED],
    defaultWorkspacePath: null,
    notifyChatId: null,
    pushCronResults: true,
    pushGoalUpdates: true,
  });
  return { host, transport };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('V8 M5：语音输入标记贯通', () => {
  it('submit 带 inputMode=voice 时，用户消息视图带上语音标记', async () => {
    const { host } = await makeHost();
    const session = await host.createSession({ mode: 'chat', title: '语音会话' });
    await host.submit(session.id, '今天天气不错', { inputMode: 'voice' });
    await waitFor(() =>
      host.getSession(session.id)!.view().messages.some((m) => m.role === 'user'),
    );
    const userMessage = host
      .getSession(session.id)!
      .view()
      .messages.find((m) => m.role === 'user');
    expect(userMessage?.content).toBe('今天天气不错');
    expect(userMessage?.inputMode).toBe('voice');
  });

  it('普通文本输入不带语音标记', async () => {
    const { host } = await makeHost();
    const session = await host.createSession({ mode: 'chat', title: '文本会话' });
    await host.submit(session.id, '手打的文字');
    await waitFor(() =>
      host.getSession(session.id)!.view().messages.some((m) => m.role === 'user'),
    );
    const userMessage = host
      .getSession(session.id)!
      .view()
      .messages.find((m) => m.role === 'user');
    expect(userMessage?.inputMode).toBeUndefined();
  });
});

describe('V8 M4：飞书聊天直收文档', () => {
  it('file 消息：下载 → V6 魔数校验 → 落附件 → 随提示文本提交会话', async () => {
    const { host, transport } = await makeHost();
    const adapter = host.plugins.getChannels().find((c) => c.id === 'feishu');
    await adapter?.start?.();

    transport.files.set('file_key_1', { buffer: Buffer.from('# 季度复盘\n\n营收增长 12%', 'utf8') });

    await transport.emitMessage({
      messageId: 'om_file_1',
      openId: ALLOWED,
      msgType: 'file',
      fileKey: 'file_key_1',
      fileName: '季度复盘.md',
    });

    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() =>
      host
        .getSession(sessionId)!
        .view()
        .messages.some((m) => m.role === 'user' && m.attachments.length > 0),
    );

    const userMessage = host
      .getSession(sessionId)!
      .view()
      .messages.find((m) => m.role === 'user' && m.attachments.length > 0);
    expect(userMessage?.attachments[0]?.name).toBe('季度复盘.md');
    expect(userMessage?.content).toContain('用户通过飞书发送了文档：季度复盘.md');
  });

  it('file 消息：伪装文件被 V6 解析器拒绝，且向飞书回友好提示', async () => {
    const { host, transport } = await makeHost();
    const adapter = host.plugins.getChannels().find((c) => c.id === 'feishu');
    await adapter?.start?.();

    transport.files.set('file_key_bad', { buffer: Buffer.from('我其实不是 PDF', 'utf8') });

    await transport.emitMessage({
      messageId: 'om_file_bad',
      openId: ALLOWED,
      msgType: 'file',
      fileKey: 'file_key_bad',
      fileName: 'fake.pdf',
    });

    await waitFor(() =>
      transport.sentTexts.some((t) => t.text.includes('文件接收失败')),
    );
    expect(transport.sentTexts.some((t) => t.text.includes('文件接收失败'))).toBe(true);
  });

  it('parseMessageContent：file 类型解析出 file_key 与 file_name', () => {
    const parsed = parseMessageContent(
      'file',
      JSON.stringify({ file_key: 'file_key_9', file_name: '合同.pdf' }),
    );
    expect(parsed.fileKey).toBe('file_key_9');
    expect(parsed.fileName).toBe('合同.pdf');
    expect(parsed.imageKeys).toEqual([]);
  });
});
