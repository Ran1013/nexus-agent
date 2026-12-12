import { z } from 'zod';

/**
 * V8：Web 语音输入 / 朗读协议契约。
 *
 * 铁律：语音识别与合成 **100% 基于浏览器原生 Web Speech API**，
 * 零 npm 依赖、零服务端模型、零原生编译包。
 */

/** 语音设置（识别语言 + 合成语速 / 音高 / 音色）。 */
export const VoiceSettingsSchema = z.object({
  /** 识别与合成语言（BCP-47）。 */
  lang: z.string().default('zh-CN'),
  /** 合成语速（0.5 ~ 2）。 */
  rate: z.number().min(0.5).max(2).default(1),
  /** 合成音高（0 ~ 2）。 */
  pitch: z.number().min(0).max(2).default(1),
  /** 指定音色名（浏览器 speechSynthesis 音色名，null = 系统默认）。 */
  voiceName: z.string().nullable().default(null),
  /** V8：STT 使用的 Provider id（null = 自动挑选首个可用的 openai 协议 Provider）。 */
  sttProviderId: z.string().nullable().default(null),
  /** V8：STT 模型名（默认 whisper-1）。 */
  sttModel: z.string().default('whisper-1'),
  /** V8：TTS 使用的 Provider id（null = 自动挑选）。 */
  ttsProviderId: z.string().nullable().default(null),
  /** V8：TTS 模型名（默认 tts-1）。 */
  ttsModel: z.string().default('tts-1'),
  /** V8：TTS 音色（默认 alloy）。 */
  ttsVoice: z.string().default('alloy'),
  /** V8：服务端语音不可用时是否回退浏览器原生语音。 */
  fallbackBrowserSpeech: z.boolean().default(true),
});
export type VoiceSettings = z.infer<typeof VoiceSettingsSchema>;

/** 内置可选语言。 */
export const VOICE_LANGS = [
  { code: 'zh-CN', label: '中文（普通话）' },
  { code: 'en-US', label: 'English (US)' },
  { code: 'ja-JP', label: '日本語' },
] as const;

/** 消息输入方式（文本 / 语音转写）。 */
export const InputModeSchema = z.enum(['text', 'voice']);
export type InputMode = z.infer<typeof InputModeSchema>;
