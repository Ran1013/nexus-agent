import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MEMORY_LIMIT_BYTES,
  type KnownProject,
  type MemoryDocument,
  type MemoryScope,
  type MemoryVersion,
} from '@nexus/protocol';
import { nexusPaths, projectMemoryDir, projectMemoryFile, type NexusPaths } from '../paths.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { MemoryGuard } from './MemoryGuard.js';

export interface MemoryStoreOptions {
  stateRoot: string;
}

export interface MemoryWriteOptions {
  /** scope='project' 时必填：项目工作目录。 */
  workspaceRoot?: string;
  /** 跳过 MemoryGuard 校验（仅供内部受信任内容使用，默认 false）。 */
  skipGuard?: boolean;
}

export interface TruncateResult {
  text: string;
  exceeded: boolean;
}

/** 解析真实路径（不存在时退回原路径）。 */
function realpathSafe(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

/** 原子写：先写临时文件再 rename，避免读到半截内容。 */
async function writeFileAtomic(file: string, content: string, mode?: number): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  await fsp.writeFile(tmp, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode });
  await fsp.rename(tmp, file);
}

/**
 * 解析记忆正文中的 `#标签`。
 *
 * 规则：
 * - 标签形如 `#foo` / `#foo-bar` / `#中文`；
 * - 数字开头的（`#1`）不算标签（多半是标题编号）；
 * - 重复标签去重，顺序按首次出现。
 */
