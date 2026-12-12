import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import type {
  DiffLine,
  DraftDetail,
  DraftPayload,
  DraftProposal,
  DraftTargetScope,
  MemoryConflict,
} from '@nexus/protocol';
import { nexusPaths } from '../paths.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { MemoryGuard } from '../memory/MemoryGuard.js';
import { MemoryStore } from '../memory/MemoryStore.js';
import { MemoryConflictDetector } from '../memory/MemoryConflictDetector.js';
import { diffLines } from './diff.js';

export interface DraftStoreOptions {
  stateRoot: string;
  memoryStore: MemoryStore;
  /** 草稿状态变化回调（用于广播 runtime/drafts-updated）。 */
  onChange?: (event: { draftId?: string; pendingCount: number }) => void;
  /** Skill 落盘后热刷新技能注册表。 */
  onSkillAccepted?: (skillName: string, workspaceRoot?: string) => void | Promise<void>;
}

export interface ProposeInput {
  payload: DraftPayload;
  title?: string;
  reason?: string;
  sessionId?: string;
  workspaceRoot?: string;
}

export interface AcceptOverrides {
  /** 用户在审阅卡上微调后的正文。 */
  content?: string;
  /** Skill 草稿的落盘位置切换。 */
  targetScope?: DraftTargetScope;
}

export interface AcceptResult {
  draft: DraftProposal;
  /** 实际落盘路径。 */
  path: string;
}

/** 技能名白名单：严防 `../` 路径穿越。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]{1,62}$/;

interface DraftsFile {
  drafts: DraftProposal[];
}

/**
 * 草稿池：所有「记忆 / 技能」变更的唯一入口。
 *
 * 铁律：这里只产生 `pending` 草稿；只有用户显式采纳（acceptDraft）才会落盘，
 * 丢弃（discardDraft）不得对记忆文件或技能目录留下任何写入痕迹。
 */
