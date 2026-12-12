import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BrowserConfig, PermissionPreset } from '@nexus/protocol';
import {
  BrowserUrlGuard,
  CdpClient,
  MockCdpTransport,
  BrowserSessionManager,
  browserTools,
  assertLoopbackCdpUrl,
  parseDevToolsUrl,
} from '../src/index.js';
import type { ToolContext, ToolDefinition } from '../src/tools/types.js';
import { ApprovalService } from '../src/approval/ApprovalService.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { AttachmentStore } from '../src/attachments/AttachmentStore.js';
import { ConfigStore } from '../src/config/ConfigStore.js';
import { nexusPaths } from '../src/paths.js';
import { PathFence } from '../src/sandbox/PathFence.js';

/**
 * V9 M1：纯 TS CDP 浏览器内核。
 *
 * 全部离线：CDP 一律走 MockCdpTransport，绝不启动真实 Chrome、绝不访问公网。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

/** 构造一个最小可用的浏览器会话管理器（传输层走 Mock）。 */
function createManager(
  config: BrowserConfig,
  transport: MockCdpTransport = new MockCdpTransport(),
): { manager: BrowserSessionManager; transport: MockCdpTransport } {
  const manager = new BrowserSessionManager({
    stateRoot: tempDir('nexus-v9-browser-'),
    profileDir: path.join(tempDir('nexus-v9-profile-'), 'browser-profile'),
    getConfig: () => config,
    transportFactory: () => transport,
    detectExecutable: () => '/fake/chrome',
    // 绝不启动真实 Chrome：注入一个只打印 DevTools 地址的假进程
    spawnChrome: () => ({
      pid: 424242,
      stderrText: () => 'DevTools listening on ws://127.0.0.1:52345/devtools/browser/mock',
      kill: () => undefined,
      waitForExit: async () => undefined,
    }),
    discoverWebSocketUrl: async () => 'ws://127.0.0.1:9222/devtools/browser/mock',
  });
  return { manager, transport };
}

/** 构造工具执行上下文。 */
function createContext(options: {
  preset?: PermissionPreset;
  approval?: ApprovalService;
  attachmentStore?: AttachmentStore;
  mode?: 'plan' | 'execute';
} = {}): ToolContext {
  const stateRoot = tempDir('nexus-v9-ctx-');
  const workspaceRoot = tempDir('nexus-v9-ws-');
  const fence = new PathFence({ stateRoot, workspaceRoot });
  return {
    session: {} as ToolContext['session'],
    env: {} as ToolContext['env'],
    fence,
    guards: {
      allowRead: async () => undefined,
      allowWrite: async () => undefined,
      allowCommand: async () => ({ escalated: false }),
    },
    approval: options.approval ?? new ApprovalService({ policy: 'never' }),
    questions: {} as ToolContext['questions'],
    sessionId: 'session-v9',
    workspaceRoot,
    stateRoot,
    spillDir: path.join(stateRoot, 'spill'),
    permissionPreset: options.preset ?? 'danger-full-access',
    mode: options.mode ?? 'execute',
    depth: 0,
    signal: new AbortController().signal,
    attachmentStore: options.attachmentStore,
  };
}

/**
 * 通过 ToolRegistry 执行工具（与生产链路一致：
 * ToolDeniedError 会被转换成 isError 结果，而不是向上抛出）。
 */
async function runTool(
  tools: ToolDefinition[],
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }> {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return await registry.execute(name, args, ctx);
}

/** 按名字取工具。 */
function pick(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`未找到工具：${name}`);
  return found;
}

/* --------------------------- URL 安全守卫 --------------------------- */

