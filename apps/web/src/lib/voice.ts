/**
 * V8：Web 双引擎语音（STT / TTS）封装（零第三方依赖）。
 *
 * 设计要点：
 * - **STT 双引擎**：优先 `MediaRecorder` 录音 → 调服务端 `/api/voice/transcribe`；
 *   服务端未配置 STT（400）或浏览器不支持 `MediaRecorder` 时，
 *   自动回退浏览器原生 `SpeechRecognition`；两者都不可用时抛出中文错误提示。
 * - **TTS 双引擎**：优先调服务端 `/api/voice/speak` 播放返回的音频；
 *   服务端未配置（400）或请求失败时，回退浏览器原生 `window.speechSynthesis`。
 * - 所有浏览器 API 都通过依赖注入访问，SSR / 单测环境下**绝不触碰 window**。
 */

/** 录音器最小接口（浏览器 MediaRecorder 与测试替身共用）。 */
export interface RecorderHandle {
  start(): void;
  stop(): void;
  /** 录制完成回调（携带音频二进制）。 */
  ondata?: (chunk: Blob) => void;
  onstop?: () => void;
  onerror?: (err: Error) => void;
}

/** 浏览器语音识别最小接口。 */
export interface RecognitionHandle {
  start(): void;
  stop(): void;
  abort(): void;
  /** 识别语言（zh-CN）。 */
  lang?: string;
  onresult?: (text: string) => void;
  onerror?: (err: Error) => void;
  onend?: () => void;
}

/** 浏览器语音合成最小接口。 */
export interface SpeechSynthesisHandle {
  speak(text: string): void;
  cancel(): void;
}

/** 语音环境依赖（全部可注入，便于测试）。 */
export interface VoiceEnvironment {
  /** 服务端语音转写。 */
  transcribe?: (payload: {
    base64: string;
    mime: string;
    filename: string;
  }) => Promise<{ text: string }>;
  /** 服务端语音合成。 */
  synthesize?: (payload: { text: string; voice?: string; rate?: number }) => Promise<Blob>;
  /** 请求麦克风。 */
  requestMic?: () => Promise<MediaStream>;
  /** 构造录音器。 */
  createRecorder?: (stream: MediaStream) => RecorderHandle;
  /** 构造浏览器语音识别器（返回 null 表示浏览器不支持）。 */
  createRecognition?: () => RecognitionHandle | null;
  /** 浏览器语音合成（null 表示不支持）。 */
  speechSynthesis?: SpeechSynthesisHandle | null;
  /** 播放服务端返回的音频。 */
  play?: (blob: Blob) => Promise<void>;
}

/** 本次录音会话。 */
export interface VoiceCapture {
  /** 停止录音并返回识别文本。 */
  stop(): Promise<{ text: string; engine: 'server' | 'browser' }>;
  /** 放弃本次录音（不产生识别结果）。 */
  cancel(): void;
}

/** 默认环境：直接使用浏览器 API（SSR 下全部退化为不可用）。 */
function defaultEnvironment(): VoiceEnvironment {
  const hasWindow = typeof window !== 'undefined';
  return {
    transcribe: async (payload) => {
      const { api } = await import('../api');
      return api.transcribeVoice({
        base64: payload.base64,
        mime: payload.mime,
        filename: payload.filename,
      });
    },
    synthesize: async (payload) => {
      const { api } = await import('../api');
      return api.speakVoice(payload);
    },
    requestMic: hasWindow && navigator.mediaDevices?.getUserMedia
      ? () => navigator.mediaDevices.getUserMedia({ audio: true })
      : undefined,
    createRecorder: hasWindow && typeof MediaRecorder !== 'undefined'
      ? (stream: MediaStream) => {
          const recorder = new MediaRecorder(stream);
          const handle: RecorderHandle = {
            start: () => recorder.start(),
            stop: () => recorder.stop(),
          };
          recorder.addEventListener('dataavailable', (event) => {
            handle.ondata?.(event.data);
          });
          recorder.addEventListener('stop', () => handle.onstop?.());
          recorder.addEventListener('error', () =>
            handle.onerror?.(new Error('录音失败，请检查麦克风权限')),
          );
          return handle;
        }
      : undefined,
    createRecognition: hasWindow
      ? () => {
          const Ctor =
            (window as unknown as { SpeechRecognition?: new () => RecognitionHandle })
              .SpeechRecognition ??
            (window as unknown as { webkitSpeechRecognition?: new () => RecognitionHandle })
              .webkitSpeechRecognition;
          if (!Ctor) return null;
          const recognition = new Ctor();
          recognition.lang = 'zh-CN';

          return recognition;
        }
      : undefined,
    speechSynthesis:
      hasWindow && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
        ? {
            speak: (text: string) => {
              window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
            },
            cancel: () => {
              window.speechSynthesis.cancel();
            },
          }
        : null,
    play: hasWindow
      ? async (blob: Blob) => {
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          try {
            await new Promise<void>((resolve, reject) => {
              audio.onended = () => resolve();
              audio.onerror = () => reject(new Error('音频播放失败'));
              audio.play().catch(reject);
            });
          } finally {
            URL.revokeObjectURL(url);
          }
        }
      : undefined,
  };
}

