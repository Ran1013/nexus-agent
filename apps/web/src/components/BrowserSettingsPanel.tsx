import { useEffect, useState } from 'react';
import { Globe, Power, Radar, Save } from 'lucide-react';
import type { BrowserConfig, BrowserStatus } from '@nexus/protocol';
import { api } from '../api';
import { Button, Panel, Toggle } from './ui';

/**
 * V9：「浏览器自动化」设置面板。
 *
 * 面板内容与容器分离，内容组件可被纯 SSR 测试直接渲染。
 */

export interface BrowserSettingsPanelContentProps {
  config: BrowserConfig;
  status: BrowserStatus;
  busy: boolean;
  message: string | null;
  onToggleEnabled: (next: boolean) => void;
  onChangeMode: (mode: BrowserConfig['mode']) => void;
  onToggleAllowLocalhost: (next: boolean) => void;
  onChangeCdpUrl: (url: string) => void;
  onSave: () => void;
  onProbe: () => void;
  onStop: () => void;
}

export function BrowserSettingsPanelContent({
  config,
  status,
  busy,
  message,
  onToggleEnabled,
  onChangeMode,
  onToggleAllowLocalhost,
  onChangeCdpUrl,
  onSave,
  onProbe,
  onStop,
}: BrowserSettingsPanelContentProps) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Globe size={14} />
          浏览器自动化（CDP）
        </div>
        <Toggle
          checked={config.enabled}
          onChange={onToggleEnabled}
          label="启用浏览器自动化"
        />
      </div>

      <label className="flex items-center justify-between gap-2 text-xs">
        <span>连接模式</span>
        <select
          value={config.mode}
          disabled={busy}
          onChange={(e) => onChangeMode(e.target.value as BrowserConfig['mode'])}
          className="rounded border px-2 py-1 text-xs"
          aria-label="连接模式"
        >
          <option value="isolated">隔离实例（isolated）</option>
          <option value="attach">附着已有调试端口（attach）</option>
        </select>
      </label>

      {config.mode === 'attach' ? (
        <label className="flex items-center justify-between gap-2 text-xs">
          <span>CDP 调试地址（仅允许回环）</span>
          <input
            type="text"
            value={config.cdpUrl ?? ''}
            disabled={busy}
            placeholder="http://127.0.0.1:9222"
            onChange={(e) => onChangeCdpUrl(e.target.value)}
            className="w-56 rounded border px-2 py-1 text-xs"
            aria-label="CDP 调试地址"
          />
        </label>
      ) : null}

      <div className="flex items-center justify-between gap-2 text-xs">
        <span>允许访问本机地址（localhost / 127.0.0.1 / ::1）</span>
        <Toggle
          checked={config.allowLocalhost}
          onChange={onToggleAllowLocalhost}
          label="允许访问本机地址"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={busy} onClick={onSave}>
          <Save size={13} />
          保存
        </Button>
        <Button disabled={busy} onClick={onProbe}>
          <Radar size={13} />
          探测浏览器
        </Button>
        <Button variant="danger" disabled={busy || !status.running} onClick={onStop}>
          <Power size={13} />
          停止会话
        </Button>
      </div>

      <div className="text-[11px] muted">
        运行状态：{status.running ? '运行中' : '未运行'} · 标签页 {status.pageCount} ·
        浏览器 {status.executablePath ?? '未探测'} · CDP {status.cdpUrl ?? '无'}
      </div>
      {status.lastError ? (
        <div className="text-[11px]" style={{ color: 'var(--app-danger)' }}>
          最近错误：{status.lastError}
        </div>
      ) : null}
      {message ? <div className="text-[11px] muted">{message}</div> : null}
    </div>
  );
}

/** 「浏览器自动化」设置面板容器（负责读写后端配置）。 */
export function BrowserSettingsPanel() {
  const [config, setConfig] = useState<BrowserConfig | null>(null);
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const view = await api.getBrowserConfig();
        setConfig(view.config);
        setStatus(view.status);
      } catch (err) {
        setMessage(`读取浏览器配置失败：${(err as Error).message}`);
      }
    })();
  }, []);

  if (!config || !status) {
    return (
      <Panel title="浏览器自动化">
        <div className="text-xs muted">正在读取浏览器配置……</div>
        {message ? <div className="text-[11px]" style={{ color: 'var(--app-danger)' }}>{message}</div> : null}
      </Panel>
    );
  }

  const patch = async (next: Partial<BrowserConfig>): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const view = await api.saveBrowserConfig(next);
      setConfig(view.config);
      setStatus(view.status);
      setMessage('浏览器配置已保存');
    } catch (err) {
      setMessage(`保存失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="浏览器自动化">
      <BrowserSettingsPanelContent
        config={config}
        status={status}
        busy={busy}
        message={message}
        onToggleEnabled={(next) => void patch({ enabled: next })}
        onChangeMode={(mode) => void patch({ mode })}
        onToggleAllowLocalhost={(next) => void patch({ allowLocalhost: next })}
        onChangeCdpUrl={(url) => setConfig({ ...config, cdpUrl: url === '' ? null : url })}
        onSave={() => void patch({ cdpUrl: config.cdpUrl })}
        onProbe={() => {
          setBusy(true);
          void api
            .probeBrowser()
            .then((result) => setMessage(result.ok ? `可用：${result.detail}` : `不可用：${result.detail}`))
            .catch((err: Error) => setMessage(`探测失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
        onStop={() => {
          setBusy(true);
          void api
            .stopBrowser()
            .then((result) => {
              setStatus(result.status);
              setMessage('浏览器会话已停止');
            })
            .catch((err: Error) => setMessage(`停止失败：${err.message}`))
            .finally(() => setBusy(false));
        }}
      />
    </Panel>
  );
}
