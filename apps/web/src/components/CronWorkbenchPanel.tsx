import { useEffect, useState } from 'react';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Copy,
  Play,
  Plus,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import type { CronRunRecord, CronTask, WebhookView } from '@nexus/protocol';
import { api } from '../api';
import { useAppStore } from '../store/appStore';
import { formatDateTime } from '../lib/utils';
import { Badge, Button, EmptyState, Field, Panel, Toggle } from './ui';

/**
 * V10：主动巡检工作台。
 *
 * 上半区是定时任务（启停、Cron 预设、重试次数、飞书推送模式、立即运行），
 * 展开可看单个任务的历史运行记录；
 * 下半区是入站 Webhook 管理（新建、一次性复制密钥、启停、删除、签名示例）。
 *
 * 面板内容与容器分离，内容组件可被纯 SSR 测试直接渲染。
 */

/** 常用 Cron 预设。 */
export const CRON_PRESETS: Array<{ label: string; expr: string; hint: string }> = [
  { label: '每分钟', expr: '* * * * *', hint: '每分钟触发一次' },
  { label: '每小时', expr: '0 * * * *', hint: '每小时整点触发' },
  { label: '每天 9 点', expr: '0 9 * * *', hint: '每天上午 9:00' },
  { label: '每工作日 9 点', expr: '0 9 * * 1-5', hint: '周一至周五上午 9:00' },
  { label: '每周一 9 点', expr: '0 9 * * 1', hint: '每周一上午 9:00' },
  { label: '每月 1 号 9 点', expr: '0 9 1 * *', hint: '每月 1 日上午 9:00' },
];

/** 推送模式选项。 */
const DELIVERY_MODES: Array<{ value: CronTask['delivery']['mode']; label: string }> = [
  { value: 'none', label: '不推送' },
  { value: 'feishu-chat', label: '飞书群聊' },
  { value: 'feishu-doc', label: '飞书云文档' },
];

/** 运行记录的状态灯颜色。 */
export function runStatusColor(status: CronRunRecord['status']): string {
  return status === 'success' ? 'var(--app-success)' : 'var(--app-danger)';
}

/** 触发来源的中文文案。 */
export function triggerSourceLabel(source: CronRunRecord['triggerSource']): string {
  if (source === 'schedule') return '定时';
  if (source === 'manual') return '手动';
  return 'Webhook';
}

export interface CronWorkbenchContentProps {
  tasks: CronTask[];
  /** 展开查看运行记录的任务 id。 */
  expandedTaskId: string | null;
  /** 运行记录（按任务 id 索引）。 */
  runsByTask: Record<string, CronRunRecord[]>;
  webhooks: WebhookView[];
  /** 新建 Webhook 后回显一次的明文密钥。 */
  revealedSecret: { hookId: string; secret: string } | null;
  busy: boolean;
  onToggleTask: (task: CronTask, enabled: boolean) => void;
  onRunTask: (task: CronTask) => void;
  onDeleteTask: (task: CronTask) => void;
  onToggleExpand: (taskId: string) => void;
  onUpdateTask: (task: CronTask, patch: Partial<CronTask>) => void;
  onCreateWebhook: (input: { name: string; promptTemplate: string; secret?: string }) => void;
  onToggleWebhook: (hook: WebhookView, enabled: boolean) => void;
  onDeleteWebhook: (hook: WebhookView) => void;
  onDismissSecret: () => void;
}

