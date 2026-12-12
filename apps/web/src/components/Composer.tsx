import { useEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentRef } from '@nexus/protocol';
import { CornerDownLeft, Loader2, Paperclip, Square, Sparkles, Terminal, X } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { cn } from '../lib/utils';
import { api } from '../api';
import { DocumentChip } from './DocumentChip';
import { VoiceInputButton } from './VoiceInputButton';

/** 单条消息最多携带的附件数量（图片 + 文档，与服务端一致）。 */
const MAX_ATTACHMENTS = 4;
/** 单张图片上限 10 MB（与服务端一致）。 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 单个文档上限 20 MB（与服务端一致）。 */
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

/** 文档扩展名 → MIME（浏览器给不出可靠类型时的兜底）。 */
const DOCUMENT_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
};

/** 按文件名推断文档 MIME。 */
export function guessDocumentMime(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return 'text/plain';
  return DOCUMENT_MIME_BY_EXT[lower.slice(dot)] ?? 'text/plain';
}

/** 待发送的附件（图片 / 文档，图片带本地预览）。 */
interface PendingAttachment {
  /** 本地预览用的 object URL（仅图片）。 */
  previewUrl: string;
  name: string;
  mime: AttachmentRef['mime'];
  kind: 'image' | 'document';
  /** 上传成功后得到的附件 id。 */
  attachmentId?: string;
  uploading: boolean;
  error?: string;
}

const SLASH_COMMANDS: Array<{ name: string; description: string }> = [
  { name: '/new', description: '新建会话（可继续使用当前绑定目录）' },
  { name: '/model', description: '查看或切换当前模型（/model <providerId>/<modelId>）' },
  { name: '/permissions', description: '查看或切换权限预设（read-only|workspace-write|danger-full-access）' },
  { name: '/stop', description: '中止当前活跃轮次' },
  { name: '/compact', description: '把历史对话压缩为结构化摘要' },
  { name: '/plan', description: '进入/退出规划模式' },
  { name: '/skills', description: '列出可用技能' },
  { name: '/goal', description: '目标驱动：/goal <目标|pause|resume|clear>' },
];

interface MenuItem {
  key: string;
  label: string;
  description: string;
  kind: 'command' | 'skill';
}

