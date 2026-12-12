import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserConfig, BrowserStatus } from '@nexus/protocol';
import { CdpClient } from './CdpClient.js';
import { WebSocketCdpTransport, type CdpTransport } from './CdpTransport.js';
import { BrowserUrlGuard, assertLoopbackCdpUrl } from './BrowserUrlGuard.js';

/**
 * V9：浏览器会话管理器。
 *
 * 两种连接模式：
 * - `isolated`：拉起隔离的无头 Chrome 实例（独立 user-data-dir，绝不碰用户个人配置与 Cookie）；
 * - `attach`：附着用户手动开启调试端口的本机 Chrome（CDP 地址强制回环校验）。
 *
 * 传输层与进程层均可注入 → 离线测试 100% 不启动真实 Chrome。
 */

/** 浏览器子进程句柄（测试可注入替身）。 */
export interface BrowserProcessHandle {
  /** 等待进程退出。 */
  waitForExit(): Promise<void>;
  /** 终止进程。 */
  kill(): void;
  readonly pid?: number;
}

/** 采集子进程 stderr 的 Chrome 句柄。 */
interface SpawnedChrome extends BrowserProcessHandle {
  stderrText(): string;
}

/** 常见 Chrome / Chromium 可执行文件候选路径。 */
const CHROME_CANDIDATES: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ],
};

export interface BrowserSessionManagerOptions {
  /** 状态根目录（用于隔离 profile）。 */
  stateRoot: string;
  /** 隔离实例的用户数据目录。 */
  profileDir: string;
  /** 读取当前浏览器配置。 */
  getConfig: () => BrowserConfig;
  /** 传输层工厂（测试注入 Mock，隔离模式与附着模式共用）。 */
  transportFactory?: (webSocketUrl: string) => CdpTransport;
  /** 拉起浏览器的工厂（测试注入替身）。 */
  spawnChrome?: (executable: string, args: string[]) => BrowserProcessHandle;
  /** 可执行文件探测（测试注入）。 */
  detectExecutable?: () => string | null;
  /** 附着模式下的调试地址发现（测试注入）。 */
  discoverWebSocketUrl?: (cdpUrl: string) => Promise<string>;
}

/**
 * 浏览器会话管理器：负责进程生命周期、CDP 连接与空闲回收。
 */
export class BrowserSessionManager {
  private readonly options: BrowserSessionManagerOptions;
  private client: CdpClient | null = null;
  private process: SpawnedChrome | null = null;
  private webSocketUrl: string | null = null;
  private executablePath: string | null = null;
  private lastError: string | null = null;
  private startedAt: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private starting: Promise<CdpClient> | null = null;
  private disposed = false;

  constructor(options: BrowserSessionManagerOptions) {
    this.options = options;
  }

  /**
   * 当前生效的 URL 守卫（`allowLocalhost` 随配置热更新）。
   */
  getUrlGuard(): BrowserUrlGuard {
    return new BrowserUrlGuard({
      allowLocalhost: this.options.getConfig().allowLocalhost === true,
    });
  }

  /** 当前运行态。 */
  getStatus(): BrowserStatus {
    const config = this.options.getConfig();
    return {
      enabled: config.enabled,
      mode: config.mode,
      running: this.client !== null,
      cdpUrl: this.webSocketUrl,
      executablePath: this.executablePath,
      pageCount: this.client ? 1 : 0,
      lastError: this.lastError,
      startedAt: this.startedAt,
    };
  }

