import { FileText, FileSpreadsheet, FileJson, FileType, Table } from 'lucide-react';
import type { AttachmentRef } from '@nexus/protocol';

/**
 * V6：文档附件芯片。
 *
 * 展示格式徽标、文件名、大小，以及页数 / Sheet 数 / 字符数 / 提取告警。
 */

const DOCUMENT_MIME_LABELS: Record<string, string> = {
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'text/csv': 'CSV',
  'text/markdown': 'MD',
  'text/plain': 'TXT',
  'application/json': 'JSON',
};

const DOCUMENT_ICONS: Record<string, typeof FileText> = {
  'application/pdf': FileText,
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': FileType,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': FileSpreadsheet,
  'text/csv': Table,
  'text/markdown': FileText,
  'text/plain': FileText,
  'application/json': FileJson,
};

/** 文档 MIME 的短标签（未知类型回退为 TXT）。 */
export function documentLabel(mime: string): string {
  return DOCUMENT_MIME_LABELS[mime] ?? 'DOC';
}

/** 字节数 → 人类可读大小。 */
export function formatBytes(size: number): string {
  if (size <= 0) return '0 B';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function DocumentChip({
  attachment,
  onPreview,
}: {
  attachment: AttachmentRef;
  onPreview?: (attachment: AttachmentRef) => void;
}) {
  const mime = attachment.mime;
  const Icon = DOCUMENT_ICONS[mime] ?? FileText;
  const label = documentLabel(mime);
  const details: string[] = [formatBytes(attachment.size)];
  if (attachment.pageCount) details.push(`${attachment.pageCount} 页`);
  if (attachment.sheetCount) details.push(`${attachment.sheetCount} 个 Sheet`);
  if (attachment.textChars) details.push(`${attachment.textChars} 字符`);

  return (
    <button
      type="button"
      className="flex max-w-[220px] items-center gap-2 rounded-lg border px-2 py-1.5 text-left"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
      title={attachment.extractionWarning ?? attachment.name}
      onClick={() => onPreview?.(attachment)}
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[9px] font-semibold"
        style={{ background: 'var(--app-accent-soft)', color: 'var(--app-accent)' }}
      >
        <Icon size={13} />
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-1 text-[11px]">
          <span className="chip">{label}</span>
          <span className="truncate font-medium">{attachment.name}</span>
        </span>
        <span className="block truncate text-[10px] muted">{details.join(' · ')}</span>
        {attachment.extractionWarning ? (
          <span className="block truncate text-[10px]" style={{ color: 'var(--app-warn)' }}>
            {attachment.extractionWarning}
          </span>
        ) : null}
      </span>
    </button>
  );
}