export function extractTags(content: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pattern = /(^|[^\w#])#([A-Za-z一-龥][\w一-龥-]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const tag = match[2] as string;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/**
 * 按标签过滤记忆正文：只保留命中该标签的行。
 *
 * 命中判定大小写不敏感；无匹配时返回空数组。
 */
export function filterByTag(content: string, tag: string): string {
  const target = tag.trim().toLowerCase();
  if (!target) return content;
  const pattern = new RegExp(`(^|[^\\w#])#${escapeRegExp(target)}([^\\w一-龥-]|$)`, 'i');
  return content
    .split('\n')
    .filter((line) => pattern.test(line))
    .join('\n');
}

/** 转义正则元字符。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 三层 Markdown 长期记忆仓库。
 *
 * - user   → <stateRoot>/memory/USER.local.md
 * - global → <stateRoot>/memory/MEMORY.local.md
 * - project→ <stateRoot>/projects/<projectHash>/AGENTS.local.md（绝不写入业务仓库）
 *
 * 每次写入前自动为旧内容拍一份版本快照（每层最多保留 30 份），
 * 回滚走同一条写路径，因此回滚前的当前状态同样会被备份。
 */
export class MemoryStore {
  private static snapshotSeq = 0;
  readonly stateRoot: string;
  readonly paths: NexusPaths;

  constructor(options: MemoryStoreOptions) {
    this.stateRoot = path.resolve(options.stateRoot);
    this.paths = nexusPaths(this.stateRoot);
  }

  /* --------------------------- 路径与哈希 --------------------------- */

  /** 项目路径哈希：sha256(realpath(workspaceRoot)).slice(0, 16)。 */
  static projectHash(workspaceRoot: string): string {
    const real = realpathSafe(path.resolve(workspaceRoot));
    return createHash('sha256').update(real).digest('hex').slice(0, 16);
  }

  /** 该层记忆在磁盘上的绝对路径。 */
  fileFor(scope: MemoryScope, workspaceRoot?: string): string {
    if (scope === 'user') return this.paths.userMemoryFile;
    if (scope === 'global') return this.paths.globalMemoryFile;
    if (!workspaceRoot) return '';
    return projectMemoryFile(this.stateRoot, MemoryStore.projectHash(workspaceRoot));
  }

  /** 快照目录名：user / global / project-<hash>。 */
  scopeKey(scope: MemoryScope, workspaceRoot?: string): string {
    if (scope === 'user') return 'user';
    if (scope === 'global') return 'global';
    if (!workspaceRoot) return 'project';
    return `project-${MemoryStore.projectHash(workspaceRoot)}`;
  }

  versionsDir(scope: MemoryScope, workspaceRoot?: string): string {
    return path.join(this.paths.memoryVersionsDir, this.scopeKey(scope, workspaceRoot));
  }

  /* ------------------------------ 读取 ------------------------------ */

  async read(scope: MemoryScope, workspaceRoot?: string): Promise<MemoryDocument> {
    const file = this.fileFor(scope, workspaceRoot);
    const content = file ? await fsp.readFile(file, 'utf8').catch(() => '') : '';
    const byteLength = Buffer.byteLength(content, 'utf8');
    let updatedAt: string | null = null;
    if (file) {
      const stat = await fsp.stat(file).catch(() => null);
      updatedAt = stat ? stat.mtime.toISOString() : null;
    }
    return {
      scope,
      path: file,
      content,
      byteLength,
      limitBytes: MEMORY_LIMIT_BYTES,
      exceeded: byteLength > MEMORY_LIMIT_BYTES,
      updatedAt,
      tags: extractTags(content),
    };
  }

  /**
   * 枚举三层记忆中的全部 `#标签`。
   *
   * @param workspaceRoot 读取项目记忆时需要的工作区根目录（缺省跳过项目层）。
   */
  async listTags(workspaceRoot?: string): Promise<string[]> {
    const scopes: MemoryScope[] = ['user', 'global'];
    const seen = new Map<string, string>();
    for (const scope of scopes) {
      const doc = await this.read(scope);
      for (const tag of doc.tags ?? []) {
        const key = tag.toLowerCase();
        if (!seen.has(key)) seen.set(key, tag);
      }
    }
    if (workspaceRoot) {
      const doc = await this.read('project', workspaceRoot);
      for (const tag of doc.tags ?? []) {
        const key = tag.toLowerCase();
        if (!seen.has(key)) seen.set(key, tag);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }

  /**
   * 按标签读取记忆（三层合并）。
   *
   * 返回每层中命中该标签的行；未命中任何内容时各层 content 为空串。
   * 返回结构与不筛选时保持一致（按 scope 键入），便于前端复用同一套渲染逻辑。
   */
  async readByTag(
    tag: string,
    workspaceRoot?: string,
  ): Promise<{
    tag: string;
    layers: Record<MemoryScope, MemoryDocument>;
    tags: string[];
  }> {
    const layers: Record<MemoryScope, MemoryDocument> = {
      user: await this.read('user'),
      global: await this.read('global'),
      project: await this.read('project', workspaceRoot),
    };
    for (const scope of ['user', 'global', 'project'] as MemoryScope[]) {
      const doc = layers[scope];
      layers[scope] = { ...doc, content: filterByTag(doc.content, tag) };
    }
    return { tag, layers, tags: await this.listTags(workspaceRoot) };
  }

  /* ------------------------------ 写入 ------------------------------ */

  /**
   * 写入某层记忆。
   * 写入前会自动为旧内容拍快照（旧内容非空且与新内容不同时）。
   */
  async write(
    scope: MemoryScope,
    content: string,
    options: MemoryWriteOptions = {},
  ): Promise<MemoryDocument> {
    if (!options.skipGuard) {
      MemoryGuard.assert(content, '记忆内容');
    }
    const file = this.fileFor(scope, options.workspaceRoot);
    if (!file) throw new ValidationError('项目记忆写入必须提供 workspaceRoot');

    const previous = await fsp.readFile(file, 'utf8').catch(() => '');
    if (previous.trim().length > 0 && previous !== content) {
      await this.snapshot(scope, previous, options.workspaceRoot);
    }

    await writeFileAtomic(file, content);
    if (scope === 'project' && options.workspaceRoot) {
      await this.writeProjectMeta(MemoryStore.projectHash(options.workspaceRoot), options.workspaceRoot);
    }
    return this.read(scope, options.workspaceRoot);
  }

  /* ---------------------------- 版本快照 ---------------------------- */

  /** 为当前内容拍一份版本快照，返回 versionId。 */
  async snapshot(
    scope: MemoryScope,
    content: string,
    workspaceRoot?: string,
  ): Promise<string> {
    const dir = this.versionsDir(scope, workspaceRoot);
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const seq = String((MemoryStore.snapshotSeq += 1)).padStart(6, '0');
    const rand = randomBytes(3).toString('hex');
    const versionId = `${stamp}-${seq}-${rand}`;
    await fsp.writeFile(path.join(dir, `${versionId}.md`), content, 'utf8');
    await this.pruneVersions(dir);
    return versionId;
  }

  /** 每个 scopeKey 目录最多保留最新 30 份快照。 */
  private async pruneVersions(dir: string): Promise<void> {
    const entries = (await fsp.readdir(dir).catch(() => [])) as string[];
    const snapshots = entries.filter((f) => f.endsWith('.md')).sort();
    const excess = snapshots.length - 30;
    for (let i = 0; i < excess; i += 1) {
      const oldest = snapshots[i];
      if (oldest) await fsp.rm(path.join(dir, oldest), { force: true });
    }
  }

  /** 列出某层的历史快照（最新在前）。 */
  async listVersions(scope: MemoryScope, workspaceRoot?: string): Promise<MemoryVersion[]> {
    const dir = this.versionsDir(scope, workspaceRoot);
    const entries = (await fsp.readdir(dir).catch(() => [])) as string[];
    const files = entries.filter((f) => f.endsWith('.md')).sort().reverse();
    const out: MemoryVersion[] = [];
    for (const file of files) {
      const full = path.join(dir, file);
      const content = await fsp.readFile(full, 'utf8').catch(() => '');
      const stat = await fsp.stat(full).catch(() => null);
      out.push({
        versionId: file.replace(/\.md$/, ''),
        scope,
        scopeKey: this.scopeKey(scope, workspaceRoot),
        createdAt: stat ? stat.mtime.toISOString() : new Date().toISOString(),
        byteLength: Buffer.byteLength(content, 'utf8'),
        preview: content.slice(0, 400),
      });
    }
    return out;
  }

  /** 读取指定快照的完整内容。 */
  async readVersion(scope: MemoryScope, versionId: string, workspaceRoot?: string): Promise<string | null> {
    const dir = this.versionsDir(scope, workspaceRoot);
    const safeId = versionId.replace(/[^A-Za-z0-9._-]/g, '');
    if (!safeId) return null;
    const full = path.join(dir, `${safeId}.md`);
    try {
      return await fsp.readFile(full, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * 回滚到指定历史版本。
   * 因为走的是同一条 write 路径，被覆盖掉的当前状态也会自动留下一份快照。
   */
  async rollback(
    scope: MemoryScope,
    versionId: string,
    workspaceRoot?: string,
  ): Promise<MemoryDocument> {
    const content = await this.readVersion(scope, versionId, workspaceRoot);
    if (content === null) throw new NotFoundError(`快照不存在：${versionId}`);
    return this.write(scope, content, { workspaceRoot });
  }

  /* ---------------------------- 项目登记 ---------------------------- */

  private async writeProjectMeta(projectHash: string, workspaceRoot: string): Promise<void> {
    const dir = projectMemoryDir(this.stateRoot, projectHash);
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'meta.json');
    const payload = {
      projectHash,
      workspaceRoot: path.resolve(workspaceRoot),
      updatedAt: new Date().toISOString(),
    };
    await writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
  }

  /** 枚举所有已知项目（供 Web「记忆中心」切换项目记忆）。 */
  async knownProjects(): Promise<KnownProject[]> {
    const entries = (await fsp.readdir(this.paths.projectsDir, { withFileTypes: true }).catch(
      () => [],
    )) as fs.Dirent[];
    const out: KnownProject[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaPath = path.join(this.paths.projectsDir, entry.name, 'meta.json');
      const raw = await fsp.readFile(metaPath, 'utf8').catch(() => '');
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as KnownProject;
        out.push({
          projectHash: parsed.projectHash ?? entry.name,
          workspaceRoot: parsed.workspaceRoot ?? '',
          updatedAt: parsed.updatedAt ?? null,
        });
      } catch {
        /* 忽略损坏的 meta.json */
      }
    }
    return out.sort((a, b) => a.projectHash.localeCompare(b.projectHash));
  }

  /* ---------------------------- 截断工具 ---------------------------- */

  /**
   * 按 UTF-8 字节数安全截断（只在完整行边界处截断）。
   * 超限时追加提示行，告知用户该层已超 8 KB。
   */
  static truncate(
    content: string,
    limit: number = MEMORY_LIMIT_BYTES,
    note = '[提示：该层记忆超过 8KB 上限已被截断，请提醒用户在记忆中心精简]',
  ): TruncateResult {
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes <= limit) return { text: content, exceeded: false };

    const noteBytes = Buffer.byteLength(`${note}\n`, 'utf8');
    const budget = Math.max(limit - noteBytes, 0);
    let acc = '';
    let used = 0;
    for (const line of content.split('\n')) {
      const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
      if (used + lineBytes > budget) break;
      acc += `${line}\n`;
      used += lineBytes;
    }
    return { text: `${acc}${note}\n`, exceeded: true };
  }
}
