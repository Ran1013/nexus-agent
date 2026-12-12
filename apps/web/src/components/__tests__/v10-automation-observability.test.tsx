import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ContextBudgetSnapshot,
  CronRunRecord,
  CronTask,
  DraftDetail,
  MemoryConflict,
  WebhookView,
} from '@nexus/protocol';
import {
  ContextMeterBarContent,
  contextMeterColor,
  contextWarningLabel,
} from '../ContextMeterBar';
import {
  CronWorkbenchContent,
  CRON_PRESETS,
  runStatusColor,
  triggerSourceLabel,
} from '../CronWorkbenchPanel';
import { DraftCard } from '../DraftCard';

/**
 * V10 Web 回归测试：巡检工作台、上下文水位条、记忆冲突告警。
 *
 * 纯 SSR 静态渲染（零 DOM 依赖），覆盖水位分级、运行历史、Webhook 脱敏与冲突提示。
 */

function task(overrides: Partial<CronTask> = {}): CronTask {
  return {
    id: 'task-1',
    name: '每日巡检',
    cronExpr: '0 9 * * *',
    prompt: '检查工作区状态',
    workspacePath: null,
    sessionId: null,
    permissionPreset: 'workspace-write',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastRunAt: null,
    lastStatus: null,
    lastDurationMs: null,
    lastMessage: null,
    maxRetries: 1,
    retryDelayMs: 5000,
    delivery: { mode: 'none' },
    ...overrides,
  };
}

function runRecord(overrides: Partial<CronRunRecord> = {}): CronRunRecord {
  return {
    runId: 'run-1',
    taskId: 'task-1',
    triggerSource: 'schedule',
    startedAt: '2026-01-01T09:00:00.000Z',
    finishedAt: '2026-01-01T09:00:01.000Z',
    durationMs: 1000,
    status: 'success',
    attempts: 1,
    sessionId: 'session-1',
    summary: '巡检完成',
    deliveredTo: 'none',
    deliveryRef: null,
    error: null,
    ...overrides,
  };
}

function webhook(overrides: Partial<WebhookView> = {}): WebhookView {
  return {
    id: 'wh_0123456789abcdef',
    name: 'CI 触发器',
    enabled: true,
    promptTemplate: '请处理：{{payload}}',
    workspacePath: null,
    permissionPreset: 'workspace-write',
    delivery: { mode: 'none' },
    rateLimitPerMin: 10,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    hasSecret: true,
    maskedSecret: '***mnop',
    ...overrides,
  };
}

function snapshot(overrides: Partial<ContextBudgetSnapshot> = {}): ContextBudgetSnapshot {
  return {
    estimatedTokens: 500,
    contextWindow: 1000,
    utilization: 0.5,
    warningLevel: 'ok',
    messageCount: 10,
    compactedCount: 0,
    lastCompactedAt: null,
    ...overrides,
  };
}

function conflict(overrides: Partial<MemoryConflict> = {}): MemoryConflict {
  return {
    kind: 'contradiction',
    existingLine: '测试框架: jest',
    proposedLine: '测试框架: vitest',
    reason: '同键「测试框架」的取值冲突',
    ...overrides,
  };
}

function draft(overrides: Partial<DraftDetail> = {}): DraftDetail {
  return {
    id: 'draft-1',
    kind: 'memory',
    scope: 'global',
    operation: 'append',
    proposedBlock: '测试框架: vitest',
    title: '记忆 · 全局记忆',
    reason: '值得长期保留',
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
    diff: [{ type: 'add', text: '测试框架: vitest' }],
    targetPath: '/tmp/memory/MEMORY.local.md',
    conflicts: [],
    ...overrides,
  } as DraftDetail;
}

function renderWorkbench(props: Partial<Parameters<typeof CronWorkbenchContent>[0]> = {}): string {
  return renderToStaticMarkup(
    <CronWorkbenchContent
      tasks={[task()]}
      expandedTaskId={null}
      runsByTask={{}}
      webhooks={[]}
      revealedSecret={null}
      busy={false}
      onToggleTask={() => undefined}
      onRunTask={() => undefined}
      onDeleteTask={() => undefined}
      onToggleExpand={() => undefined}
      onUpdateTask={() => undefined}
      onCreateWebhook={() => undefined}
      onToggleWebhook={() => undefined}
      onDeleteWebhook={() => undefined}
      onDismissSecret={() => undefined}
      {...props}
    />,
  );
}