export function CronWorkbenchContent({
  tasks,
  expandedTaskId,
  runsByTask,
  webhooks,
  revealedSecret,
  busy,
  onToggleTask,
  onRunTask,
  onDeleteTask,
  onToggleExpand,
  onUpdateTask,
  onCreateWebhook,
  onToggleWebhook,
  onDeleteWebhook,
  onDismissSecret,
}: CronWorkbenchContentProps) {
  const [hookName, setHookName] = useState('');
  const [hookTemplate, setHookTemplate] = useState('请处理以下载荷：{{payload}}');
  const [hookSecret, setHookSecret] = useState('');
  const [confirmingHook, setConfirmingHook] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-4">
      {/* --------------------------- 定时任务 --------------------------- */}
      <Panel title={`定时任务（${tasks.length}）`}>
        {tasks.length === 0 ? (
          <EmptyState
            icon={<CalendarClock size={22} />}
            title="还没有定时任务"
            description="在上方「定时任务」页创建任务后，这里可以管理它的重试、推送与运行历史。"
          />
        ) : (
          <div className="flex flex-col gap-2">
            {tasks.map((task) => {
              const expanded = expandedTaskId === task.id;
              const runs = runsByTask[task.id] ?? [];
              return (
                <div key={task.id} className="panel-flat p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Toggle
                      checked={task.enabled}
                      label={`${task.name} 启用开关`}
                      onChange={(next) => onToggleTask(task, next)}
                    />
                    <span className="text-sm font-medium">{task.name}</span>
                    <span className="chip font-mono">{task.cronExpr}</span>
                    <span className="chip">重试 {task.maxRetries} 次</span>
                    <span className="chip">
                      推送：{DELIVERY_MODES.find((m) => m.value === task.delivery.mode)?.label ?? '不推送'}
                    </span>
                    <div className="flex-1" />

                    <Button
                      className="px-2 py-1 text-[11px]"
                      onClick={() => onToggleExpand(task.id)}
                      title="查看历史运行记录"
                    >
                      {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      运行记录
                    </Button>
                    <Button className="px-2 py-1 text-[11px]" onClick={() => onRunTask(task)}>
                      <Play size={12} />
                      立即运行
                    </Button>
                    <Button
                      variant="danger"
                      className="px-2 py-1 text-[11px]"
                      onClick={() => onDeleteTask(task)}
                    >
                      <Trash2 size={12} />
                      删除
                    </Button>
                  </div>

                  {/* 重试与推送配置 */}
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-1.5 text-[11px]">
                      <span className="muted">失败重试</span>
                      <input
                        type="number"
                        min={0}
                        max={3}
                        className="input h-7 w-16 py-0 text-[11px]"
                        value={task.maxRetries}
                        aria-label={`${task.name} 失败重试次数`}
                        onChange={(event) =>
                          onUpdateTask(task, {
                            maxRetries: Math.max(0, Math.min(3, Number(event.target.value) || 0)),
                          })
                        }
                      />
                      <span className="muted">次</span>
                    </label>

                    <label className="flex items-center gap-1.5 text-[11px]">
                      <span className="muted">推送模式</span>
                      <select
                        className="select h-7 w-auto py-0 text-[11px]"
                        value={task.delivery.mode}
                        aria-label={`${task.name} 推送模式`}
                        onChange={(event) =>
                          onUpdateTask(task, {
                            delivery: {
                              ...task.delivery,
                              mode: event.target.value as CronTask['delivery']['mode'],
                            },
                          })
                        }
                      >
                        {DELIVERY_MODES.map((mode) => (
                          <option key={mode.value} value={mode.value}>
                            {mode.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    {task.delivery.mode === 'feishu-chat' ? (
                      <label className="flex items-center gap-1.5 text-[11px]">
                        <span className="muted">群聊 ID</span>
                        <input
                          type="text"
                          className="input h-7 w-40 py-0 text-[11px] font-mono"
                          value={task.delivery.chatId ?? ''}
                          placeholder="oc_xxxxx"
                          aria-label={`${task.name} 飞书群聊 ID`}
                          onChange={(event) =>
                            onUpdateTask(task, {
                              delivery: { ...task.delivery, chatId: event.target.value },
                            })
                          }
                        />
                      </label>
                    ) : null}

                    {task.delivery.mode === 'feishu-doc' ? (
                      <label className="flex items-center gap-1.5 text-[11px]">
                        <span className="muted">文档标题前缀</span>
                        <input
                          type="text"
                          className="input h-7 w-40 py-0 text-[11px]"
                          value={task.delivery.docTitlePrefix ?? ''}
                          placeholder="巡检报告"
                          aria-label={`${task.name} 飞书文档标题前缀`}
                          onChange={(event) =>
                            onUpdateTask(task, {
                              delivery: { ...task.delivery, docTitlePrefix: event.target.value },
                            })
                          }
                        />
                      </label>
                    ) : null}
                  </div>

                  {expanded ? (
                    <div className="mt-2 rounded-lg border p-2" style={{ borderColor: 'var(--app-border)' }}>
                      {runs.length === 0 ? (
                        <div className="text-[11px] muted">暂无运行记录。</div>
                      ) : (
                        runs.map((record) => (
                          <div key={record.runId} className="flex flex-col gap-0.5 border-b py-1 text-[11px] last:border-b-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className="inline-block h-2 w-2 rounded-full"
                                style={{ background: runStatusColor(record.status) }}
                                aria-label={record.status === 'success' ? '成功' : '失败'}
                              />
                              <span style={{ color: runStatusColor(record.status) }}>
                                {record.status === 'success' ? '成功' : '失败'}
                              </span>
                              <span className="muted">{formatDateTime(record.startedAt)}</span>
                              <span className="muted">来源：{triggerSourceLabel(record.triggerSource)}</span>
                              <span className="muted">耗时 {record.durationMs}ms</span>
                              <span className="muted">尝试 {record.attempts} 次</span>
                              <span className="muted">
                                推送：{record.deliveredTo === 'none' ? '未推送' : record.deliveredTo}
                              </span>
                            </div>
                            {record.error ? (
                              <div style={{ color: 'var(--app-danger)' }}>错误：{record.error}</div>
                            ) : null}
                            {record.summary ? (
                              <div className="muted" style={{ whiteSpace: 'pre-wrap' }}>
                                {record.summary.slice(0, 400)}
                              </div>
                            ) : null}
                          </div>
                        ))
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      {/* --------------------------- 入站 Webhook --------------------------- */}
      <Panel title={`入站 Webhook（${webhooks.length}）`}>
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            <Field label="名称">
              <input
                className="input"
                value={hookName}
                placeholder="CI 触发器"
                onChange={(event) => setHookName(event.target.value)}
              />
            </Field>
            <Field label="签名密钥" hint="留空自动生成">
              <input
                className="input font-mono"
                value={hookSecret}
                placeholder="自动生成"
                onChange={(event) => setHookSecret(event.target.value)}
              />
            </Field>
            <Field label="提示词模板">
              <input
                className="input font-mono"
                value={hookTemplate}
                placeholder="请处理：{{payload}}"
                onChange={(event) => setHookTemplate(event.target.value)}
              />
            </Field>
          </div>

          <div>
            <Button
              variant="primary"
              disabled={busy || !hookName.trim() || !hookTemplate.trim()}
              onClick={() => {
                onCreateWebhook({
                  name: hookName.trim(),
                  promptTemplate: hookTemplate.trim(),
                  ...(hookSecret.trim() ? { secret: hookSecret.trim() } : {}),
                });
                setHookName('');
                setHookSecret('');
              }}
            >
              <Plus size={13} />
              新建 Webhook
            </Button>
          </div>

          {revealedSecret ? (
            <div
              className="rounded-lg border px-3 py-2 text-[11px]"
              style={{ borderColor: 'var(--app-warn)', background: 'var(--app-panel-2)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span style={{ color: 'var(--app-warn)' }}>
                  密钥只显示这一次，请立即复制（之后只会看到掩码）：
                </span>
                <span className="flex items-center gap-1">
                  <Button
                    className="px-2 py-1 text-[11px]"
                    onClick={() => {
                      void navigator.clipboard?.writeText(revealedSecret.secret);
                    }}
                  >
                    <Copy size={11} />
                    复制
                  </Button>
                  <Button variant="ghost" className="px-1 py-1 text-[11px]" onClick={onDismissSecret}>
                    <X size={11} />
                  </Button>
                </span>
              </div>
              <div className="mt-1 break-all font-mono">{revealedSecret.secret}</div>
            </div>
          ) : null}

          {webhooks.length === 0 ? (
            <EmptyState
              icon={<Webhook size={20} />}
              title="还没有入站 Webhook"
              description="创建后，外部系统可用 HMAC-SHA256 签名调用入站地址，触发一次无人值守的 Agent 轮次。"
            />
          ) : (
            <div className="flex flex-col gap-2">
              {webhooks.map((hook) => (
                <div key={hook.id} className="panel-flat p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Toggle
                      checked={hook.enabled}
                      label={`${hook.name} 启用开关`}
                      onChange={(next) => onToggleWebhook(hook, next)}
                    />
                    <span className="text-sm font-medium">{hook.name}</span>
                    <Badge tone={hook.hasSecret ? 'success' : 'warn'}>
                      密钥 {hook.maskedSecret ?? '未设置'}
                    </Badge>
                    <span className="chip">限流 {hook.rateLimitPerMin}/分钟</span>
                    <div className="flex-1" />
                    {confirmingHook === hook.id ? (
                      <>
                        <Button
                          variant="danger"
                          className="px-2 py-1 text-[11px]"
                          onClick={() => {
                            onDeleteWebhook(hook);
                            setConfirmingHook(null);
                          }}
                        >
                          确认删除
                        </Button>
                        <Button
                          variant="ghost"
                          className="px-1 py-1 text-[11px]"
                          onClick={() => setConfirmingHook(null)}
                        >
                          <X size={12} />
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="ghost"
                        className="px-1.5 py-1 text-[11px]"
                        onClick={() => setConfirmingHook(hook.id)}
                        title="删除 Webhook"
                      >
                        <Trash2 size={13} />
                      </Button>
                    )}
                  </div>

                  <div className="mt-2 text-[11px] muted">
                    入站地址：<span className="font-mono">/api/webhooks/inbound/{hook.id}</span>
                  </div>
                  <div className="mt-1 text-[11px] muted">
                    签名头：<span className="font-mono">X-Nexus-Signature: sha256=&lt;hex&gt;</span>，
                    <span className="font-mono">X-Nexus-Timestamp: &lt;毫秒时间戳&gt;</span>
                  </div>
                  <div className="mt-1 truncate text-[11px] muted">模板：{hook.promptTemplate}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
}

/**
 * 容器组件：从 store 读取数据，挂载到工作台视图。
 */
export function CronWorkbenchPanel() {
  const cronTasks = useAppStore((s) => s.cronTasks);
  const updateCronTask = useAppStore((s) => s.updateCronTask);
  const deleteCronTask = useAppStore((s) => s.deleteCronTask);
  const runCronTask = useAppStore((s) => s.runCronTask);
  const pushToast = useAppStore((s) => s.pushToast);

  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [runsByTask, setRunsByTask] = useState<Record<string, CronRunRecord[]>>({});
  const [webhooks, setWebhooks] = useState<WebhookView[]>([]);
  const [revealedSecret, setRevealedSecret] = useState<{ hookId: string; secret: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadWebhooks = async () => {
    try {
      const { webhooks: list } = await api.listWebhooks();
      setWebhooks(list);
    } catch (err) {
      pushToast('error', `加载 Webhook 失败：${(err as Error).message}`);
    }
  };

  const loadRuns = async (taskId: string) => {
    try {
      const page = await api.listCronRuns(taskId, 20);
      setRunsByTask((prev) => ({ ...prev, [taskId]: page.records }));
    } catch (err) {
      pushToast('error', `加载运行记录失败：${(err as Error).message}`);
    }
  };

  useEffect(() => {
    void loadWebhooks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!expandedTaskId) return;
    void loadRuns(expandedTaskId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedTaskId]);

  const handleToggleExpand = (taskId: string) => {
    const next = expandedTaskId === taskId ? null : taskId;
    setExpandedTaskId(next);
    if (next) void loadRuns(next);
  };

  const handleUpdateTask = async (task: CronTask, patch: Partial<CronTask>) => {
    await updateCronTask(task.id, patch);
  };

  const handleCreateWebhook = async (input: {
    name: string;
    promptTemplate: string;
    secret?: string;
  }) => {
    setBusy(true);
    try {
      const created = await api.createWebhook(input);
      setRevealedSecret({ hookId: created.hook.id, secret: created.secret });
      await loadWebhooks();
      pushToast('success', 'Webhook 已创建，请立即复制密钥。');
    } catch (err) {
      pushToast('error', `创建 Webhook 失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleWebhook = async (hook: WebhookView, enabled: boolean) => {
    setBusy(true);
    try {
      await api.updateWebhook(hook.id, { enabled });
      await loadWebhooks();
    } catch (err) {
      pushToast('error', `更新 Webhook 失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteWebhook = async (hook: WebhookView) => {
    setBusy(true);
    try {
      await api.deleteWebhook(hook.id);
      await loadWebhooks();
      pushToast('success', 'Webhook 已删除。');
    } catch (err) {
      pushToast('error', `删除 Webhook 失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <CronWorkbenchContent
      tasks={cronTasks}
      expandedTaskId={expandedTaskId}
      runsByTask={runsByTask}
      webhooks={webhooks}
      revealedSecret={revealedSecret}
      busy={busy}
      onToggleTask={(task, enabled) => void handleUpdateTask(task, { enabled })}
      onRunTask={(task) => void runCronTask(task.id)}
      onDeleteTask={(task) => void deleteCronTask(task.id)}
      onToggleExpand={handleToggleExpand}
      onUpdateTask={(task, patch) => void handleUpdateTask(task, patch)}
      onCreateWebhook={(input) => void handleCreateWebhook(input)}
      onToggleWebhook={(hook, enabled) => void handleToggleWebhook(hook, enabled)}
      onDeleteWebhook={(hook) => void handleDeleteWebhook(hook)}
      onDismissSecret={() => setRevealedSecret(null)}
    />
  );
}
