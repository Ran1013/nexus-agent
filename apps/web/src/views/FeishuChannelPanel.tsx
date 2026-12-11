import { useEffect, useState } from 'react';
import { Bot, Plus, Save, ShieldCheck, Trash2, TestTube2 } from 'lucide-react';
import type { FeishuChannelView } from '@nexus/protocol';
import { api, type ChannelStatusSnapshot } from '../api';
import { Button, Field, Panel, Spinner, Toggle } from '../components/ui';

const STATE_LABELS: Record<ChannelStatusSnapshot['state'], string> = {
  disabled: '未启用',
  connecting: '连接中',
  connected: '已连接',
  error: '连接异常',
};

/**
 * 「远程通道（飞书机器人）」配置面板。
 *
 * 包含：开关、域名切换、App ID / App Secret（掩码保护）、白名单增删、
 * 最近被拦截访问者一键加白、Cron 与 /goal 推送开关、连接状态与测试连接。
 */
export function FeishuChannelPanel() {
  const [view, setView] = useState<FeishuChannelView | null>(null);
  const [status, setStatus] = useState<ChannelStatusSnapshot | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [domain, setDomain] = useState<'feishu' | 'lark'>('feishu');
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [allowedInput, setAllowedInput] = useState('');
  const [allowedOpenIds, setAllowedOpenIds] = useState<string[]>([]);
  const [notifyChatId, setNotifyChatId] = useState('');
  const [pushCronResults, setPushCronResults] = useState(true);
  const [pushGoalUpdates, setPushGoalUpdates] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    try {
      const overview = await api.getChannels();
      const feishu = overview.feishu;
      setView(feishu);
      setStatus(overview.statuses.find((s) => s.id === 'feishu') ?? null);
      setEnabled(feishu.enabled);
      setDomain(feishu.domain);
      setAppId(feishu.appId);
      setAllowedOpenIds(feishu.allowedOpenIds);
      setNotifyChatId(feishu.notifyChatId ?? '');
      setPushCronResults(feishu.pushCronResults);
      setPushGoalUpdates(feishu.pushGoalUpdates);
    } catch {
      setMessage('通道配置读取失败');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const save = async (): Promise<void> => {
    setSaving(true);
    setMessage(null);
    try {
      await api.saveFeishuChannel({
        enabled,
        domain,
        appId,
        ...(appSecret ? { appSecret } : {}),
        allowedOpenIds,
        notifyChatId: notifyChatId || null,
        pushCronResults,
        pushGoalUpdates,
      });
      setAppSecret('');
      await load();
      setMessage('飞书通道配置已保存');
    } catch (err) {
      setMessage(`保存失败：${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const test = async (): Promise<void> => {
    setTesting(true);
    setMessage(null);
    try {
      const result = await api.testFeishuChannel();
      setMessage(
        result.ok
          ? `连接成功${result.botName ? `：${result.botName}` : ''}`
          : `连接失败：${result.error ?? '未知错误'}`,
      );
    } catch (err) {
      setMessage(`测试失败：${(err as Error).message}`);
    } finally {
      setTesting(false);
    }
  };

  const addAllowed = (openId: string): void => {
    const value = openId.trim();
    if (!value) return;
    if (allowedOpenIds.includes(value)) return;
    setAllowedOpenIds((prev) => [...prev, value]);
    setAllowedInput('');
  };

  if (!view) {
    return (
      <Panel title="远程通道（飞书机器人）">
        <div className="flex items-center gap-2 text-xs muted">
          <Spinner />
          正在读取通道配置…
        </div>
      </Panel>
    );
  }

  const rejected = status?.recentRejectedSenders ?? [];

  return (
    <Panel title="远程通道（飞书机器人）">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Field label="启用通道" hint="启用后守护进程会建立飞书长连接（无需公网 IP）">
          <div className="flex h-[34px] items-center gap-2">
            <Toggle checked={enabled} label="飞书通道开关" onChange={setEnabled} />
            <span className="text-xs muted">{enabled ? '已启用' : '未启用'}</span>
          </div>
        </Field>
        <Field label="域名">
          <select
            className="select"
            value={domain}
            onChange={(event) => setDomain(event.target.value as 'feishu' | 'lark')}
          >
            <option value="feishu">飞书（feishu.cn）</option>
            <option value="lark">Lark（larksuite.com）</option>
          </select>
        </Field>
        <Field label="App ID">
          <input
            className="input font-mono"
            value={appId}
            placeholder="cli_xxx"
            onChange={(event) => setAppId(event.target.value)}
          />
        </Field>
        <Field
          label="App Secret"
          hint={view.hasAppSecret ? `已配置：${view.maskedAppSecret}` : '留空表示保持现有密钥不变'}
        >
          <input
            className="input font-mono"
            type="password"
            value={appSecret}
            placeholder="••••••"
            onChange={(event) => setAppSecret(event.target.value)}
          />
        </Field>
        <Field label="主动推送目标 chat_id" hint="定时任务等无绑定会话时的推送目标">
          <input
            className="input font-mono"
            value={notifyChatId}
            placeholder="oc_xxx"
            onChange={(event) => setNotifyChatId(event.target.value)}
          />
        </Field>
        <Field label="Cron 结果推送">
          <div className="flex h-[34px] items-center gap-2">
            <Toggle
              checked={pushCronResults}
              label="Cron 推送开关"
              onChange={setPushCronResults}
            />
            <span className="text-xs muted">{pushCronResults ? '已开启' : '已关闭'}</span>
          </div>
        </Field>
        <Field label="/goal 状态推送">
          <div className="flex h-[34px] items-center gap-2">
            <Toggle
              checked={pushGoalUpdates}
              label="Goal 推送开关"
              onChange={setPushGoalUpdates}
            />
            <span className="text-xs muted">{pushGoalUpdates ? '已开启' : '已关闭'}</span>
          </div>
        </Field>
      </div>

      <div className="mt-3">
        <div className="mb-1 text-[11px] muted">
          白名单 Open ID（为空时拒绝一切访问）
        </div>
        <div className="flex flex-wrap gap-1.5">
          {allowedOpenIds.map((openId) => (
            <span key={openId} className="chip inline-flex items-center gap-1 font-mono">
              {openId}
              <button
                type="button"
                aria-label={`移除 ${openId}`}
                onClick={() =>
                  setAllowedOpenIds((prev) => prev.filter((item) => item !== openId))
                }
              >
                <Trash2 size={10} />
              </button>
            </span>
          ))}
          {allowedOpenIds.length === 0 ? (
            <span className="text-[11px]" style={{ color: 'var(--app-warn)' }}>
              尚未配置任何白名单，飞书端的一切访问都会被拒绝。
            </span>
          ) : null}
        </div>
        <div className="mt-2 flex items-center gap-2">
          <input
            className="input font-mono"
            value={allowedInput}
            placeholder="ou_xxx"
            onChange={(event) => setAllowedInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addAllowed(allowedInput);
              }
            }}
          />
          <Button onClick={() => addAllowed(allowedInput)}>
            <Plus size={13} />
            加入白名单
          </Button>
        </div>
      </div>

      {rejected.length > 0 ? (
        <div className="mt-3 rounded-lg border p-2" style={{ borderColor: 'var(--app-warn)' }}>
          <div className="mb-1 flex items-center gap-1 text-[11px]" style={{ color: 'var(--app-warn)' }}>
            <ShieldCheck size={12} />
            最近被拦截的访问者
          </div>
          <div className="flex flex-wrap gap-1.5">
            {rejected.map((sender) => (
              <span key={sender.senderId} className="chip inline-flex items-center gap-1 font-mono">
                {sender.senderId}
                <button
                  type="button"
                  onClick={() => addAllowed(sender.senderId)}
                  title="一键加入白名单"
                >
                  <Plus size={10} />
                </button>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={saving} onClick={() => void save()}>
          {saving ? <Spinner /> : <Save size={13} />}
          保存通道配置
        </Button>
        <Button disabled={testing} onClick={() => void test()}>
          {testing ? <Spinner /> : <TestTube2 size={13} />}
          测试连接
        </Button>
        <span className="flex items-center gap-1 text-[11px] muted">
          <Bot size={12} />
          连接状态：{status ? STATE_LABELS[status.state] : '未知'}
          {status?.lastError ? `（${status.lastError}）` : ''}
          {status?.boundSessions !== undefined ? ` · 绑定会话 ${status.boundSessions}` : ''}
        </span>
        {message ? <span className="text-[11px] muted">{message}</span> : null}
      </div>
    </Panel>
  );
}