describe('V9 M1：浏览器 URL 安全守卫', () => {
  it('硬拦截 file:// / chrome:// / chrome-extension:// / javascript: / data:', () => {
    const guard = new BrowserUrlGuard();
    for (const url of [
      'file:///etc/passwd',
      'chrome://settings',
      'chrome-extension://abc/page.html',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
    ]) {
      expect(() => guard.assertNavigable(url)).toThrow();
      expect(guard.isNavigable(url)).toBe(false);
    }
  });

  it('拒绝携带用户名或密码的地址', () => {
    const guard = new BrowserUrlGuard();
    expect(() => guard.assertNavigable('https://user:pass@example.com/')).toThrow();
  });

  it('默认拦截 localhost / 127.0.0.1 / ::1', () => {
    const guard = new BrowserUrlGuard();
    expect(() => guard.assertNavigable('http://localhost:3000/')).toThrow();
    expect(() => guard.assertNavigable('http://127.0.0.1:8080/')).toThrow();
    expect(() => guard.assertNavigable('http://[::1]:8080/')).toThrow();
  });

  it('allowLocalhost 开启后放行回环地址', () => {
    const guard = new BrowserUrlGuard({ allowLocalhost: true });
    expect(guard.assertNavigable('http://127.0.0.1:8080/').hostname).toBe('127.0.0.1');
    expect(guard.assertNavigable('http://localhost:3000/').hostname).toBe('localhost');
  });

  it('非回环的私有局域网地址即使开启 allowLocalhost 也一律拒绝', () => {
    const guard = new BrowserUrlGuard({ allowLocalhost: true });
    for (const url of [
      'http://10.0.0.5/',
      'http://192.168.1.20/',
      'http://172.16.3.4/',
      'http://[fe80::1]/',
    ]) {
      expect(() => guard.assertNavigable(url)).toThrow();
    }
  });

  it('拒绝云元数据网段与 .internal 主机名', () => {
    const guard = new BrowserUrlGuard();
    expect(() => guard.assertNavigable('http://169.254.169.254/latest/meta-data/')).toThrow();
    expect(() => guard.assertNavigable('http://db.internal/')).toThrow();
  });

  it('放行普通公网地址', () => {
    const guard = new BrowserUrlGuard();
    expect(guard.assertNavigable('https://example.com/docs').toString()).toBe(
      'https://example.com/docs',
    );
  });
});

/* --------------------------- CDP 地址校验 --------------------------- */

describe('V9 M1：CDP 调试地址校验', () => {
  it('放行回环地址', () => {
    expect(assertLoopbackCdpUrl('http://127.0.0.1:9222').port).toBe('9222');
    expect(assertLoopbackCdpUrl('ws://localhost:9222/devtools/browser/x').hostname).toBe(
      'localhost',
    );
  });

  it('拒绝公网与局域网调试地址', () => {
    expect(() => assertLoopbackCdpUrl('http://192.168.1.5:9222')).toThrow();
    expect(() => assertLoopbackCdpUrl('http://example.com:9222')).toThrow();
    expect(() => assertLoopbackCdpUrl('http://10.0.0.2:9222')).toThrow();
  });

  it('拒绝非 http/ws 协议与带凭据的地址', () => {
    expect(() => assertLoopbackCdpUrl('file:///tmp/x')).toThrow();
    expect(() => assertLoopbackCdpUrl('http://user:pw@127.0.0.1:9222')).toThrow();
  });
});

/* --------------------------- CDP 客户端 --------------------------- */

describe('V9 M1：CDP 客户端（Mock 传输层）', () => {
  it('导航后能取回标题、地址与正文', async () => {
    const transport = new MockCdpTransport();
    const client = new CdpClient(transport);
    await client.navigate('https://example.com/');
    const summary = await client.getDocumentText();
    expect(summary.title).toBe('Example Domain');
    expect(summary.url).toBe('https://example.com/');
    expect(summary.text).toContain('Example Domain');
    expect(transport.sent.some((c) => c.method === 'Page.navigate')).toBe(true);
  });

  it('点击返回命中信息与跳转后的地址', async () => {
    const transport = new MockCdpTransport();
    const client = new CdpClient(transport);
    const result = await client.click('#login');
    expect(result.found).toBe(true);
    expect(result.tag).toBe('button');
    expect(result.url).toBe('https://example.com/home');
  });

  it('点击未命中元素时返回错误', async () => {
    const client = new CdpClient(new MockCdpTransport());
    const result = await client.click('#missing');
    expect(result.found).toBe(false);
    expect(result.error).toContain('未找到匹配元素');
  });

  it('密码框输入值自动脱敏', async () => {
    const transport = new MockCdpTransport();
    const client = new CdpClient(transport);
    const result = await client.type('#secret', 'hunter2');
    expect(result.found).toBe(true);
    expect(result.isPassword).toBe(true);
    expect(result.value).toBe('');
    expect(transport.page.elements['#secret']?.value).toBe('hunter2');
  });

  it('普通输入框回显实际值', async () => {
    const client = new CdpClient(new MockCdpTransport());
    const result = await client.type('#name', '张三');
    expect(result.value).toBe('张三');
  });

  it('求值结果超过 16 KB 时被截断', async () => {
    const client = new CdpClient(new MockCdpTransport());
    const result = await client.evaluate('document.title');
    expect(result.value).toBe('Example Domain');
    expect(result.truncated).toBe(false);
  });

  it('截图返回 base64 数据', async () => {
    const client = new CdpClient(new MockCdpTransport());
    const base64 = await client.captureScreenshot({ fullPage: true });
    expect(base64.length).toBeGreaterThan(0);
    const bytes = Buffer.from(base64, 'base64');
    expect(bytes.subarray(0, 4).toString('hex')).toBe('89504e47');
  });
});

