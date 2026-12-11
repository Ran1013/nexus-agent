import { useEffect, useState } from 'react';
import { Globe, Save, TestTube2 } from 'lucide-react';
import type { WebSearchProviderId, WebToolsConfigView } from '@nexus/protocol';
import { api } from '../api';
import { Button, Field, Panel, Spinner, Toggle } from '../components/ui';

const PROVIDER_LABELS: Array<{ value: WebSearchProviderId; label: string }> = [
  { value: 'auto', label: '自动 (Auto)' },
  { value: 'duckduckgo', label: 'DuckDuckGo（免 Key）' },
  { value: 'tavily', label: 'Tavily' },
  { value: 'brave', label: 'Brave' },
  { value: 'bocha', label: '博查 Bocha' },
];

/**
 * 「联网搜索与抓取」配置面板。
 *
 * API Key 留空表示保持磁盘上的现有密钥不变（后端会对掩码回传做保护）。
 */
export function WebToolsPanel() {
  const [config, setConfig] = useState<WebToolsConfigView | null>(null);
  const [fetchEnabled, setFetchEnabled] = useState(true);
  const [searchEnabled, setSearchEnabled] = useState(true);
  const [activeProvider, setActiveProvider] = useState<WebSearchProviderId>('auto');
  const [tavilyKey, setTavilyKey] = useState('');
  const [braveKey, setBraveKey] = useState('');
  const [bochaKey, setBochaKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const view = await api.getWebTools();
        setConfig(view);
        setFetchEnabled(view.fetchEnabled);
        setSearchEnabled(view.searchEnabled);
        setActiveProvider(view.activeProvider);
      } catch {
        setMessage('联网配置读取失败');
      }
    })();
  }, []);

  const save = async (): Promise<void> => {
    setSaving(true);
    setMessage(null);
    try {
      await api.saveWebTools({
        fetchEnabled,
        searchEnabled,
        activeProvider,
        providers: {
          tavily: tavilyKey ? { apiKey: tavilyKey } : {},
          brave: braveKey ? { apiKey: braveKey } : {},
          bocha: bochaKey ? { apiKey: bochaKey } : {},
        },
      });
      setTavilyKey('');
      setBraveKey('');
      setBochaKey('');
      setConfig(await api.getWebTools());
      setMessage('联网配置已保存');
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
      const result = await api.testWebTools({ provider: activeProvider === 'auto' ? undefined : activeProvider });
      setMessage(result.ok ? `连通性正常（${result.provider ?? activeProvider}）` : `测试失败：${result.error ?? '未知错误'}`);
    } catch (err) {
      setMessage(`测试失败：${(err as Error).message}`);
    } finally {
      setTesting(false);
    }
  };

  if (!config) {
    return (
      <Panel title="联网搜索与抓取">
        <div className="flex items-center gap-2 text-xs muted">
          <Spinner />
          正在读取联网配置…
        </div>
      </Panel>
    );
  }

  return (
    <Panel title="联网搜索与抓取">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Field label="网页抓取 (web_fetch)" hint="抓取公开网页并提取正文，自动拦截内网地址">
          <div className="flex h-[34px] items-center gap-2">
            <Toggle checked={fetchEnabled} label="web_fetch 开关" onChange={setFetchEnabled} />
            <span className="text-xs muted">{fetchEnabled ? '已开启' : '已关闭'}</span>
          </div>
        </Field>
        <Field label="联网搜索 (web_search)" hint="多源分层搜索，auto 模式自动择优">
          <div className="flex h-[34px] items-center gap-2">
            <Toggle checked={searchEnabled} label="web_search 开关" onChange={setSearchEnabled} />
            <span className="text-xs muted">{searchEnabled ? '已开启' : '已关闭'}</span>
          </div>
        </Field>
        <Field label="首选搜索源" hint={`当前生效：${config.effectiveSearchProvider}`}>
          <select
            className="select"
            value={activeProvider}
            onChange={(event) => setActiveProvider(event.target.value as WebSearchProviderId)}
          >
            {PROVIDER_LABELS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </Field>

        <Field label="Tavily API Key" hint={config.providers.tavily.hasApiKey ? `已配置：${config.providers.tavily.maskedApiKey}` : '留空表示不修改'}>
          <input
            className="input font-mono"
            type="password"
            value={tavilyKey}
            placeholder="tvly-…"
            onChange={(event) => setTavilyKey(event.target.value)}
          />
        </Field>
        <Field label="Brave API Key" hint={config.providers.brave.hasApiKey ? `已配置：${config.providers.brave.maskedApiKey}` : '留空表示不修改'}>
          <input
            className="input font-mono"
            type="password"
            value={braveKey}
            placeholder="BSA…"
            onChange={(event) => setBraveKey(event.target.value)}
          />
        </Field>
        <Field label="博查 Bocha API Key" hint={config.providers.bocha.hasApiKey ? `已配置：${config.providers.bocha.maskedApiKey}` : '留空表示不修改'}>
          <input
            className="input font-mono"
            type="password"
            value={bochaKey}
            placeholder="sk-…"
            onChange={(event) => setBochaKey(event.target.value)}
          />
        </Field>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={saving} onClick={() => void save()}>
          {saving ? <Spinner /> : <Save size={13} />}
          保存联网配置
        </Button>
        <Button disabled={testing} onClick={() => void test()}>
          {testing ? <Spinner /> : <TestTube2 size={13} />}
          测试连通性
        </Button>
        <span className="flex items-center gap-1 text-[11px] muted">
          <Globe size={12} />
          内网 / 本机地址与验证码页面会被硬拦截，不会尝试绕过。
        </span>
        {message ? <span className="text-[11px] muted">{message}</span> : null}
      </div>
    </Panel>
  );
}
