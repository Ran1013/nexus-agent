import type { Settings } from '@nexus/protocol';
import type { NexusPlugin, PluginSetupApi } from '../types.js';
import type { DistillEngine } from '../../distill/DistillEngine.js';

export interface DistillPluginOptions {
  engine: DistillEngine;
  /** 读取当前设置（distillEnabled / distillMinToolCalls）。 */
  getSettings: () => Settings;
}

/**
 * DistillPlugin：复杂任务结束后的自动复盘提炼。
 *
 * 触发条件（必须同时满足）：
 * 1. settings.distillEnabled === true
 * 2. outcome.reason === 'completed'
 * 3. outcome.depth === 0（子 Agent 轮次不触发）
 * 4. outcome.source === 'user' | 'goal'（Cron 无人值守轮次不触发）
 * 5. outcome.toolCallCount >= settings.distillMinToolCalls（默认 8）
 *
 * 复盘在后台异步执行，绝不拖慢主轮次结束；同一会话并发时去重。
 */
export class DistillPlugin implements NexusPlugin {
  readonly id = 'nexus.distill';
  readonly version = '2.0.0';

  private readonly options: DistillPluginOptions;
  /** 正在复盘的会话 ID（防止同一会话并发重复复盘）。 */
  private readonly running = new Set<string>();

  constructor(options: DistillPluginOptions) {
    this.options = options;
  }

  setup(api: PluginSetupApi): void {
    api.onAfterTurn(({ session, outcome }) => {
      if (!this.shouldDistill(outcome)) return;
      if (this.running.has(session.id)) return;
      this.running.add(session.id);
      // 非阻塞后台复盘：绝不能拖慢主轮次结束。
      // 草稿数量广播统一由 DraftStore.onChange -> host.broadcastDraftsUpdated() 单点发送，
      // 此处不得重复广播（否则 Web / CLI 会收到双份通知，且 pendingCount 语义不一致）。
      void this.options.engine
        .distillTurn(session)
        .then(() => {
          /* 广播已在 DraftStore.onChange 中完成 */
        })
        .catch(() => {
          /* 复盘失败不影响主流程 */
        })
        .finally(() => {
          this.running.delete(session.id);
        });
    });

    api.registerSlashCommand({
      name: 'distill',
      description: '把当前会话的解决过程沉淀为 SKILL.md 草稿（需用户确认后才落盘）',
      usage: '/distill [技能名或主题]',
      execute: async ({ session, args }) => {
        const self = this;
        const topic = args.trim();
        const created = await self.options.engine.distillSkill(session, topic || undefined);
        if (created === 0) {
          return { message: '未提炼出可用的技能草稿（本轮内容不足以沉淀为技能）。', handled: true };
        }
        return {
          message: `已生成 ${created} 份技能草稿，待你确认后落盘（CLI 用 /drafts 审阅，或在 Web「记忆中心 → 草稿箱」处理）。`,
          handled: true,
        };
      },
    });
  }

  /** 判定本轮是否命中自动复盘条件。 */
  private shouldDistill(outcome: {
    reason: string;
    depth: number;
    source: string;
    toolCallCount: number;
  }): boolean {
    const settings = this.options.getSettings();
    if (!settings.distillEnabled) return false;
    if (outcome.reason !== 'completed') return false;
    if (outcome.depth !== 0) return false;
    if (outcome.source !== 'user' && outcome.source !== 'goal') return false;
    if (outcome.toolCallCount < settings.distillMinToolCalls) return false;
    return true;
  }
}
