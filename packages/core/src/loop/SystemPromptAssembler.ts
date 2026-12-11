import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { PermissionPreset, SessionEnvironment } from '@nexus/protocol';
import type { ExecutionEnvironment } from '../env/types.js';

export interface SkillCatalogEntry {
  name: string;
  description: string;
  path: string;
}

export interface PromptContext {
  workspaceRoot: string;
  mode: 'chat' | 'build';
  permissionPreset: PermissionPreset;
  planMode: boolean;
  toolNames: string[];
  skills: SkillCatalogEntry[];
  projectInstructions: string[];
  model?: string;
  /** V4：会话绑定的执行环境（远程 SSH 时注入远端主机信息）。 */
  environment?: SessionEnvironment;
  /** V4：远程主机标签（如 `ubuntu@10.0.1.8:22`）。 */
  environmentLabel?: string;
}

/**
 * 读取目录层级中的 AGENTS.md / CLAUDE.md（自工作区向上，最多 5 层）。
 *
 * 远程 SSH 会话下必须经 `env.stat` + `env.readFile` 读取**远端**文件，
 * 绝不能用本地 fs 去读远端路径。
 */
export async function readProjectInstructions(
  workspaceRoot: string,
  env?: ExecutionEnvironment,
): Promise<string[]> {
  if (env && env.kind !== 'local') {
    return readRemoteProjectInstructions(workspaceRoot, env);
  }
  const out: string[] = [];
  let dir = path.resolve(workspaceRoot);
  for (let depth = 0; depth < 5; depth += 1) {
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      const full = path.join(dir, file);
      try {
        const content = await fsp.readFile(full, 'utf8');
        if (content.trim()) out.push(`# ${full}\n${content.trim()}`);
      } catch {
        /* 文件不存在则跳过 */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (dir === os.homedir()) break;
    dir = parent;
  }
  return out;
}

/** 远程工作区的项目指令读取（经执行环境抽象）。 */
async function readRemoteProjectInstructions(
  workspaceRoot: string,
  env: ExecutionEnvironment,
): Promise<string[]> {
  const out: string[] = [];
  let dir = path.posix.resolve(workspaceRoot);
  for (let depth = 0; depth < 5; depth += 1) {
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      const full = path.posix.join(dir, file);
      try {
        const stat = await env.stat(full);
        if (!stat?.isFile) continue;
        const read = await env.readFile(full);
        if (read.content.trim()) out.push(`# ${full}\n${read.content.trim()}`);
      } catch {
        /* 文件不存在则跳过 */
      }
    }
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

const PERMISSION_TEXT: Record<PermissionPreset, string> = {
  'read-only': 'read-only（只读）：仅可执行只读操作，任何写文件或修改型命令都需要用户一次性批准。',
  'workspace-write': 'workspace-write（工作区可写）：可在工作区目录与系统临时目录内写文件；越界写入或高危命令需要用户一次性批准。',
  'danger-full-access': 'danger-full-access（完全访问）：除受保护路径（密钥目录、配置目录）外不设写入围栏。',
};

/**
 * 系统提示词组装器：环境信息 + 权限说明 + 项目指令 + 工具清单 + Skill 目录。
 * 原则：只注入 Skill 的 name/description 目录，全文通过 skill_read 按需加载。
 */
export class SystemPromptAssembler {
  async build(ctx: PromptContext): Promise<string> {
    const sections: string[] = [];

    sections.push(
      [
        '你是 Nexus Agent，一个运行在用户本地机器上的编程与任务自动化助手。',
        '你通过工具读写文件、执行命令并与用户交互；所有结论都必须基于工具返回的真实内容，禁止编造文件内容或命令输出。',
        '回答使用与用户相同的语言；代码块标注语言；步骤清晰、结论简洁。',
      ].join('\n'),
    );

    const isRemote = ctx.environment?.kind === 'ssh';
    sections.push(
      [
        '## 环境信息',
        `- 工作目录：${ctx.workspaceRoot}`,
        isRemote
          ? `- 当前执行环境：远程 SSH 主机 (${ctx.environmentLabel ?? (ctx.environment?.kind === 'ssh' ? ctx.environment.profileId : 'ssh')}, 远端目录: ${ctx.workspaceRoot})`
          : `- 当前执行环境：本地工作区`,
        `- 会话模式：${ctx.mode === 'build' ? 'Build（绑定本地项目目录）' : 'Chat（普通对话）'}`,
        `- 操作系统：${isRemote ? '远端 POSIX（Linux/macOS）' : `${process.platform} ${process.arch}`}`,
        `- 当前模型：${ctx.model ?? '未选择'}`,
        `- 当前时间：${new Date().toISOString()}`,
      ].join('\n'),
    );

    sections.push(`## 权限预设\n${PERMISSION_TEXT[ctx.permissionPreset]}`);

    if (ctx.planMode) {
      sections.push(
        [
          '## 当前处于 /plan 规划模式（强制约束）',
          '- 只能只读探索：禁止写文件、禁止执行会修改系统的命令；网关层会硬拦截并返回错误。',
          '- 探索完成后必须调用 plan_submit 提交完整 Markdown 执行计划，等待用户批准。',
          '- 用户提出修改意见后，继续规划并再次调用 plan_submit。',
        ].join('\n'),
      );
    }

    if (ctx.projectInstructions.length > 0) {
      sections.push(
        `## 项目指令（AGENTS.md / CLAUDE.md）\n${ctx.projectInstructions.join('\n\n')}`,
      );
    }

    sections.push(`## 可用工具\n${ctx.toolNames.map((t) => `- ${t}`).join('\n')}`);

    if (ctx.skills.length > 0) {
      sections.push(
        [
          '## 可用技能（仅目录，全文需调用 skill_read 按需加载）',
          ...ctx.skills.map((s) => `- ${s.name}：${s.description}`),
        ].join('\n'),
      );
    }

    return sections.join('\n\n');
  }
}
