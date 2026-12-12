import { useState } from 'react';
import { CheckCircle2, Compass, Cpu, FolderTree, Rocket } from 'lucide-react';
import type { ProviderView } from '@nexus/protocol';
import { api } from '../api';
import { Button, Field, Panel } from './ui';

/**
 * V11：首次启动引导向导。
 *
 * 三步轻量引导：
 * 1. 配置首个模型提供方（OpenAI 兼容 / Anthropic），可一键测试连通；
 * 2. 确认默认工作目录与常用能力速览；
 * 3. 完成引导进入对话（写入 `onboardingCompleted: true`）。
 *
 * 内容组件与容器分离，便于纯 SSR 测试。
 */

export const ONBOARDING_STEPS = ['provider', 'workspace', 'done'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingProviderForm {
  name: string;
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  models: string;
}

export interface OnboardingWizardContentProps {
  step: OnboardingStep;
  form: OnboardingProviderForm;
  providers: ProviderView[];
  workspacePath: string;
  busy: boolean;
  message: string | null;
  error: string | null;
  onChangeForm: (patch: Partial<OnboardingProviderForm>) => void;
  onChangeWorkspace: (value: string) => void;
  onSaveProvider: () => void;
  onTestProvider: () => void;
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
  onFinish: () => void;
}

/** 常用能力速览（第二步展示）。 */
export const ONBOARDING_CAPABILITIES: Array<{ name: string; detail: string }> = [
  { name: '飞书通道', detail: '把 Agent 接入飞书群聊，支持卡片交互与审批推送。' },
  { name: '浏览器 CDP', detail: '纯 TypeScript 驱动本机 Chrome，做网页巡检与前端验收。' },
  { name: '离线知识库', detail: '纯 TS BM25 倒排索引，本地文档检索，零公网依赖。' },
  { name: '定时任务', detail: 'Cron 调度 + 主动推送，支持失败重试与运行历史。' },
];

export function OnboardingWizardContent({
  step,
  form,
  providers,
  workspacePath,
  busy,
  message,
  error,
  onChangeForm,
  onChangeWorkspace,
  onSaveProvider,
  onTestProvider,
  onNext,
  onBack,
  onSkip,
  onFinish,
}: OnboardingWizardContentProps) {
  return (
    <div className="flex flex-col gap-4">
      <ol className="flex items-center gap-2 text-[11px] muted">
        <li className={step === 'provider' ? 'font-semibold' : ''}>1 · 配置模型</li>
        <li>—</li>
        <li className={step === 'workspace' ? 'font-semibold' : ''}>2 · 工作区与能力</li>
        <li>—</li>
        <li className={step === 'done' ? 'font-semibold' : ''}>3 · 完成</li>
      </ol>

      {step === 'provider' ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Cpu size={15} />
            配置你的第一个模型提供方
          </div>
          <Field label="显示名称">
            <input
              type="text"
              value={form.name}
              onChange={(e) => onChangeForm({ name: e.target.value })}
              aria-label="提供方名称"
              className="rounded border px-2 py-1 text-xs"
              placeholder="我的模型"
            />
          </Field>
          <Field label="协议">
            <select
              value={form.protocol}
              onChange={(e) =>
                onChangeForm({ protocol: e.target.value as 'openai' | 'anthropic' })
              }
              aria-label="协议"
              className="rounded border px-2 py-1 text-xs"
            >
              <option value="openai">OpenAI 兼容</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </Field>
          <Field label="Base URL">
            <input
              type="text"
              value={form.baseUrl}
              onChange={(e) => onChangeForm({ baseUrl: e.target.value })}
              aria-label="Base URL"
              className="rounded border px-2 py-1 text-xs"
              placeholder="https://api.openai.com/v1"
            />
          </Field>
          <Field label="API Key" hint="密钥会以 nx1: 密文落盘，界面永不回显明文。">
            <input
              type="password"
              value={form.apiKey}
              onChange={(e) => onChangeForm({ apiKey: e.target.value })}
              aria-label="API Key"
              className="rounded border px-2 py-1 text-xs"
            />
          </Field>
          <Field label="模型 ID" hint="多个模型用逗号分隔。">
            <input
              type="text"
              value={form.models}
              onChange={(e) => onChangeForm({ models: e.target.value })}
              aria-label="模型 ID"
              className="rounded border px-2 py-1 text-xs"
              placeholder="gpt-4o-mini"
            />
          </Field>
          <div className="flex items-center gap-2">
            <Button variant="primary" disabled={busy} onClick={onSaveProvider}>
              保存提供方
            </Button>
            <Button disabled={busy} onClick={onTestProvider}>
              测试连通
            </Button>
          </div>
          {providers.length > 0 ? (
            <div className="text-[11px] muted">
              已配置 {providers.length} 个提供方：{providers.map((p) => p.name).join('、')}
            </div>
          ) : null}
        </div>
      ) : null}

      {step === 'workspace' ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <FolderTree size={15} />
            默认工作目录与核心能力
          </div>
          <Field label="默认工作目录" hint="Agent 的默认读写根目录（受 PathFence 围栏保护）。">
            <input
              type="text"
              value={workspacePath}
              onChange={(e) => onChangeWorkspace(e.target.value)}
              aria-label="默认工作目录"
              className="rounded border px-2 py-1 text-xs"
              placeholder="/Users/you/projects"
            />
          </Field>
          <div className="flex flex-col gap-1.5">
            {ONBOARDING_CAPABILITIES.map((cap) => (
              <div key={cap.name} className="panel-flat p-2.5">
                <div className="text-xs font-medium">{cap.name}</div>
                <div className="text-[11px] muted">{cap.detail}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {step === 'done' ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Rocket size={15} />
            准备就绪
          </div>
          <div className="flex items-center gap-2 text-xs">
            <CheckCircle2 size={14} />
            模型提供方已配置，对话、工具与技能插件工作台均可直接使用。
          </div>
        </div>
      ) : null}

      {message ? <div className="text-[11px] muted">{message}</div> : null}
      {error ? (
        <div className="text-[11px]" style={{ color: 'var(--app-danger)' }}>
          {error}
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        {step !== 'provider' ? (
          <Button disabled={busy} onClick={onBack}>
            上一步
          </Button>
        ) : null}
        {step === 'provider' ? (
          <Button variant="primary" disabled={busy} onClick={onNext}>
            下一步
          </Button>
        ) : null}
        {step === 'workspace' ? (
          <Button variant="primary" disabled={busy} onClick={onNext}>
            下一步
          </Button>
        ) : null}
        {step === 'done' ? (
          <Button variant="primary" disabled={busy} onClick={onFinish}>
            <Compass size={13} />
            完成并进入对话
          </Button>
        ) : null}
        <div className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onSkip}>
          跳过引导
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 容器组件                                                            */
/* ------------------------------------------------------------------ */

export interface OnboardingWizardProps {
  providers: ProviderView[];
  /** 完成引导时回调（写入 onboardingCompleted）。 */
  onComplete: () => void | Promise<void>;
  /** 跳过引导时回调。 */
  onSkip?: () => void | Promise<void>;
}

export function OnboardingWizard({ providers, onComplete, onSkip }: OnboardingWizardProps) {
  const [step, setStep] = useState<OnboardingStep>('provider');
  const [form, setForm] = useState<OnboardingProviderForm>({
    name: '我的模型',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    models: '',
  });
  const [workspacePath, setWorkspacePath] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const providerId = 'onboarding-provider';

  const saveProvider = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await api.upsertModel({
        id: providerId,
        name: form.name.trim() || '我的模型',
        protocol: form.protocol,
        baseUrl: form.baseUrl.trim(),
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        models: form.models
          .split(/[\n,]+/)
          .map((m) => m.trim())
          .filter(Boolean)
          .map((id) => ({ id })),
      });
      setMessage('提供方已保存');
    } catch (err) {
      setError(`保存失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const testProvider = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const modelId = form.models
        .split(/[\n,]+/)
        .map((m) => m.trim())
        .filter(Boolean)[0];
      const res = await api.testModel({ providerId, modelId });
      if (res.ok) setMessage(res.message ?? '连接正常');
      else setError(res.error ?? res.message ?? '连接失败');
    } catch (err) {
      setError(`测试失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="首次启动引导">
      <OnboardingWizardContent
        step={step}
        form={form}
        providers={providers}
        workspacePath={workspacePath}
        busy={busy}
        message={message}
        error={error}
        onChangeForm={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
        onChangeWorkspace={setWorkspacePath}
        onSaveProvider={() => void saveProvider()}
        onTestProvider={() => void testProvider()}
        onNext={() => setStep(step === 'provider' ? 'workspace' : 'done')}
        onBack={() => setStep(step === 'done' ? 'workspace' : 'provider')}
        onSkip={() => void onSkip?.()}
        onFinish={() => void onComplete()}
      />
    </Panel>
  );
}
