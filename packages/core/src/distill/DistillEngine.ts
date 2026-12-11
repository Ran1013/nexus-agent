import { z } from 'zod';
import type { LlmProvider } from '../llm/types.js';
import type { LlmCallUsage } from '../llm/types.js';
import type { ModelRouter } from '../llm/ModelRouter.js';
import type { Session } from '../host/Session.js';
import type { MemoryStore } from '../memory/MemoryStore.js';
import type { DraftStore } from '../drafts/DraftStore.js';

/** 复盘模型输出的单条提案。 */
export const DistillProposalSchema = z.object({
  kind: z.enum(['memory', 'skill']),
  scope: z.enum(['user', 'global', 'project']).optional(),
  operation: z.enum(['append', 'replace']).optional(),
  /** 记忆正文（kind='memory'）。 */
  content: z.string().optional(),
  /** 技能名（kind='skill'）。 */
  skillName: z.string().optional(),
  /** 完整 SKILL.md 正文（kind='skill'）。 */
  markdown: z.string().optional(),
  targetScope: z.enum(['user', 'project']).optional(),
  isUpdate: z.boolean().optional(),
  title: z.string().optional(),
  reason: z.string().optional(),
});
export type DistillProposal = z.infer<typeof DistillProposalSchema>;

/** 复盘模型输出（允许 `{ proposals: [] }` 表示本轮无值得保留的知识）。 */
export const DistillOutputSchema = z.object({
  proposals: z.array(DistillProposalSchema).default([]),
});
export type DistillOutput = z.infer<typeof DistillOutputSchema>;

export interface DistillEngineOptions {
  memoryStore: MemoryStore;
  draftStore: DraftStore;
  /**
   * V5：模型路由器。
   *
   * 复盘统一走 `fast` 槽位（便宜快速模型），并在 429/5xx 时自动回退。
   * 留空时回退到下面的 `resolveAuxiliary` / `resolveSessionModel` 旧逻辑。
   */
  modelRouter?: ModelRouter;
  /** 解析辅助模型（返回 null 表示回退到当前会话模型）。 */
  resolveAuxiliary: () => { provider: LlmProvider; model: string } | null;
  /** 当前会话模型的回退解析器。 */
  resolveSessionModel: (session: Session) => { provider: LlmProvider; model: string } | null;
  /** 列出已有技能（name + description）。 */
  listSkills: () => { name: string; description: string }[];
  /** 读取某个已有技能的 SKILL.md 全文。 */
  readSkill: (name: string) => Promise<string | null>;
  /** V5：复盘用量回调（用于写入用量账本）。 */
  onUsage?: (usage: LlmCallUsage, session: Session) => void;
}

export type DistillMode = 'auto' | 'memory' | 'skill';

const MAX_TRANSCRIPT_BYTES = 16 * 1024;

/**
 * 复盘提炼引擎：把一轮复杂任务的轨迹提炼成结构化的记忆 / 技能草稿。
 *
 * 铁律：本引擎**只产出 pending 草稿**，绝不直接写记忆文件或 SKILL.md。
 */
export class DistillEngine {
  private readonly options: DistillEngineOptions;

  constructor(options: DistillEngineOptions) {
    this.options = options;
  }

  /* --------------------------- 对外入口 --------------------------- */

  /** 自动复盘：从当前会话最近轨迹提炼记忆与技能草稿。 */
  async distillTurn(session: Session, hint?: string): Promise<number> {
    return this.run(session, 'auto', hint);
  }

  /** `/remember`：只提炼记忆草稿。 */
  async distillMemory(session: Session, hint?: string): Promise<number> {
    return this.run(session, 'memory', hint);
  }

  /** `/distill`：只提炼技能草稿（主题为空时自动命名）。 */
  async distillSkill(session: Session, topic?: string): Promise<number> {
    return this.run(session, 'skill', topic);
  }

  /* ----------------------------- 核心 ----------------------------- */

