import { useState } from 'react';
import { BookOpen, Box, FileText, Plug, PlugZap, Plus, RefreshCw, Server, Sparkles, X } from 'lucide-react';
import type { McpServerConfig, ProviderView } from '@nexus/protocol';
import { inferModelVision } from '@nexus/protocol';
import {
  emptyModelForm,
  emptyMcpForm,
  useAppStore,
  type McpFormState,
  type ModelFormState,
} from '../store/appStore';
import { Button, EmptyState, Field, Panel } from '../components/ui';
import { KnowledgePanel } from '../components/KnowledgePanel';
import { FeishuDocsPanel } from '../components/FeishuDocsPanel';

type TabKey = 'models' | 'skills' | 'mcp' | 'knowledge' | 'feishu';

function ProviderCard({ provider }: { provider: ProviderView }) {
  const testModel = useAppStore((s) => s.testModel);
  const setModelForm = useAppStore((s) => s.setModelForm);

  return (
    <div className="panel-flat p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{provider.name}</span>
        <span className="chip font-mono">{provider.id}</span>
        <span className="chip">{provider.protocol}</span>
        {provider.enabled ? null : <span className="chip">已停用</span>}
        <div className="flex-1" />
        <Button
          className="px-2 py-1 text-[11px]"
          onClick={() =>
            setModelForm({
              id: provider.id,
              name: provider.name,
              protocol: provider.protocol,
              baseUrl: provider.baseUrl,
              apiKey: '',
              models: provider.models.map((model) => model.id).join('\n'),
              vision: Object.fromEntries(
                provider.models
                  .filter((model) => model.supportsVision !== undefined)
                  .map((model) => [model.id, model.supportsVision as boolean]),
              ),
            })
          }
        >
          编辑
        </Button>
        <Button
          className="px-2 py-1 text-[11px]"
          onClick={() => void testModel(provider.id)}
        >
          <PlugZap size={12} />
          测试连接
        </Button>
      </div>

      <div className="mt-2 space-y-1 text-[11px] muted">
        <div>Base URL：<span className="font-mono">{provider.baseUrl}</span></div>
        <div>
          API Key：
          {provider.hasApiKey ? (
            <span className="font-mono">{provider.maskedApiKey ?? '已配置'}</span>
          ) : (
            <span style={{ color: 'var(--app-warn)' }}>未配置</span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5 pt-1">
          {provider.models.length === 0 ? (
            <span>（未声明模型）</span>
          ) : (
            provider.models.map((model) => (
              <span key={model.id} className="chip">
                {model.name ?? model.id}
              </span>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function ModelForm({ form, onChange }: { form: ModelFormState; onChange: (next: ModelFormState) => void }) {
  const modelIds = form.models
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <Field label="ID">
        <input
          className="input font-mono"
          value={form.id}
          placeholder="openai"
          onChange={(event) => onChange({ ...form, id: event.target.value })}
        />
      </Field>
      <Field label="显示名称">
        <input
          className="input"
          value={form.name}
          placeholder="OpenAI"
          onChange={(event) => onChange({ ...form, name: event.target.value })}
        />
      </Field>
      <Field label="协议">
        <select
          className="select"
          value={form.protocol}
          onChange={(event) =>
            onChange({ ...form, protocol: event.target.value as 'openai' | 'anthropic' })
          }
        >
          <option value="openai">openai</option>
          <option value="anthropic">anthropic</option>
        </select>
      </Field>
      <Field label="Base URL">
        <input
          className="input font-mono"
          value={form.baseUrl}
          placeholder="https://api.openai.com/v1"
          onChange={(event) => onChange({ ...form, baseUrl: event.target.value })}
        />
      </Field>
      <Field label="API Key" hint="留空表示保持现有密钥不变">
        <input
          className="input font-mono"
          type="password"
          value={form.apiKey}
          placeholder="sk-…"
          onChange={(event) => onChange({ ...form, apiKey: event.target.value })}
        />
      </Field>
      <Field label="模型 ID 列表" hint="每行一个，或用逗号分隔">
        <textarea
          className="textarea min-h-[70px] font-mono"
          value={form.models}
          placeholder={'gpt-4.1\nclaude-sonnet-4'}
          onChange={(event) => onChange({ ...form, models: event.target.value })}
        />
      </Field>

      <div className="md:col-span-2">
        <div className="mb-1 text-[11px] muted">
          视觉识图 (Vision)：留空表示按模型名自动推断；可手动开关覆盖。
        </div>
        <div className="flex flex-wrap gap-2">
          {modelIds.length === 0 ? (
            <span className="text-[11px] muted">（请先填写模型 ID）</span>
          ) : (
            modelIds.map((modelId) => {
              const explicit = form.vision[modelId];
              const auto = inferModelVision(modelId);
              const enabled = explicit ?? auto;
              return (
                <label
                  key={modelId}
                  className="flex cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px]"
                  style={{ borderColor: 'var(--app-border)' }}
                >
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(event) =>
                      onChange({
                        ...form,
                        vision: { ...form.vision, [modelId]: event.target.checked },
                      })
                    }
                  />
                  <span className="font-mono">{modelId}</span>
                  <span className="muted">
                    {explicit === undefined ? `（自动推断：${auto ? '支持' : '不支持'}）` : ''}
                  </span>
                </label>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

function McpForm({ form, onChange }: { form: McpFormState; onChange: (next: McpFormState) => void }) {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <Field label="名称">
        <input
          className="input font-mono"
          value={form.name}
          placeholder="filesystem"
          onChange={(event) => onChange({ ...form, name: event.target.value })}
        />
      </Field>
      <Field label="传输方式">
        <select
          className="select"
          value={form.transport}
          onChange={(event) =>
            onChange({ ...form, transport: event.target.value as McpFormState['transport'] })
          }
        >
          <option value="stdio">stdio</option>
          <option value="http">http</option>
          <option value="sse">sse</option>
        </select>
      </Field>

      {form.transport === 'stdio' ? (
        <>
          <Field label="命令">
            <input
              className="input font-mono"
              value={form.command}
              placeholder="npx"
              onChange={(event) => onChange({ ...form, command: event.target.value })}
            />
          </Field>
          <Field label="参数" hint="空格分隔">
            <input
              className="input font-mono"
              value={form.args}
              placeholder="-y @modelcontextprotocol/server-filesystem /tmp"
              onChange={(event) => onChange({ ...form, args: event.target.value })}
            />
          </Field>
        </>
      ) : (
        <Field label="URL" className="md:col-span-2">
          <input
            className="input font-mono"
            value={form.url}
            placeholder="http://127.0.0.1:8931/mcp"
            onChange={(event) => onChange({ ...form, url: event.target.value })}
          />
        </Field>
      )}

      <Field
        label={form.transport === 'stdio' ? '环境变量' : '请求头'}
        hint="每行一条 KEY=VALUE"
        className="md:col-span-2"
      >
        <textarea
          className="textarea min-h-[70px] font-mono"
          value={form.env}
          placeholder="API_KEY=xxx"
          onChange={(event) => onChange({ ...form, env: event.target.value })}
        />
      </Field>
    </div>
  );
}

export function CapabilitiesView() {
  const [tab, setTab] = useState<TabKey>('models');
  const providers = useAppStore((s) => s.providers);
  const skills = useAppStore((s) => s.skills);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const modelForm = useAppStore((s) => s.modelForm);
  const mcpForm = useAppStore((s) => s.mcpForm);
  const setModelForm = useAppStore((s) => s.setModelForm);
  const setMcpForm = useAppStore((s) => s.setMcpForm);
  const saveModel = useAppStore((s) => s.saveModel);
  const saveMcp = useAppStore((s) => s.saveMcp);
  const reloadMcp = useAppStore((s) => s.reloadMcp);

  const tabs: Array<{ key: TabKey; label: string; icon: typeof Box; count?: number }> = [
    { key: 'models', label: '模型', icon: Box, count: providers.length },
    { key: 'skills', label: '技能', icon: Sparkles, count: skills.length },
    { key: 'mcp', label: 'MCP', icon: Plug, count: mcpServers.length },
    { key: 'knowledge', label: '知识库', icon: BookOpen },
    { key: 'feishu', label: '飞书文档', icon: FileText },
  ];

  return (
    <div className="scroll-thin flex-1 overflow-y-auto p-4">
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        <div className="flex gap-1">
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className="btn"
                style={
                  active
                    ? { borderColor: 'var(--app-accent)', color: 'var(--app-accent)', background: 'var(--app-accent-soft)' }
                    : undefined
                }
              >
                <Icon size={13} />
                {item.label}
                {item.count !== undefined ? <span className="muted">({item.count})</span> : null}
              </button>
            );
          })}
        </div>

        {tab === 'models' ? (
          <>
            <Panel
              title="模型提供商"
              actions={
                <Button
                  className="px-2 py-1 text-[11px]"
                  onClick={() => setModelForm({ ...emptyModelForm })}
                >
                  <Plus size={12} />
                  新增
                </Button>
              }
            >
              {providers.length === 0 ? (
                <EmptyState
                  icon={<Box size={22} />}
                  title="尚未配置任何模型提供商"
                  description="新增一个提供商，填入 Base URL 与 API Key 后即可在对话中切换模型。"
                />
              ) : (
                <div className="flex flex-col gap-2">
                  {providers.map((provider) => (
                    <ProviderCard key={provider.id} provider={provider} />
                  ))}
                </div>
              )}
            </Panel>

            {modelForm ? (
              <Panel
                title={modelForm.id ? `编辑提供商 · ${modelForm.id}` : '新增提供商'}
                actions={
                  <Button
                    variant="ghost"
                    className="px-2 py-1 text-[11px]"
                    onClick={() => setModelForm(null)}
                  >
                    <X size={12} />
                    关闭
                  </Button>
                }
              >
                <ModelForm form={modelForm} onChange={setModelForm} />
                <div className="mt-3">
                  <Button variant="primary" onClick={() => void saveModel()}>
                    保存配置
                  </Button>
                </div>
              </Panel>
            ) : null}
          </>
        ) : null}

        {tab === 'skills' ? (
          <Panel title="已加载技能">
            {skills.length === 0 ? (
              <EmptyState
                icon={<Sparkles size={22} />}
                title="没有发现技能"
                description="技能来自项目级或用户级 Skill 目录，可在对话输入 / 调用。"
              />
            ) : (
              <div className="flex flex-col gap-2">
                {skills.map((skill) => (
                  <div key={`${skill.source}-${skill.name}`} className="panel-flat p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{skill.name}</span>
                      <span className="chip">{skill.source === 'project' ? '项目级' : '用户级'}</span>
                      <div className="flex-1" />
                      <span className="chip font-mono" title={skill.path}>
                        {skill.path}
                      </span>
                    </div>
                    {skill.description ? (
                      <p className="mt-1.5 text-xs leading-relaxed muted">{skill.description}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </Panel>
        ) : null}

        {tab === 'knowledge' ? (
          <Panel title="离线知识库（纯 TS BM25）">
            <KnowledgePanel />
          </Panel>
        ) : null}

        {tab === 'feishu' ? (
          <Panel title="飞书云文档互通">
            <FeishuDocsPanel />
          </Panel>
        ) : null}

        {tab === 'mcp' ? (
          <>
            <Panel
              title="MCP 服务器"
              actions={
                <Button
                  className="px-2 py-1 text-[11px]"
                  onClick={() => setMcpForm({ ...emptyMcpForm })}
                >
                  <Plus size={12} />
                  新增
                </Button>
              }
            >
              {mcpServers.length === 0 ? (
                <EmptyState
                  icon={<Server size={22} />}
                  title="尚未配置 MCP 服务器"
                  description="支持 stdio / http / sse 三种传输方式，保存后可直接重载生效。"
                />
              ) : (
                <div className="flex flex-col gap-2">
                  {mcpServers.map((server: McpServerConfig) => (
                    <div key={server.name} className="panel-flat p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{server.name}</span>
                        <span className="chip">{server.transport}</span>
                        {server.enabled ? null : <span className="chip">已停用</span>}
                        <div className="flex-1" />
                        <Button
                          className="px-2 py-1 text-[11px]"
                          onClick={() =>
                            setMcpForm({
                              name: server.name,
                              transport: server.transport,
                              command: server.command ?? '',
                              args: (server.args ?? []).join(' '),
                              url: server.url ?? '',
                              env: Object.entries(server.env ?? {})
                                .map(([key, value]) => `${key}=${value}`)
                                .join('\n'),
                            })
                          }
                        >
                          编辑
                        </Button>
                        <Button
                          className="px-2 py-1 text-[11px]"
                          onClick={() => void reloadMcp(server.name)}
                        >
                          <RefreshCw size={12} />
                          重载
                        </Button>
                      </div>
                      <div className="mt-2 space-y-1 text-[11px] muted">
                        {server.transport === 'stdio' ? (
                          <div className="font-mono">
                            {server.command} {(server.args ?? []).join(' ')}
                          </div>
                        ) : (
                          <div className="font-mono">{server.url}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Panel>

            {mcpForm ? (
              <Panel
                title={mcpForm.name ? `编辑服务器 · ${mcpForm.name}` : '新增 MCP 服务器'}
                actions={
                  <Button
                    variant="ghost"
                    className="px-2 py-1 text-[11px]"
                    onClick={() => setMcpForm(null)}
                  >
                    <X size={12} />
                    关闭
                  </Button>
                }
              >
                <McpForm form={mcpForm} onChange={setMcpForm} />
                <div className="mt-3">
                  <Button variant="primary" onClick={() => void saveMcp()}>
                    保存配置
                  </Button>
                </div>
              </Panel>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
