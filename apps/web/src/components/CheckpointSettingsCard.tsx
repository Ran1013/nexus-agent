import { useCallback, useEffect, useState } from 'react';
import { Camera, Loader2, Trash2 } from 'lucide-react';
import { api, ApiError } from '../api';
import { useAppStore } from '../store/appStore';
import { Button, Field, Panel } from './ui';

/**
 * 「快照与回滚」设置卡片。
 *
 * 全局启用开关、每项目保留上限、单文件与总容量上限，以及影子存储占用与一键清理。
 */
export function CheckpointSettingsCard() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const pushToast = useAppStore((s) => s.pushToast);

  const [status, setStatus] = useState<{
    rootDir: string;
    totalBytes: number;
    blobCount: number;
    checkpointCount: number;
    projects: { workspacePath: string; checkpointCount: number; lastTouchedAt: string; exists: boolean }[];
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api.checkpointStatus());
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    }
  }, [pushToast]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const prune = async (): Promise<void> => {
    setBusy(true);
    try {
      setStatus(await api.pruneCheckpoints());
      pushToast('success', '快照库已清理。');
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const clear = async (): Promise<void> => {
    setBusy(true);
    try {
      setStatus(await api.clearCheckpoints());
      pushToast('success', '快照库已清空。');
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title={
        <>
          <Camera size={13} className="mr-1 inline" />
          快照与回滚
        </>
      }
      bodyClassName="space-y-3"
    >
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={settings?.checkpointsEnabled ?? true}
          onChange={(event) => void saveSettings({ checkpointsEnabled: event.target.checked })}
        />
        启用零侵入工作区快照（每轮首次修改文件前自动拍摄）
      </label>

      <div className="grid gap-2 md:grid-cols-3">
        <Field label="每项目保留上限">
          <input
            className="input"
            type="number"
            min={1}
            value={settings?.checkpointMaxPerProject ?? 20}
            onChange={(event) =>
              void saveSettings({ checkpointMaxPerProject: Number(event.target.value) || 20 })
            }
          />
        </Field>
        <Field label="单文件上限（MB）">
          <input
            className="input"
            type="number"
            min={1}
            value={settings?.checkpointMaxFileSizeMb ?? 10}
            onChange={(event) =>
              void saveSettings({ checkpointMaxFileSizeMb: Number(event.target.value) || 10 })
            }
          />
        </Field>
        <Field label="总容量上限（MB）">
          <input
            className="input"
            type="number"
            min={1}
            value={settings?.checkpointMaxTotalSizeMb ?? 500}
            onChange={(event) =>
              void saveSettings({ checkpointMaxTotalSizeMb: Number(event.target.value) || 500 })
            }
          />
        </Field>
      </div>

      <div
        className="rounded-lg border px-3 py-2 text-[11px]"
        style={{ borderColor: 'var(--app-border)' }}
      >
        <div className="muted">影子存储占用</div>
        <div className="mt-1 font-mono">
          {status
            ? `${(status.totalBytes / 1024 / 1024).toFixed(2)} MB · blob ${status.blobCount} 个 · 快照 ${status.checkpointCount} 个`
            : '加载中…'}
        </div>
        {status && status.projects.length > 0 ? (
          <div className="mt-1 space-y-0.5">
            {status.projects.slice(0, 8).map((project) => (
              <div key={project.workspacePath} className="truncate muted">
                {project.workspacePath} · {project.checkpointCount} 个
                {project.exists ? '' : '（目录已不存在）'}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => void prune()}>
          {busy ? <Loader2 size={12} className="spin" /> : null}
          清理超额快照
        </Button>
        <Button variant="danger" disabled={busy} onClick={() => void clear()}>
          <Trash2 size={12} />
          一键清空
        </Button>
      </div>
    </Panel>
  );
}
