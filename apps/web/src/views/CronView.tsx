import { useState } from 'react';
import { CalendarClock, Play, Plus, Trash2, X } from 'lucide-react';
import type { CronTask, PermissionPreset } from '@nexus/protocol';
import { useAppStore, type CronFormState } from '../store/appStore';
import { formatDateTime } from '../lib/utils';
import { Button, EmptyState, Field, Panel, Toggle } from '../components/ui';
import { CronWorkbenchPanel } from '../components/CronWorkbenchPanel';

const PRESETS: Array<{ value: PermissionPreset; label: string }> = [
  { value: 'read-only', label: '只读' },
  { value: 'workspace-write', label: '工作区可写' },
  { value: 'danger-full-access', label: '完全访问' },
];

const emptyForm: CronFormState = {
  name: '',
  cronExpr: '',
  prompt: '',
  workspacePath: '',
  permissionPreset: 'workspace-write',
  enabled: true,
};

function CronRow({ task }: { task: CronTask }) {
  const updateCronTask = useAppStore((s) => s.updateCronTask);
  const deleteCronTask = useAppStore((s) => s.deleteCronTask);
  const runCronTask = useAppStore((s) => s.runCronTask);
  const setCronForm = useAppStore((s) => s.setCronForm);
  const setCronEditingId = useAppStore((s) => s.setCronEditingId);
  const [confirming, setConfirming] = useState(false);

  const statusTone =
    task.lastStatus === 'success'
      ? 'var(--app-success)'
      : task.lastStatus === 'failed'
        ? 'var(--app-danger)'
        : task.lastStatus === 'running'
          ? 'var(--app-accent)'
          : 'var(--app-muted)';

  return (
    <div className="panel-flat p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Toggle
          checked={task.enabled}
          label={`${task.name} 启用开关`}
          onChange={(next) => void updateCronTask(task.id, { enabled: next })}
        />
        <span className="text-sm font-medium">{task.name}</span>
        <span className="chip font-mono">{task.cronExpr}</span>
        <span className="chip">{task.permissionPreset}</span>
        <div className="flex-1" />
        <Button
          className="px-2 py-1 text-[11px]"
          onClick={() => {
            setCronForm({
              name: task.name,
              cronExpr: task.cronExpr,
              prompt: task.prompt,
              workspacePath: task.workspacePath ?? '',
              permissionPreset: task.permissionPreset,
              enabled: task.enabled,
            });
            setCronEditingId(task.id);
          }}
        >
          编辑
        </Button>
        <Button className="px-2 py-1 text-[11px]" onClick={() => void runCronTask(task.id)}>
          <Play size={12} />
          立即运行
        </Button>
        {confirming ? (
          <>
            <Button
              variant="danger"
              className="px-2 py-1 text-[11px]"
              onClick={() => void deleteCronTask(task.id)}
            >
              确认删除
            </Button>
            <Button variant="ghost" className="px-1 py-1 text-[11px]" onClick={() => setConfirming(false)}>
              <X size={12} />
            </Button>
          </>
        ) : (
          <Button
            variant="ghost"
            className="px-1.5 py-1 text-[11px]"
            onClick={() => setConfirming(true)}
            title="删除定时任务"
          >
            <Trash2 size={13} />
          </Button>
        )}
      </div>

      <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed">{task.prompt}</p>

      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] muted">
        <span>工作目录：{task.workspacePath ?? '（默认）'}</span>
        <span>最近运行：{formatDateTime(task.lastRunAt)}</span>
        <span style={{ color: statusTone }}>
          上次状态：{task.lastStatus ?? '—'}
        </span>
        {task.lastMessage ? <span>说明：{task.lastMessage}</span> : null}
      </div>
    </div>
  );
}

