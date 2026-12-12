import type { ProviderConfig, Settings } from '@nexus/protocol';
import { ValidationError } from '../errors.js';

/**
 * V8：OpenAI 兼容语音服务（STT / TTS）。
 *
 * 铁律：
 * - **零第三方依赖**：只用 Node 原生 `fetch` + `FormData` + `Blob`；
 * - **绝不回显 apiKey**：任何响应与错误信息里都不带密钥；
 * - 音频上传上限 20 MB，TTS 文本上限 4096 字符；
 * - `fetchImpl` 可注入 → 全量单测完全离线（Mock fetch）。
 */

/** 上传音频大小上限（20 MB）。 */
export const MAX_VOICE_AUDIO_BYTES = 20 * 1024 * 1024;
/** TTS 文本长度上限（4096 字符）。 */
export const MAX_TTS_TEXT_CHARS = 4096;

export interface VoiceProviderResolution {
  provider: ProviderConfig;
  model: string;
}

export interface VoiceServiceOptions {
  /** 读取全局设置（语音相关字段）。 */
  getSettings: () => Settings;
  /** 读取全部模型提供商（含解密后的 apiKey）。 */
  getProviders: () => ProviderConfig[];
  /** 注入的 fetch 实现（测试离线用）。 */
  fetchImpl?: typeof fetch;
}

export interface TranscribeInput {
  audio: Buffer;
  mime?: string;
  filename?: string;
  lang?: string;
}

export interface TranscribeResult {
  text: string;
  providerId: string;
  model: string;
}

export interface SynthesizeInput {
  text: string;
  voice?: string;
  rate?: number;
}

export interface SynthesizeResult {
  audio: Buffer;
  contentType: 'audio/mpeg';
  providerId: string;
  model: string;
}

export class VoiceService {
  private readonly options: VoiceServiceOptions;

  constructor(options: VoiceServiceOptions) {
    this.options = options;
  }

  /**
   * 解析 STT / TTS 使用的 Provider 与模型。
   *
   * 规则：优先用设置里显式指定的 Provider id；否则自动挑选**首个已启用、
   * 配了 apiKey 且协议为 openai** 的 Provider。
   */
  resolveProvider(role: 'stt' | 'tts'): VoiceProviderResolution {
    const settings = this.options.getSettings();
    const voice = settings.voice;
    const explicitId = role === 'stt' ? voice?.sttProviderId : voice?.ttsProviderId;
    const model =
      role === 'stt'
        ? (voice?.sttModel ?? 'whisper-1')
        : (voice?.ttsModel ?? 'tts-1');
    const providers = this.options.getProviders().filter((provider) => provider.enabled);

    const chosen = explicitId
      ? providers.find((provider) => provider.id === explicitId)
      : providers.find(
          (provider) =>
            provider.protocol === 'openai' &&
            Boolean(provider.apiKey && provider.apiKey.trim()),
        );

    if (!chosen) {
      throw new ValidationError(
        role === 'stt'
          ? '尚未配置可用的语音识别（STT）模型：请在能力中心配置带 API Key 的 OpenAI 兼容 Provider，或让前端回退浏览器语音识别'
          : '尚未配置可用的语音合成（TTS）模型：请在能力中心配置带 API Key 的 OpenAI 兼容 Provider，或让前端回退浏览器语音合成',
      );
    }
    if (!chosen.apiKey || !chosen.apiKey.trim()) {
      throw new ValidationError(
        `模型提供商 ${chosen.id} 未配置 API Key，无法调用语音接口（可在能力中心补齐）`,
      );
    }
    return { provider: chosen, model };
  }

  /** 语音转写：POST `<baseUrl>/audio/transcriptions`（multipart）。 */
  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (!input.audio || input.audio.length === 0) {
      throw new ValidationError('音频内容为空');
    }
    if (input.audio.length > MAX_VOICE_AUDIO_BYTES) {
      throw new ValidationError(
        `音频超过 ${Math.floor(MAX_VOICE_AUDIO_BYTES / 1024 / 1024)} MB 上限`,
      );
    }
    const { provider, model } = this.resolveProvider('stt');

    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(input.audio)], { type: input.mime ?? 'audio/webm' }),
      input.filename ?? 'audio.webm',
    );
    form.append('model', model);
    if (input.lang) form.append('language', input.lang);

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${trimBaseUrl(provider.baseUrl)}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${provider.apiKey}` },
      body: form,
    });
    if (!response.ok) {
      // 只回传状态码与上游文案（上游文案里若含密钥由调用方自行处理，此处再兜一层脱敏）
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new ValidationError(
        `语音转写失败（HTTP ${response.status}）${detail ? `：${redactKeys(detail)}` : ''}`,
      );
    }
    const body = (await response.json()) as { text?: string };
    return {
      text: body.text ?? '',
      providerId: provider.id,
      model,
    };
  }

  /** 语音合成：POST `<baseUrl>/audio/speech`（返回音频二进制）。 */
  async synthesize(input: SynthesizeInput): Promise<SynthesizeResult> {
    const text = (input.text ?? '').trim();
    if (!text) {
      throw new ValidationError('合成文本不能为空');
    }
    if (text.length > MAX_TTS_TEXT_CHARS) {
      throw new ValidationError(`合成文本超过 ${MAX_TTS_TEXT_CHARS} 字符上限`);
    }
    const { provider, model } = this.resolveProvider('tts');

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${trimBaseUrl(provider.baseUrl)}/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: text,
        voice: input.voice ?? 'alloy',
        ...(input.rate !== undefined ? { speed: input.rate } : {}),
      }),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new ValidationError(
        `语音合成失败（HTTP ${response.status}）${detail ? `：${redactKeys(detail)}` : ''}`,
      );
    }
    const buffer = Buffer.from(new Uint8Array(await response.arrayBuffer()));
    return { audio: buffer, contentType: 'audio/mpeg', providerId: provider.id, model };
  }
}

/** 去掉 baseUrl 末尾的斜杠，避免拼出 `//audio/...`。 */
function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** 上游错误文案兜底脱敏（绝不把 apiKey 带回给调用方）。 */
function redactKeys(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, '[REDACTED]');
}
