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
