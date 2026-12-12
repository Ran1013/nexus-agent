import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BrowserConfig, BrowserStatus, SubagentRecord } from '@nexus/protocol';
import { BrowserSettingsPanelContent } from '../BrowserSettingsPanel';
import { SubagentsDrawerContent, type SubagentEventView } from '../SubagentsDrawer';

/**
 * V9 Web 回归测试：浏览器设置面板 + 子任务协作看板。
 *
 * 纯 SSR 静态渲染（零 DOM 依赖），覆盖开关、连接模式、状态徽章与看板列表。
 */

function browserConfig(overrides: Partial<BrowserConfig> = {}): BrowserConfig {
  return {
    enabled: true,
    mode: 'isolated',
    cdpUrl: null,
    allowLocalhost: false,
    idleTimeoutMs: 300_000,
    executablePath: null,
    ...overrides,
  };
}

function browserStatus(overrides: Partial<BrowserStatus> = {}): BrowserStatus {
  return {
    enabled: true,
    mode: 'isolated',
    running: false,
    cdpUrl: null,
    executablePath: null,
    pageCount: 0,
    lastError: null,
    startedAt: null,
    ...overrides,
  };
}

function record(overrides: Partial<SubagentRecord> = {}): SubagentRecord {
  return {
    subSessionId: 'sub-1',
    parentSessionId: 'session-1',
    role: '前端调研',
    mode: 'read-only',
    status: 'running',
    background: true,
    prompt: '调研前端结构',
    summary: '',
    error: null,
    worktreePath: null,
    diffStat: null,
    worktreeCleaned: false,
    latestStep: '工具 read_file 完成',
    stepCount: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:10.000Z',
    finishedAt: null,
    ...overrides,
  };
}

function event(overrides: Partial<SubagentEventView> = {}): SubagentEventView {
  return {
    type: 'tool/result',
    step: 2,
    toolName: 'read_file',
    message: '工具 read_file 执行完成',
    status: 'running',
    timestamp: '2026-01-01T00:00:05.000Z',
    ...overrides,
  };
}

const noop = (): void => undefined;

describe('V9 Web：浏览器设置面板', () => {
  it('展示总开关、连接模式与本机地址开关', () => {
    const html = renderToStaticMarkup(
      <BrowserSettingsPanelContent
        config={browserConfig()}
        status={browserStatus()}
        busy={false}
        message={null}
        onToggleEnabled={noop}
        onChangeMode={noop}
        onToggleAllowLocalhost={noop}
        onChangeCdpUrl={noop}
        onSave={noop}
        onProbe={noop}
        onStop={noop}
      />,
    );
    expect(html).toContain('浏览器自动化');
    expect(html).toContain('连接模式');
    expect(html).toContain('隔离实例');
    expect(html).toContain('允许访问本机地址');
    expect(html).toContain('探测浏览器');
    expect(html).toContain('停止会话');
  });

  it('attach 模式展示 CDP 调试地址输入框', () => {
    const html = renderToStaticMarkup(
      <BrowserSettingsPanelContent
        config={browserConfig({ mode: 'attach', cdpUrl: 'http://127.0.0.1:9222' })}
        status={browserStatus({ mode: 'attach' })}
        busy={false}
        message={null}
        onToggleEnabled={noop}
        onChangeMode={noop}
        onToggleAllowLocalhost={noop}
        onChangeCdpUrl={noop}
        onSave={noop}
        onProbe={noop}
        onStop={noop}
      />,
    );
    expect(html).toContain('CDP 调试地址');
    expect(html).toContain('127.0.0.1:9222');
  });

  it('运行态与最近错误如实展示', () => {
    const html = renderToStaticMarkup(
      <BrowserSettingsPanelContent
        config={browserConfig()}
        status={browserStatus({
          running: true,
          pageCount: 2,
          executablePath: '/Applications/Google Chrome',
          lastError: '连接被拒绝',
        })}
        busy={false}
        message="浏览器配置已保存"
        onToggleEnabled={noop}
        onChangeMode={noop}
        onToggleAllowLocalhost={noop}
        onChangeCdpUrl={noop}
        onSave={noop}
        onProbe={noop}
        onStop={noop}
      />,
    );
    expect(html).toContain('运行中');
    expect(html).toContain('标签页 2');
    expect(html).toContain('连接被拒绝');
    expect(html).toContain('浏览器配置已保存');
  });
});

describe('V9 Web：子任务协作看板', () => {
  it('没有子任务时给出空态提示', () => {
    const html = renderToStaticMarkup(
      <SubagentsDrawerContent
        records={[]}
        events={{}}
        expandedId={null}
        busy={false}
        message={null}
        onToggleExpand={noop}
        onCancel={noop}
        onCleanupWorktree={noop}
      />,
    );
    expect(html).toContain('还没有子任务');
  });

  it('列表展示角色、状态标签、模式与最新步骤', () => {
    const html = renderToStaticMarkup(
      <SubagentsDrawerContent
        records={[record()]}
        events={{}}
        expandedId={null}
        busy={false}
        message={null}
        onToggleExpand={noop}
        onCancel={noop}
        onCleanupWorktree={noop}
      />,
    );
    expect(html).toContain('前端调研');
    expect(html).toContain('运行中');
    expect(html).toContain('后台');
    expect(html).toContain('read-only');
    expect(html).toContain('工具 read_file 完成');
  });

  it('运行中的子任务提供取消入口', () => {
    const html = renderToStaticMarkup(
      <SubagentsDrawerContent
        records={[record()]}
        events={{}}
        expandedId={null}
        busy={false}
        message={null}
        onToggleExpand={noop}
        onCancel={noop}
        onCleanupWorktree={noop}
      />,
    );
    expect(html).toContain('取消');
  });

  it('展开后展示事件日志', () => {
    const html = renderToStaticMarkup(
      <SubagentsDrawerContent
        records={[record()]}
        events={{ 'sub-1': [event()] }}
        expandedId="sub-1"
        busy={false}
        message={null}
        onToggleExpand={noop}
        onCancel={noop}
        onCleanupWorktree={noop}
      />,
    );
    expect(html).toContain('工具 read_file 执行完成');
  });

  it('worktree 子任务提供清理入口', () => {
    const html = renderToStaticMarkup(
      <SubagentsDrawerContent
        records={[
          record({
            status: 'completed',
            finishedAt: '2026-01-01T00:01:00.000Z',
            worktreePath: '/tmp/nexus-worktree-ab12',
            diffStat: ' M src/app.ts',
          }),
        ]}
        events={{}}
        expandedId={null}
        busy={false}
        message={null}
        onToggleExpand={noop}
        onCancel={noop}
        onCleanupWorktree={noop}
      />,
    );
    expect(html).toContain('清理 Worktree');
    expect(html).toContain('已完成');
  });

  it('已取消的子任务不再显示取消按钮', () => {
    const html = renderToStaticMarkup(
      <SubagentsDrawerContent
        records={[record({ status: 'cancelled' })]}
        events={{}}
        expandedId={null}
        busy={false}
        message={null}
        onToggleExpand={noop}
        onCancel={noop}
        onCleanupWorktree={noop}
      />,
    );
    expect(html).toContain('已取消');
    expect(html).not.toContain('取消该子任务');
  });
});
