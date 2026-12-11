import type { ToolDefinition } from '../types.js';
import type { DraftStore } from '../../drafts/DraftStore.js';
import type { SessionSearchIndex } from '../../memory/SessionSearchIndex.js';

export interface MemoryToolDeps {
  searchIndex: SessionSearchIndex;
  draftStore: DraftStore;
  /** 判断某个技能是否已存在（用于动态设置 isUpdate）。 */
  skillExists?: (skillName: string) => boolean | Promise<boolean>;
}

/** 供模型调用的内置记忆工具：跨会话检索 + 记忆 / 技能草稿提案。 */
export function createMemoryTools(deps: MemoryToolDeps): ToolDefinition[] {
  const sessionSearch: ToolDefinition = {
    name: 'session_search',
    description:
      '跨会话关键词检索：在历史会话的对话正文中查找历史片段，用于回忆之前的结论、命令与踩坑。默认不包含当前会话自身。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词（空格分隔，多个关键词按命中数排序）' },
        limit: { type: 'number', description: '返回条数（默认 10，上限 30）' },
        workspaceOnly: { type: 'boolean', description: '只检索当前工作目录下的会话' },
        includeCurrentSession: { type: 'boolean', description: '是否包含当前会话自身（默认 false）' },
      },
      required: ['query'],
    },
    readOnly: true,
    mutates: false,
    async execute(args, ctx): Promise<{ content: string }> {
      const query = String(args['query'] ?? '').trim();
      if (!query) return { content: '缺少参数 query' };
      const hits = await deps.searchIndex.search(query, {
        limit: args['limit'] === undefined ? undefined : Number(args['limit']),
        workspaceOnly: args['workspaceOnly'] === true,
        includeCurrentSession: args['includeCurrentSession'] === true,
        excludeSessionId: ctx.session.id,
      });
      if (hits.length === 0) return { content: `未在历史会话中找到与「${query}」相关的片段。` };
      const lines = hits.map(
        (hit, i) =>
          `${i + 1}. [${hit.role}] ${hit.sessionId} · ${hit.timestamp}\n   ${hit.snippet}\n   命中词：${hit.matchedTerms.join('、')}`,
      );
      return {
        content: `跨会话检索「${query}」命中 ${hits.length} 条：\n${lines.join('\n')}`,
      };
    },
  };

  const proposeMemory: ToolDefinition = {
    name: 'propose_memory',
    description:
      '提交一条长期记忆草稿（用户档案 / 全局记忆 / 项目记忆）。草稿只会进入待审阅队列，用户确认后才会落盘。',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['user', 'global', 'project'],
          description: '记忆作用域：user=用户档案，global=全局记忆，project=当前项目私有记忆',
        },
        operation: {
          type: 'string',
          enum: ['append', 'replace'],
          description: 'append=追加到现有记忆末尾（默认），replace=整段替换',
        },
        content: { type: 'string', description: '要记住的内容正文' },
        title: { type: 'string', description: '草稿标题（可选）' },
        reason: { type: 'string', description: '为什么值得长期保留（可选）' },
      },
      required: ['scope', 'content'],
    },
    readOnly: false,
    mutates: true,
    async execute(args, ctx): Promise<{ content: string }> {
      const scope = String(args['scope'] ?? 'global');
      if (scope !== 'user' && scope !== 'global' && scope !== 'project') {
        return { content: `参数 scope 非法：${scope}` };
      }
      const content = String(args['content'] ?? '').trim();
      if (!content) return { content: '缺少参数 content' };
      if (scope === 'project' && ctx.session.mode !== 'build') {
        return { content: '当前是普通对话会话，没有绑定项目目录，无法写入项目私有记忆。' };
      }
      const operation = args['operation'] === 'replace' ? 'replace' : 'append';

      const draft = await deps.draftStore.propose({
        payload:
          operation === 'replace'
            ? { kind: 'memory', scope, operation, proposedBlock: '', proposedContent: content }
            : { kind: 'memory', scope, operation, proposedBlock: content },
        title: args['title'] ? String(args['title']) : undefined,
        reason: args['reason'] ? String(args['reason']) : undefined,
        sessionId: ctx.session.id,
        workspaceRoot: ctx.session.workspaceRoot,
      });
      return {
        content: `草稿已提交待用户确认，确认后落盘生效。草稿 ID=${draft.id}（${draft.title}）。`,
      };
    },
  };

  const proposeSkill: ToolDefinition = {
    name: 'propose_skill',
    description:
      '提交一份 SKILL.md 草稿（新建或改进已有技能）。草稿只会进入待审阅队列，用户确认后才会落盘。',
    parameters: {
      type: 'object',
      properties: {
        skillName: {
          type: 'string',
          description: '技能名（小写字母、数字、-、_，2~63 字符，禁止路径穿越）',
        },
        markdown: { type: 'string', description: '完整的 SKILL.md 内容（必须含 YAML Frontmatter 的 name 与 description）' },
        targetScope: {
          type: 'string',
          enum: ['user', 'project'],
          description: '落盘位置：user=全局 ~/.nexus-agent/skills（默认），project=当前项目 .nexus/skills',
        },
        reason: { type: 'string', description: '为什么值得沉淀为技能（可选）' },
      },
      required: ['skillName', 'markdown'],
    },
    readOnly: false,
    mutates: true,
    async execute(args, ctx): Promise<{ content: string }> {
      const skillName = String(args['skillName'] ?? '').trim();
      const markdown = String(args['markdown'] ?? '');
      if (!skillName) return { content: '缺少参数 skillName' };
      const targetScope = args['targetScope'] === 'project' ? 'project' : 'user';
      // 动态判定 isUpdate：目标技能已存在时必须标记为「改进」，草稿 diff 基于旧 SKILL.md 计算
      let isUpdate = false;
      if (deps.skillExists) {
        try {
          isUpdate = (await deps.skillExists(skillName)) === true;
        } catch {
          isUpdate = false;
        }
      }
      const draft = await deps.draftStore.propose({
        payload: { kind: 'skill', skillName, targetScope, proposedMarkdown: markdown, isUpdate },
        reason: args['reason'] ? String(args['reason']) : undefined,
        sessionId: ctx.session.id,
        workspaceRoot: ctx.session.workspaceRoot,
      });
      return {
        content: `草稿已提交待用户确认，确认后落盘生效。草稿 ID=${draft.id}（${draft.title}）。`,
      };
    },
  };

  return [sessionSearch, proposeMemory, proposeSkill];
}
