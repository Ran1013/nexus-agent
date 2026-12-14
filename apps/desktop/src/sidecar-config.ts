import path from 'node:path';

/**
 * 桌面端跨平台配置解析（纯函数，便于离线单测）。
 *
 * 这里不碰任何文件系统与进程，只做「平台 / 架构 / 环境变量 → 具体取值」的换算，
 * 保证 macOS 与 Windows 的差异可以被测试完整覆盖。
 */

/** 支持的目标平台。 */
export type DesktopPlatform = NodeJS.Platform | 'win32' | 'darwin' | 'linux';

/** Rust target triple。 */
export type TargetTriple =
  | 'aarch64-apple-darwin'
  | 'x86_64-apple-darwin'
  | 'x86_64-pc-windows-msvc'
  | 'x86_64-unknown-linux-gnu';

/**
 * 把「平台 + 架构」解析成 Rust target triple。
 *
 * 不支持的组合直接抛错——桌面端只发布 macOS 与 Windows 的正式安装包，
 * Linux 仅用于开发期本机运行，静默降级会产出无法启动的 Sidecar。
 */
export function resolveTargetTriple(platform: string, arch: string): TargetTriple {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'aarch64-apple-darwin';
    if (arch === 'x64') return 'x86_64-apple-darwin';
    throw new Error(`不支持的 macOS 架构：${arch}（仅支持 arm64 与 x64）`);
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'x86_64-pc-windows-msvc';
    throw new Error(`不支持的 Windows 架构：${arch}（仅支持 x64）`);
  }
  if (platform === 'linux') {
    if (arch === 'x64') return 'x86_64-unknown-linux-gnu';
    throw new Error(`不支持的 Linux 架构：${arch}（仅支持 x64）`);
  }
  throw new Error(`不支持的平台：${platform}（桌面端仅支持 macOS 与 Windows）`);
}

/**
 * Sidecar 可执行文件名。
 *
 * Tauri 的 `externalBin` 约定：文件名后缀必须与 target triple 一致，
 * Windows 还要额外带 `.exe`。
 */
export function resolveSidecarBinaryName(platform: string, arch: string): string {
  const triple = resolveTargetTriple(platform, arch);
  const base = `nexus-daemon-${triple}`;
  return platform === 'win32' ? `${base}.exe` : base;
}

/**
 * 桌面端状态根目录（与 CLI 共享同一份 `~/.nexus-agent`）。
 *
 * 优先级：`NEXUS_HOME` > Windows 的 `USERPROFILE` / POSIX 的 `HOME` > `~/.nexus-agent`。
 */
export function resolveDesktopStateRoot(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const explicit = env['NEXUS_HOME'];
  if (explicit && explicit.trim().length > 0) return path.resolve(explicit.trim());

  const profile = env['USERPROFILE'] ?? env['HOME'];
  const base = profile && profile.trim().length > 0 ? profile.trim() : homeDir;
  return path.resolve(base, '.nexus-agent');
}

/**
 * 解析守护进程端口。
 *
 * `NEXUS_DAEMON_PORT=0` 表示交给操作系统分配空闲端口（测试隔离用）；
 * 未设置时返回 undefined，由服务端走默认端口段。
 */
export function resolveDaemonPort(env: Record<string, string | undefined>): number | undefined {
  const raw = env['NEXUS_DAEMON_PORT'];
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

/** Node SEA（Single Executable Application）配置。 */
export interface SeaConfig {
  /** 注入的可执行文件主脚本（必须是 CommonJS）。 */
  main: string;
  /** SEA blob 输出路径。 */
  output: string;
  /** 关闭 Node 启动时的 SEA 实验性告警。 */
  disableExperimentalSEAWarning: boolean;
  /** 关闭 V8 代码缓存（保证跨 Node 版本可复现）。 */
  useCodeCache: boolean;
  /** 关闭 snapshot（snapshot 与代码缓存不能同时开启）。 */
  useSnapshot: boolean;
}

/**
 * 构造 Node SEA 配置。
 *
 * 注意：`useSnapshot` 与 `useCodeCache` 不能同时为 true；
 * 这里统一关闭两者，保证不同 Node 版本产出行为一致的 Sidecar。
 */
export function buildSeaConfig(entryPath: string, blobPath: string): SeaConfig {
  return {
    main: path.resolve(entryPath),
    output: path.resolve(blobPath),
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    useSnapshot: false,
  };
}

/**
 * 解析 Sidecar 需要的子进程环境变量。
 *
 * 桌面端必须显式传递 `NEXUS_HOME` 与 `NEXUS_STATIC_DIR`：
 * 前者让 Sidecar 与 CLI 共享同一份数据，后者指向随安装包分发的 Web 静态资源。
 */
export function resolveSidecarEnv(options: {
  env: Record<string, string | undefined>;
  stateRoot: string;
  staticDir: string;
  desktopMode?: boolean;
}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (typeof value === 'string') result[key] = value;
  }
  result['NEXUS_HOME'] = options.stateRoot;
  result['NEXUS_STATIC_DIR'] = options.staticDir;
  result['NEXUS_DESKTOP_MODE'] = options.desktopMode === false ? '0' : '1';
  return result;
}
