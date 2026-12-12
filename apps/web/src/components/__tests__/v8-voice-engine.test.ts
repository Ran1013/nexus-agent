import { describe, expect, it } from 'vitest';
import {
  speakText,
  startVoiceCapture,
  stopSpeaking,
  type RecorderHandle,
  type RecognitionHandle,
} from '../../lib/voice';

/**
 * V8 Web：双引擎语音逻辑（纯依赖注入，零 DOM 依赖）。
 *
 * 覆盖：
 * - STT：服务端优先（server），服务端失败 → 回退浏览器识别（browser）；
 * - TTS：服务端优先，服务端失败 → 回退浏览器 speechSynthesis；
 * - 停止朗读：调用浏览器 cancel。
 */

function fakeStream(): MediaStream {
  return {
    getTracks: () => [{ stop: () => undefined }],
  } as unknown as MediaStream;
}

function fakeRecorder(chunk: Blob | null): { handle: RecorderHandle; stop: () => void } {
  const handle: RecorderHandle = {
    start: () => undefined,
    stop: () => undefined,
  };
  return {
    handle,
    stop: () => {
      if (chunk) handle.ondata?.(chunk);
      handle.onstop?.();
    },
  };
}

describe('V8 Web：STT 双引擎', () => {
  it('MediaRecorder + 服务端可用时走服务端引擎', async () => {
    const recorder = fakeRecorder(new Blob(['audio'], { type: 'audio/webm' }));
    const capture = await startVoiceCapture({
      requestMic: async () => fakeStream(),
      createRecorder: () => recorder.handle,
      transcribe: async () => ({ text: '服务端转写结果' }),
    });
    recorder.stop();
    const result = await capture.stop();
    expect(result.engine).toBe('server');
    expect(result.text).toBe('服务端转写结果');
  });

  it('服务端转写失败（未配置 STT）时回退浏览器语音识别', async () => {
    const recorder = fakeRecorder(new Blob(['audio'], { type: 'audio/webm' }));
    let recognitionStarted = false;
    const recognition: RecognitionHandle = {
      start: () => {
        recognitionStarted = true;
      },
      stop: () => undefined,
      abort: () => undefined,
    };
    const capture = await startVoiceCapture({
      requestMic: async () => fakeStream(),
      createRecorder: () => recorder.handle,
      transcribe: async () => {
        throw new Error('尚未配置可用的语音识别（STT）模型');
      },
      createRecognition: () => {
        const handle: RecognitionHandle = {
          ...recognition,
          start: () => {
            recognitionStarted = true;
            handle.onresult?.('浏览器识别结果');
          },
        };
        return handle;
      },
    });
    recorder.stop();
    const result = await capture.stop();
    expect(result.engine).toBe('browser');
    expect(result.text).toBe('浏览器识别结果');
    expect(recognitionStarted).toBe(true);
  });

  it('没有 MediaRecorder 时直接使用浏览器语音识别', async () => {
    const capture = await startVoiceCapture({
      createRecognition: () => {
        const handle: RecognitionHandle = {
          start: () => handle.onresult?.('直接浏览器识别'),
          stop: () => undefined,
          abort: () => undefined,
        };
        return handle;
      },
    });
    const result = await capture.stop();
    expect(result.engine).toBe('browser');
    expect(result.text).toBe('直接浏览器识别');
  });
});

describe('V8 Web：TTS 双引擎', () => {
  it('服务端合成可用时返回 server', async () => {
    const played: Blob[] = [];
    const engine = await speakText('你好世界', {
      synthesize: async () => new Blob(['audio'], { type: 'audio/mpeg' }),
      play: async (blob) => {
        played.push(blob);
      },
    });
    expect(engine).toBe('server');
    expect(played.length).toBe(1);
  });

  it('服务端合成失败时回退浏览器 speechSynthesis', async () => {
    const spoken: string[] = [];
    const engine = await speakText('回退朗读', {
      synthesize: async () => {
        throw new Error('HTTP 400');
      },
      speechSynthesis: {
        speak: (text: string) => spoken.push(text),
        cancel: () => undefined,
      },
    });
    expect(engine).toBe('browser');
    expect(spoken[0]).toBe('回退朗读');
  });

  it('两边都不可用时给出清晰错误提示', async () => {
    await expect(
      speakText('无处可读', {
        synthesize: async () => {
          throw new Error('HTTP 400');
        },
        speechSynthesis: null,
      }),
    ).rejects.toThrow(/语音合成不可用/);
  });

  it('stopSpeaking 调用浏览器 cancel', () => {
    let cancelled = false;
    stopSpeaking({
      speechSynthesis: {
        speak: () => undefined,
        cancel: () => {
          cancelled = true;
        },
      },
    });
    expect(cancelled).toBe(true);
  });
});