  private async run(session: Session, mode: DistillMode, hint?: string): Promise<number> {
    const prompt = await this.buildPrompt(session, mode, hint);
    const router = this.options.modelRouter;
    if (router) {
      // V5：复盘走 fast 槽位 + 故障自动回退。
      const routed = await this.callRoutedModel(router, session, prompt);
      this.options.onUsage?.(routed.usage, session);
      const output = parseDistillOutput(routed.text);
      return this.applyProposals(session, output.proposals, mode);
    }
    const target = this.options.resolveAuxiliary() ?? this.options.resolveSessionModel(session);
    if (!target) throw new Error('尚未配置可用模型，无法复盘。');

    const raw = await this.callModel(target.provider, target.model, prompt);
    const output = parseDistillOutput(raw);
    return this.applyProposals(session, output.proposals, mode);
  }

  /** 通过路由器调用复盘模型（fast 槽位 + 429/5xx 自动回退）。 */
  private async callRoutedModel(
    router: ModelRouter,
    session: Session,
    prompt: string,
  ): Promise<{ text: string; usage: LlmCallUsage }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const usage: LlmCallUsage = {};
    try {
      const stream = router.streamWithFallback({
        role: 'fast',
        sessionPrimary: {
          providerId: session.providerId ?? null,
          modelId: session.modelId ?? null,
        },
        request: {
          messages: [
            { role: 'system', content: DISTILL_SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
          apiKey: undefined,
        },
        signal: controller.signal,
        onTarget: (info) => {
          usage.providerId = info.providerId;
          usage.modelId = info.modelId;
          usage.role = info.role;
          usage.fallbackFrom = info.fallbackFrom;
        },
      });
      let text = '';
      for await (const chunk of stream) {
        if (chunk.type === 'text') text += chunk.text;
        if (chunk.type === 'usage') {
          // V5：多段 usage 按字段做非 undefined 合并，避免后一段把输入 / 缓存 Token 冲掉。
          usage.inputTokens = chunk.usage.inputTokens ?? usage.inputTokens;
          usage.outputTokens = chunk.usage.outputTokens ?? usage.outputTokens;
          usage.totalTokens = chunk.usage.totalTokens ?? usage.totalTokens;
          usage.cacheReadTokens = chunk.usage.cacheReadTokens ?? usage.cacheReadTokens;
          usage.cacheWriteTokens = chunk.usage.cacheWriteTokens ?? usage.cacheWriteTokens;
        }
      }
      return { text, usage };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 调用辅助模型并收集纯文本输出。 */
  private async callModel(
    provider: LlmProvider,
    model: string,
    prompt: string,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const stream = provider.streamChat(
        {
          model,
          messages: [
            { role: 'system', content: DISTILL_SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
          apiKey: undefined,
        },
        controller.signal,
      );
      let text = '';
      for await (const chunk of stream) {
        if (chunk.type === 'text') text += chunk.text;
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------------------------- 提示词 ---------------------------- */

  private async buildPrompt(session: Session, mode: DistillMode, hint?: string): Promise<string> {
    const sections: string[] = [];

    const user = await this.options.memoryStore.read('user', session.workspaceRoot);
    const global = await this.options.memoryStore.read('global', session.workspaceRoot);
    const project =
      session.mode === 'build'
        ? await this.options.memoryStore.read('project', session.workspaceRoot)
        : null;

    sections.push(
      [
        '## 现有长期记忆（避免重复提炼）',
        `### 用户档案\n${user.content.trim() || '（空）'}`,
        `### 全局记忆\n${global.content.trim() || '（空）'}`,
        `### 项目记忆\n${project?.content.trim() || '（空）'}`,
      ].join('\n'),
    );

    const skills = this.options.listSkills();
    sections.push(
      `## 现有技能清单（改进已有技能时必须使用同名并标记 isUpdate=true）\n${
        skills.length > 0
          ? skills.map((s) => `- ${s.name}：${s.description}`).join('\n')
          : '（暂无技能）'
      }`,
    );

    // 已有技能的 SKILL.md 原文：让模型做「增量修订」而不是盲写覆盖
    const existingBodies = await this.collectExistingSkillBodies(session, hint, skills);
    if (existingBodies.length > 0) {
      sections.push(
        [
          '## 已有技能正文（改进这些技能时必须基于原文做增量修订，保留仍然有效的部分，不要整篇重写）',
          ...existingBodies.map(
            (b) => `### 技能：${b.name}\n\`\`\`markdown\n${b.content}\n\`\`\``,
          ),
        ].join('\n'),
      );
    }

    sections.push(`## 本轮轨迹摘要\n${buildTranscript(session)}`);

    if (hint?.trim()) sections.push(`## 用户补充要求\n${hint.trim()}`);

    const focus =
      mode === 'memory'
        ? '本轮只提炼「长期记忆」提案（kind 只能是 memory）。'
        : mode === 'skill'
          ? '本轮只提炼「技能」提案（kind 只能是 skill）。'
          : '本轮可以同时提炼记忆与技能提案。';

    sections.push(
      [
        '## 输出要求',
        focus,
        '严格输出 JSON，格式为 {"proposals": [...]}。',
        '每个提案字段：kind(memory|skill)、scope(user|global|project)、operation(append|replace)、content、skillName、markdown、targetScope(user|project)、title、reason。',
        '若本轮只是普通机械操作、没有值得跨会话保留的新知识或可复用技能，请返回 {"proposals": []}（宁缺毋滥）。',
        '严禁在内容中写入任何密钥或凭证。',
      ].join('\n'),
    );

    return sections.join('\n\n');
  }

  /**
   * 收集「可能被改进的已有技能」正文。
   *
   * 候选来源：
   * 1. `hint`（如 `/distill <技能名>`）命中的已有技能名；
   * 2. 本轮会话轨迹中通过 `skill_read` 读取过的技能名。
   *
   * 去重后最多取前 2 份，防止提示词膨胀。
   */
  private async collectExistingSkillBodies(
    session: Session,
    hint: string | undefined,
    skills: { name: string; description: string }[],
  ): Promise<{ name: string; content: string }[]> {
    const candidates: string[] = [];
    const push = (name: string): void => {
      const key = name.trim();
      if (!key || candidates.includes(key)) return;
      candidates.push(key);
    };

    const hintText = hint?.trim() ?? '';
    if (hintText) {
      for (const skill of skills) {
        if (hintText.includes(skill.name)) push(skill.name);
      }
    }

    for (const name of collectSkillReadNames(session)) push(name);

    // 最多附带前 2 份，避免提示词膨胀；不存在的技能由 readSkill 返回 null 过滤
    const picked = candidates.slice(0, 2);
    const out: { name: string; content: string }[] = [];
    for (const name of picked) {
      const content = await this.options.readSkill(name);
      if (content && content.trim()) out.push({ name, content: content.trim() });
    }
    return out;
  }

  /* ---------------------------- 落地草稿 ---------------------------- */

  private async applyProposals(
    session: Session,
    proposals: DistillProposal[],
    mode: DistillMode,
  ): Promise<number> {
    let created = 0;
    for (const proposal of proposals) {
      if (mode === 'memory' && proposal.kind !== 'memory') continue;
      if (mode === 'skill' && proposal.kind !== 'skill') continue;

      if (proposal.kind === 'memory') {
        const content = (proposal.content ?? '').trim();
        if (!content) continue;
        const scope = proposal.scope ?? 'global';
        if (scope === 'project' && session.mode !== 'build') continue;
        const existing = (
          await this.options.memoryStore.read(scope, session.workspaceRoot)
        ).content;
        // 去重：已经存在的内容不再重复提议
        if (existing.includes(content)) continue;
        const operation = proposal.operation ?? 'append';
        await this.options.draftStore.propose({
          payload:
            operation === 'replace'
              ? { kind: 'memory', scope, operation, proposedBlock: '', proposedContent: content }
              : { kind: 'memory', scope, operation, proposedBlock: content },
          title: proposal.title,
          reason: proposal.reason,
          sessionId: session.id,
          workspaceRoot: session.workspaceRoot,
        });
        created += 1;
        continue;
      }

      const skillName = (proposal.skillName ?? '').trim();
      const markdown = (proposal.markdown ?? '').trim();
      if (!skillName || !markdown) continue;
      const existingSkill = await this.options.readSkill(skillName);
      await this.options.draftStore.propose({
        payload: {
          kind: 'skill',
          skillName,
          targetScope: proposal.targetScope ?? 'user',
          proposedMarkdown: markdown,
          isUpdate: Boolean(existingSkill) || proposal.isUpdate === true,
        },
        title: proposal.title,
        reason: proposal.reason,
        sessionId: session.id,
        workspaceRoot: session.workspaceRoot,
      });
      created += 1;
    }
    return created;
  }
}

/* ------------------------------ 辅助 ------------------------------ */

/** 复盘专用系统提示词：强调宁缺毋滥与 JSON 严格格式。 */
export const DISTILL_SYSTEM_PROMPT = [
  '你是一个「会话复盘提炼器」。你的任务是把一轮复杂的编程 / 任务轨迹提炼成可跨会话复用的知识。',
  '输出必须是严格 JSON，不要输出任何解释性文字，也不要用 Markdown 代码块以外的包装。',
  '只提炼真正值得长期保留的信息：用户偏好、跨项目通用事实、项目约定、可复用的操作流程与命令。',
  '宁可什么都不提炼，也不要制造垃圾条目。',
].join('\n');

/**
 * 解析模型输出：容忍 ```json 代码块包裹、容忍 {memories:[], skills:[]} 变体。
 */
export function parseDistillOutput(raw: string): DistillOutput {
  const text = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1] ?? '' : text;

  const candidates = [body.trim()];
  const firstBrace = body.indexOf('{');
  const lastBrace = body.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(body.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const normalized = normalizeShape(parsed);
    const result = DistillOutputSchema.safeParse(normalized);
    if (result.success) return result.data;
  }
  return { proposals: [] };
}

/** 把 {memories, skills} 变体归一化为 {proposals:[...]}。 */
function normalizeShape(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj['proposals'])) return obj;
  const memories = Array.isArray(obj['memories']) ? obj['memories'] : [];
  const skills = Array.isArray(obj['skills']) ? obj['skills'] : [];
  const proposals = [
    ...memories.map((m) => ({ ...(m as Record<string, unknown>), kind: 'memory' })),
    ...skills.map((s) => ({ ...(s as Record<string, unknown>), kind: 'skill' })),
  ];
  return { proposals };
}

/** 构造本轮轨迹摘要（用户诉求 + 关键工具 + 报错 + 最终结论），控制在 16 KB 内。 */
export function buildTranscript(session: Session): string {
  const lines: string[] = [];
  for (const event of session.events) {
    if (event.type === 'user/message') {
      lines.push(`[用户] ${event.content}`);
    } else if (event.type === 'assistant/message') {
      const text = event.content.trim();
      if (text) lines.push(`[助手] ${text}`);
      for (const call of event.toolCalls) {
        lines.push(`[工具] ${call.name} ${summarizeArgs(call.args)}`);
      }
    } else if (event.type === 'tool/result' && event.isError) {
      lines.push(`[报错] ${event.name}: ${event.content.slice(0, 300)}`);
    }
  }
  const joined = lines.join('\n');
  const bytes = Buffer.byteLength(joined, 'utf8');
  if (bytes <= MAX_TRANSCRIPT_BYTES) return joined;
  // 超限时保留尾部（最新一轮更有价值）
  const kept = joined.slice(Math.floor(joined.length * 0.4));
  return `（前文已省略）\n${kept}`;
}

/** 从会话轨迹里找出本轮通过 `skill_read` 读取过的技能名。 */
export function collectSkillReadNames(session: Session): string[] {
  const names: string[] = [];
  for (const event of session.events) {
    if (event.type !== 'assistant/message') continue;
    for (const call of event.toolCalls) {
      if (call.name !== 'skill_read') continue;
      const raw = call.args?.['name'];
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

function summarizeArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args ?? {});
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
