import { useState } from 'react';
import { Download, FileText, Loader2, RefreshCw, Upload } from 'lucide-react';
import type { FeishuDocContent, FeishuDocMeta } from '@nexus/protocol';
import { api } from '../api';

/**
 * V8：飞书云文档面板（能力中心「飞书文档」页）。
 *
 * 展示云空间文件列表、正文预览，并把云文档导入为本地附件、
 * 把本地附件导出为飞书云文档。所有操作都走服务端接口，前端不持有任何凭据。
 */

/** 纯展示层（便于服务端渲染测试）。 */
export function FeishuDocsPanelContent({
  files,
  content,
  busy,
  error,
  importedAttachmentId,
  onRefresh,
  onRead,
  onImport,
  onExport,
}: {
  files: FeishuDocMeta[];
  content: FeishuDocContent | null;
  busy: boolean;
  error: string | null;
  importedAttachmentId: string | null;
  onRefresh?: () => void;
  onRead?: (token: string) => void;
  onImport?: (token: string) => void;
  onExport?: (attachmentId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <FileText size={14} />
        <span className="text-sm font-semibold">飞书云文档</span>
        <div className="flex-1" />
        <button type="button" className="btn" onClick={() => onRefresh?.()} title="刷新云空间文件列表">
          <RefreshCw size={13} />
          刷新
        </button>
      </div>

      {error ? (
        <p className="text-[12px]" style={{ color: 'var(--app-danger)' }}>
          {error}
        </p>
      ) : null}

      {files.length === 0 ? (
        <p className="text-[12px] muted">
          没有可访问的云文档。请先在「飞书通道」里配置 App 凭据并开启云空间访问权限。
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {files.map((file) => (
            <div
              key={file.token}
              className="rounded-lg border px-3 py-2"
              style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
            >
              <div className="flex items-center gap-2 text-[12px]">
                <span className="chip">{file.type}</span>
                <span className="font-medium">{file.name}</span>
                <div className="flex-1" />
                <button
                  type="button"
                  className="btn btn-ghost px-1.5"
                  title="预览正文"
                  onClick={() => onRead?.(file.token)}
                >
                  预览
                </button>
                <button
                  type="button"
                  className="btn btn-ghost px-1.5"
                  title="导入为本地附件"
                  onClick={() => onImport?.(file.token)}
                >
                  <Download size={12} />
                </button>
              </div>
              <div className="mt-1 text-[11px] muted">
                token {file.token} · 大小 {file.size ?? 0} 字节 · 更新于 {file.updatedAt ?? '未知'}
              </div>
            </div>
          ))}
        </div>
      )}

      {content ? (
        <div
          className="rounded-lg border px-3 py-2"
          style={{ borderColor: 'var(--app-border)' }}
        >
          <div className="text-[12px] font-medium">{content.title}</div>
          <div className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap text-[11px] muted">
            {content.text}
          </div>
        </div>
      ) : null}

      <ExportAttachmentBar busy={busy} onExport={onExport} />

      {importedAttachmentId ? (
        <p className="text-[11px] muted">已导入为本地附件：{importedAttachmentId}</p>
      ) : null}

      {busy ? (
        <span className="inline-flex items-center gap-1 text-[11px] muted">
          <Loader2 size={12} className="animate-spin" />
          处理中…
        </span>
      ) : null}
    </div>
  );
}

/** 数据容器：加载列表、预览、导入与导出。 */
export function FeishuDocsPanel() {
  const [files, setFiles] = useState<FeishuDocMeta[]>([]);
  const [content, setContent] = useState<FeishuDocContent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importedAttachmentId, setImportedAttachmentId] = useState<string | null>(null);

  const reload = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const listed = await api.listFeishuDocs();
      setFiles(listed.files ?? []);
    } catch (err) {
      setFiles([]);
      setError(`读取飞书云文档列表失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const read = async (token: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setContent(await api.readFeishuDoc(token));
    } catch (err) {
      setContent(null);
      setError(`读取云文档失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const importDoc = async (token: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const ref = await api.importFeishuDoc(token);
      setImportedAttachmentId(ref.id);
    } catch (err) {
      setError(`导入云文档失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const exportDoc = async (attachmentId: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await api.exportFeishuDoc(attachmentId);
      setImportedAttachmentId(attachmentId);
    } catch (err) {
      setError(`导出为云文档失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FeishuDocsPanelContent
      files={files}
      content={content}
      busy={busy}
      error={error}
      importedAttachmentId={importedAttachmentId}
      onRefresh={() => void reload()}
      onRead={(token) => void read(token)}
      onImport={(token) => void importDoc(token)}
      onExport={(attachmentId) => void exportDoc(attachmentId)}
    />
  );
}

/** 附件导出输入条（点击按钮触发，避免逐字输入误发请求）。 */
function ExportAttachmentBar({
  busy,
  onExport,
}: {
  busy: boolean;
  onExport?: (attachmentId: string) => void;
}) {
  const [attachmentId, setAttachmentId] = useState('');
  const submit = () => {
    const trimmed = attachmentId.trim();
    if (!trimmed || busy) return;
    onExport?.(trimmed);
  };
  return (
    <div className="flex items-center gap-2">
      <input
        className="input flex-1"
        placeholder="输入本地附件 ID（att_YYYYMM_xxxxxxxxxxxx）并导出为飞书云文档…"
        value={attachmentId}
        onChange={(event) => setAttachmentId(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submit();
          }
        }}
      />
      <button
        type="button"
        className="btn shrink-0"
        disabled={busy || !attachmentId.trim()}
        onClick={submit}
        title="导出为飞书云文档"
      >
        <Upload size={13} />
        导出
      </button>
    </div>
  );
}
