import { useEffect, useState } from 'react';
import { Loader2, Plug, Server, Trash2 } from 'lucide-react';
import type { SshProfileView } from '@nexus/protocol';
import { api, ApiError } from '../api';
import { useAppStore } from '../store/appStore';
import { Button, EmptyState, Field, Panel } from './ui';

interface SshForm {
  id: string;
  name: string;
  host: string;
  port: string;
  username: string;
  authMode: 'agent' | 'keyFile' | 'pastedKey';
  keyFilePath: string;
  privateKey: string;
  defaultWorkspacePath: string;
  connectTimeoutSec: string;
}

const EMPTY_FORM: SshForm = {
  id: '',
  name: '',
  host: '',
  port: '22',
  username: '',
  authMode: 'agent',
  keyFilePath: '',
  privateKey: '',
  defaultWorkspacePath: '~',
  connectTimeoutSec: '15',
};

/**
 * 「远程 SSH 主机」配置面板。
 *
 * 安全红线：粘贴的 PEM 私钥由内核加密存储，**绝不**回显明文；
 * 已存私钥只显示掩码，留空即保留原值。
 */
export function SshProfilesPanel() {
  const profiles = useAppStore((s) => s.sshProfiles);
  const loadSshProfiles = useAppStore((s) => s.loadSshProfiles);
  const pushToast = useAppStore((s) => s.pushToast);

  const [form, setForm] = useState<SshForm>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  useEffect(() => {
    void loadSshProfiles();
  }, [loadSshProfiles]);

  const patch = (next: Partial<SshForm>): void =>
    setForm((prev) => ({ ...prev, ...next }));

  const submit = async (): Promise<void> => {
    if (!form.id.trim() || !form.host.trim()) {
      pushToast('error', '主机档案 ID 与主机名不能为空。');
      return;
    }
    setBusy(true);
    try {
      await api.saveSshProfile(form.id.trim(), {
        id: form.id.trim(),
        name: form.name.trim() || form.id.trim(),
        host: form.host.trim(),
        port: Number(form.port) || 22,
        username: form.username.trim() || undefined,
        authMode: form.authMode,
        keyFilePath: form.authMode === 'keyFile' ? form.keyFilePath : undefined,
        // 留空表示不修改已存私钥
        privateKey: form.authMode === 'pastedKey' && form.privateKey.trim()
          ? form.privateKey
          : undefined,
        defaultWorkspacePath: form.defaultWorkspacePath || '~',
        connectTimeoutSec: Number(form.connectTimeoutSec) || 15,
      });
      pushToast('success', `已保存 SSH 主机档案 ${form.id.trim()}。`);
      setForm(EMPTY_FORM);
      await loadSshProfiles();
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const test = async (profile: SshProfileView): Promise<void> => {
    setTestingId(profile.id);
    try {
      const result = await api.testSshProfile(profile.id);
      if (result.ok) {
        pushToast('success', `连接成功：${result.uname ?? ''} ${result.remoteHome ?? ''}`.trim());
      } else {
        pushToast('error', `连接失败：${result.error ?? '未知错误'}`);
      }
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setTestingId(null);
    }
  };

  const remove = async (profile: SshProfileView): Promise<void> => {
    try {
      await api.removeSshProfile(profile.id);
      pushToast('success', `已删除 SSH 主机档案 ${profile.id}。`);
      await loadSshProfiles();
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    }
  };

  return (
    <Panel
      title={
        <>
          <Server size={13} className="mr-1 inline" />
          远程 SSH 主机
        </>
      }
      bodyClassName="space-y-3"
    >
      {profiles.length === 0 ? (
        <EmptyState
          icon={<Server size={20} />}
          title="尚未配置 SSH 主机"
          description="添加后即可在新建会话时选择「远程 SSH 主机」，把会话直接绑定到远端 Linux 服务器。"
        />
      ) : (
        <div className="space-y-2">
          {profiles.map((profile) => (
            <div
              key={profile.id}
              className="flex items-center gap-2 rounded-lg border px-3 py-2"
              style={{ borderColor: 'var(--app-border)' }}
            >
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold">
                  {profile.name}
                  <span className="ml-2 font-mono text-[10px] muted">{profile.id}</span>
                </div>
                <div className="truncate font-mono text-[11px] muted">
                  {profile.username ? `${profile.username}@` : ''}
                  {profile.host}:{profile.port} · 认证={profile.authMode} · 目录=
                  {profile.defaultWorkspacePath}
                  {profile.hasPrivateKey
                    ? ` · 私钥=${profile.maskedPrivateKey ?? '已配置'}`
                    : ''}
                </div>
              </div>
              <Button
                variant="ghost"
                className="px-2 py-1 text-[11px]"
                onClick={() => void test(profile)}
              >
                {testingId === profile.id ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Plug size={12} />
                )}
                测试
              </Button>
              <Button
                variant="ghost"
                className="px-2 py-1 text-[11px]"
                style={{ color: 'var(--app-danger)' }}
                onClick={() => void remove(profile)}
              >
                <Trash2 size={12} />
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-lg border p-3" style={{ borderColor: 'var(--app-border)' }}>
        <div className="mb-2 text-xs font-semibold">新增 / 更新主机档案</div>
        <div className="grid gap-2 md:grid-cols-2">
          <Field label="档案 ID">
            <input
              className="input"
              value={form.id}
              onChange={(e) => patch({ id: e.target.value })}
              placeholder="prod"
            />
          </Field>
          <Field label="显示名称">
            <input
              className="input"
              value={form.name}
              onChange={(e) => patch({ name: e.target.value })}
              placeholder="生产机"
            />
          </Field>
          <Field label="主机名 / IP" hint="禁止以 - 开头，禁止包含冒号或空白">
            <input
              className="input"
              value={form.host}
              onChange={(e) => patch({ host: e.target.value })}
              placeholder="10.0.1.8"
            />
          </Field>
          <Field label="端口">
            <input
              className="input"
              value={form.port}
              onChange={(e) => patch({ port: e.target.value })}
              placeholder="22"
            />
          </Field>
          <Field label="用户名">
            <input
              className="input"
              value={form.username}
              onChange={(e) => patch({ username: e.target.value })}
              placeholder="ubuntu"
            />
          </Field>
          <Field label="默认远端目录">
            <input
              className="input"
              value={form.defaultWorkspacePath}
              onChange={(e) => patch({ defaultWorkspacePath: e.target.value })}
              placeholder="~/app"
            />
          </Field>
          <Field label="认证方式">
            <select
              className="select"
              value={form.authMode}
              onChange={(e) => patch({ authMode: e.target.value as SshForm['authMode'] })}
            >
              <option value="agent">SSH Agent / ~/.ssh/config 别名</option>
              <option value="keyFile">本机密钥文件路径</option>
              <option value="pastedKey">粘贴 PEM 私钥（加密存储）</option>
            </select>
          </Field>
          <Field label="连接超时（秒）">
            <input
              className="input"
              value={form.connectTimeoutSec}
              onChange={(e) => patch({ connectTimeoutSec: e.target.value })}
              placeholder="15"
            />
          </Field>
        </div>

        {form.authMode === 'keyFile' ? (
          <div className="mt-2">
            <Field label="本机私钥路径" hint="支持 ~ 展开，例如 ~/.ssh/id_ed25519">
              <input
                className="input"
                value={form.keyFilePath}
                onChange={(e) => patch({ keyFilePath: e.target.value })}
                placeholder="~/.ssh/id_ed25519"
              />
            </Field>
          </div>
        ) : null}

        {form.authMode === 'pastedKey' ? (
          <div className="mt-2">
            <Field
              label="PEM 私钥"
              hint="加密存储，绝不明文回显；留空表示保留已存私钥"
            >
              <textarea
                className="textarea font-mono text-[11px]"
                rows={4}
                value={form.privateKey}
                onChange={(e) => patch({ privateKey: e.target.value })}
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              />
            </Field>
          </div>
        ) : null}

        <div className="mt-3 flex justify-end">
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? <Loader2 size={13} className="spin" /> : null}
            保存主机档案
          </Button>
        </div>
      </div>
    </Panel>
  );
}