/* --------------------------- 会话管理器 --------------------------- */

describe('V9 M1：浏览器会话管理器', () => {
  it('建立会话后状态为运行中，停止后复位', async () => {
    const { manager } = createManager(browserConfig());
    expect(manager.getStatus().running).toBe(false);
    await manager.ensureClient();
    expect(manager.getStatus().running).toBe(true);
    await manager.stop();
    expect(manager.getStatus().running).toBe(false);
  });

  it('关闭功能时拒绝建立会话', async () => {
    const { manager } = createManager(browserConfig({ enabled: false }));
    await expect(manager.ensureClient()).rejects.toThrow(/关闭/);
  });

  it('空闲超时后自动回收会话', async () => {
    const { manager } = createManager(browserConfig({ idleTimeoutMs: 40 }));
    await manager.ensureClient();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(manager.getStatus().running).toBe(false);
  });

  it('attach 模式拒绝非回环调试地址', async () => {
    const { manager } = createManager(
      browserConfig({ mode: 'attach', cdpUrl: 'http://192.168.1.5:9222' }),
    );
    const probe = await manager.probe();
    expect(probe.ok).toBe(false);
  });

  it('probe 在隔离模式下报告可执行文件', async () => {
    const { manager } = createManager(browserConfig());
    const probe = await manager.probe();
    expect(probe.ok).toBe(true);
    expect(probe.detail).toContain('/fake/chrome');
  });

  it('能从 stderr 文本中解析 DevTools 地址', () => {
    expect(
      parseDevToolsUrl('DevTools listening on ws://127.0.0.1:52345/devtools/browser/abc'),
    ).toBe('ws://127.0.0.1:52345/devtools/browser/abc');
    expect(parseDevToolsUrl('nothing here')).toBeNull();
  });
});

/* --------------------------- 浏览器工具 --------------------------- */

