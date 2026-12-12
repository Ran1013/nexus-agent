import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import type { SkillDetail, SkillSource, SkillTemplate } from '@nexus/protocol';
import { nexusPaths } from '../paths.js';
import { ValidationError } from '../errors.js';
import { MemoryGuard } from '../memory/MemoryGuard.js';
import { assertSkillMarkdown, assertSkillName } from '../drafts/DraftStore.js';
import { getBuiltinTemplate, listBuiltinTemplates } from './builtinTemplates.js';

export interface SkillManagerOptions {
  /** 状态根目录（用户级技能与启停状态文件）。 */
  stateRoot: string;
}

export interface SkillSaveInput {
  name: string;
  markdown: string;
  scope?: SkillSource;
  workspaceRoot?: string;
}

/** 技能启停状态文件（<stateRoot>/skills-state.json）。 */
interface SkillsState {
  /** 处于停用态的技能名。 */
  disabled: string[];
}

const EMPTY_STATE: SkillsState = { disabled: [] };

/**
 * 技能管理器（V11 技能插件可视化工作台的内核）。
 *
 * 安全铁律：
 * - 技能名必须通过 `SKILL_NAME_PATTERN`（`assertSkillName`），杜绝 `../` 路径穿越。
 * - 正文必须通过 `assertSkillMarkdown`（Frontmatter 合法）与 `MemoryGuard.assert`（无明文密钥 / 无提示注入）。
 * - 启停状态以 `0600` 权限原子落盘，且该文件被 `PathFence` 列为受保护路径。
 */
export class SkillManager {
  private readonly paths: ReturnType<typeof nexusPaths>;
  private state: SkillsState = { ...EMPTY_STATE };

  constructor(options: SkillManagerOptions) {
    this.paths = nexusPaths(path.resolve(options.stateRoot));
  }

  /* ------------------------------ 技能启停状态 ------------------------------ */

  private get stateFile(): string {
    return this.paths.skillsStateFile;
  }

