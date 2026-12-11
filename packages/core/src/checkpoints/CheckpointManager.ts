import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  CheckpointDiffPreview,
  CheckpointScope,
  CheckpointSummary,
  FileDiffEntry,
  SessionEnvironment,
  Settings,
} from '@nexus/protocol';
import { diffLines } from '../drafts/diff.js';
import type { ExecutionEnvironment } from '../env/types.js';
import { resolveEffectiveWorkspaceRoot } from '../env/types.js';
import { ValidationError } from '../errors.js';

/* ------------------------------------------------------------------ */
/* 存储布局                                                             */
/* ------------------------------------------------------------------ */

/**
 * V4 零侵入影子快照库布局（全部位于 `<stateRoot>/checkpoints/`）：
 *
 * ```text
 * checkpoints/
 * ├── blobs/<sha2>/<sha256>.gz     gzip 内容寻址块（跨轮次跨项目去重）
 * ├── index.json                   项目 -> 快照元数据与最近访问时间
 * └── manifests/<sessionId>/<checkpointId>.json
 * ```
 *
 * 铁律：绝不向业务工作区写入任何影子文件、commit、branch 或 stash。
 */
export interface CheckpointPaths {
  rootDir: string;
  blobsDir: string;
  manifestsDir: string;
  indexFile: string;
}

export function checkpointPaths(stateRoot: string): CheckpointPaths {
  const rootDir = path.join(stateRoot, 'checkpoints');
  return {
    rootDir,
    blobsDir: path.join(rootDir, 'blobs'),
    manifestsDir: path.join(rootDir, 'manifests'),
    indexFile: path.join(rootDir, 'index.json'),
  };
}

/* ------------------------------------------------------------------ */
/* 清单结构                                                             */
/* ------------------------------------------------------------------ */

/** 单个文件在检查点中的记录。 */
export interface CheckpointFileEntry {
  sha256: string;
  size: number;
  mode: number;
  existed: boolean;
}

/** 一次检查点的完整清单。 */
export interface CheckpointManifest {
  id: string;
  sessionId: string;
  turnId: string;
  createdAt: string;
  triggerTool: string;
  reason: string;
  environmentKind: 'local' | 'ssh';
  scope: CheckpointScope;
  workspacePath: string;
  files: Record<string, CheckpointFileEntry>;
}

interface CheckpointIndexProject {
  workspacePath: string;
  lastTouchedAt: string;
  checkpointIds: string[];
}

interface CheckpointIndex {
  projects: Record<string, CheckpointIndexProject>;
}

/* ------------------------------------------------------------------ */
/* 选项                                                                 */
/* ------------------------------------------------------------------ */

export interface CheckpointManagerOptions {
  stateRoot: string;
  /** 读取当前设置（快照开关与容量上限）。 */
  getSettings: () => Settings;
}

/** 默认忽略目录（构建产物与依赖目录，绝不纳入快照）。 */
export const DEFAULT_IGNORED_DIRS = [
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  '.pnpm-store',
  '.npm-cache',
  '__pycache__',
  '.venv',
  'target',
];

/** 单文件快照内容上限（字节）。 */
export const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

/** 回滚预览时单文件最多展示的差异行数。 */
const MAX_PREVIEW_LINES_PER_FILE = 1000;

/** 工作区变更最多展示的文件数。 */
export const MAX_DIFF_FILES = 100;

/* ------------------------------------------------------------------ */
/* 会话宿主（最小耦合面）                                                */
/* ------------------------------------------------------------------ */

/**
 * 检查点管理器所需的会话能力（由 `Session` 实现）。
 * 用最小接口而非直接依赖 `Session` 类，避免内核层出现循环依赖。
 */
export interface CheckpointSessionHost {
  readonly id: string;
  append(event: {
    type: 'checkpoint/created';
    checkpointId: string;
    turnId: string;
    triggerTool: string;
    reason: string;
    scope: CheckpointScope;
    fileCount: number;
  }): Promise<unknown>;
  append(event: {
    type: 'checkpoint/restored';
    checkpointId: string;
    backupCheckpointId: string;
    restoredPaths: string[];
    deletedPaths: string[];
  }): Promise<unknown>;
}

/* ------------------------------------------------------------------ */
/* CheckpointManager                                                    */
/* ------------------------------------------------------------------ */

/**
 * 零侵入内容寻址检查点管理器。
 *
 * 核心保证：
 * - 100% 存储在 `<stateRoot>/checkpoints/`，业务工作区零污染；
 * - 有 `.git` 与完全无 `.git` 的普通文件夹都 100% 可拍快照、看 Diff、回滚；
 * - 本地会话走「工作区全量扫描 + 增量 statCache」；
 * - 远程 SSH 会话走「写前单文件备份」，绝不在远端扫全盘。
 */
export class CheckpointManager {
  readonly paths: CheckpointPaths;
  private readonly getSettings: () => Settings;
  /** 增量索引缓存：mtimeMs + size 未变则复用上次的 sha256。 */
  private readonly statCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
  /** turnId -> checkpointId，保证同一轮最多一个检查点。 */
  private readonly turnCheckpoints = new Map<string, string>();

  constructor(options: CheckpointManagerOptions) {
    this.paths = checkpointPaths(options.stateRoot);
    this.getSettings = options.getSettings;
  }