export function Composer() {
  const view = useAppStore((s) => s.view);
  const skills = useAppStore((s) => s.skills);
  const submit = useAppStore((s) => s.submit);
  const stop = useAppStore((s) => s.stop);

  const [value, setValue] = useState('');
  const [menuIndex, setMenuIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  /** V8：输入方式（voice = 本条内容由语音转写写入）。 */
  const [inputMode, setInputMode] = useState<'text' | 'voice'>('text');

  const running = view?.status === 'running';

  const slashQuery = useMemo(() => {
    if (!value.startsWith('/')) return null;
    const rest = value.slice(1);
    if (rest.includes(' ') || rest.includes('\n')) return null;
    return rest.toLowerCase();
  }, [value]);

  const items = useMemo<MenuItem[]>(() => {
    if (slashQuery === null) return [];
    const commands = SLASH_COMMANDS.filter(
      (item) => item.name.slice(1).toLowerCase().startsWith(slashQuery),
    ).map<MenuItem>((item) => ({
      key: item.name,
      label: item.name,
      description: item.description,
      kind: 'command',
    }));

    const skillItems = skills
      .filter((skill) => skill.name.toLowerCase().startsWith(slashQuery))
      .map<MenuItem>((skill) => ({
        key: `/skill ${skill.name}`,
        label: `/skill ${skill.name}`,
        description: skill.description || '技能',
        kind: 'skill',
      }));

    return [...commands, ...skillItems];
  }, [slashQuery, skills]);

  useEffect(() => {
    setMenuOpen(items.length > 0);
    setMenuIndex(0);
  }, [items.length, slashQuery]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  const send = () => {
    const content = value.trim();
    const uploading = pending.some((p) => p.uploading);
    if ((!content && pending.length === 0) || running || uploading) return;
    const attachmentIds = pending
      .map((p) => p.attachmentId)
      .filter((id): id is string => Boolean(id));
    setValue('');
    setPending([]);
    setInputMode('text');
    void submit(content, attachmentIds, inputMode);
  };

  /** 上传一张图片：先本地预览，再上传换取附件 id。 */
  const uploadImage = async (file: File): Promise<void> => {
    if (!file.type.startsWith('image/')) return;
    if (file.size > MAX_IMAGE_BYTES) {
      setPending((prev) => [
        ...prev,
        {
          previewUrl: '',
          name: file.name,
          mime: file.type as AttachmentRef['mime'],
          kind: 'image',
          uploading: false,
          error: `图片超过 10 MB 上限（${(file.size / 1024 / 1024).toFixed(1)} MB）`,
        },
      ]);
      return;
    }
    if (pending.length >= MAX_ATTACHMENTS) {
      setPending((prev) => [
        ...prev,
        {
          previewUrl: '',
          name: file.name,
          mime: file.type as AttachmentRef['mime'],
          kind: 'image',
          uploading: false,
          error: `单条消息最多携带 ${MAX_ATTACHMENTS} 个附件`,
        },
      ]);
      return;
    }

    const previewUrl = URL.createObjectURL(file);
    const entry: PendingAttachment = {
      previewUrl,
      name: file.name,
      mime: file.type as AttachmentRef['mime'],
      kind: 'image',
      uploading: true,
    };
    setPending((prev) => [...prev, entry]);

    try {
      const base64 = await fileToBase64(file);
      const ref = await api.uploadAttachment({ name: file.name, mime: file.type, base64 });
      setPending((prev) =>
        prev.map((p) =>
          p === entry ? { ...p, uploading: false, attachmentId: ref.id } : p,
        ),
      );
    } catch (err) {
      setPending((prev) =>
        prev.map((p) =>
          p === entry ? { ...p, uploading: false, error: (err as Error).message } : p,
        ),
      );
    }
  };

  /**
   * V6：上传一个文档附件（PDF / DOCX / XLSX / CSV / MD / TXT / JSON）。
   * 本地先校验大小，最终格式由服务端魔数校验决定。
   */
  const uploadDocument = async (file: File): Promise<void> => {
    const mime = (file.type || guessDocumentMime(file.name)) as AttachmentRef['mime'];
    if (file.size > MAX_DOCUMENT_BYTES) {
      setPending((prev) => [
        ...prev,
        {
          previewUrl: '',
          name: file.name,
          mime,
          kind: 'document',
          uploading: false,
          error: `文档超过 20 MB 上限（${(file.size / 1024 / 1024).toFixed(1)} MB）`,
        },
      ]);
      return;
    }
    if (pending.length >= MAX_ATTACHMENTS) {
      setPending((prev) => [
        ...prev,
        {
          previewUrl: '',
          name: file.name,
          mime,
          kind: 'document',
          uploading: false,
          error: `单条消息最多携带 ${MAX_ATTACHMENTS} 个附件`,
        },
      ]);
      return;
    }
    const entry: PendingAttachment = {
      previewUrl: '',
      name: file.name,
      mime,
      kind: 'document',
      uploading: true,
    };
    setPending((prev) => [...prev, entry]);
    try {
      const base64 = await fileToBase64(file);
      const ref = await api.uploadAttachment({ name: file.name, mime, base64 });
      setPending((prev) =>
        prev.map((p) =>
          p === entry ? { ...p, uploading: false, attachmentId: ref.id } : p,
        ),
      );
    } catch (err) {
      setPending((prev) =>
        prev.map((p) =>
          p === entry ? { ...p, uploading: false, error: (err as Error).message } : p,
        ),
      );
    }
  };

  /** 按类型分流上传（图片走图片链路，其余走文档链路）。 */
  const uploadFile = async (file: File): Promise<void> => {
    if (file.type.startsWith('image/')) {
      await uploadImage(file);
      return;
    }
    await uploadDocument(file);
  };

  /** 从剪贴板事件里挑出图片文件。 */
  const pickImagesFromClipboard = (items: DataTransferItemList | null): void => {
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue;
      if (!item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (file) void uploadImage(file);
    }
  };

  const removePending = (index: number): void => {
    setPending((prev) => {
      const target = prev[index];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  };

  const applyItem = (item: MenuItem) => {
    setValue(`${item.key} `);
    setMenuOpen(false);
    textareaRef.current?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && items.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMenuIndex((prev) => (prev + 1) % items.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMenuIndex((prev) => (prev - 1 + items.length) % items.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && items[menuIndex])) {
        event.preventDefault();
        const picked = items[menuIndex];
        if (picked) applyItem(picked);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  const disabled = !view;
  const uploading = pending.some((p) => p.uploading);

  return (
    <div
      className={cn('relative border-t px-4 py-3', dragOver && 'bg-[var(--app-accent-soft)]')}
      style={{ borderColor: 'var(--app-border)' }}
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        for (const file of Array.from(event.dataTransfer.files)) {
          void uploadFile(file);
        }
      }}
    >
      {pending.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-2">
          {pending.map((item, index) =>
            item.kind === 'document' ? (
              <div key={`${item.name}-${index}`} className="relative">
                <DocumentChip
                  attachment={{
                    id: item.attachmentId ?? `pending-${index}`,
                    name: item.name,
                    mime: item.mime,
                    kind: 'document',
                    size: 0,
                    sha256: '',
                    createdAt: '',
                    relPath: '',
                  }}
                />
                {item.uploading ? (
                  <span className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/40">
                    <Loader2 size={14} className="animate-spin text-white" />
                  </span>
                ) : null}
                <button
                  type="button"
                  className="absolute right-0.5 top-0.5 rounded-full bg-black/60 p-0.5 text-white"
                  onClick={() => removePending(index)}
                  aria-label={`移除 ${item.name}`}
                >
                  <X size={11} />
                </button>
              </div>
            ) : (
              <div
                key={`${item.name}-${index}`}
                className="relative h-16 w-16 overflow-hidden rounded-lg border"
                style={{ borderColor: 'var(--app-border)' }}
                title={item.error ?? item.name}
              >
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.name} className="h-full w-full object-cover" />
                ) : (
                  <div
                    className="flex h-full w-full items-center justify-center text-[10px] muted"
                    style={{ background: 'var(--app-panel-2)' }}
                  >
                    {item.error ? '失败' : ''}
                  </div>
                )}
                {item.uploading ? (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <Loader2 size={14} className="animate-spin text-white" />
                  </span>
                ) : null}
                <button
                  type="button"
                  className="absolute right-0.5 top-0.5 rounded-full bg-black/60 p-0.5 text-white"
                  onClick={() => removePending(index)}
                  aria-label={`移除 ${item.name}`}
                >
                  <X size={11} />
                </button>
              </div>
            ),
          )}
        </div>
      ) : null}

      {inputMode === 'voice' && value.trim() ? (
        <p className="mb-2 text-[11px]" style={{ color: 'var(--app-accent)' }}>
          语音输入：内容来自语音转写，可继续编辑或直接发送。
        </p>
      ) : null}

      {pending.some((p) => p.error) ? (
        <p className="mb-2 text-[11px]" style={{ color: 'var(--app-danger)' }}>
          {pending.find((p) => p.error)?.error}
        </p>
      ) : null}
      {menuOpen && items.length > 0 ? (
        <div
          className="panel scroll-thin absolute bottom-full left-4 right-4 z-10 mb-2 max-h-64 overflow-y-auto p-1 shadow-xl"
          style={{ maxWidth: 'calc(100% - 2rem)' }}
        >
          {items.map((item, index) => (
            <button
              key={item.key}
              type="button"
              className={cn(
                'flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[12px]',
                index === menuIndex ? 'bg-[var(--app-accent-soft)]' : 'hover:bg-[var(--app-panel-2)]',
              )}
              onMouseEnter={() => setMenuIndex(index)}
              onClick={() => applyItem(item)}
            >
              {item.kind === 'command' ? (
                <Terminal size={12} className="mt-0.5 shrink-0 muted" />
              ) : (
                <Sparkles size={12} className="mt-0.5 shrink-0 muted" />
              )}
              <span className="min-w-0">
                <span className="font-mono font-medium">{item.label}</span>
                <span className="block truncate muted">{item.description}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex items-end gap-2">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.docx,.xlsx,.csv,.md,.markdown,.txt,.json,application/pdf,application/json,text/csv,text/markdown,text/plain"
          multiple
          className="hidden"
          onChange={(event) => {
            for (const file of Array.from(event.target.files ?? [])) {
              void uploadFile(file);
            }
            event.target.value = '';
          }}
        />
        <button
          type="button"
          className="btn shrink-0"
          disabled={disabled || pending.length >= MAX_ATTACHMENTS}
          title="添加图片或文档（也可直接拖拽）"
          onClick={() => fileInputRef.current?.click()}
        >
          <Paperclip size={13} />
        </button>
        <textarea
          ref={textareaRef}
          className="textarea min-h-[44px] flex-1 resize-none"
          rows={1}
          placeholder={
            disabled
              ? '请先在左侧选择或新建一个会话…'
              : running
                ? '正在运行中，可输入补充说明后发送…'
                : '输入消息，输入 / 可唤起命令与技能补全（Enter 发送，Shift+Enter 换行）'
          }
          value={value}
          disabled={disabled}
          onChange={(event) => {
            setValue(event.target.value);
            // 手动编辑即视为文本输入（语音标记只在纯语音来源时保留）
            if (inputMode === 'voice') setInputMode('text');
          }}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            // Ctrl/Cmd+V 粘贴截图
            const items = event.clipboardData?.items ?? null;
            const hasImage = items
              ? Array.from(items).some((i) => i.kind === 'file' && i.type.startsWith('image/'))
              : false;
            if (!hasImage) return;
            event.preventDefault();
            pickImagesFromClipboard(items);
          }}
        />

        <VoiceInputButton
          disabled={disabled}
          onText={(text) => {
            setValue((prev) => (prev.trim() ? `${prev} ${text}` : text));
            setInputMode('voice');
            textareaRef.current?.focus();
          }}
          onError={(message) => {
            setPending((prev) => [
              ...prev,
              {
                previewUrl: '',
                name: '语音输入',
                mime: 'text/plain' as AttachmentRef['mime'],
                kind: 'document',
                uploading: false,
                error: message,
              },
            ]);
          }}
        />

        {running ? (
          <button
            type="button"
            className="btn btn-danger shrink-0"
            style={{ background: 'var(--app-danger)', color: '#fff' }}
            onClick={() => void stop()}
          >
            <Square size={13} />
            停止
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary shrink-0"
            disabled={disabled || uploading || (!value.trim() && pending.length === 0)}
            onClick={send}
          >
            <CornerDownLeft size={13} />
            发送
          </button>
        )}
      </div>
    </div>
  );
}

/** 读取文件为 base64（去掉 data URL 前缀）。 */
async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
