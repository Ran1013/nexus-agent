import { useEffect, useRef, useState } from 'react';
import { Loader2, Mic, Square } from 'lucide-react';
import { startVoiceCapture, type VoiceCapture, type VoiceEnvironment } from '../lib/voice';

/**
 * V8：语音输入按钮（双引擎）。
 *
 * 点击开始录音，再次点击停止并转写；转写结果写回输入框并标记 `inputMode = 'voice'`。
 * 服务端未配置 STT 时自动回退浏览器语音识别，两者都不可用时给出中文错误提示。
 */
export function VoiceInputButton({
  onText,
  disabled,
  onError,
  env,
}: {
  /** 转写成功回调（文本）。 */
  onText: (text: string) => void;
  disabled?: boolean;
  /** 失败提示回调。 */
  onError?: (message: string) => void;
  /** 语音环境依赖（测试注入用）。 */
  env?: VoiceEnvironment;
}) {
  const [state, setState] = useState<'idle' | 'recording' | 'working'>('idle');
  const captureRef = useRef<VoiceCapture | null>(null);

  useEffect(() => {
    return () => {
      captureRef.current?.cancel();
      captureRef.current = null;
    };
  }, []);

  const start = async (): Promise<void> => {
    setState('working');
    try {
      const capture = await startVoiceCapture(env);
      captureRef.current = capture;
      setState('recording');
    } catch (err) {
      setState('idle');
      onError?.((err as Error).message || '无法启动录音');
    }
  };

  const stop = async (): Promise<void> => {
    const capture = captureRef.current;
    captureRef.current = null;
    if (!capture) return;
    setState('working');
    try {
      const result = await capture.stop();
      setState('idle');
      if (!result.text) {
        onError?.('没有识别到有效语音');
        return;
      }
      onText(result.text);
    } catch (err) {
      setState('idle');
      onError?.((err as Error).message || '语音识别失败');
    }
  };

  const recording = state === 'recording';

  return (
    <button
      type="button"
      className="btn shrink-0"
      disabled={disabled || state === 'working'}
      title={recording ? '停止录音并转写' : '语音输入（转写后写入输入框）'}
      aria-label={recording ? '停止录音' : '语音输入'}
      data-state={state}
      onClick={() => {
        if (recording) void stop();
        else void start();
      }}
    >
      {state === 'working' ? (
        <Loader2 size={13} className="animate-spin" />
      ) : recording ? (
        <Square size={13} />
      ) : (
        <Mic size={13} />
      )}
      {recording ? '停止' : '语音'}
    </button>
  );
}