describe('V10 Web：上下文水位条', () => {
  it('展示估算 Token 与上下文窗口', () => {
    const html = renderToStaticMarkup(
      <ContextMeterBarContent snapshot={snapshot()} onCompact={() => undefined} />,
    );
    expect(html).toContain('500');
    expect(html).toContain('1000');
    expect(html).toContain('50.0%');
  });

  it('三级预警对应不同颜色与文案', () => {
    expect(contextWarningLabel('ok')).toBe('上下文正常');
    expect(contextWarningLabel('high')).toBe('上下文偏高');
    expect(contextWarningLabel('critical')).toBe('上下文接近上限');
    expect(contextMeterColor('ok')).not.toBe(contextMeterColor('high'));
    expect(contextMeterColor('high')).not.toBe(contextMeterColor('critical'));
  });

  it('高水位时渲染 high 分级', () => {
    const html = renderToStaticMarkup(
      <ContextMeterBarContent
        snapshot={snapshot({ warningLevel: 'high', utilization: 0.7, estimatedTokens: 700 })}
        onCompact={() => undefined}
      />,
    );
    expect(html).toContain('上下文偏高');
    expect(html).toContain('70.0%');
  });

  it('展示已压缩次数与压缩按钮', () => {
    const html = renderToStaticMarkup(
      <ContextMeterBarContent
        snapshot={snapshot({ compactedCount: 3, lastCompactedAt: '2026-01-01T00:00:00.000Z' })}
        onCompact={() => undefined}
      />,
    );
    expect(html).toContain('已压缩 3 次');
    expect(html).toContain('压缩上下文');
  });

  it('无快照时给出占位文案而不是崩溃', () => {
    const html = renderToStaticMarkup(
      <ContextMeterBarContent snapshot={null} onCompact={() => undefined} />,
    );
    expect(html).toContain('上下文水位未知');
  });
});

describe('V10 Web：巡检工作台', () => {
  it('展示定时任务的重试次数与推送模式', () => {
    const html = renderWorkbench({
      tasks: [task({ maxRetries: 2, delivery: { mode: 'feishu-chat', chatId: 'oc_1' } })],
    });
    expect(html).toContain('重试 2 次');
    expect(html).toContain('飞书群聊');
  });

  it('展开后展示运行记录的状态、来源、耗时与推送结果', () => {
    const html = renderWorkbench({
      expandedTaskId: 'task-1',
      runsByTask: {
        'task-1': [
          runRecord({ status: 'success', deliveredTo: 'feishu-chat' }),
          runRecord({ runId: 'run-2', status: 'failed', error: '执行失败', triggerSource: 'webhook' }),
        ],
      },
    });
    expect(html).toContain('成功');
    expect(html).toContain('失败');
    expect(html).toContain('来源：定时');
    expect(html).toContain('来源：Webhook');
    expect(html).toContain('耗时 1000ms');
    expect(html).toContain('推送：feishu-chat');
    expect(html).toContain('执行失败');
  });

  it('未展开时不渲染运行记录明细', () => {
    const html = renderWorkbench({
      runsByTask: { 'task-1': [runRecord({ error: '不该出现' })] },
    });
    expect(html).not.toContain('不该出现');
  });

  it('Webhook 列表只显示掩码密钥，绝不显示明文', () => {
    const html = renderWorkbench({
      webhooks: [webhook({ maskedSecret: '***mnop' })],
    });
    expect(html).toContain('***mnop');
    expect(html).not.toMatch(/[a-f0-9]{32,}/);
  });

  it('展示入站地址与签名头示例', () => {
    const html = renderWorkbench({ webhooks: [webhook()] });
    expect(html).toContain('/api/webhooks/inbound/wh_0123456789abcdef');
    expect(html).toContain('X-Nexus-Signature');
    expect(html).toContain('X-Nexus-Timestamp');
  });

  it('新建后一次性展示明文密钥', () => {
    const html = renderWorkbench({
      revealedSecret: { hookId: 'wh_0123456789abcdef', secret: 'super-secret-key' },
    });
    expect(html).toContain('super-secret-key');
    expect(html).toContain('只显示这一次');
  });

  it('无任务与无 Webhook 时显示空状态', () => {
    const html = renderWorkbench({ tasks: [], webhooks: [] });
    expect(html).toContain('还没有定时任务');
    expect(html).toContain('还没有入站 Webhook');
  });

  it('Cron 预设覆盖分钟 / 小时 / 天 / 周 / 月', () => {
    const exprs = CRON_PRESETS.map((preset) => preset.expr);
    expect(exprs).toContain('* * * * *');
    expect(exprs).toContain('0 * * * *');
    expect(exprs).toContain('0 9 * * *');
    expect(exprs).toContain('0 9 * * 1-5');
    expect(exprs).toContain('0 9 1 * *');
  });

  it('辅助函数：状态灯颜色与触发来源文案', () => {
    expect(runStatusColor('success')).toBe('var(--app-success)');
    expect(runStatusColor('failed')).toBe('var(--app-danger)');
    expect(triggerSourceLabel('schedule')).toBe('定时');
    expect(triggerSourceLabel('manual')).toBe('手动');
    expect(triggerSourceLabel('webhook')).toBe('Webhook');
  });
});

describe('V10 Web：记忆冲突告警', () => {
  it('有冲突时渲染醒目告警条并逐条对比', () => {
    const html = renderToStaticMarkup(
      <DraftCard draft={draft({ conflicts: [conflict()] })} />,
    );
    expect(html).toContain('与既有记忆存在');
    expect(html).toContain('矛盾');
    expect(html).toContain('测试框架: jest');
    expect(html).toContain('测试框架: vitest');
  });

  it('重复类型显示为「重复」而非「矛盾」', () => {
    const html = renderToStaticMarkup(
      <DraftCard draft={draft({ conflicts: [conflict({ kind: 'duplicate' })] })} />,
    );
    expect(html).toContain('重复');
    expect(html).toContain('高度重复');
  });

  it('无冲突时不渲染告警条', () => {
    const html = renderToStaticMarkup(<DraftCard draft={draft({ conflicts: [] })} />);
    expect(html).not.toContain('与既有记忆存在');
    expect(html).not.toContain('高度重复');
  });
});
