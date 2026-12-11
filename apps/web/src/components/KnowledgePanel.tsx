import { useEffect, useState } from 'react';
import { BookOpen, Loader2, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { KnowledgeCollection, KnowledgeSearchHit } from '@nexus/protocol';
import { api } from '../api';

/**
 * V7：离线知识库面板。
 *
 * 展示集合列表（路径 / 文件数 / 切片数 / 最近同步 / 告警），
 * 支持新建集合、一键增量同步、删除集合，以及即时 BM25 检索与命中片段预览。
 */

/** 纯展示层（便于服务端渲染测试）。 */
export function KnowledgePanelContent({
  collections,
  hits,
  query,
  busy,
  onCreate,
  onSync,
  onRemove,
  onSearch,
}: {
  collections: KnowledgeCollection[];
  hits: KnowledgeSearchHit[];
  query: string;
  busy: boolean;
  onCreate?: () => void;
  onSync?: (id: string) => void;
  onRemove?: (id: string) => void;
  onSearch?: (query: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <BookOpen size={14} />
        <span className="text-sm font-semibold">离线知识库</span>
        <div className="flex-1" />
        <button type="button" className="btn" onClick={() => onCreate?.()} title="新建知识库集合">
          <Plus size={13} />
          新建
        </button>
      </div>

      {collections.length === 0 ? (
        <p className="text-[12px] muted">还没有任何知识库集合。新建后即可用 kb_search 检索。</p>
      ) : (
        <div className="flex flex-col gap-2">
          {collections.map((collection) => (
            <div
              key={collection.id}
              className="rounded-lg border px-3 py-2"
              style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
            >
              <div className="flex items-center gap-2 text-[12px]">
                <span className="chip">{collection.id}</span>
                <span className="font-medium">{collection.name}</span>
                <div className="flex-1" />
                <button
                  type="button"
                  className="btn btn-ghost px-1.5"
                  title="增量同步"
                  onClick={() => onSync?.(collection.id)}
                >
                  <RefreshCw size={12} />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost px-1.5"
                  title="删除集合"
                  onClick={() => onRemove?.(collection.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="mt-1 text-[11px] muted">
                {collection.rootPath} · 文件 {collection.fileCount} · 切片 {collection.chunkCount} ·
                最近同步 {collection.lastSyncedAt ?? '从未'}
              </div>
              {collection.warnings.length > 0 ? (
                <div className="mt-1 text-[11px]" style={{ color: 'var(--app-warn)' }}>
                  {collection.warnings.join('；')}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        <input
          className="input flex-1"
          placeholder="输入关键词检索知识库…"
          value={query}
          onChange={(event) => onSearch?.(event.target.value)}
        />
        <Search size={14} />
      </div>

      {hits.length > 0 ? (
        <div className="flex flex-col gap-2">
          {hits.map((hit, index) => (
            <div
              key={`${hit.relPath}-${hit.startLine}-${index}`}
              className="rounded-lg border px-3 py-2 text-[11px]"
              style={{ borderColor: 'var(--app-border)' }}
            >
              <div className="flex items-center gap-2">
                <span className="chip">{hit.collectionName}</span>
                <span className="font-mono">{hit.relPath}</span>
                <span className="muted">
                  第 {hit.startLine}-{hit.endLine} 行 · 得分 {hit.score}
                </span>
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words muted">{hit.snippet}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 数据容器：加载集合、检索、同步与删除。 */
export function KnowledgePanel() {
  const [collections, setCollections] = useState<KnowledgeCollection[]>([]);
  const [hits, setHits] = useState<KnowledgeSearchHit[]>([]);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);

  const reload = async (): Promise<void> => {
    try {
      const { collections: list } = await api.listKnowledge();
      setCollections(list);
    } catch {
      /* 列表加载失败时保持空列表 */
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  const create = async (): Promise<void> => {
    const name = window.prompt('知识库集合名称');
    if (!name) return;
    const rootPath = window.prompt('本地目录或文件路径');
    if (!rootPath) return;
    setBusy(true);
    try {
      await api.createKnowledge({ name, rootPath });
      await reload();
    } catch {
      /* 错误提示由调用方统一处理 */
    } finally {
      setBusy(false);
    }
  };

  const sync = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      await api.syncKnowledge(id);
      await reload();
    } catch {
      /* 忽略 */
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      await api.deleteKnowledge(id);
      await reload();
    } catch {
      /* 忽略 */
    } finally {
      setBusy(false);
    }
  };

  const search = async (value: string): Promise<void> => {
    setQuery(value);
    if (!value.trim()) {
      setHits([]);
      return;
    }
    try {
      const result = await api.searchKnowledge({ query: value });
      setHits(result.hits);
    } catch {
      setHits([]);
    }
  };

  return (
    <KnowledgePanelContent
      collections={collections}
      hits={hits}
      query={query}
      busy={busy}
      onCreate={() => void create()}
      onSync={(id) => void sync(id)}
      onRemove={(id) => void remove(id)}
      onSearch={(value) => void search(value)}
    />
  );
}

/** 顶部加载指示（面板在同步中时的视觉反馈）。 */
export function KnowledgeBusy({ busy }: { busy: boolean }) {
  if (!busy) return null;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] muted">
      <Loader2 size={12} className="animate-spin" />
      处理中…
    </span>
  );
}
