import { useEffect, useMemo, useState } from 'react';
import {
  Boxes,
  Download,
  FileUp,
  Package,
  Plug,
  RefreshCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import type { PluginSummary, SkillDetail, SkillSummary, SkillTemplate } from '@nexus/protocol';
import { api } from '../api';
import { Badge, Button, EmptyState, Panel, Spinner, Toggle } from './ui';

/**
 * V11：技能插件可视化工作台。
 *
 * 面板内容与容器分离：内容组件（纯 props）可被 SSR 测试直接渲染。
 */

/* ------------------------------------------------------------------ */
/* 内容组件                                                            */
/* ------------------------------------------------------------------ */

export interface SkillsWorkbenchContentProps {
  skills: SkillSummary[];
  templates: SkillTemplate[];
  plugins: PluginSummary[];
  /** 当前选中的技能名（空串 = 未选中）。 */
  selectedName: string;
  /** 编辑器中的 SKILL.md 草稿。 */
  draft: string;
  /** 搜索关键字。 */
  query: string;
  /** 是否处于忙碌态。 */
  busy: boolean;
  /** 顶部提示信息。 */
  message: string | null;
  /** 校验错误信息。 */
  error: string | null;
  onChangeQuery: (value: string) => void;
  onSelect: (name: string) => void;
  onChangeDraft: (value: string) => void;
  onToggle: (name: string, enabled: boolean) => void;
  onSave: () => void;
  onDelete: (name: string) => void;
  onExport: (name: string) => void;
  onInstallTemplate: (name: string) => void;
  onImport: (markdown: string) => void;
  onRefresh: () => void;
}

export function SkillsWorkbenchContent({
  skills,
  templates,
  plugins,
  selectedName,
  draft,
  query,
  busy,
  message,
  error,
  onChangeQuery,
  onSelect,
  onChangeDraft,
  onToggle,
  onSave,
  onDelete,
  onExport,
  onInstallTemplate,
  onImport,
  onRefresh,
}: SkillsWorkbenchContentProps) {
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(keyword) ||
        s.description.toLowerCase().includes(keyword),
    );
  }, [skills, query]);

  const [importText, setImportText] = useState('');

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1">
          <Search size={13} className="pointer-events-none absolute left-2 top-2.5 muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => onChangeQuery(e.target.value)}
            placeholder="搜索技能名或描述"
            aria-label="搜索技能"
            className="w-full rounded border px-2 py-1 pl-7 text-xs"
          />
        </div>
        <Button className="px-2 py-1 text-[11px]" disabled={busy} onClick={onRefresh}>
          <RefreshCw size={12} />
          刷新
        </Button>
      </div>

      {message ? <div className="text-[11px] muted">{message}</div> : null}
      {error ? (
        <div className="text-[11px]" style={{ color: 'var(--app-danger)' }}>
          {error}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* ------------------------------ 技能列表 ------------------------------ */}
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold">全部技能（{filtered.length}）</div>
          {filtered.length === 0 ? (
            <EmptyState
              icon={<Package size={22} />}
              title={skills.length === 0 ? '还没有任何技能' : '没有匹配的技能'}
              description={
                skills.length === 0
                  ? '可以从下方模板市场一键安装，或导入本地 SKILL.md。'
                  : '换个关键字再试试。'
              }
            />
          ) : (
            filtered.map((skill) => (
              <div
                key={`${skill.source}-${skill.name}`}
                className="panel-flat p-3"
                data-skill-name={skill.name}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="text-sm font-medium"
                    onClick={() => onSelect(skill.name)}
                  >
                    {skill.name}
                  </button>
                  <Badge tone={skill.source === 'project' ? 'accent' : 'default'}>
                    {skill.source === 'project' ? '项目级' : '用户级'}
                  </Badge>
                  {skill.enabled === false ? <Badge tone="warn">已停用</Badge> : null}
                  <div className="flex-1" />
                  <Toggle
                    checked={skill.enabled !== false}
                    onChange={(next) => onToggle(skill.name, next)}
                    label={`启停技能 ${skill.name}`}
                  />
                  <Button
                    className="px-2 py-1 text-[11px]"
                    onClick={() => onExport(skill.name)}
                  >
                    <Download size={12} />
                    导出
                  </Button>
                  <Button
                    variant="danger"
                    className="px-2 py-1 text-[11px]"
                    onClick={() => onDelete(skill.name)}
                  >
                    <Trash2 size={12} />
                    删除
                  </Button>
                </div>
                {skill.description ? (
                  <p className="mt-1.5 text-xs leading-relaxed muted">{skill.description}</p>
                ) : null}
              </div>
            ))
          )}
        </div>

        {/* ------------------------------ 技能详情 ------------------------------ */}
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold">
            技能详情{selectedName ? `：${selectedName}` : ''}
          </div>
          {selectedName ? (
            <>
              <textarea
                value={draft}
                onChange={(e) => onChangeDraft(e.target.value)}
                aria-label="SKILL.md 正文"
                spellCheck={false}
                className="min-h-64 w-full rounded border p-2 font-mono text-[11px] leading-relaxed"
              />
              <div className="flex items-center gap-2">
                <Button variant="primary" disabled={busy} onClick={onSave}>
                  <Save size={13} />
                  保存
                </Button>
              </div>
            </>
          ) : (
            <div className="text-xs muted">在左侧选择一个技能即可在线编辑其 SKILL.md。</div>
          )}
        </div>
      </div>

      {/* ------------------------------ 模板市场 ------------------------------ */}
      <div className="flex flex-col gap-2">
        <div className="text-xs font-semibold">内置模板市场（{templates.length}）</div>
        <div className="grid gap-2 sm:grid-cols-2">
          {templates.map((tpl) => (
            <div key={tpl.name} className="panel-flat p-3" data-template-name={tpl.name}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{tpl.name}</span>
                {tpl.tags.map((tag) => (
                  <Badge key={tag}>{tag}</Badge>
                ))}
                <div className="flex-1" />
                <Button
                  className="px-2 py-1 text-[11px]"
                  disabled={busy}
                  onClick={() => onInstallTemplate(tpl.name)}
                >
                  安装
                </Button>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed muted">{tpl.description}</p>
            </div>
          ))}
        </div>
      </div>

      {/* ------------------------------ 导入技能 ------------------------------ */}
      <div className="flex flex-col gap-2">
        <div className="text-xs font-semibold">导入技能</div>
        <textarea
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          placeholder="粘贴 SKILL.md 全文（含 YAML Frontmatter）"
          aria-label="导入技能内容"
          spellCheck={false}
          className="min-h-28 w-full rounded border p-2 font-mono text-[11px]"
        />
        <div>
          <Button
            disabled={busy || importText.trim() === ''}
            onClick={() => {
              onImport(importText);
              setImportText('');
            }}
          >
            <FileUp size={13} />
            导入
          </Button>
        </div>
      </div>

      {/* ------------------------------ 已加载插件 ------------------------------ */}
      <div className="flex flex-col gap-2">
        <div className="text-xs font-semibold">已加载插件（{plugins.length}）</div>
        {plugins.length === 0 ? (
          <EmptyState icon={<Plug size={22} />} title="尚未注册任何插件" />
        ) : (
          plugins.map((plugin) => (
            <div key={plugin.id} className="panel-flat p-3" data-plugin-id={plugin.id}>
              <div className="flex flex-wrap items-center gap-2">
                <Boxes size={13} />
                <span className="text-sm font-medium">{plugin.id}</span>
                <Badge>v{plugin.version}</Badge>
              </div>
              <div className="mt-1.5 text-[11px] muted">
                工具 {plugin.counts.tools} · 命令 {plugin.counts.commands} · 通道{' '}
                {plugin.counts.channels} · 环境 {plugin.counts.environments} · 步骤前钩子{' '}
                {plugin.counts.beforeStepHooks} · 轮次后钩子 {plugin.counts.afterTurnHooks}
              </div>
              {plugin.toolNames.length > 0 ? (
                <div className="mt-1 text-[11px] muted">工具：{plugin.toolNames.join('、')}</div>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 容器组件                                                            */
/* ------------------------------------------------------------------ */

export function SkillsWorkbenchPanel() {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [templates, setTemplates] = useState<SkillTemplate[]>([]);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [selectedName, setSelectedName] = useState('');
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    setBusy(true);
    try {
      const [skillList, templateList, pluginList] = await Promise.all([
        api.listSkills(),
        api.listSkillTemplates(),
        api.listPlugins(),
      ]);
      setSkills(skillList);
      setTemplates(templateList.templates);
      setPlugins(pluginList.plugins);
      setMessage(null);
    } catch (err) {
      setError(`加载失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const select = async (name: string): Promise<void> => {
    setSelectedName(name);
    setError(null);
    try {
      const detail = await api.getSkill(name);
      setDraft(detail.markdown);
    } catch (err) {
      setError(`读取技能失败：${(err as Error).message}`);
    }
  };

  const exportSkill = async (name: string): Promise<void> => {
    try {
      const blob = await api.exportSkill(name);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${name}.md`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage(`已导出 ${name}.md`);
    } catch (err) {
      setError(`导出失败：${(err as Error).message}`);
    }
  };

  return (
    <Panel
      title="技能插件工作台"
      actions={
        busy ? (
          <span className="flex items-center gap-1 text-[11px] muted">
            <Spinner />
            处理中
          </span>
        ) : null
      }
    >
      <SkillsWorkbenchContent
        skills={skills}
        templates={templates}
        plugins={plugins}
        selectedName={selectedName}
        draft={draft}
        query={query}
        busy={busy}
        message={message}
        error={error}
        onChangeQuery={setQuery}
        onSelect={(name) => void select(name)}
        onChangeDraft={setDraft}
        onToggle={(name, enabled) => {
          setBusy(true);
          void api
            .toggleSkill(name, enabled)
            .then(() => {
              setMessage(`${name} 已${enabled ? '启用' : '停用'}`);
              return load();
            })
            .catch((err: Error) => setError(`启停失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
        onSave={() => {
          if (!selectedName) return;
          setBusy(true);
          void api
            .saveSkill(selectedName, draft)
            .then(() => {
              setMessage(`技能 ${selectedName} 已保存`);
              return load();
            })
            .catch((err: Error) => setError(`保存失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
        onDelete={(name) => {
          setBusy(true);
          void api
            .deleteSkill(name)
            .then(() => {
              if (selectedName === name) {
                setSelectedName('');
                setDraft('');
              }
              setMessage(`技能 ${name} 已删除`);
              return load();
            })
            .catch((err: Error) => setError(`删除失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
        onExport={(name) => void exportSkill(name)}
        onInstallTemplate={(name) => {
          setBusy(true);
          void api
            .installSkillTemplate(name)
            .then(() => {
              setMessage(`模板 ${name} 已安装`);
              return load();
            })
            .catch((err: Error) => setError(`安装失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
        onImport={(markdown) => {
          setBusy(true);
          void api
            .importSkill(markdown)
            .then((result) => {
              setMessage(`已导入技能 ${result.skill.name}`);
              return load();
            })
            .catch((err: Error) => setError(`导入失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
        onRefresh={() => void load()}
      />
    </Panel>
  );
}