export function CronView() {
  const cronTasks = useAppStore((s) => s.cronTasks);
  const cronEditingId = useAppStore((s) => s.cronEditingId);
  const setCronEditingId = useAppStore((s) => s.setCronEditingId);
  const setCronForm = useAppStore((s) => s.setCronForm);
  const createCronTask = useAppStore((s) => s.createCronTask);
  const updateCronTask = useAppStore((s) => s.updateCronTask);

  const [form, setForm] = useState<CronFormState>(emptyForm);

  const reset = () => {
    setForm(emptyForm);
    setCronEditingId(null);
    setCronForm(null);
  };

  const submit = async () => {
    setCronForm(form);
    if (cronEditingId) {
      await updateCronTask(cronEditingId, {
        name: form.name.trim(),
        cronExpr: form.cronExpr.trim(),
        prompt: form.prompt.trim(),
        workspacePath: form.workspacePath.trim() || null,
        permissionPreset: form.permissionPreset,
        enabled: form.enabled,
      });
      reset();
      return;
    }
    await createCronTask();
    reset();
  };

  return (
    <div className="scroll-thin flex-1 overflow-y-auto p-4">
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        <Panel
          title={cronEditingId ? '编辑定时任务' : '新建定时任务'}
          actions={
            cronEditingId ? (
              <Button variant="ghost" className="px-2 py-1 text-[11px]" onClick={reset}>
                取消编辑
              </Button>
            ) : null
          }
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label="名称">
              <input
                className="input"
                value={form.name}
                placeholder="每日巡检"
                onChange={(event) => setForm({ ...form, name: event.target.value })}
              />
            </Field>
            <Field label="Cron 表达式" hint="例如 0 9 * * 1-5">
              <input
                className="input font-mono"
                value={form.cronExpr}
                placeholder="0 9 * * *"
                onChange={(event) => setForm({ ...form, cronExpr: event.target.value })}
              />
            </Field>
            <Field label="工作目录" className="md:col-span-2">
              <input
                className="input font-mono"
                value={form.workspacePath}
                placeholder="/Users/you/project（可留空）"
                onChange={(event) => setForm({ ...form, workspacePath: event.target.value })}
              />
            </Field>
            <Field label="提示词" className="md:col-span-2">
              <textarea
                className="textarea min-h-[80px]"
                value={form.prompt}
                placeholder="任务执行时发送给 Agent 的提示词…"
                onChange={(event) => setForm({ ...form, prompt: event.target.value })}
              />
            </Field>
            <Field label="权限预设">
              <select
                className="select"
                value={form.permissionPreset}
                onChange={(event) =>
                  setForm({ ...form, permissionPreset: event.target.value as PermissionPreset })
                }
              >
                {PRESETS.map((preset) => (
                  <option key={preset.value} value={preset.value}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="启用">
              <div className="flex h-[34px] items-center gap-2">
                <Toggle
                  checked={form.enabled}
                  label="启用定时任务"
                  onChange={(next) => setForm({ ...form, enabled: next })}
                />
                <span className="text-xs muted">{form.enabled ? '已启用' : '已停用'}</span>
              </div>
            </Field>
          </div>

          <div className="mt-3 flex gap-2">
            <Button variant="primary" onClick={() => void submit()}>
              <Plus size={13} />
              {cronEditingId ? '保存修改' : '创建定时任务'}
            </Button>
          </div>
        </Panel>

        <Panel title={`已有任务（${cronTasks.length}）`}>
          {cronTasks.length === 0 ? (
            <EmptyState
              icon={<CalendarClock size={22} />}
              title="还没有定时任务"
              description="用上方的表单创建一个按 Cron 触发的后台任务。"
            />
          ) : (
            <div className="flex flex-col gap-2">
              {cronTasks.map((task) => (
                <CronRow key={task.id} task={task} />
              ))}
            </div>
          )}
        </Panel>

        {/* V10：巡检工作台（重试 / 推送 / 运行历史 / 入站 Webhook） */}
        <CronWorkbenchPanel />
      </div>
    </div>
  );
}