/** Blob → base64（去掉 data URL 前缀）。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 浏览器语音识别：录一句、出一句文本。 */
function recognizeOnce(env: VoiceEnvironment): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const recognition = env.createRecognition?.();
    if (!recognition) {
      reject(new Error('当前浏览器不支持语音识别'));
      return;
    }
    let settled = false;
    recognition.onresult = (text: string) => {
      settled = true;
      resolve(text);
    };
    recognition.onerror = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      recognition.start();
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * 启动一次录音会话。
 *
 * - 有 `MediaRecorder`：录音结束后先走服务端转写；
 *   服务端报 400（未配置 STT）或转写失败时自动回退浏览器语音识别。
 * - 没有 `MediaRecorder`：直接用浏览器语音识别。
 */
export async function startVoiceCapture(env?: VoiceEnvironment): Promise<VoiceCapture> {
  const environment: VoiceEnvironment = { ...defaultEnvironment(), ...(env ?? {}) };

  const recorderFactory = environment.createRecorder;
  const requestMic = environment.requestMic;
  const canRecord = Boolean(recorderFactory && requestMic);

  if (!canRecord) {
    // 引擎 2：浏览器原生语音识别
    return {
      async stop() {
        const text = await recognizeOnce(environment);
        return { text: text.trim(), engine: 'browser' as const };
      },
      cancel() {
        /* 浏览器识别由用户主动停止，无需额外清理 */
      },
    };
  }

  const stream = await requestMic!();
  const recorder = recorderFactory!(stream);
  let chunk: Blob | null = null;
  let stopped = false;

  recorder.ondata = (data: Blob) => {
    chunk = data;
  };
  recorder.onerror = () => {
    /* 错误在 stop() 时统一处理 */
  };

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => {
      if (chunk && chunk.size > 0) resolve(chunk);
      else reject(new Error('没有录到音频'));
    };
    recorder.onerror = (err: Error) => reject(err);
  });

  recorder.start();

  return {
    async stop() {
      if (stopped) throw new Error('录音已经结束');
      stopped = true;
      recorder.stop();
      try {
        const blob = await stopPromise;
        const base64 = await blobToBase64(blob);
        const result = await environment.transcribe?.({
          base64,
          mime: blob.type || 'audio/webm',
          filename: 'clip.webm',
        });
        if (!result) throw new Error('服务端语音转写不可用');
        return { text: result.text.trim(), engine: 'server' as const };
      } catch {
        // 服务端未配置 STT（400）或转写失败 → 回退浏览器语音识别
        const text = await recognizeOnce(environment);
        return { text: text.trim(), engine: 'browser' as const };
      } finally {
        for (const track of stream.getTracks()) track.stop();
      }
    },
    cancel() {
      stopped = true;
      try {
        recorder.stop();
      } catch {
        /* 忽略 */
      }
      for (const track of stream.getTracks()) track.stop();
    },
  };
}

/**
 * 朗读一段文本：优先服务端 TTS，失败回退浏览器 `speechSynthesis`。
 * 返回实际使用的引擎。
 */
export async function speakText(
  text: string,
  env?: VoiceEnvironment,
): Promise<'server' | 'browser'> {
  const environment: VoiceEnvironment = { ...defaultEnvironment(), ...(env ?? {}) };
  const content = text.trim();
  if (!content) return 'browser';
  try {
    const blob = await environment.synthesize?.({ text: content });
    if (!blob) throw new Error('服务端语音合成不可用');
    await environment.play?.(blob);
    return 'server';
  } catch {
    const synth = environment.speechSynthesis;
    if (!synth) {
      throw new Error('服务端语音合成不可用，当前浏览器也不支持语音朗读');
    }
    synth.speak(content);
    return 'browser';
  }
}

/** 停止朗读（浏览器引擎立即静音）。 */
export function stopSpeaking(env?: VoiceEnvironment): void {
  const environment: VoiceEnvironment = { ...defaultEnvironment(), ...(env ?? {}) };
  environment.speechSynthesis?.cancel();
}
