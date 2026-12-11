import type { MemoryScope } from '@nexus/protocol';
import type { DraftProposal } from '@nexus/protocol';
import type { NexusPlugin, PluginSetupApi } from '../types.js';
import type { Session } from '../../host/Session.js';
import { MemoryStore } from '../../memory/MemoryStore.js';
import type { SessionSearchIndex } from '../../memory/SessionSearchIndex.js';
import type { DraftStore } from '../../drafts/DraftStore.js';
import { createMemoryTools } from '../../tools/builtin/memoryTools.js';

export interface MemoryPluginOptions {
  memoryStore: MemoryStore;
  draftStore: DraftStore;
  searchIndex: SessionSearchIndex;
  /** 判断某个技能是否已存在（propose_skill 据此动态设置 isUpdate）。 */
  skillExists?: (skillName: string) => boolean | Promise<boolean>;
  /** `/remember` 的处理器（由 DistillEngine 提供）。 */
  remember?: (session: Session, args: string) => Promise<string>;
}

const SCOPE_LABEL: Record<MemoryScope, string> = {
  user: '用户档案',
  global: '全局长期记忆',
  project: '当前项目私有记忆',
};

/**
 * MemoryPlugin：三层长期记忆的注入、跨会话检索与草稿提案入口。
 *
 * 记忆注入严格按会话模式隔离：
 * - user / global：所有会话（Chat + Build）
 * - project：仅绑定对应 workspaceRoot 的 Build 会话
 */
export class MemoryPlugin implements NexusPlugin {
  readonly id = 'nexus.memory';
  readonly version = '2.0.0';

  private readonly options: MemoryPluginOptions;
  /** 已经告警过的「会话 + 层」，避免每一步都重复推送同一条截断告警。 */
  private readonly warned = new Set<string>();

  constructor(options: MemoryPluginOptions) {
    this.options = options;
  }

  setup(api: PluginSetupApi): void {
    for (const tool of createMemoryTools({
      searchIndex: this.options.searchIndex,
      draftStore: this.options.draftStore,
      skillExists: this.options.skillExists,
    })) {
      api.registerTool(tool);
    }

    api.onBeforeStep(async (ctx) => {
      await this.injectMemory(ctx.session, ctx.messages);
    });

    // 斜杠命令是对象字面量，内部 `this` 指向字面量本身，
    // 因此这里统一用箭头函数捕获插件实例。
    const self = this;

    api.registerSlashCommand({
      name: 'memory',
      description: '查看当前生效的三层长期记忆（用户档案 / 全局 / 项目）',
      usage: '/memory',
      execute: async ({ session }) => ({
        message: await self.describeMemory(session),
        handled: true,
      }),
    });

    api.registerSlashCommand({
      name: 'drafts',
      description: '列出待审阅的记忆 / 技能草稿',
      usage: '/drafts',
      execute: async () => {
        const drafts = await self.options.draftStore.list('pending');
        if (drafts.length === 0) {
          return { message: '当前没有待审阅的记忆 / 技能草稿。', handled: true };
        }
        const lines = drafts.map(
          (d: DraftProposal, i: number) =>
            `${i + 1}. [${d.id.slice(0, 8)}] ${d.title}${d.reason ? ` —— ${d.reason}` : ''}`,
        );
        return {
          message: `待审阅草稿 ${drafts.length} 条：\n${lines.join('\n')}\n（在 CLI 用 /drafts 审阅，或在 Web「记忆中心 → 草稿箱」处理）`,
          handled: true,
        };
      },
    });

    api.registerSlashCommand({
      name: 'remember',
      description: '从当前会话提炼长期记忆草稿（需用户确认后才落盘）',
      usage: '/remember [补充说明]',
      execute: async ({ session, args }) => {
        if (!self.options.remember) {
          return { message: '复盘提炼引擎尚未就绪。', handled: true };
        }
        const message = await self.options.remember(session, args);
        return { message, handled: true };
      },
    });
  }

  /* ----------------------------- 记忆注入 ----------------------------- */

  /**
   * 把三层记忆注入本步上下文。
   * 注入方式是**追加到 system 消息末尾**（而不是追加一条新的 system 消息），
   * 这样对 OpenAI / Anthropic 两种协议都合法。
   */
  private async injectMemory(
    session: Session,
    messages: { role: string; content: string }[],
  ): Promise<void> {
    const blocks: string[] = [];
    const scopes: MemoryScope[] = ['user', 'global'];
    if (session.mode === 'build') scopes.push('project');

    for (const scope of scopes) {
      const doc = await this.options.memoryStore.read(scope, session.workspaceRoot);
      if (!doc.content.trim()) continue;
      const truncated = MemoryStore.truncate(doc.content);
      if (truncated.exceeded) {
        const warnKey = `${session.id}:${scope}`;
        if (!this.warned.has(warnKey)) {
          this.warned.add(warnKey);
          session.emitRuntime({
            type: 'runtime/memory-warning',
            sessionId: session.id,
            scope,
            message: `${SCOPE_LABEL[scope]}超过 8KB 上限，已按行截断，请在记忆中心精简。`,
            byteLength: doc.byteLength,
            limitBytes: doc.limitBytes,
          });
        }
      }
      blocks.push(`## ${SCOPE_LABEL[scope]}\n${truncated.text.trim()}`);
    }

    if (blocks.length === 0) return;

    const content = [
      '<nexus_memory>',
      '以下为用户确认的长期记忆，作为背景事实参考；若与当前任务冲突，以当前任务与最新信息为准。',
      ...blocks,
      '</nexus_memory>',
    ].join('\n\n');

    const systemMessage = messages.find((m) => m.role === 'system');
    if (systemMessage) {
      systemMessage.content = `${systemMessage.content}\n\n${content}`;
    } else {
      messages.unshift({ role: 'system', content });
    }
  }

  /* ------------------------------ 展示 ------------------------------ */

  private async describeMemory(session: Session): Promise<string> {
    const scopes: MemoryScope[] = ['user', 'global'];
    if (session.mode === 'build') scopes.push('project');
    const parts: string[] = [];
    for (const scope of scopes) {
      const doc = await this.options.memoryStore.read(scope, session.workspaceRoot);
      const kb = (doc.byteLength / 1024).toFixed(1);
      const flag = doc.exceeded ? '（已超 8KB，注入时会被截断）' : '';
      parts.push(
        `## ${SCOPE_LABEL[scope]} · ${doc.byteLength} 字节（${kb} KB / 8 KB）${flag}\n${
          doc.content.trim() || '（暂无内容）'
        }`,
      );
    }
    return `当前生效的长期记忆：\n\n${parts.join('\n\n')}`;
  }
}
