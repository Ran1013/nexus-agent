import { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import type { PermissionPreset } from '@nexus/protocol';
import { useAppStore } from '../store/appStore';
import { Button, Field, Panel, Spinner, Toggle } from '../components/ui';

const PRESETS: Array<{ value: PermissionPreset; label: string }> = [
  { value: 'read-only', label: '只读' },
  { value: 'workspace-write', label: '工作区可写' },
  { value: 'danger-full-access', label: '完全访问' },
];

export function SettingsView() {
  const settings = useAppStore((s) => s.settings);
  const providers = useAppStore((s) => s.providers);
  const saveSettings = useAppStore((s) => s.saveSettings);

  const [providerId, setProviderId] = useState('');
  const [modelId, setModelId] = useState('');
  const [preset, setPreset] = useState<PermissionPreset>('workspace-write');
  const [stepBudget, setStepBudget] = useState(24);
  const [seatbeltEnabled, setSeatbeltEnabled] = useState(true);
  const [maxRounds, setMaxRounds] = useState(50);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!settings || loaded) return;
    setProviderId(settings.defaultProviderId ?? '');
    setModelId(settings.defaultModelId ?? '');
    setPreset(settings.defaultPermissionPreset);
    setStepBudget(settings.stepBudget);
    setSeatbeltEnabled(settings.seatbeltEnabled);
    setMaxRounds(settings.defaultMaxRounds);
    setLoaded(true);
  }, [settings, loaded]);

  const models =
    providers.find((provider) => provider.id === providerId)?.models ??
    (providerId ? [] : providers.flatMap((provider) => provider.models));

  const save = async () => {
    setSaving(true);
    await saveSettings({
      defaultProviderId: providerId || null,
      defaultModelId: modelId || null,
      defaultPermissionPreset: preset,
      stepBudget: Math.max(1, Math.round(stepBudget)),
      seatbeltEnabled,
      defaultMaxRounds: Math.max(1, Math.round(maxRounds)),
    });
    setSaving(false);
  };

  if (!settings) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm muted">
        <Spinner />
        正在加载全局设置…
      </div>
    );
  }

  return (
    <div className="scroll-thin flex-1 overflow-y-auto p-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <Panel title="默认模型">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label="默认提供商">
              <select
                className="select"
                value={providerId}
                onChange={(event) => {
                  setProviderId(event.target.value);
                  setModelId('');
                }}
              >
                <option value="">（不指定）</option>
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name}（{provider.id}）
                  </option>
                ))}
              </select>
            </Field>
            <Field label="默认模型">
              <select
                className="select"
                value={modelId}
                onChange={(event) => setModelId(event.target.value)}
              >
                <option value="">（不指定）</option>
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name ?? model.id}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </Panel>

        <Panel title="执行与安全">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label="默认权限预设">
              <select
                className="select"
                value={preset}
                onChange={(event) => setPreset(event.target.value as PermissionPreset)}
              >
                {PRESETS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="单轮步数预算" hint="超出后本轮自动结束">
              <input
                className="input"
                type="number"
                min={1}
                value={stepBudget}
                onChange={(event) => setStepBudget(Number(event.target.value))}
              />
            </Field>
            <Field label="默认 Goal 最大轮次">
              <input
                className="input"
                type="number"
                min={1}
                value={maxRounds}
                onChange={(event) => setMaxRounds(Number(event.target.value))}
              />
            </Field>
            <Field label="Seatbelt 沙箱" hint="开启后命令在受限沙箱中执行">
              <div className="flex h-[34px] items-center gap-2">
                <Toggle
                  checked={seatbeltEnabled}
                  label="Seatbelt 沙箱开关"
                  onChange={setSeatbeltEnabled}
                />
                <span className="text-xs muted">{seatbeltEnabled ? '已开启' : '已关闭'}</span>
              </div>
            </Field>
          </div>
        </Panel>

        <div>
          <Button variant="primary" disabled={saving} onClick={() => void save()}>
            {saving ? <Spinner /> : <Save size={13} />}
            保存设置
          </Button>
        </div>
      </div>
    </div>
  );
}
