import { useEffect, useState } from 'react';
import { Brain, History, Save } from 'lucide-react';
import type { MemoryScope } from '@nexus/protocol';
import { useAppStore } from '../store/appStore';
import { Badge, Button, EmptyState, Field, Panel, Spinner } from '../components/ui';
import { DraftCard } from '../components/DraftCard';

type Tab = 'user' | 'global' | 'project' | 'drafts';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'user', label: '用户档案' },
  { key: 'global', label: '全局记忆' },
  { key: 'project', label: '项目记忆' },
  { key: 'drafts', label: '草稿箱' },
];

const SCOPE_LABEL: Record<MemoryScope, string> = {
  user: '用户档案',
  global: '全局记忆',
  project: '项目记忆',
};

/** 记忆中心：三层记忆编辑、8KB 容量条、版本历史与回滚、草稿箱。 */
export function MemoryView() {
  const layers = useAppStore((s) => s.memoryLayers);
  const knownProjects = useAppStore((s) => s.knownProjects);
  const memoryWorkspace = useAppStore((s) => s.memoryWorkspace);
  const memoryVersions = useAppStore((s) => s.memoryVersions);
  const drafts = useAppStore((s) => s.drafts);
  const loadMemory = useAppStore((s) => s.loadMemory);
  const loadMemoryVersions = useAppStore((s) => s.loadMemoryVersions);
  const saveMemoryLayer = useAppStore((s) => s.saveMemoryLayer);
  const rollbackMemory = useAppStore((s) => s.rollbackMemory);
  const setMemoryWorkspace = useAppStore((s) => s.setMemoryWorkspace);
  const loadDrafts = useAppStore((s) => s.loadDrafts);
  const memoryTags = useAppStore((s) => s.memoryTags);
  const memoryTag = useAppStore((s) => s.memoryTag);
  const setMemoryTag = useAppStore((s) => s.setMemoryTag);

  const [tab, setTab] = useState<Tab>('user');
  const [editor, setEditor] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void loadMemory(memoryWorkspace || undefined);
    void loadDrafts('all');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (tab === 'drafts') {
      void loadDrafts('all');
      return;
    }
    setEditor(layers?.[tab]?.content ?? '');
    void loadMemoryVersions(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, layers]);

  const doc = tab === 'drafts' ? null : (layers?.[tab] ?? null);
  const byteLength = doc?.byteLength ?? 0;
  const limitBytes = doc?.limitBytes ?? 8192;
  const ratio = Math.min(1, byteLength / limitBytes);

  return (
    <div className="scroll-thin flex-1 overflow-y-auto p-4">
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          {TABS.map((item) => (
            <Button
              key={item.key}
              variant={tab === item.key ? 'primary' : 'default'}
              onClick={() => setTab(item.key)}
            >
              {item.label}
              {item.key === 'drafts' && drafts.filter((d) => d.status === 'pending').length > 0 ? (
                <Badge tone="warn">{drafts.filter((d) => d.status === 'pending').length}</Badge>
              ) : null}
            </Button>
          ))}
        </div>

        {tab !== 'drafts' && memoryTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] muted">标签筛选：</span>
            <Button
              variant={memoryTag === '' ? 'primary' : 'default'}
              className="px-2 py-1 text-[11px]"
              onClick={() => void setMemoryTag('')}
            >
              全部
            </Button>
            {memoryTags.map((tag) => (
              <Button
                key={tag}
                variant={memoryTag === tag ? 'primary' : 'default'}
                className="px-2 py-1 text-[11px]"
                onClick={() => void setMemoryTag(tag)}
              >
                #{tag}
              </Button>
            ))}
          </div>
        ) : null}

        {tab === 'drafts' ? (
          <Panel title="草稿箱" actions={<Badge tone="default">{drafts.length} 条</Badge>}>
            {drafts.length === 0 ? (
              <EmptyState
                icon={<Brain size={20} />}
                title="还没有草稿"
                description="当模型复盘出值得长期保留的知识，或你手动 /remember、/distill 时，草稿会出现在这里，等待你确认后才落盘。"
              />
            ) : (
              <div className="flex flex-col">
                {drafts.map((draft) => (
                  <DraftCard key={draft.id} draft={draft} />
                ))}
              </div>
            )}
          </Panel>
        ) : (
          <Panel
            title={`${SCOPE_LABEL[tab]} · ${doc?.path ?? ''}`}
            actions={
              <div className="flex items-center gap-2">
                <span className="text-[11px] muted">
                  {byteLength} / {limitBytes} 字节
                </span>
                <Button
                  variant="primary"
                  disabled={saving || Boolean(memoryTag)}
                  onClick={async () => {
                    setSaving(true);
                    await saveMemoryLayer(tab, editor);
                    setSaving(false);
                  }}
                >
                  {saving ? <Spinner /> : <Save size={13} />}
                  保存
                </Button>
              </div>
            }
          >
            <div className="flex flex-col gap-3">
              <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--app-panel-2)' }}>
                <div
                  className="h-full rounded-full transition-all"
                  style={{
                    width: `${Math.round(ratio * 100)}%`,
                    background: doc?.exceeded ? 'var(--app-warn)' : 'var(--app-accent)',
                  }}
                />
              </div>
              {doc?.exceeded ? (
                <div className="text-[11px]" style={{ color: 'var(--app-warn)' }}>
                  该层记忆已超过 8KB 上限，注入模型上下文时会被按行截断，请精简。
                </div>
              ) : null}

              {tab === 'project' ? (
                <Field label="项目目录" hint="项目私有记忆按目录哈希隔离，只会注入该项目的 Build 会话">
                  <div className="flex items-center gap-2">
                    <input
                      className="input"
                      placeholder="/Users/you/your-project"
                      value={memoryWorkspace}
                      onChange={(event) => setMemoryWorkspace(event.target.value)}
                    />
                    {knownProjects.length > 0 ? (
                      <select
                        className="select w-auto"
                        value=""
                        onChange={(event) => {
                          if (event.target.value) setMemoryWorkspace(event.target.value);
                        }}
                      >
                        <option value="">已登记项目…</option>
                        {knownProjects.map((project) => (
                          <option key={project.projectHash} value={project.workspaceRoot}>
                            {project.workspaceRoot}
                          </option>
                        ))}
                      </select>
                    ) : null}
                  </div>
                </Field>
              ) : null}

              {memoryTag ? (
                <div className="text-[11px]" style={{ color: 'var(--app-warn)' }}>
                  当前按标签 #{memoryTag} 过滤显示（只读视图）。点击上方「全部」退出筛选后再编辑保存。
                </div>
              ) : null}

              <textarea
                className="input h-72 w-full font-mono text-[12px]"
                value={editor}
                readOnly={Boolean(memoryTag)}
                onChange={(event) => setEditor(event.target.value)}
                placeholder="这一层记忆还没有内容。写下用户偏好、跨项目通用事实或项目约定吧。"
              />
            </div>
          </Panel>
        )}

        {tab !== 'drafts' ? (
          <Panel
            title={
              <span className="flex items-center gap-1.5">
                <History size={14} />
                历史版本快照
              </span>
            }
            actions={<Badge tone="default">{memoryVersions.length} 份</Badge>}
          >
            {memoryVersions.length === 0 ? (
              <p className="text-xs muted">该层还没有历史版本。保存一次修改后会自动生成快照。</p>
            ) : (
              <div className="flex flex-col gap-2">
                {memoryVersions.map((version) => (
                  <div
                    key={version.versionId}
                    className="flex items-start gap-3 rounded-lg border px-3 py-2"
                    style={{ borderColor: 'var(--app-border)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-[11px]">{version.versionId}</div>
                      <div className="text-[11px] muted">{version.createdAt}</div>
                      <pre className="scroll-thin mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-[11px] muted">
                        {version.preview}
                      </pre>
                    </div>
                    <Button onClick={() => void rollbackMemory(tab, version.versionId)}>
                      回滚到此版本
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        ) : null}
      </div>
    </div>
  );
}
