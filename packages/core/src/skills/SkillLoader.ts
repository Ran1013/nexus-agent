import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import type { ExecutionEnvironment } from '../env/types.js';

export interface SkillMeta {
  name: string;
  description: string;
  path: string;
  source: 'project' | 'user';
}

/**
 * SKILL.md 加载器。
 *
 * 扫描源（优先级从高到低）：
 * 1. <workspaceRoot>/.nexus/skills/<name>/SKILL.md
 * 2. <workspaceRoot>/.agents/skills/<name>/SKILL.md
 * 3. <stateRoot>/skills/<name>/SKILL.md
 *
 * 启动时只注入 name + description 目录清单，全文由 skill_read 按需加载。
 */
/** POSIX 单引号转义。 */
function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 解析 SKILL.md 的 frontmatter（name / description）。 */
function parseSkillMarkdown(content: string): { name: string; description: string } | null {
  try {
    const parsed = matter(content);
    const name = typeof parsed.data['name'] === 'string' ? (parsed.data['name'] as string) : '';
    const description =
      typeof parsed.data['description'] === 'string' ? (parsed.data['description'] as string) : '';
    if (!name) return null;
    return { name, description };
  } catch {
    return null;
  }
}

export class SkillLoader {
  private readonly stateRoot: string;
  private skills = new Map<string, SkillMeta>();
  /**
   * V11：已停用的技能名集合。
   *
   * 停用的技能**仍保留元数据**（工作台要展示它们），但不再注入系统提示词，
   * 也不能被 `skill_read` 读出正文。
   */
  private disabled = new Set<string>();

  constructor(options: { stateRoot: string; disabledSkills?: Set<string> }) {
    this.stateRoot = options.stateRoot;
    if (options.disabledSkills) this.disabled = new Set(options.disabledSkills);
  }

  /** 更新停用技能集合（启停后热生效，无需重启）。 */
  setDisabledSkills(disabled: Set<string>): void {
    this.disabled = new Set(disabled);
  }

  /** 技能是否处于停用态。 */
  isDisabled(name: string): boolean {
    return this.disabled.has(name);
  }

  /**
   * 扫描并刷新技能目录。
   *
   * 远程 SSH 会话（`env.kind !== 'local'`）下，项目技能必须经执行环境读取
   * **远端**的 SKILL.md，绝不能在本机拼一个远端路径去扫描本地磁盘。
   */
  async scan(workspaceRoot?: string, env?: ExecutionEnvironment): Promise<SkillMeta[]> {
    const found = new Map<string, SkillMeta>();

    const userDir = path.join(this.stateRoot, 'skills');
    await this.collectFrom(userDir, 'user', found);

    if (workspaceRoot) {
      if (env && env.kind !== 'local') {
        await this.collectRemote(workspaceRoot, found);
      } else {
        for (const rel of ['.nexus/skills', '.agents/skills']) {
          await this.collectFrom(path.join(workspaceRoot, rel), 'project', found);
        }
      }
    }

    this.skills = found;
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 远端项目技能扫描（经执行环境读取远端 SKILL.md）。 */
  private async collectRemote(
    workspaceRoot: string,
    found: Map<string, SkillMeta>,
  ): Promise<void> {
    const env = this.remoteEnv;
    if (!env) return;
    for (const rel of ['.nexus/skills', '.agents/skills']) {
      const base = path.posix.join(path.posix.resolve(workspaceRoot), rel);
      const stat = await env.stat(base).catch(() => null);
      if (!stat?.isDirectory) continue;
      const listing = await env
        .execCommand({ cmd: `ls -1 -- ${posixQuote(base)}`, cwd: base, timeoutMs: 10_000 }, new AbortController().signal)
        .catch(() => null);
      if (!listing) continue;
      for (const name of listing.stdout.split('\n').map((line) => line.trim()).filter(Boolean)) {
        const skillFile = path.posix.join(base, name, 'SKILL.md');
        const read = await env.readFile(skillFile).catch(() => null);
        if (!read) continue;
        const parsed = parseSkillMarkdown(read.content);
        if (!parsed) continue;
        found.set(parsed.name, {
          name: parsed.name,
          description: parsed.description,
          path: skillFile,
          source: 'project',
        });
      }
    }
  }

  /** 远程会话的项目技能扫描所需的执行环境（由宿主在会话创建时设置）。 */
  private remoteEnv: ExecutionEnvironment | undefined;

  /** 设置远程执行环境（供远程项目技能扫描使用）。 */
  setRemoteEnv(env: ExecutionEnvironment | undefined): void {
    this.remoteEnv = env;
  }

  private async collectFrom(
    dir: string,
    source: 'project' | 'user',
    found: Map<string, SkillMeta>,
  ): Promise<void> {
    if (!fs.existsSync(dir)) return;
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const skillFile = path.join(dir, entry, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      try {
        const raw = await fsp.readFile(skillFile, 'utf8');
        const parsed = matter(raw);
        const name = String(parsed.data['name'] ?? entry);
        const description = String(parsed.data['description'] ?? '');
        found.set(name, { name, description, path: skillFile, source });
      } catch {
        /* 跳过无法解析的技能文件 */
      }
    }
  }

  /** 全部技能（含已停用，用于工作台展示）。 */
  list(): SkillMeta[] {
    return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 启用态技能（注入系统提示词的只有这些）。 */
  listEnabled(): SkillMeta[] {
    return this.list().filter((s) => !this.disabled.has(s.name));
  }

  get(name: string): SkillMeta | undefined {
    return this.skills.get(name);
  }

  /** 读取技能正文与同目录附属资源清单（已停用的技能拒绝读取）。 */
  async readBody(name: string): Promise<{ content: string; resources: string[] } | null> {
    const skill = this.skills.get(name);
    if (!skill) return null;
    if (this.disabled.has(name)) return null;
    const content = await fsp.readFile(skill.path, 'utf8');
    const dir = path.dirname(skill.path);
    const resources = (await fsp.readdir(dir)).filter((f) => f !== 'SKILL.md');
    return { content, resources };
  }
}
