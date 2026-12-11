import path from 'node:path';
import type {
  FileDiffEntry,
  WorkspaceDiffResponse,
} from '@nexus/protocol';
import { diffLines } from '../drafts/diff.js';
import type { ExecutionEnvironment } from '../env/types.js';
import { resolveEffectiveWorkspaceRoot } from '../env/types.js';
import { MAX_DIFF_FILES, type CheckpointManager } from './CheckpointManager.js';

/** Git 变更中忽略的构建产物 / 依赖目录。 */
const GIT_IGNORE = [
  'node_modules/',
  'dist/',
  'build/',
  'coverage/',
  '.next/',
  '.turbo/',
  '__pycache__/',
  '.venv/',
  'target/',
];

/** 单个 Git 变更文件的最大预览体积（超过则只报计数，不做行级 Diff）。 */
const MAX_GIT_FILE_BYTES = 1024 * 1024;

export interface WorkspaceDiffServiceOptions {
  checkpoints: CheckpointManager;
}

/**
 * 工作区变更审查服务。
 *
 * - Git 仓库（本地或远程）：对比 `HEAD`，含未跟踪的新文件；
 * - 非 Git 普通目录：自动回退到本会话第 1 个基线检查点。
 */
export class WorkspaceDiffService {
  private readonly checkpoints: CheckpointManager;

  constructor(options: WorkspaceDiffServiceOptions) {
    this.checkpoints = options.checkpoints;
  }

  /** 读取当前工作区的未提交变更。 */
  async getWorkspaceDiff(params: {
    sessionId: string;
    env: ExecutionEnvironment;
    workspaceRoot: string;
  }): Promise<WorkspaceDiffResponse> {
    // 远程 SSH 会话的工作区根目录可能是 `~` / `~/app`：
    // 必须先展开成远端 POSIX 绝对路径，否则 path.join 会把它拼到本机 cwd 后面。
    const workspaceRoot =
      params.env.kind === 'local'
        ? params.workspaceRoot
        : await resolveEffectiveWorkspaceRoot(params.env);
    const git = await this.detectGit(params.env, workspaceRoot);
    if (git) return this.gitDiff(params.env, workspaceRoot, null);
    return this.baselineDiff(params.sessionId, params.env);
  }

  /** 探测工作区是否在 Git 仓库内（本地与远程 SSH 仓库都原生支持）。 */
  private async detectGit(
    env: ExecutionEnvironment,
    workspaceRoot: string,
  ): Promise<boolean> {
    try {
      const result = await env.execCommand(
        { cmd: 'git rev-parse --is-inside-work-tree', cwd: workspaceRoot, timeoutMs: 10_000 },
        new AbortController().signal,
      );
      return result.exitCode === 0 && result.stdout.includes('true');
    } catch {
      return false;
    }
  }

  /** Git 模式：对比 HEAD 生成红绿 Diff。 */
  private async gitDiff(
    env: ExecutionEnvironment,
    workspaceRoot: string,
    branch: string | null,
  ): Promise<WorkspaceDiffResponse> {
    const changes: FileDiffEntry[] = [];
    let additions = 0;
    let deletions = 0;

    let statusOut = '';
    try {
      const status = await env.execCommand(
        { cmd: 'git status --porcelain -uall', cwd: workspaceRoot, timeoutMs: 20_000 },
        new AbortController().signal,
      );
      statusOut = status.stdout;
    } catch {
      statusOut = '';
    }

    let branchName: string | null = branch;
    if (branchName === null) {
      try {
        const branchResult = await env.execCommand(
          { cmd: 'git rev-parse --abbrev-ref HEAD', cwd: workspaceRoot, timeoutMs: 10_000 },
          new AbortController().signal,
        );
        branchName = branchResult.exitCode === 0 ? branchResult.stdout.trim() : null;
      } catch {
        branchName = null;
      }
    }

    // 判断仓库是否已有 HEAD commit（空仓时所有文件都算新增）
    let hasHead = true;
    try {
      const head = await env.execCommand(
        { cmd: 'git rev-parse --verify HEAD', cwd: workspaceRoot, timeoutMs: 10_000 },
        new AbortController().signal,
      );
      hasHead = head.exitCode === 0;
    } catch {
      hasHead = false;
    }

    const entries = parsePorcelain(statusOut);
    for (const entry of entries) {
      if (changes.length >= MAX_DIFF_FILES) break;
      if (GIT_IGNORE.some((prefix) => entry.path.startsWith(prefix))) continue;
      if (entry.path.includes('/.git/')) continue;

      const change = await this.gitFileDiff(env, workspaceRoot, entry, hasHead);
      if (!change) continue;
      changes.push(change);
      additions += change.additions;
      deletions += change.deletions;
    }

    return {
      basis: 'git-head',
      branch: branchName,
      changes,
      totalAdditions: additions,
      totalDeletions: deletions,
    };
  }