  /**
   * 探测浏览器可用性（不真正拉起实例）。
   *
   * attach 模式只校验调试地址是否可达；isolated 模式只探测可执行文件。
   */
  async probe(): Promise<{ ok: boolean; detail: string }> {
    const config = this.options.getConfig();
    try {
      if (config.mode === 'attach') {
        if (!config.cdpUrl) {
          return { ok: false, detail: '附着模式需要配置 CDP 调试地址。' };
        }
        const url = assertLoopbackCdpUrl(config.cdpUrl);
        const wsUrl = await this.discoverWebSocketUrl(url.toString());
        return { ok: true, detail: `调试端口可达：${wsUrl}` };
      }
      const executable = this.detectExecutable();
      if (!executable) {
        return { ok: false, detail: '未在本机探测到 Chrome / Chromium 可执行文件。' };
      }
      return { ok: true, detail: `已探测到浏览器：${executable}` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }

  /** 获取（必要时建立）CDP 客户端。 */
  async ensureClient(): Promise<CdpClient> {
    if (this.disposed) {
      throw new Error('浏览器会话管理器已释放');
    }
    if (this.client) {
      this.touch();
      return this.client;
    }
    if (this.starting) return await this.starting;
    this.starting = this.start();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  /** 关闭浏览器会话（停止进程 + 断开连接）。 */
  async stop(): Promise<void> {
    this.clearIdleTimer();
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        await client.close();
      } catch {
        /* 关闭失败不影响主流程 */
      }
    }
    const proc = this.process;
    this.process = null;
    if (proc) {
      try {
        proc.kill();
        await proc.waitForExit();
      } catch {
        /* 进程已退出时忽略 */
      }
    }
    this.webSocketUrl = null;
    this.startedAt = null;
  }

  /** 释放全部资源（守护进程退出时调用）。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  /** 探测本机 Chrome / Chromium 可执行文件。 */
  detectExecutable(): string | null {
    if (this.options.detectExecutable) {
      return this.options.detectExecutable();
    }
    const configured = this.options.getConfig().executablePath;
    if (configured) {
      return fs.existsSync(configured) ? configured : null;
    }
    const platform = process.platform === 'win32' ? 'linux' : process.platform;
    const candidates = CHROME_CANDIDATES[platform] ?? CHROME_CANDIDATES['linux'] ?? [];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* 忽略探测异常 */
      }
    }
    // PATH 兜底
    const pathDirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
    const names = platform === 'darwin'
      ? ['Google Chrome', 'Chromium']
      : ['google-chrome', 'chromium', 'chromium-browser'];
    for (const dir of pathDirs) {
      for (const name of names) {
        const full = path.join(dir, name);
        try {
          if (fs.existsSync(full)) return full;
        } catch {
          /* 忽略探测异常 */
        }
      }
    }
    return null;
  }

  private async start(): Promise<CdpClient> {
    const config = this.options.getConfig();
    if (!config.enabled) {
      throw new Error('浏览器功能已在设置中关闭');
    }
    try {
      const wsUrl =
        config.mode === 'attach'
          ? await this.attachWebSocketUrl(config.cdpUrl)
          : await this.startIsolated(config);
      const transport = this.options.transportFactory
        ? this.options.transportFactory(wsUrl)
        : new WebSocketCdpTransport(wsUrl);
      await transport.connect();
      const client = new CdpClient(transport);
      this.client = client;
      this.webSocketUrl = wsUrl;
      this.startedAt = new Date().toISOString();
      this.lastError = null;
      this.touch();
      return client;
    } catch (err) {
      this.lastError = (err as Error).message;
      await this.stop();
      throw err;
    }
  }

  /** 附着模式：解析回环调试地址对应的 WebSocket 地址。 */
  private async attachWebSocketUrl(cdpUrl: string | null): Promise<string> {
    if (!cdpUrl) {
      throw new Error('附着模式需要配置 CDP 调试地址');
    }
    const url = assertLoopbackCdpUrl(cdpUrl);
    return await this.discoverWebSocketUrl(url.toString());
  }

  private async discoverWebSocketUrl(cdpUrl: string): Promise<string> {
    if (this.options.discoverWebSocketUrl) {
      return await this.options.discoverWebSocketUrl(cdpUrl);
    }
    const base = cdpUrl.replace(/\/+$/, '');
    const response = await fetch(`${base}/json/version`);
    if (!response.ok) {
      throw new Error(`CDP 调试端口不可达（HTTP ${response.status}）`);
    }
    const payload = (await response.json()) as { webSocketDebuggerUrl?: string };
    if (!payload.webSocketDebuggerUrl) {
      throw new Error('CDP 调试端口未返回 webSocketDebuggerUrl');
    }
    return payload.webSocketDebuggerUrl;
  }

  /** 隔离模式：拉起独立的无头实例并解析 DevTools 地址。 */
  private async startIsolated(config: BrowserConfig): Promise<string> {
    const executable = this.detectExecutable();
    if (!executable) {
      throw new Error('未在本机探测到 Chrome / Chromium 可执行文件');
    }
    this.executablePath = executable;
    const profileDir = path.resolve(this.options.profileDir);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      'about:blank',
    ];
    const proc = this.options.spawnChrome
      ? this.options.spawnChrome(executable, args)
      : spawnChromeProcess(executable, args);
    this.process = proc as SpawnedChrome;

    const timeoutMs = 20_000;
    const wsUrl = await waitForDevToolsUrl(proc, timeoutMs);
    this.webSocketUrl = wsUrl;
    return wsUrl;
  }

  /** 刷新空闲计时器。 */
  private touch(): void {
    this.clearIdleTimer();
    const timeout = this.options.getConfig().idleTimeoutMs;
    if (!Number.isFinite(timeout) || timeout <= 0) return;
    const timer = setTimeout(() => {
      void this.stop();
    }, timeout);
    if (typeof timer.unref === 'function') timer.unref();
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

/** 默认的 Chrome 拉起实现（stderr 采集 DevTools 地址）。 */
function spawnChromeProcess(executable: string, args: string[]): SpawnedChrome {
  const child: ChildProcess = spawn(executable, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  });
  child.stdout?.resume();
  return {
    pid: child.pid,
    stderrText: () => stderr,
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* 进程可能已退出 */
      }
    },
    waitForExit: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
    },
  };
}

/** 从 stderr 里解析 `DevTools listening on ws://...`。 */
export function parseDevToolsUrl(text: string): string | null {
  const match = /DevTools listening on (ws:\/\/\S+)/.exec(text);
  return match?.[1] ?? null;
}

/** 等待 Chrome 打印 DevTools 地址。 */
async function waitForDevToolsUrl(
  proc: BrowserProcessHandle & { stderrText?: () => string },
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = proc.stderrText?.() ?? '';
    const url = parseDevToolsUrl(text);
    if (url) return url;
    if (Date.now() > deadline) {
      throw new Error('等待浏览器 DevTools 地址超时');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 供测试使用的临时 profile 目录（隔离到系统临时目录之下）。 */
export function defaultBrowserProfileDir(stateRoot: string): string {
  return path.join(path.resolve(stateRoot), 'browser-profile');
}

/** 备用：系统临时目录下的 profile 目录名（便于诊断）。 */
export function browserProfileTempHint(): string {
  return path.join(os.tmpdir(), 'nexus-browser-profile');
}
