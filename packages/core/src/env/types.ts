export interface FileReadResult {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  bytes: number;
}

export interface FileStat {
  size: number;
  isDirectory: boolean;
  isFile: boolean;
  modifiedAt: string;
}

export interface GlobOptions {
  cwd?: string;
  maxResults?: number;
  ignore?: string[];
  absolute?: boolean;
}

export interface GrepOptions {
  pattern: string;
  path?: string;
  glob?: string;
  caseSensitive?: boolean;
  maxResults?: number;
  ignore?: string[];
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export interface ExecCommandRequest {
  cmd: string;
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** 是否允许在沙箱（Seatbelt）下执行。 */
  sandboxProfile?: string;
}

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
}

/**
 * 执行环境 Seam：所有文件与命令能力都必须经由此接口，
 * 以便 v2 无需改动工具层即可切换到 SSH / Docker 等远程环境。
 */
export interface ExecutionEnvironment {
  readonly kind: 'local' | string;
  readonly workspaceRoot: string;
  resolvePath(targetPath: string): Promise<string>;
  readFile(path: string, options?: { startLine?: number; endLine?: number }): Promise<FileReadResult>;
  writeFile(path: string, content: string): Promise<void>;
  stat(path: string): Promise<FileStat | null>;
  glob(pattern: string, options?: GlobOptions): Promise<string[]>;
  grep(query: GrepOptions): Promise<GrepMatch[]>;
  execCommand(cmd: ExecCommandRequest, signal: AbortSignal): Promise<ExecCommandResult>;
}

export class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentError';
  }
}

/**
 * 取执行环境的**有效**工作区根目录。
 *
 * 远程 SSH 环境的工作区根目录可能是 `~` / `~/app` 这类未展开写法，
 * 必须由环境自己展开成 POSIX 绝对路径：否则 `path.posix.resolve` 会把它
 * 拼到**本机** `process.cwd()` 后面，工作区归属判定与围栏全部失效。
 */
export async function resolveEffectiveWorkspaceRoot(env: ExecutionEnvironment): Promise<string> {
  const candidate = env as ExecutionEnvironment & {
    resolveWorkspaceRoot?: () => Promise<string>;
  };
  if (typeof candidate.resolveWorkspaceRoot === 'function') {
    return candidate.resolveWorkspaceRoot();
  }
  return env.workspaceRoot;
}

/** 已知（已探测或已声明）的远端家目录；未探测时返回 undefined（不触发网络探测）。 */
export function knownRemoteHomeOf(env: ExecutionEnvironment): string | undefined {
  const candidate = env as ExecutionEnvironment & {
    knownRemoteHome?: () => string | undefined;
  };
  return typeof candidate.knownRemoteHome === 'function' ? candidate.knownRemoteHome() : undefined;
}
