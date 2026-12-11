import { useEffect, useState } from 'react';
import { ImageOff, X } from 'lucide-react';
import { api } from '../api';

/**
 * 受鉴权的图片缩略图。
 *
 * 通过带 `Authorization: Bearer` 的 fetch 拉取二进制，
 * 再用 `URL.createObjectURL(blob)` 渲染 —— 绝不把 token 拼进 URL Query。
 */
export function AttachmentImage({
  id,
  name,
  onPreview,
}: {
  id: string;
  name: string;
  onPreview?: (url: string, name: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const blob = await api.fetchAttachmentBlob(id);
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);

  if (failed) {
    return (
      <div
        className="flex h-20 w-20 items-center justify-center rounded-lg border text-[10px] muted"
        style={{ borderColor: 'var(--app-border)' }}
        title={name}
      >
        <ImageOff size={14} />
      </div>
    );
  }

  return (
    <button
      type="button"
      className="relative h-20 w-20 shrink-0 overflow-hidden rounded-lg border"
      style={{ borderColor: 'var(--app-border)' }}
      title={name}
      onClick={() => {
        if (url && onPreview) onPreview(url, name);
      }}
    >
      {url ? (
        <img src={url} alt={name} className="h-full w-full object-cover" />
      ) : (
        <div className="h-full w-full animate-pulse" style={{ background: 'var(--app-panel-2)' }} />
      )}
    </button>
  );
}

/** 全屏大图预览层。 */
export function ImagePreview({
  url,
  name,
  onClose,
}: {
  url: string;
  name: string;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
      onClick={onClose}
      role="dialog"
      aria-label={name}
    >
      <button
        type="button"
        className="absolute right-4 top-4 rounded-lg p-1 text-white/80 hover:text-white"
        onClick={onClose}
        aria-label="关闭预览"
      >
        <X size={20} />
      </button>
      <img
        src={url}
        alt={name}
        className="max-h-full max-w-full rounded-lg object-contain"
        onClick={(event) => event.stopPropagation()}
      />
    </div>
  );
}