  /* --------------------------- 基础存储 --------------------------- */

  private async ensureDirs(): Promise<void> {
    await fsp.mkdir(this.paths.blobsDir, { recursive: true });
    await fsp.mkdir(this.paths.manifestsDir, { recursive: true });
  }

  private manifestPath(sessionId: string, checkpointId: string): string {
    return path.join(this.paths.manifestsDir, sessionId, `${checkpointId}.json`);
  }

  private blobPath(sha256: string): string {
    return path.join(this.paths.blobsDir, sha256.slice(0, 2), `${sha256}.gz`);
  }

  private async readIndex(): Promise<CheckpointIndex> {
    try {
      const raw = await fsp.readFile(this.paths.indexFile, 'utf8');
      const parsed = JSON.parse(raw) as CheckpointIndex;
      return { projects: parsed.projects ?? {} };
    } catch {
      return { projects: {} };
    }
  }

  private async writeIndex(index: CheckpointIndex): Promise<void> {
    await this.ensureDirs();
    const tmp = `${this.paths.indexFile}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, this.paths.indexFile);
  }

  /** 内容寻址块写入（gzip 压缩，0600 原子写）。 */
  private async putBlob(content: Buffer): Promise<string> {
    const sha256 = createHash('sha256').update(content).digest('hex');
    const target = this.blobPath(sha256);
    if (fs.existsSync(target)) return sha256;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const compressed = zlib.gzipSync(content);
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, compressed, { mode: 0o600 });
    await fsp.rename(tmp, target);
    return sha256;
  }

  /** 读取内容寻址块（解压还原原始字节）。 */
  private async getBlob(sha256: string): Promise<Buffer> {
    const target = this.blobPath(sha256);
    const compressed = await fsp.readFile(target);
    return zlib.gunzipSync(compressed);
  }

  private async readManifest(
    sessionId: string,
    checkpointId: string,
  ): Promise<CheckpointManifest | undefined> {
    try {
      const raw = await fsp.readFile(this.manifestPath(sessionId, checkpointId), 'utf8');
      return JSON.parse(raw) as CheckpointManifest;
    } catch {
      return undefined;
    }
  }

  private async writeManifest(manifest: CheckpointManifest): Promise<void> {
    const target = this.manifestPath(manifest.sessionId, manifest.id);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, target);
  }

  /* --------------------------- 摘要投影 --------------------------- */

  private toSummary(manifest: CheckpointManifest): CheckpointSummary {
    return {
      id: manifest.id,
      sessionId: manifest.sessionId,
      turnId: manifest.turnId,
      createdAt: manifest.createdAt,
      triggerTool: manifest.triggerTool,
      reason: manifest.reason,
      environmentKind: manifest.environmentKind,
      scope: manifest.scope,
      fileCount: Object.keys(manifest.files).length,
      workspacePath: manifest.workspacePath,
    };
  }

  /* --------------------------- 列举与查询 --------------------------- */

  /** 列出某会话的全部检查点（按创建时间倒序）。 */
  async listCheckpoints(sessionId: string): Promise<CheckpointSummary[]> {
    const dir = path.join(this.paths.manifestsDir, sessionId);
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      return [];
    }
    const out: CheckpointSummary[] = [];
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const manifest = await this.readManifest(sessionId, file.replace(/\.json$/, ''));
      if (manifest) out.push(this.toSummary(manifest));
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return out;
  }

  /** 读取某会话最早的检查点（会话基线快照，排除 pre-rollback 兜底快照）。 */
  async findBaselineCheckpoint(sessionId: string): Promise<CheckpointSummary | undefined> {
    const all = await this.listCheckpoints(sessionId);
    const candidates = all.filter((c) => c.scope !== 'pre-rollback');
    if (candidates.length === 0) return undefined;
    // listCheckpoints 已按时间倒序，最后一个即最早。
    return candidates[candidates.length - 1];
  }

  /* --------------------------- 本地快照 --------------------------- */

  /**
   * 为本轮（本地会话）惰性拍取一个工作区检查点。
   *
   * 同一 turnId 最多创建一个检查点；重复调用直接返回既有 id。
   */
  async ensureLocalTurnCheckpoint(params: {
    session: CheckpointSessionHost;
    turnId: string;
    triggerTool: string;
    reason: string;
    workspaceRoot: string;
    environmentKind?: 'local' | 'ssh';
    /** 快照作用域（回滚前的兜底快照为 'pre-rollback'）。 */
    scope?: CheckpointScope;
  }): Promise<string | undefined> {
    const settings = this.getSettings();
    if (!settings.checkpointsEnabled) return undefined;
    const key = `${params.session.id}:${params.turnId}`;
    const existing = this.turnCheckpoints.get(key);
    if (existing) return existing;

    const maxBytes = settings.checkpointMaxFileSizeMb * 1024 * 1024;
    const files = await this.scanWorkspace(params.workspaceRoot, maxBytes);
    const manifest: CheckpointManifest = {
      id: randomUUID(),
      sessionId: params.session.id,
      turnId: params.turnId,
      createdAt: new Date().toISOString(),
      triggerTool: params.triggerTool,
      reason: params.reason,
      environmentKind: params.environmentKind ?? 'local',
      scope: params.scope ?? 'workspace',
      workspacePath: params.workspaceRoot,
      files,
    };
    await this.writeManifest(manifest);
    await this.touchIndex(params.workspaceRoot, manifest.id, manifest.createdAt);
    this.turnCheckpoints.set(key, manifest.id);
    await params.session.append({
      type: 'checkpoint/created',
      checkpointId: manifest.id,
      turnId: params.turnId,
      triggerTool: params.triggerTool,
      reason: params.reason,
      scope: params.scope ?? 'workspace',
      fileCount: Object.keys(files).length,
    });
    await this.pruneIfNeeded();
    return manifest.id;
  }

  /**
   * 把「本轮显式操作的文件」补进既有检查点清单。
   *
   * 用于默认被忽略目录中的小文件（如 `dist/manifest.json`、`.env.local`），
   * 只要不在 `.git/` 内且不超过大小上限。
   */
  async captureExplicitLocalFile(
    checkpointId: string,
    sessionId: string,
    absPath: string,
    workspaceRoot: string,
  ): Promise<void> {
    const manifest = await this.readManifest(sessionId, checkpointId);
    if (!manifest) return;
    const relPath = path.relative(workspaceRoot, absPath);
    if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) return;
    if (relPath === '.git' || relPath.startsWith(`.git${path.sep}`)) return;
    if (manifest.files[relPath]) return;

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(absPath);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    const maxBytes = this.getSettings().checkpointMaxFileSizeMb * 1024 * 1024;
    if (stat.size > maxBytes) return;

    const content = await fsp.readFile(absPath);
    const sha256 = await this.putBlob(content);
    manifest.files[relPath] = {
      sha256,
      size: stat.size,
      mode: stat.mode & 0o777,
      existed: true,
    };
    await this.writeManifest(manifest);
  }

  /** 扫描工作区文件树，返回相对路径 -> 文件记录。 */
  private async scanWorkspace(
    workspaceRoot: string,
    maxBytes: number,
  ): Promise<Record<string, CheckpointFileEntry>> {
    const out: Record<string, CheckpointFileEntry> = {};
    const root = path.resolve(workspaceRoot);
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (DEFAULT_IGNORED_DIRS.includes(entry.name)) continue;
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const stat = await fsp.stat(full).catch(() => null);
        if (!stat || stat.size > maxBytes) continue;
        const relPath = path.relative(root, full);
        if (!relPath) continue;
        const cached = this.statCache.get(full);
        let sha256: string;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          sha256 = cached.sha256;
        } else {
          const content = await fsp.readFile(full);
          sha256 = await this.putBlob(content);
          this.statCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, sha256 });
        }
        out[relPath] = { sha256, size: stat.size, mode: stat.mode & 0o777, existed: true };
      }
    };
    await walk(root);
    return out;
  }

  /* --------------------------- 远程快照 --------------------------- */

  /**
   * 远程 SSH 会话：写前单文件备份。
   *
   * 在真正覆写 / 新建远端文件**之前**拉取原内容存入本地 CAS；
   * 同一轮内重复修改同一文件时保留**最初**的原状。
   */
  async captureRemoteFileBeforeWrite(params: {
    session: CheckpointSessionHost;
    turnId: string;
    env: ExecutionEnvironment;
    targetPath: string;
    triggerTool: string;
    reason: string;
  }): Promise<string | undefined> {
    const settings = this.getSettings();
    if (!settings.checkpointsEnabled) return undefined;
    const key = `${params.session.id}:${params.turnId}`;
    // 远端工作区根目录必须是**展开后的 POSIX 绝对路径**：
    // `~` / `~/app` 未展开时 toRelPath 永远算不出相对路径，写前备份会静默失效。
    const workspaceRoot = await this.resolveEnvWorkspaceRoot(params.env);

    let checkpointId = this.turnCheckpoints.get(key);
    let manifest: CheckpointManifest | undefined;
    if (checkpointId) {
      manifest = await this.readManifest(params.session.id, checkpointId);
    }
    if (!checkpointId || !manifest) {
      checkpointId = randomUUID();
      manifest = {
        id: checkpointId,
        sessionId: params.session.id,
        turnId: params.turnId,
        createdAt: new Date().toISOString(),
        triggerTool: params.triggerTool,
        reason: params.reason,
        environmentKind: 'ssh',
        scope: 'touched-files',
        workspacePath: workspaceRoot,
        files: {},
      };
      await this.writeManifest(manifest);
      this.turnCheckpoints.set(key, checkpointId);
      await params.session.append({
        type: 'checkpoint/created',
        checkpointId,
        turnId: params.turnId,
        triggerTool: params.triggerTool,
        reason: params.reason,
        scope: 'touched-files',
        fileCount: 0,
      });
      // 快照必须入 index 治理，否则容量淘汰与状态统计都看不到它。
      await this.touchIndex(workspaceRoot, checkpointId, manifest.createdAt);
      await this.pruneIfNeeded();
    }

    const relPath = this.toRelPath(workspaceRoot, params.targetPath);
    if (!relPath || manifest.files[relPath]) return checkpointId;

    const maxBytes = settings.checkpointMaxFileSizeMb * 1024 * 1024;
    const stat = await params.env.stat(params.targetPath);
    if (!stat || !stat.isFile) {
      manifest.files[relPath] = { sha256: '', size: 0, mode: 0o644, existed: false };
      await this.writeManifest(manifest);
      return checkpointId;
    }
    if (stat.size > maxBytes) return checkpointId;

    const read = await params.env.readFile(params.targetPath);
    const sha256 = await this.putBlob(Buffer.from(read.content, 'utf8'));
    manifest.files[relPath] = {
      sha256,
      size: stat.size,
      mode: 0o644,
      existed: true,
    };
    await this.writeManifest(manifest);
    return checkpointId;
  }

  /** 远端 / 本地统一的相对路径计算。 */
  private toRelPath(workspaceRoot: string, targetPath: string): string | undefined {
    const normalizedRoot = workspaceRoot.replace(/\/+$/, '');
    const normalizedTarget = targetPath.replace(/\/+$/, '');
    if (normalizedTarget === normalizedRoot) return undefined;
    if (!normalizedTarget.startsWith(`${normalizedRoot}/`)) return undefined;
    return normalizedTarget.slice(normalizedRoot.length + 1);
  }

  /**
   * 取执行环境的**有效**工作区根目录。
   *
   * 远程 SSH 会话的工作区根目录可能是 `~` / `~/app` 这类未展开写法，
   * 必须由环境自己展开成 POSIX 绝对路径，否则相对路径计算与围栏归属判定全部失效。
   */
  private async resolveEnvWorkspaceRoot(env: ExecutionEnvironment): Promise<string> {
    return resolveEffectiveWorkspaceRoot(env);
  }

  /** 按环境类型拼接工作区内的绝对路径（本地用 path，远端用 POSIX）。 */
  private joinWorkspacePath(
    workspaceRoot: string,
    relPath: string,
    env: ExecutionEnvironment,
  ): string {
    return env.kind === 'local'
      ? path.join(workspaceRoot, relPath)
      : path.posix.join(workspaceRoot, relPath);
  }

  /**
   * 远程 SSH 会话的回滚兜底快照（pre-rollback）。
   *
   * 远端会话**绝不能**调用 `ensureLocalTurnCheckpoint`：那会在本机磁盘上
   * 扫描一个根本不存在的远端路径，生成空清单，导致回滚后无法二次撤销。
   * 这里改为把「本次将被改动的远端文件」的当前状态写前备份进 CAS，
   * 从而让「回滚 → 撤销回滚」闭环在远端同样成立。
   */
  async createRemotePreRollbackBackup(params: {
    session: CheckpointSessionHost;
    env: ExecutionEnvironment;
    /** 被回滚目标检查点的清单（提供工作区根目录与环境类型）。 */
    manifest: CheckpointManifest;
    /** 本次要处理（或删除）的相对路径集合。 */
    relPaths: Iterable<string>;
    turnId: string;
    triggerTool: string;
    reason: string;
  }): Promise<string> {
    const settings = this.getSettings();
    const checkpointId = randomUUID();
    const workspaceRoot = await this.resolveEnvWorkspaceRoot(params.env);
    const files: Record<string, CheckpointFileEntry> = {};
    const maxBytes = settings.checkpointMaxFileSizeMb * 1024 * 1024;

    for (const relPath of params.relPaths) {
      if (files[relPath]) continue;
      const absPath = this.joinWorkspacePath(workspaceRoot, relPath, params.env);
      const stat = await params.env.stat(absPath);
      if (!stat || !stat.isFile) {
        files[relPath] = { sha256: '', size: 0, mode: 0o644, existed: false };
        continue;
      }
      if (stat.size > maxBytes) {
        // 超过单文件上限：不纳入备份（撤销回滚时不得把它当成「原本不存在」而删掉）。
        continue;
      }
      const read = await params.env.readFile(absPath);
      const sha256 = await this.putBlob(Buffer.from(read.content, 'utf8'));
      files[relPath] = {
        sha256,
        size: stat.size,
        mode: 0o644,
        existed: true,
      };
    }

    const manifest: CheckpointManifest = {
      id: checkpointId,
      sessionId: params.session.id,
      turnId: params.turnId,
      createdAt: new Date().toISOString(),
      triggerTool: params.triggerTool,
      reason: params.reason,
      environmentKind: 'ssh',
      scope: 'pre-rollback',
      workspacePath: workspaceRoot,
      files,
    };
    await this.writeManifest(manifest);
    await this.touchIndex(workspaceRoot, checkpointId, manifest.createdAt);
    await params.session.append({
      type: 'checkpoint/created',
      checkpointId,
      turnId: params.turnId,
      triggerTool: params.triggerTool,
      reason: params.reason,
      scope: 'pre-rollback',
      fileCount: Object.keys(files).length,
    });
    await this.pruneIfNeeded();
    return checkpointId;
  }

  /* --------------------------- Diff 预览 --------------------------- */

  /**
   * 预览回滚到某检查点将产生的差异（红绿行级）。
   *
   * 对比「检查点内的文件状态」与「当前工作区实时状态」。
   */
  async previewRollback(params: {
    sessionId: string;
    env: ExecutionEnvironment;
    checkpointId: string;
    paths?: string[];
  }): Promise<CheckpointDiffPreview> {
    const manifest = await this.readManifest(params.sessionId, params.checkpointId);
    if (!manifest) {
      throw new ValidationError(`检查点不存在：${params.checkpointId}`);
    }
    const isSelective = Boolean(params.paths && params.paths.length > 0);
    const selected = await this.selectPaths(manifest, params.paths, params.env);
    const changes: FileDiffEntry[] = [];

    for (const relPath of selected) {
      const entry = manifest.files[relPath];
      if (!entry) {
        // 检查点之后新建的文件：被显式选中时只预览这一个，绝不牵连其它新建文件。
        changes.push({
          path: relPath,
          status: 'added',
          additions: 0,
          deletions: 0,
          diffLines: [{ type: 'add', text: '（检查点之后新建的文件）' }],
        });
        continue;
      }
      const change = await this.diffAgainstCurrent(manifest, relPath, entry, params.env);
      if (change) changes.push(change);
    }

    // 本地全量快照：还需要识别「检查点之后新增的文件」
    // 铁律：只有**整轮回滚**才遍历整个工作区；
    // 选择性回滚绝不能把未选中的新建文件混进预览（更不能删掉它们）。
    if (!isSelective && isFullWorkspaceScope(manifest.scope) && params.env.kind === 'local') {
      const current = await this.listWorkspaceFiles(manifest.workspacePath);
      for (const relPath of current) {
        if (selected.has(relPath)) continue;
        if (manifest.files[relPath]) continue;
        changes.push({
          path: relPath,
          status: 'added',
          additions: 0,
          deletions: 0,
          diffLines: [{ type: 'add', text: '（检查点之后新建的文件）' }],
        });
      }
    }

    return {
      checkpoint: this.toSummary(manifest),
      changes,
      totalAdditions: changes.reduce((sum, c) => sum + c.additions, 0),
      totalDeletions: changes.reduce((sum, c) => sum + c.deletions, 0),
    };
  }

  /** 对比单个文件的检查点状态与当前状态。 */
  private async diffAgainstCurrent(
    manifest: CheckpointManifest,
    relPath: string,
    entry: CheckpointFileEntry,
    env: ExecutionEnvironment,
  ): Promise<FileDiffEntry | undefined> {
    const absPath = this.joinWorkspacePath(manifest.workspacePath, relPath, env);
    const currentExists = await this.fileExists(absPath, env);
    const oldText = entry.existed ? (await this.getBlob(entry.sha256)).toString('utf8') : '';

    if (!currentExists) {
      if (!entry.existed) return undefined;
      return {
        path: relPath,
        status: 'deleted',
        additions: 0,
        deletions: oldText.length > 0 ? oldText.split('\n').length : 0,
        diffLines: oldText
          .split('\n')
          .slice(0, MAX_PREVIEW_LINES_PER_FILE)
          .map((text) => ({ type: 'del' as const, text })),
      };
    }

    const currentBuffer = await this.readFileBytes(absPath, env);
    if (!currentBuffer) return undefined;
    if (currentBuffer.includes(0) || oldText.includes('\0')) {
      return {
        path: relPath,
        status: 'modified',
        additions: 0,
        deletions: 0,
        binary: true,
        diffLines: [],
      };
    }
    const newText = currentBuffer.toString('utf8');
    if (newText === oldText && entry.existed) return undefined;

    const lines = diffLines(oldText, newText).slice(0, MAX_PREVIEW_LINES_PER_FILE);
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.type === 'add') additions += 1;
      if (line.type === 'del') deletions += 1;
    }
    return {
      path: relPath,
      status: entry.existed ? 'modified' : 'added',
      additions,
      deletions,
      diffLines: lines,
    };
  }

  private async fileExists(absPath: string, env: ExecutionEnvironment): Promise<boolean> {
    if (env.kind === 'local') {
      return fs.existsSync(absPath);
    }
    const stat = await env.stat(absPath);
    return stat !== null;
  }

  private async readFileBytes(
    absPath: string,
    env: ExecutionEnvironment,
  ): Promise<Buffer | undefined> {
    if (env.kind === 'local') {
      try {
        return await fsp.readFile(absPath);
      } catch {
        return undefined;
      }
    }
    try {
      const read = await env.readFile(absPath);
      return Buffer.from(read.content, 'utf8');
    } catch {
      return undefined;
    }
  }

  /** 列出当前工作区的全部相对文件路径（仅本地模式）。 */
  private async listWorkspaceFiles(workspaceRoot: string): Promise<string[]> {
    const out: string[] = [];
    const root = path.resolve(workspaceRoot);
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (DEFAULT_IGNORED_DIRS.includes(entry.name)) continue;
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = path.relative(root, full);
        if (rel) out.push(rel);
      }
    };
    await walk(root);
    return out.sort();
  }

  /**
   * 校验并选出要处理的相对路径集合。
   *
   * 铁律（选择性回滚）：
   * - 路径必须在检查点清单内，**或**是「检查点之后新建、当前工作区仍存在」的文件；
   * - 后者只允许在**工作区全量快照**下生效，且只处理用户显式选中的这一个文件；
   * - 「新建文件」的判定口径必须与整轮回滚**完全一致**（同一份工作区文件清单），
   *   否则默认忽略目录（dist / node_modules …）里的文件会被误当成新建文件删掉；
   * - 其余情况一律抛 `ValidationError`。
   */
  private async selectPaths(
    manifest: CheckpointManifest,
    paths: string[] | undefined,
    env: ExecutionEnvironment,
  ): Promise<Set<string>> {
    const all = Object.keys(manifest.files);
    if (!paths || paths.length === 0) return new Set(all);
    const out = new Set<string>();
    // 惰性计算「当前工作区文件清单」：与整轮回滚的「新建文件」判定同源。
    let currentFiles: Set<string> | undefined;
    const loadCurrentFiles = async (): Promise<Set<string>> => {
      if (!currentFiles) {
        currentFiles = new Set(
          env.kind === 'local' ? await this.listWorkspaceFiles(manifest.workspacePath) : [],
        );
      }
      return currentFiles;
    };
    for (const raw of paths) {
      const relPath = this.assertSafeRelPath(raw);
      if (manifest.files[relPath]) {
        out.add(relPath);
        continue;
      }
      if (isFullWorkspaceScope(manifest.scope)) {
        // 检查点之后新建的文件：允许被单独选中并删除。
        if (env.kind === 'local') {
          const listing = await loadCurrentFiles();
          if (listing.has(relPath)) {
            out.add(relPath);
            continue;
          }
        } else {
          const absPath = this.joinWorkspacePath(manifest.workspacePath, relPath, env);
          if (await this.fileExists(absPath, env)) {
            out.add(relPath);
            continue;
          }
        }
      }
      throw new ValidationError(`检查点中不存在文件：${relPath}`);
    }
    return out;
  }

  /** 相对路径安全校验：禁止绝对路径、禁止 `..`、必须位于工作区之内。 */
  private assertSafeRelPath(raw: string): string {
    const relPath = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (relPath.length === 0) throw new ValidationError('文件路径不能为空。');
    if (path.posix.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
      throw new ValidationError(`非法路径（禁止绝对路径）：${raw}`);
    }
    if (relPath.split('/').some((seg) => seg === '..')) {
      throw new ValidationError(`非法路径（禁止 .. 穿越）：${raw}`);
    }
    return relPath;
  }

  /* --------------------------- 回滚 --------------------------- */

  /**
   * 回滚到指定检查点。
   *
   * 1. 先拍一份 `pre-rollback` 兜底快照（防用户点错后悔）；
   * 2. 还原被改文件、恢复被删文件、清理本轮之后新建的文件；
   * 3. 回滚只还原工作区文件，**不删除任何历史对话**。
   */
  async rollback(params: {
    session: CheckpointSessionHost;
    env: ExecutionEnvironment;
    checkpointId: string;
    paths?: string[];
    turnId?: string;
  }): Promise<{
    backupCheckpointId: string;
    restoredPaths: string[];
    deletedPaths: string[];
  }> {
    const manifest = await this.readManifest(params.session.id, params.checkpointId);
    if (!manifest) {
      throw new ValidationError(`检查点不存在：${params.checkpointId}`);
    }
    const isSelective = Boolean(params.paths && params.paths.length > 0);
    const selected = await this.selectPaths(manifest, params.paths, params.env);

    // 1. 兜底快照
    // 铁律：远程 SSH 会话绝不能走 `ensureLocalTurnCheckpoint`——
    // 那会在本机磁盘上扫描一个不存在的远端路径（空清单），回滚后无法二次撤销。
    // 远端走「写前备份」式兜底快照，只覆盖本次真正会被改动的文件。
    const backupTurnId = params.turnId ?? `pre-rollback-${randomUUID()}`;
    const backupCheckpointId =
      params.env.kind === 'ssh'
        ? await this.createRemotePreRollbackBackup({
            session: params.session,
            env: params.env,
            manifest,
            relPaths: selected,
            turnId: backupTurnId,
            triggerTool: 'rollback',
            reason: `回滚前自动备份（目标检查点 ${params.checkpointId}）`,
          })
        : ((await this.ensureLocalTurnCheckpoint({
            session: params.session,
            turnId: backupTurnId,
            triggerTool: 'rollback',
            reason: `回滚前自动备份（目标检查点 ${params.checkpointId}）`,
            workspaceRoot: manifest.workspacePath,
            environmentKind: manifest.environmentKind,
            scope: 'pre-rollback',
          })) ?? '');

    const restoredPaths: string[] = [];
    const deletedPaths: string[] = [];

    // 2. 还原 / 删除
    for (const relPath of selected) {
      const entry = manifest.files[relPath];
      const absPath = this.joinWorkspacePath(manifest.workspacePath, relPath, params.env);
      if (!entry) {
        // 检查点之后新建的文件：用户显式选中它 → 直接删除。
        await this.removeFile(absPath, relPath, manifest.workspacePath, params.env);
        deletedPaths.push(relPath);
        continue;
      }
      if (entry.existed) {
        const content = await this.getBlob(entry.sha256);
        await this.writeBack(absPath, content, entry.mode, params.env);
        restoredPaths.push(relPath);
      } else {
        await this.removeFile(absPath, relPath, manifest.workspacePath, params.env);
        deletedPaths.push(relPath);
      }
    }

    // 3. 清理「检查点之后新建的文件」（仅本地全量快照，且**仅整轮回滚**）
    // 铁律：选择性回滚绝不能遍历整个工作区 —— 那会把用户没选中的新建文件全部删光。
    if (!isSelective && isFullWorkspaceScope(manifest.scope) && params.env.kind === 'local') {
      const current = await this.listWorkspaceFiles(manifest.workspacePath);
      for (const relPath of current) {
        if (selected.has(relPath)) continue;
        if (manifest.files[relPath]) continue;
        const absPath = this.joinWorkspacePath(manifest.workspacePath, relPath, params.env);
        await this.removeFile(absPath, relPath, manifest.workspacePath, params.env);
        deletedPaths.push(relPath);
      }
    }

    await params.session.append({
      type: 'checkpoint/restored',
      checkpointId: params.checkpointId,
      backupCheckpointId,
      restoredPaths,
      deletedPaths,
    });

    return { backupCheckpointId, restoredPaths, deletedPaths };
  }

  /** 把原始字节写回工作区（本地直接写盘；远端经 env.writeFile）。 */
  private async writeBack(
    absPath: string,
    content: Buffer,
    mode: number,
    env: ExecutionEnvironment,
  ): Promise<void> {
    if (env.kind === 'local') {
      await fsp.mkdir(path.dirname(absPath), { recursive: true });
      await fsp.writeFile(absPath, content, { mode: mode || 0o644 });
      try {
        await fsp.chmod(absPath, mode || 0o644);
      } catch {
        /* 权限收紧失败不阻塞回滚 */
      }
      return;
    }
    await env.writeFile(absPath, content.toString('utf8'));
  }

  /** 删除新增文件（本地删除并清理因此变空的新建子目录；远端走 env.deleteFile）。 */
  private async removeFile(
    absPath: string,
    relPath: string,
    workspaceRoot: string,
    env: ExecutionEnvironment,
  ): Promise<void> {
    if (env.kind === 'local') {
      try {
        await fsp.rm(absPath, { force: true, recursive: false });
      } catch {
        /* 文件不存在则跳过 */
      }
      await this.pruneEmptyDirs(path.dirname(absPath), workspaceRoot);
      return;
    }
    const deleter = (env as ExecutionEnvironment & { deleteFile?: (p: string) => Promise<void> })
      .deleteFile;
    if (deleter) {
      await deleter.call(env, absPath);
    }
    void relPath;
  }

  /** 自底向上清理空目录（仅清理本轮新建后变空的目录）。 */
  private async pruneEmptyDirs(dir: string, workspaceRoot: string): Promise<void> {
    const root = path.resolve(workspaceRoot);
    let current = path.resolve(dir);
    while (current.startsWith(root) && current !== root) {
      let entries: string[];
      try {
        entries = await fsp.readdir(current);
      } catch {
        return;
      }
      if (entries.length > 0) return;
      try {
        await fsp.rmdir(current);
      } catch {
        return;
      }
      current = path.dirname(current);
    }
  }

  /* --------------------------- 容量治理 --------------------------- */

  private async touchIndex(
    workspacePath: string,
    checkpointId: string,
    lastTouchedAt: string,
  ): Promise<void> {
    const index = await this.readIndex();
    const key = workspacePath;
    const project = index.projects[key] ?? {
      workspacePath,
      lastTouchedAt,
      checkpointIds: [],
    };
    project.lastTouchedAt = lastTouchedAt;
    if (!project.checkpointIds.includes(checkpointId)) project.checkpointIds.push(checkpointId);
    index.projects[key] = project;
    await this.writeIndex(index);
  }

  /** 超过上限时淘汰最旧快照，并 GC 无引用 blob。 */
  async pruneIfNeeded(): Promise<void> {
    const settings = this.getSettings();
    const maxPerProject = settings.checkpointMaxPerProject;
    const maxTotalBytes = settings.checkpointMaxTotalSizeMb * 1024 * 1024;

    const index = await this.readIndex();
    let changed = false;

    for (const [key, project] of Object.entries(index.projects)) {
      if (project.checkpointIds.length <= maxPerProject) continue;
      const excess = project.checkpointIds.slice(0, project.checkpointIds.length - maxPerProject);
      for (const checkpointId of excess) {
        // `removeManifest` 自己维护磁盘索引，内存里的 index 随之失效，
        // 因此循环结束后**绝不**再用陈旧内存对象覆盖磁盘索引。
        await this.removeManifest(project.workspacePath, checkpointId);
        project.checkpointIds = project.checkpointIds.filter((id) => id !== checkpointId);
        changed = true;
      }
    }

    // 全局容量超限：按最旧顺序淘汰
    let total = await this.totalBytes();
    if (total > maxTotalBytes) {
      // 先回收无引用 blob：否则 blob 一直占着容量，
      // 循环会把所有项目的全部快照一口气删光。
      await this.gcBlobs();
      total = await this.totalBytes();
      const all = await this.allManifests();
      all.sort((a, b) => (a.manifest.createdAt < b.manifest.createdAt ? -1 : 1));
      for (const item of all) {
        if (total <= maxTotalBytes) break;
        await this.removeManifest(item.manifest.workspacePath, item.manifest.id, item.sessionId);
        // 每淘汰一个快照就立刻 GC 一次并重算容量，
        // 否则 `total` 永远不降，循环会误删全部快照。
        await this.gcBlobs();
        total = await this.totalBytes();
        changed = true;
      }
    }

    if (changed) {
      await this.gcBlobs();
    }
  }

  private async allManifests(): Promise<{ manifest: CheckpointManifest; sessionId: string }[]> {
    const out: { manifest: CheckpointManifest; sessionId: string }[] = [];
    let sessions: string[];
    try {
      sessions = await fsp.readdir(this.paths.manifestsDir);
    } catch {
      return out;
    }
    for (const sessionId of sessions) {
      const dir = path.join(this.paths.manifestsDir, sessionId);
      let files: string[];
      try {
        files = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const manifest = await this.readManifest(sessionId, file.replace(/\.json$/, ''));
        if (manifest) out.push({ manifest, sessionId });
      }
    }
    return out;
  }

  /** 删除清单文件并同步索引。 */
  private async removeManifest(
    workspacePath: string,
    checkpointId: string,
    sessionId?: string,
  ): Promise<void> {
    const targetSessionId =
      sessionId ??
      (await this.findSessionIdForCheckpoint(checkpointId)) ??
      undefined;
    if (targetSessionId) {
      try {
        await fsp.rm(this.manifestPath(targetSessionId, checkpointId), { force: true });
      } catch {
        /* 忽略 */
      }
    }
    const index = await this.readIndex();
    const project = index.projects[workspacePath];
    if (project) {
      project.checkpointIds = project.checkpointIds.filter((id) => id !== checkpointId);
      if (project.checkpointIds.length === 0) delete index.projects[workspacePath];
      await this.writeIndex(index);
    }
  }

  private async findSessionIdForCheckpoint(checkpointId: string): Promise<string | undefined> {
    const all = await this.allManifests();
    return all.find((item) => item.manifest.id === checkpointId)?.sessionId;
  }

  /** 垃圾回收：删除任何现存清单都未引用的孤儿 blob。 */
  async gcBlobs(): Promise<number> {
    const referenced = new Set<string>();
    for (const item of await this.allManifests()) {
      for (const entry of Object.values(item.manifest.files)) {
        if (entry.existed && entry.sha256) referenced.add(entry.sha256);
      }
    }
    let removed = 0;
    let shards: string[];
    try {
      shards = await fsp.readdir(this.paths.blobsDir);
    } catch {
      return 0;
    }
    for (const shard of shards) {
      const shardDir = path.join(this.paths.blobsDir, shard);
      let files: string[];
      try {
        files = await fsp.readdir(shardDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.gz')) continue;
        const sha256 = file.replace(/\.gz$/, '');
        if (referenced.has(sha256)) continue;
        try {
          await fsp.rm(path.join(shardDir, file), { force: true });
          removed += 1;
        } catch {
          /* 忽略 */
        }
      }
    }
    return removed;
  }

  /** 影子库容量统计。 */
  async status(): Promise<{
    rootDir: string;
    totalBytes: number;
    blobCount: number;
    checkpointCount: number;
    projects: {
      workspacePath: string;
      checkpointCount: number;
      lastTouchedAt: string;
      exists: boolean;
    }[];
  }> {
    const totalBytes = await this.totalBytes();
    const blobCount = await this.countBlobs();
    const manifests = await this.allManifests();
    const index = await this.readIndex();
    const projects = Object.values(index.projects).map((project) => ({
      workspacePath: project.workspacePath,
      checkpointCount: project.checkpointIds.length,
      lastTouchedAt: project.lastTouchedAt,
      exists: fs.existsSync(project.workspacePath),
    }));
    projects.sort((a, b) => (a.lastTouchedAt < b.lastTouchedAt ? 1 : -1));
    return {
      rootDir: this.paths.rootDir,
      totalBytes,
      blobCount,
      checkpointCount: manifests.length,
      projects,
    };
  }

  private async totalBytes(): Promise<number> {
    let total = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const stat = await fsp.stat(full).catch(() => null);
        if (stat) total += stat.size;
      }
    };
    await walk(this.paths.rootDir);
    return total;
  }

  private async countBlobs(): Promise<number> {
    let count = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile() && entry.name.endsWith('.gz')) count += 1;
      }
    };
    await walk(this.paths.blobsDir);
    return count;
  }

  /** 一键清空影子快照库。 */
  async clear(): Promise<void> {
    await fsp.rm(this.paths.rootDir, { recursive: true, force: true });
    await this.ensureDirs();
    this.statCache.clear();
    this.turnCheckpoints.clear();
    await this.writeIndex({ projects: {} });
  }
}

/**
 * 是否为「工作区全量」作用域。
 *
 * 'workspace' 是普通轮次快照，'pre-rollback' 是回滚前的兜底快照，
 * 两者都覆盖整个工作区文件树，因此都需要识别「之后新建的文件」。
 */
export function isFullWorkspaceScope(scope: CheckpointScope): boolean {
  return scope === 'workspace' || scope === 'pre-rollback';
}

/** 会话环境 → 检查点环境类型。 */
export function environmentKindOf(environment: SessionEnvironment): 'local' | 'ssh' {
  return environment.kind === 'ssh' ? 'ssh' : 'local';
}