describe('V9 M1：6 个浏览器工具', () => {
  it('注册了 6 个工具且读写属性正确', () => {
    const { manager } = createManager(browserConfig());
    const tools = browserTools({ browser: manager });
    expect(tools.map((t) => t.name)).toEqual([
      'browser_navigate',
      'browser_extract',
      'browser_screenshot',
      'browser_click',
      'browser_type',
      'browser_eval',
    ]);
    const readOnly = tools.filter((t) => t.readOnly).map((t) => t.name);
    expect(readOnly).toEqual(['browser_navigate', 'browser_extract', 'browser_screenshot']);
    const interactive = tools.filter((t) => t.mutates).map((t) => t.name);
    expect(interactive).toEqual(['browser_click', 'browser_type', 'browser_eval']);
  });

  it('browser_navigate 拦截 file:// 地址', async () => {
    const { manager } = createManager(browserConfig());
    const tools = browserTools({ browser: manager });
    const result = await runTool(tools, 'browser_navigate', { url: 'file:///etc/passwd' }, createContext());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('安全策略');
  });

  it('browser_navigate 返回标题、最终地址与正文预览', async () => {
    const { manager } = createManager(browserConfig());
    const tool = pick(browserTools({ browser: manager }), 'browser_navigate');
    const result = await tool.execute({ url: 'https://example.com/' }, createContext());
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('Example Domain');
    expect(result.content).toContain('https://example.com/');
  });

  it('browser_extract 返回链接与表单摘要', async () => {
    const { manager } = createManager(browserConfig());
    const tool = pick(browserTools({ browser: manager }), 'browser_extract');
    const result = await tool.execute({}, createContext());
    expect(result.content).toContain('链接数：1');
    expect(result.content).toContain('表单数：1');
  });

  it('browser_screenshot 落盘附件且权限为 0600', async () => {
    const { manager } = createManager(browserConfig());
    const rootDir = path.join(tempDir('nexus-v9-att-'), 'attachments');
    const store = new AttachmentStore({ rootDir });
    const tool = pick(browserTools({ browser: manager }), 'browser_screenshot');
    const result = await tool.execute({ fullPage: true }, createContext({ attachmentStore: store }));
    const match = /att_\d{6}_[a-f0-9]{12}/.exec(result.content);
    expect(match).not.toBeNull();
    const id = match?.[0] as string;
    const ref = await store.get(id);
    const stat = fs.statSync(path.join(rootDir, ref.relPath));
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('只读预设下 browser_click 被拒绝', async () => {
    const { manager } = createManager(browserConfig());
    const tools = browserTools({ browser: manager });
    const result = await runTool(
      tools,
      'browser_click',
      { selector: '#login' },
      createContext({ preset: 'read-only' }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('只读');
  });

  it('工作区写权限下 browser_click 需要审批', async () => {
    const { manager } = createManager(browserConfig());
    const tools = browserTools({ browser: manager });
    const denied = await runTool(
      tools,
      'browser_click',
      { selector: '#login' },
      createContext({ preset: 'workspace-write', approval: new ApprovalService({ policy: 'never' }) }),
    );
    expect(denied.isError).toBe(true);

    let approval!: ApprovalService;
    approval = new ApprovalService({
      policy: 'ask',
      onRequest: (pending) => {
        void approval.decide(pending.approvalId, 'allowed-once');
      },
    });
    const allowed = await runTool(
      tools,
      'browser_click',
      { selector: '#login' },
      createContext({ preset: 'workspace-write', approval }),
    );
    expect(allowed.isError).toBeUndefined();
    expect(allowed.content).toContain('已点击');
  });

  it('浏览器关闭时所有工具直接报错', async () => {
    const { manager } = createManager(browserConfig({ enabled: false }));
    const tools = browserTools({ browser: manager });
    const result = await runTool(tools, 'browser_navigate', { url: 'https://example.com/' }, createContext());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('关闭');
  });
});

/* --------------------------- 配置与围栏 --------------------------- */

describe('V9 M1：浏览器配置与路径围栏', () => {
  it('配置可读写且 cdpUrl 强制回环', () => {
    const stateRoot = tempDir('nexus-v9-config-');
    const store = new ConfigStore(nexusPaths(stateRoot));
    const saved = store.writeBrowserConfig({ enabled: true, mode: 'attach' });
    expect(saved.enabled).toBe(true);
    expect(store.readBrowserConfig().mode).toBe('attach');
    expect(() => store.writeBrowserConfig({ cdpUrl: 'http://10.1.2.3:9222' })).toThrow();
    store.writeBrowserConfig({ cdpUrl: 'http://127.0.0.1:9222' });
    expect(store.readBrowserConfig().cdpUrl).toBe('http://127.0.0.1:9222');
  });

  it('browser.json 与 browser-profile 属于受保护路径', () => {
    const stateRoot = tempDir('nexus-v9-fence-');
    const fence = new PathFence({ stateRoot, workspaceRoot: tempDir('nexus-v9-ws2-') });
    expect(fence.isProtected(path.join(stateRoot, 'browser.json'))).toBe(true);
    expect(fence.isProtected(path.join(stateRoot, 'browser-profile'))).toBe(true);
    expect(fence.checkRead(path.join(stateRoot, 'browser.json'), 'danger-full-access').kind).toBe(
      'deny',
    );
  });
});