export class DraftStore {
  readonly stateRoot: string;
  private readonly memoryStore: MemoryStore;
  private readonly draftsFile: string;
  private readonly onChange?: DraftStoreOptions['onChange'];
  private readonly onSkillAccepted?: DraftStoreOptions['onSkillAccepted'];
  /**
   * 写互斥链：把 `load -> 修改 -> save` 的整个过程串行化。
   * 两个会话同时结束复盘时，可能并发覆盖 drafts.json；这里用轻量 Promise 链保证顺序。
   */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: DraftStoreOptions) {
    this.stateRoot = path.resolve(options.stateRoot);
    this.memoryStore = options.memoryStore;
    this.draftsFile = nexusPaths(this.stateRoot).draftsFile;
    this.onChange = options.onChange;
    this.onSkillAccepted = options.onSkillAccepted;
  }

  /* ------------------------------ 持久化 ------------------------------ */

  private async load(): Promise<DraftProposal[]> {
    const raw = await fsp.readFile(this.draftsFile, 'utf8').catch(() => '');
    if (!raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw) as DraftsFile;
      return Array.isArray(parsed.drafts) ? parsed.drafts : [];
    } catch {
      return [];
    }
  }

  private async save(drafts: DraftProposal[]): Promise<void> {
    await fsp.mkdir(path.dirname(this.draftsFile), { recursive: true });
    const tmp = `${this.draftsFile}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, `${JSON.stringify({ drafts }, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, this.draftsFile);
    await fsp.chmod(this.draftsFile, 0o600).catch(() => undefined);
  }

  /**
   * 串行执行一个写事务（load -> 修改 -> save 全过程都在锁内）。
   * 避免并发写导致 drafts.json 丢写。
   */
  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(fn, fn);
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /* -------------------------------- 查询 ------------------------------- */

  async list(status: 'pending' | 'all' = 'all'): Promise<DraftProposal[]> {
    const drafts = await this.load();
    const filtered = status === 'pending' ? drafts.filter((d) => d.status === 'pending') : drafts;
    return [...filtered].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<DraftProposal | undefined> {
    const drafts = await this.load();
    return drafts.find((d) => d.id === id);
  }

  async pendingCount(): Promise<number> {
    const drafts = await this.load();
    return drafts.filter((d) => d.status === 'pending').length;
  }

  /* -------------------------------- 提案 ------------------------------- */

  /**
   * 新建一份 pending 草稿。
   * 入库时即过一次 MemoryGuard：命中安全红线直接拒绝，绝不入库。
   */
  async propose(input: ProposeInput): Promise<DraftProposal> {
    const { payload } = input;
    const now = new Date().toISOString();

    if (payload.kind === 'memory') {
      const text = payload.operation === 'replace' ? (payload.proposedContent ?? '') : payload.proposedBlock;
      const verdict = MemoryGuard.validate(text);
      if (!verdict.ok) {
        throw new ValidationError(`记忆草稿未通过安全校验：${verdict.reason ?? '命中安全红线'}`);
      }
      if (payload.operation === 'replace' && !payload.proposedContent?.trim()) {
        throw new ValidationError('replace 记忆草稿必须提供 proposedContent');
      }
      if (payload.operation === 'append' && !payload.proposedBlock.trim()) {
        throw new ValidationError('append 记忆草稿必须提供 proposedBlock');
      }
    } else {
      assertSkillName(payload.skillName);
      assertSkillMarkdown(payload.proposedMarkdown);
      const verdict = MemoryGuard.validate(payload.proposedMarkdown);
      if (!verdict.ok) {
        throw new ValidationError(`技能草稿未通过安全校验：${verdict.reason ?? '命中安全红线'}`);
      }
    }

    const draft = {
      ...payload,
      id: randomUUID(),
      title: input.title?.trim() || defaultTitle(payload),
      reason: input.reason?.trim() ?? '',
      status: 'pending' as const,
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
      createdAt: now,
    } as DraftProposal;

    return this.withWriteLock(async () => {
      const drafts = await this.load();
      drafts.push(draft);
      await this.save(drafts);
      this.onChange?.({
        draftId: draft.id,
        pendingCount: drafts.filter((d) => d.status === 'pending').length,
      });
      return draft;
    });
  }

  /* ------------------------------ 目标文本 ----------------------------- */

  /** 计算草稿采纳后的最终文件内容。 */
  async targetText(draft: DraftProposal, overrides: AcceptOverrides = {}): Promise<string> {
    if (draft.kind === 'memory') {
      if (draft.operation === 'append') {
        // 追加型草稿：用户微调后的内容是「新增片段」，
        // 必须与磁盘上的既有记忆拼接，绝不能当成整份文件的最终全文覆盖既有记忆。
        const block = (overrides.content ?? draft.proposedBlock).trim();
        const trimmedExisting = (
          await this.memoryStore.read(draft.scope, draft.workspaceRoot)
        ).content.trimEnd();
        if (!block) return trimmedExisting ? `${trimmedExisting}\n` : '';
        return trimmedExisting ? `${trimmedExisting}\n\n${block}\n` : `${block}\n`;
      }
      if (overrides.content !== undefined) {
        return overrides.content.endsWith('\n') ? overrides.content : `${overrides.content}\n`;
      }
      const content = draft.proposedContent ?? '';
      return content.endsWith('\n') ? content : `${content}\n`;
    }
    const content = overrides.content ?? draft.proposedMarkdown;
    return content.endsWith('\n') ? content : `${content}\n`;
  }

  /** 计算草稿落盘的目标路径。 */
  targetPath(draft: DraftProposal, overrides: AcceptOverrides = {}): string {
    if (draft.kind === 'skill') {
      const scope = overrides.targetScope ?? draft.targetScope;
      const dir =
        scope === 'project'
          ? path.join(draft.workspaceRoot ?? '', '.nexus', 'skills')
          : path.join(this.stateRoot, 'skills');
      return path.join(dir, draft.skillName, 'SKILL.md');
    }
    return this.memoryStore.fileFor(draft.scope, draft.workspaceRoot);
  }

  /** 实时计算草稿与当前磁盘内容的行级 Diff。 */
  async diff(draft: DraftProposal): Promise<DiffLine[]> {
    const target = await this.targetText(draft);
    if (draft.kind === 'skill') {
      const current = await fsp.readFile(this.targetPath(draft), 'utf8').catch(() => '');
      return diffLines(current, target);
    }
    const current = (await this.memoryStore.read(draft.scope, draft.workspaceRoot)).content;
    return diffLines(current, target);
  }

  /**
   * 列表接口用的详情（附加实时 Diff、目标路径与记忆冲突检测结果）。
   *
   * V10：记忆类草稿会自动与既有记忆比对，识别矛盾 / 重复，
   * 让用户在采纳前就能看到「这和已有记忆打架了」。
   */
  async detail(draft: DraftProposal): Promise<DraftDetail> {
    const detail: DraftDetail = {
      ...draft,
      diff: await this.diff(draft),
      targetPath: this.targetPath(draft),
    } as DraftDetail;
    if (draft.kind === 'memory') {
      detail.conflicts = await this.detectConflicts(draft);
    }
    return detail;
  }

  /**
   * 检测记忆草稿与既有记忆的冲突。
   *
   * 比对对象是目标层记忆的现有全文；草稿正文按行拆分逐条比对。
   */
  async detectConflicts(draft: DraftProposal): Promise<MemoryConflict[]> {
    if (draft.kind !== 'memory') return [];
    const existing = (await this.memoryStore.read(draft.scope, draft.workspaceRoot)).content;
    if (!existing.trim()) return [];
    const proposedText =
      draft.operation === 'replace' ? (draft.proposedContent ?? '') : draft.proposedBlock;
    const detector = new MemoryConflictDetector();
    const conflicts: MemoryConflict[] = [];
    for (const line of proposedText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      conflicts.push(...detector.detect(existing, trimmed));
    }
    return conflicts;
  }

  /* ------------------------------ 采纳 / 丢弃 -------------------------- */

  /**
   * 采纳草稿：落盘记忆或技能。
   * 落盘前会再过一次 MemoryGuard；不通过则抛错，草稿保持 pending 供用户修改。
   */
  async accept(id: string, overrides: AcceptOverrides = {}): Promise<AcceptResult> {
    return this.withWriteLock(async () => {
      const drafts = await this.load();
      const draft = drafts.find((d) => d.id === id);
      if (!draft) throw new NotFoundError('草稿不存在');
      if (draft.status !== 'pending') {
        throw new ValidationError(`草稿已处理（${draft.status}），不能重复采纳`);
      }

      const target = await this.targetText(draft, overrides);

      if (draft.kind === 'memory') {
        MemoryGuard.assert(target, '记忆内容');
        await this.memoryStore.write(draft.scope, target, { workspaceRoot: draft.workspaceRoot });
      } else {
        assertSkillName(draft.skillName);
        assertSkillMarkdown(target);
        MemoryGuard.assert(target, '技能内容');
        const file = this.targetPath(draft, overrides);
        await this.writeSkillFile(draft.skillName, file, target);
        await this.onSkillAccepted?.(draft.skillName, draft.workspaceRoot);
      }

      const decided: DraftProposal = {
        ...draft,
        status: 'accepted',
        decidedAt: new Date().toISOString(),
        targetPath: this.targetPath(draft, overrides),
      } as DraftProposal;
      const next = drafts.map((d) => (d.id === id ? decided : d));
      await this.save(next);
      this.onChange?.({
        draftId: id,
        pendingCount: next.filter((d) => d.status === 'pending').length,
      });
      return { draft: decided, path: decided.targetPath ?? '' };
    });
  }

  /** 丢弃草稿：只改草稿池状态，绝不触碰记忆文件与技能目录。 */
  async discard(id: string): Promise<DraftProposal> {
    return this.withWriteLock(async () => {
      const drafts = await this.load();
      const draft = drafts.find((d) => d.id === id);
      if (!draft) throw new NotFoundError('草稿不存在');
      if (draft.status !== 'pending') {
        throw new ValidationError(`草稿已处理（${draft.status}）`);
      }
      const decided = {
        ...draft,
        status: 'discarded' as const,
        decidedAt: new Date().toISOString(),
      } as DraftProposal;
      const next = drafts.map((d) => (d.id === id ? decided : d));
      await this.save(next);
      this.onChange?.({
        draftId: id,
        pendingCount: next.filter((d) => d.status === 'pending').length,
      });
      return decided;
    });
  }

  /** 写入 SKILL.md：已有旧文件时先备份到版本目录。 */
  private async writeSkillFile(skillName: string, file: string, content: string): Promise<void> {
    const existing = await fsp.readFile(file, 'utf8').catch(() => null);
    if (existing !== null) {
      const dir = path.join(this.memoryStore.paths.memoryVersionsDir, `skill-${skillName}`);
      await fsp.mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fsp.writeFile(path.join(dir, `${stamp}.md`), existing, 'utf8');
    }
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, content, 'utf8');
    await fsp.rename(tmp, file);
  }
}