  /** 读取启停状态（状态文件不存在时视为全部启用）。 */
  async loadState(): Promise<SkillsState> {
    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SkillsState>;
      const disabled = Array.isArray(parsed.disabled)
        ? parsed.disabled.filter((n): n is string => typeof n === 'string')
        : [];
      this.state = { disabled };
    } catch {
      this.state = { ...EMPTY_STATE };
    }
    return this.state;
  }

  /** 已停用的技能名集合（供 `SkillLoader` 过滤使用）。 */
  async disabledSkills(): Promise<Set<string>> {
    await this.loadState();
    return new Set(this.state.disabled);
  }

  /** 技能是否处于启用态（默认启用）。 */
  async isEnabled(name: string): Promise<boolean> {
    await this.loadState();
    return !this.state.disabled.includes(name);
  }

  /**
   * 设置技能启停状态（原子写 + 0600 权限）。
   *
   * 状态文件是内核私有数据，绝不允许模型读取或篡改，
   * 因此路径已被 `PathFence.protectedPaths` 与 Seatbelt 拒绝列表覆盖。
   */
  async setEnabled(name: string, enabled: boolean): Promise<void> {
    assertSkillName(name);
    await this.loadState();
    const disabled = new Set(this.state.disabled);
    if (enabled) disabled.delete(name);
    else disabled.add(name);
    this.state = { disabled: [...disabled].sort() };
    await this.writeState();
  }

  private async writeState(): Promise<void> {
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp-${process.pid}-${Date.now()}`;
    const payload = `${JSON.stringify(this.state, null, 2)}\n`;
    await fsp.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    await fsp.chmod(tmp, 0o600).catch(() => undefined);
    await fsp.rename(tmp, this.stateFile);
    await fsp.chmod(this.stateFile, 0o600).catch(() => undefined);
  }

  /* ------------------------------ 目录解析 ------------------------------ */

  /** 用户级技能目录（<stateRoot>/skills）。 */
  get userSkillsDir(): string {
    return this.paths.skillsDir;
  }

  /** 项目级技能根目录（<workspaceRoot>/.nexus/skills）。 */
  projectSkillsDir(workspaceRoot: string): string {
    return path.join(path.resolve(workspaceRoot), '.nexus', 'skills');
  }

  /** 版本备份目录（<stateRoot>/skills/versions/<name>）。 */
  versionsDir(name: string): string {
    return path.join(this.paths.skillsDir, 'versions', name);
  }

  /** 解析技能所在目录。 */
  private skillDir(name: string, scope: SkillSource, workspaceRoot?: string): string {
    assertSkillName(name);
    if (scope === 'project') {
      if (!workspaceRoot) {
        throw new ValidationError('项目级技能必须提供 workspaceRoot');
      }
      return path.join(this.projectSkillsDir(workspaceRoot), name);
    }
    return path.join(this.userSkillsDir, name);
  }

  /* ------------------------------ 读取 ------------------------------ */

  /** 列出全部技能（含来源、启停状态）。 */
  async list(workspaceRoot?: string): Promise<SkillDetail[]> {
    await this.loadState();
    const found = new Map<string, SkillDetail>();
    await this.collect(this.userSkillsDir, 'user', found);
    if (workspaceRoot) {
      await this.collect(this.projectSkillsDir(workspaceRoot), 'project', found);
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private async collect(
    dir: string,
    source: SkillSource,
    found: Map<string, SkillDetail>,
  ): Promise<void> {
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === 'versions') continue;
      const file = path.join(dir, entry, 'SKILL.md');
      const raw = await fsp.readFile(file, 'utf8').catch(() => null);
      if (raw === null) continue;
      try {
        const parsed = matter(raw);
        const name = String(parsed.data['name'] ?? entry);
        const description = String(parsed.data['description'] ?? '');
        found.set(name, {
          name,
          description,
          source,
          path: file,
          enabled: !this.state.disabled.includes(name),
        });
      } catch {
        /* 跳过无法解析的技能文件 */
      }
    }
  }

  /** 读取单个技能详情（不存在返回 null）。 */
  async get(name: string, workspaceRoot?: string): Promise<SkillDetail | null> {
    const all = await this.list(workspaceRoot);
    return all.find((s) => s.name === name) ?? null;
  }

  /** 读取技能完整正文与附属资源清单。 */
  async readBody(
    name: string,
    workspaceRoot?: string,
  ): Promise<{ content: string; resources: string[]; detail: SkillDetail } | null> {
    const detail = await this.get(name, workspaceRoot);
    if (!detail) return null;
    const content = await fsp.readFile(detail.path, 'utf8').catch(() => null);
    if (content === null) return null;
    const dir = path.dirname(detail.path);
    const resources = (await fsp.readdir(dir).catch(() => [])).filter((f) => f !== 'SKILL.md');
    return { content, resources, detail };
  }

  /* ------------------------------ 写入 ------------------------------ */

  /**
   * 新建 / 更新技能。
   *
   * 铁律：名称 → `assertSkillName`；正文 → `assertSkillMarkdown` + `MemoryGuard.assert`；
   * 覆盖旧文件前**先备份**到版本目录。
   */
  async save(input: SkillSaveInput): Promise<SkillDetail> {
    const name = input.name.trim();
    assertSkillName(name);
    assertSkillMarkdown(input.markdown);
    MemoryGuard.assert(input.markdown, `技能 ${name}`);

    // 正文 frontmatter 里的 name 必须与请求一致，避免"文件名与元数据不一致"
    const parsed = matter(input.markdown);
    const declared = String(parsed.data['name'] ?? '').trim();
    if (declared !== name) {
      throw new ValidationError(
        `技能正文中的 name（${declared || '空'}）与请求名（${name}）不一致`,
      );
    }

    const scope: SkillSource = input.scope ?? 'user';
    const dir = this.skillDir(name, scope, input.workspaceRoot);
    const file = path.join(dir, 'SKILL.md');
    await this.backup(file, name);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, input.markdown, 'utf8');
    await fsp.rename(tmp, file);

    return {
      name,
      description: String(parsed.data['description'] ?? ''),
      source: scope,
      path: file,
      enabled: await this.isEnabled(name),
    };
  }

  /** 删除技能（删除前先备份）。 */
  async remove(
    name: string,
    scope: SkillSource = 'user',
    workspaceRoot?: string,
  ): Promise<boolean> {
    assertSkillName(name);
    const dir = this.skillDir(name, scope, workspaceRoot);
    const file = path.join(dir, 'SKILL.md');
    if (!fs.existsSync(file)) return false;
    await this.backup(file, name);
    await fsp.rm(dir, { recursive: true, force: true });
    return true;
  }

  /** 备份旧版本到版本目录（同名技能的历史内容按时间戳归档）。 */
  private async backup(file: string, name: string): Promise<void> {
    const existing = await fsp.readFile(file, 'utf8').catch(() => null);
    if (existing === null) return;
    const dir = this.versionsDir(name);
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fsp.writeFile(path.join(dir, `${stamp}.md`), existing, 'utf8');
  }

  /* ------------------------------ 模板 ------------------------------ */

  /** 列出内置模板。 */
  async listTemplates(): Promise<SkillTemplate[]> {
    return listBuiltinTemplates();
  }

  /** 一键安装内置模板（走完整保存链路，天然继承全部安全校验）。 */
  async installTemplate(
    templateName: string,
    scope: SkillSource = 'user',
    workspaceRoot?: string,
  ): Promise<SkillDetail> {
    const tpl = getBuiltinTemplate(templateName);
    if (!tpl) throw new ValidationError(`未知内置模板：${templateName}`);
    return this.save({ name: tpl.name, markdown: tpl.markdown, scope, workspaceRoot });
  }

  /**
   * 导入技能 Markdown。
   *
   * 技能名**以正文 Frontmatter 为准**（导入方无需另行传名），
   * 但仍必须通过 `SKILL_NAME_PATTERN` 与完整安全校验。
   */
  async importMarkdown(
    markdown: string,
    scope: SkillSource = 'user',
    workspaceRoot?: string,
  ): Promise<SkillDetail> {
    assertSkillMarkdown(markdown);
    const parsed = matter(markdown);
    const name = String(parsed.data['name'] ?? '').trim();
    assertSkillName(name);
    return this.save({ name, markdown, scope, workspaceRoot });
  }
}
