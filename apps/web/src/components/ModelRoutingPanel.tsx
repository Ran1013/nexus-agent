import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { Save, Wallet } from 'lucide-react';
import type { BudgetConfig, ModelRoutingConfig, ModelSlot } from '@nexus/protocol';
import { useAppStore } from '../store/appStore';
import { Button, Field, Panel, Spinner } from './ui';

/**
 * V5「模型路由与单价」配置面板。
 *
 * - 角色槽位：fast（只读子 Agent / 压缩 / 复盘）、reasoning（/plan 规划）、fallback（故障备用）；
 * - 预算上限：单会话费用、单会话 Token、每日全局费用与软告警比例；
 * - 模型单价：在现有模型列表处填写输入 / 输出 / 缓存单价（USD / 100 万 Token）。
 */
export function ModelRoutingPanel() {
  const settings = useAppStore((s) => s.settings);
  const providers = useAppStore((s) => s.providers);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const saveProviderPrices = useAppStore((s) => s.saveProviderPrices);
  const pushToast = useAppStore((s) => s.pushToast);

  const [routing, setRouting] = useState<ModelRoutingConfig>({
    fast: null,
    reasoning: null,
    fallback: null,
  });
  const [budget, setBudget] = useState<BudgetConfig>({
    sessionCostLimitUsd: null,
    sessionTokenLimit: null,
    dailyCostLimitUsd: null,
    warningThreshold: 0.8,
  });
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!settings || loaded) return;
    setRouting({
      fast: settings.modelRouting?.fast ?? null,
      reasoning: settings.modelRouting?.reasoning ?? null,
      fallback: settings.modelRouting?.fallback ?? null,
    });
    setBudget({
      sessionCostLimitUsd: settings.budget?.sessionCostLimitUsd ?? null,
      sessionTokenLimit: settings.budget?.sessionTokenLimit ?? null,
      dailyCostLimitUsd: settings.budget?.dailyCostLimitUsd ?? null,
      warningThreshold: settings.budget?.warningThreshold ?? 0.8,
    });
    setLoaded(true);
  }, [settings, loaded]);

  /** 槽位下拉选项：跟随主模型 / 不启用 / 各 Provider 的模型。 */
  const slotOptions = useMemo(() => {
    const out: { value: string; label: string }[] = [{ value: '', label: '（跟随主模型 / 不启用）' }];
    for (const provider of providers) {
      for (const model of provider.models) {
        out.push({
          value: `${provider.id}::${model.id}`,
          label: `${provider.name} / ${model.name ?? model.id}`,
        });
      }
    }
    return out;
  }, [providers]);

  const slotValue = (slot: ModelSlot | null): string =>
    slot ? `${slot.providerId}::${slot.modelId}` : '';

  const setSlot = (key: 'fast' | 'reasoning' | 'fallback', value: string): void => {
    setRouting((prev) => ({
      ...prev,
      [key]: value.length === 0 ? null : { providerId: value.split('::')[0] as string, modelId: value.split('::')[1] as string },
    }));
  };

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      await saveSettings({ modelRouting: routing, budget });
      pushToast('success', '模型路由与预算配置已保存。');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const renderSlot = (
    key: 'fast' | 'reasoning' | 'fallback',
    label: string,
    hint: string,
  ): ReactElement => (
    <Field label={label} hint={hint}>
      <select
        className="select"
        value={slotValue(routing[key] ?? null)}
        onChange={(event) => setSlot(key, event.target.value)}
      >
        {slotOptions.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </Field>
  );

  const renderPriceInput = (
    providerId: string,
    modelId: string,
    field: 'inputPricePer1M' | 'outputPricePer1M' | 'cacheReadPricePer1M',
    label: string,
  ): ReactElement => {
    const provider = providers.find((p) => p.id === providerId);
    const model = provider?.models.find((m) => m.id === modelId);
    const current = model?.[field];
    return (
      <Field label={label}>
        <input
          className="input"
          type="number"
          min={0}
          step="0.0001"
          value={current ?? ''}
          placeholder="留空则使用内置参考价"
          onChange={(event) => {
            const raw = event.target.value.trim();
            const value = raw.length === 0 ? undefined : Number(raw);
            if (!provider) return;
            void saveProviderPrices({
              ...provider,
              models: provider.models.map((m) =>
                m.id === modelId ? { ...m, [field]: value } : m,
              ),
            });
          }}
        />
      </Field>
    );
  };

  if (!settings) {
    return (
      <div className="flex items-center justify-center gap-2 text-sm muted">
        <Spinner />
        正在加载配置…
      </div>
    );
  }

  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          <Wallet size={14} />
          模型路由与预算
        </span>
      }
      actions={
        <Button variant="primary" disabled={saving} onClick={() => void save()}>
          {saving ? <Spinner /> : <Save size={13} />}
          保存
        </Button>
      }
    >
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {renderSlot('fast', 'fast 槽位', '只读子 Agent / 上下文压缩 / 自动复盘使用的快速模型')}
        {renderSlot('reasoning', 'reasoning 槽位', '/plan 规划生成阶段使用的强推理模型')}
        {renderSlot('fallback', 'fallback 槽位', '主模型 429 / 5xx / 超时时自动切换的备用模型')}

        <Field label="单会话费用上限（USD）" hint="留空表示不限制">
          <input
            className="input"
            type="number"
            min={0}
            step="0.01"
            value={budget.sessionCostLimitUsd ?? ''}
            placeholder="不限制"
            onChange={(event) =>
              setBudget({
                ...budget,
                sessionCostLimitUsd:
                  event.target.value.trim().length === 0 ? null : Number(event.target.value),
              })
            }
          />
        </Field>
        <Field label="单会话 Token 上限" hint="留空表示不限制">
          <input
            className="input"
            type="number"
            min={0}
            step={1000}
            value={budget.sessionTokenLimit ?? ''}
            placeholder="不限制"
            onChange={(event) =>
              setBudget({
                ...budget,
                sessionTokenLimit:
                  event.target.value.trim().length === 0 ? null : Math.round(Number(event.target.value)),
              })
            }
          />
        </Field>
        <Field label="每日全局费用上限（USD）" hint="按本地日历日统计，留空表示不限制">
          <input
            className="input"
            type="number"
            min={0}
            step="0.01"
            value={budget.dailyCostLimitUsd ?? ''}
            placeholder="不限制"
            onChange={(event) =>
              setBudget({
                ...budget,
                dailyCostLimitUsd:
                  event.target.value.trim().length === 0 ? null : Number(event.target.value),
              })
            }
          />
        </Field>
        <Field label="软告警比例" hint="默认 0.8（80% 时预警，100% 时优雅暂停）">
          <input
            className="input"
            type="number"
            min={0.1}
            max={0.99}
            step={0.05}
            value={budget.warningThreshold}
            onChange={(event) =>
              setBudget({ ...budget, warningThreshold: Number(event.target.value) })
            }
          />
        </Field>
      </div>

      <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--app-border)' }}>
        <div className="mb-2 text-[11px] font-medium uppercase tracking-wide muted">
          模型单价（USD / 100 万 Token，留空则使用内置参考价表）
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {providers.map((provider) =>
            provider.models.map((model) => (
              <div
                key={`${provider.id}::${model.id}`}
                className="rounded-lg border p-2"
                style={{ borderColor: 'var(--app-border)' }}
              >
                <div className="mb-1 font-mono text-[11px]">
                  {provider.name} / {model.name ?? model.id}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {renderPriceInput(provider.id, model.id, 'inputPricePer1M', '输入')}
                  {renderPriceInput(provider.id, model.id, 'outputPricePer1M', '输出')}
                  {renderPriceInput(provider.id, model.id, 'cacheReadPricePer1M', '缓存命中')}
                </div>
              </div>
            )),
          )}
        </div>
      </div>
    </Panel>
  );
}