/* ------------------------------ 辅助函数 ------------------------------ */

export function assertSkillName(name: string): void {
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new ValidationError(`技能名非法（只允许小写字母、数字、-、_，长度 2~63）：${name}`);
  }
  if (name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw new ValidationError(`技能名非法（禁止路径穿越）：${name}`);
  }
}

/** 校验 SKILL.md 必须带合法的 YAML Frontmatter（name 与 description 非空）。 */
export function assertSkillMarkdown(markdown: string): void {
  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(markdown);
  } catch (err) {
    throw new ValidationError(`SKILL.md Frontmatter 解析失败：${(err as Error).message}`);
  }
  const name = String(parsed.data['name'] ?? '').trim();
  const description = String(parsed.data['description'] ?? '').trim();
  if (!name) throw new ValidationError('SKILL.md 缺少非空的 name');
  if (!description) throw new ValidationError('SKILL.md 缺少非空的 description');
  if (!parsed.content.trim()) throw new ValidationError('SKILL.md 正文不能为空');
}

function defaultTitle(payload: DraftPayload): string {
  if (payload.kind === 'memory') {
    const scopeLabel = { user: '用户档案', global: '全局记忆', project: '项目记忆' }[payload.scope];
    return `记忆 · ${scopeLabel}`;
  }
  return `技能 · ${payload.isUpdate ? '改进' : '新建'} ${payload.skillName}`;
}

/** 判断某路径是否在草稿池目录内（供自检脚本使用）。 */
export function isDraftsPath(stateRoot: string, target: string): boolean {
  const dir = nexusPaths(path.resolve(stateRoot)).draftsDir;
  const abs = path.resolve(target);
  return abs === dir || abs.startsWith(`${dir}${path.sep}`);
}

/** 草稿池文件是否存在（供自检脚本使用）。 */
export function draftsFileExists(stateRoot: string): boolean {
  return fs.existsSync(nexusPaths(path.resolve(stateRoot)).draftsFile);
}
