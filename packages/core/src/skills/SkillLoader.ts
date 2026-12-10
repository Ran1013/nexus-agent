import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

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
export class SkillLoader {
  private readonly stateRoot: string;
  private skills = new Map<string, SkillMeta>();

  constructor(options: { stateRoot: string }) {
    this.stateRoot = options.stateRoot;
  }

  /** 扫描并刷新技能目录。 */
  async scan(workspaceRoot?: string): Promise<SkillMeta[]> {
    const found = new Map<string, SkillMeta>();

    const userDir = path.join(this.stateRoot, 'skills');
    await this.collectFrom(userDir, 'user', found);

    if (workspaceRoot) {
      for (const rel of ['.nexus/skills', '.agents/skills']) {
        await this.collectFrom(path.join(workspaceRoot, rel), 'project', found);
      }
    }

    this.skills = found;
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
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

  list(): SkillMeta[] {
    return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): SkillMeta | undefined {
    return this.skills.get(name);
  }

  /** 读取技能正文与同目录附属资源清单。 */
  async readBody(name: string): Promise<{ content: string; resources: string[] } | null> {
    const skill = this.skills.get(name);
    if (!skill) return null;
    const content = await fsp.readFile(skill.path, 'utf8');
    const dir = path.dirname(skill.path);
    const resources = (await fsp.readdir(dir)).filter((f) => f !== 'SKILL.md');
    return { content, resources };
  }
}
