import { useCallback, useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { AttachmentRef } from '@nexus/protocol';
import { api, type AttachmentTextView } from '../api';
import { documentLabel } from './DocumentChip';

/**
 * V6：文档附件提取文本预览弹窗。
 *
 * 数据来自 `GET /api/attachments/:id/text`（纯文本，不渲染原始 HTML，零 XSS 风险）。
 */

/** 纯展示层（便于服务端渲染测试）。 */
export function AttachmentPreviewModalContent({
  attachment,
  view,
  loading,
  error,
  onClose,
  onLoadMore,
}: {
  attachment: AttachmentRef;
  view: AttachmentTextView | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onLoadMore?: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
      role="dialog"
      aria-label={`${attachment.name} 内容预览`}
      onClick={onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border"
        style={{ background: 'var(--app-panel)', borderColor: 'var(--app-border)' }}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className="flex items-center gap-2 border-b px-4 py-2.5"
          style={{ borderColor: 'var(--app-border)' }}
        >
          <span className="chip">{documentLabel(attachment.mime)}</span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{attachment.name}</span>
          <span className="text-[11px] muted">
            {view ? `${view.totalChars} 字符` : ''}
            {view?.pageCount ? ` · ${view.pageCount} 页` : ''}
            {view?.sheetCount ? ` · ${view.sheetCount} 个 Sheet` : ''}
          </span>
          <button
            type="button"
            className="rounded-lg p-1 hover:bg-[var(--app-panel-2)]"
            onClick={onClose}
            aria-label="关闭预览"
          >
            <X size={16} />
          </button>
        </div>

        {view?.extractionWarning ? (
          <p className="px-4 pt-3 text-[11px]" style={{ color: 'var(--app-warn)' }}>
            {view.extractionWarning}
          </p>
        ) : null}

        <div className="scroll-thin flex-1 overflow-y-auto px-4 py-3">
          {loading ? (
            <div className="flex items-center gap-2 text-[12px] muted">
              <Loader2 size={14} className="animate-spin" />
              正在加载提取文本…
            </div>
          ) : error ? (
            <p className="text-[12px]" style={{ color: 'var(--app-danger)' }}>
              {error}
            </p>
          ) : view ? (
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
              {view.content || '（没有可提取的文本）'}
            </pre>
          ) : null}
        </div>

        {view?.hasMore && onLoadMore ? (
          <div className="border-t px-4 py-2.5" style={{ borderColor: 'var(--app-border)' }}>
            <button type="button" className="btn" onClick={onLoadMore} disabled={loading}>
              {loading ? '加载中…' : '加载更多'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 数据容器：按需拉取提取文本（分页 / 继续加载）。 */
export function AttachmentPreviewModal({
  attachment,
  onClose,
}: {
  attachment: AttachmentRef;
  onClose: () => void;
}) {
  const [view, setView] = useState<AttachmentTextView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (offset?: number) => {
      setLoading(true);
      setError(null);
      try {
        const data = await api.fetchAttachmentText(attachment.id, offset);
        setView((prev) =>
          prev && offset !== undefined
            ? { ...data, content: `${prev.content}\n${data.content}` }
            : data,
        );
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [attachment.id],
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <AttachmentPreviewModalContent
      attachment={attachment}
      view={view}
      loading={loading}
      error={error}
      onClose={onClose}
      onLoadMore={() => void load(view?.nextOffset ?? undefined)}
    />
  );
}