  /** 单个 Git 文件的差异。 */
  private async gitFileDiff(
    env: ExecutionEnvironment,
    workspaceRoot: string,
    entry: PorcelainEntry,
    hasHead: boolean,
  ): Promise<FileDiffEntry | undefined> {
    const relPosix = entry.path.split(path.sep).join('/');
    const absPath = path.join(workspaceRoot, entry.path);

    const stat = await env.stat(absPath).catch(() => null);
    if (stat && stat.size > MAX_GIT_FILE_BYTES) {
      return {
        path: relPosix,
        status: entry.status,
        additions: 0,
        deletions: 0,
        diffLines: [],
      };
    }

    let oldText = '';
    if (hasHead && entry.status !== 'added') {
      oldText = await this.readGitBlob(env, workspaceRoot, relPosix);
    }
    if (!hasHead) oldText = '';

    let newText = '';
    if (entry.status !== 'deleted') {
      try {
        const read = await env.readFile(absPath);
        newText = read.content;
      } catch {
        newText = '';
      }
    }

    if (newText.includes('\0') || oldText.includes('\0')) {
      return {
        path: relPosix,
        status: entry.status,
        additions: 0,
        deletions: 0,
        binary: true,
        diffLines: [],
      };
    }

    const lines = diffLines(oldText, newText);
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.type === 'add') additions += 1;
      if (line.type === 'del') deletions += 1;
    }
    return {
      path: relPosix,
      status: entry.status,
      additions,
      deletions,
      diffLines: lines,
    };
  }

  /** 读取 HEAD 版本的文件内容（不存在则为空字符串）。 */
  private async readGitBlob(
    env: ExecutionEnvironment,
    workspaceRoot: string,
    relPosix: string,
  ): Promise<string> {
    try {
      const result = await env.execCommand(
        { cmd: `git show HEAD:${shellSingleQuote(relPosix)}`, cwd: workspaceRoot, timeoutMs: 20_000 },
        new AbortController().signal,
      );
      if (result.exitCode !== 0) return '';
      return result.stdout;
    } catch {
      return '';
    }
  }

  /** 非 Git 模式：回退到会话基线检查点。 */
  private async baselineDiff(
    sessionId: string,
    env: ExecutionEnvironment,
  ): Promise<WorkspaceDiffResponse> {
    const baseline = await this.checkpoints.findBaselineCheckpoint(sessionId);
    if (!baseline) {
      return { basis: 'empty', changes: [], totalAdditions: 0, totalDeletions: 0 };
    }
    const preview = await this.checkpoints.previewRollback({
      sessionId,
      env,
      checkpointId: baseline.id,
    });
    return {
      basis: 'baseline-checkpoint',
      changes: preview.changes,
      totalAdditions: preview.totalAdditions,
      totalDeletions: preview.totalDeletions,
    };
  }
}

/** `git status --porcelain` 单行条目。 */
interface PorcelainEntry {
  status: 'added' | 'modified' | 'deleted';
  path: string;
}

/** 解析 `git status --porcelain -uall` 输出。 */
export function parsePorcelain(output: string): PorcelainEntry[] {
  const out: PorcelainEntry[] = [];
  for (const raw of output.split('\n')) {
    if (!raw.trim()) continue;
    const code = raw.slice(0, 2);
    const filePath = raw.slice(3).trim();
    if (!filePath) continue;
    // 重命名条目：`old -> new`
    const target = filePath.includes(' -> ') ? filePath.split(' -> ')[1] ?? filePath : filePath;
    const trimmed = target.replace(/^"(.*)"$/, '$1');
    let status: PorcelainEntry['status'] = 'modified';
    if (code.includes('D')) status = 'deleted';
    else if (code.includes('A') || code === '??') status = 'added';
    out.push({ status, path: trimmed });
  }
  return out;
}

/** 单引号转义（远端 POSIX shell）。 */
function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
