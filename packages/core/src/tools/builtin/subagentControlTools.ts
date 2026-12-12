import type { ToolDefinition, ToolResult } from '../types.js';

/**
 * V9：子任务配套工具。
 *
 * - `subagent_status`：查询当前会话的子任务状态（可选 `waitMs` 短轮询，上限 15 秒）；
 * - `subagent_cancel`：按 `subSessionId` 取消单个运行中的后台子任务。
 */

/** 状态查询允许的最长等待时间（毫秒）。 */
export const MAX_STATUS_WAIT_MS = 15_000;

/** `subagent_status`：查看当前会话（或指定子任务）的状态。 */
export function subagentStatusTool(): ToolDefinition {
  return {
    name: 'subagent_status',
    description:
      '查询当前会话的子任务状态：角色、模式、运行状态、耗时、最新步骤与变更统计。' +
      '可用 subSessionId 精确查询；waitMs 可做短轮询等待（上限 15 秒）。',
    parameters: {
      type: 'object',
      properties: {
        subSessionId: { type: 'string', description: '可选的子任务 id（留空则返回全部）' },
        waitMs: {
          type: 'number',
          description: `可选的短轮询等待毫秒数（上限 ${MAX_STATUS_WAIT_MS}）`,
        },
      },
      additionalProperties: false,
    },
    readOnly: true,
    mutates: false,
    async execute(args: Record<string, unknown>, ctx): Promise<ToolResult> {
      const manager = ctx.subagents;
      if (!manager) return { content: '子 Agent 管理器不可用。', isError: true };
      const subSessionId = args['subSessionId'] ? String(args['subSessionId']) : null;
      const waitMs = Math.min(Number(args['waitMs'] ?? 0) || 0, MAX_STATUS_WAIT_MS);

      const deadline = Date.now() + waitMs;
      let records = await manager.listSubagents(ctx.sessionId);
      while (waitMs > 0 && Date.now() < deadline) {
        const pending = records.some(
          (r) => r.status === 'running' && (!subSessionId || r.subSessionId === subSessionId),
        );
        if (!pending) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
        records = await manager.listSubagents(ctx.sessionId);
      }

      const scoped = subSessionId
        ? records.filter((r) => r.subSessionId === subSessionId)
        : records;
      if (scoped.length === 0) {
        return {
          content: subSessionId
            ? `未找到子任务：${subSessionId}`
            : '当前会话还没有子任务记录。',
          metadata: { count: 0 },
        };
      }
      const lines = scoped.map((r) => {
        const started = Date.parse(r.createdAt);
        const ended = r.finishedAt ? Date.parse(r.finishedAt) : Date.now();
        const seconds = Math.max(0, Math.round((ended - started) / 1000));
        return [
          `### ${r.role}（${r.status}）`,
          `子任务 id：${r.subSessionId}`,
          `模式：${r.mode}${r.background ? '（后台）' : ''}`,
          `耗时：${seconds} 秒`,
          `最新步骤：${r.latestStep || '（无）'}`,
          r.summary ? `摘要：${r.summary.slice(0, 300)}` : '',
          r.diffStat ? `变更统计：\n${r.diffStat}` : '',
          r.error ? `错误：${r.error}` : '',
        ]
          .filter((line) => line !== '')
          .join('\n');
      });
      return {
        content: lines.join('\n\n'),
        metadata: { count: scoped.length },
      };
    },
  };
}

/** `subagent_cancel`：取消单个运行中的后台子任务。 */
export function subagentCancelTool(): ToolDefinition {
  return {
    name: 'subagent_cancel',
    description:
      '按 subSessionId 取消单个正在运行的子任务。取消只影响该子任务，不影响同批其他子任务与当前会话。',
    parameters: {
      type: 'object',
      properties: {
        subSessionId: { type: 'string', description: '要取消的子任务 id' },
      },
      required: ['subSessionId'],
      additionalProperties: false,
    },
    readOnly: false,
    mutates: true,
    async execute(args: Record<string, unknown>, ctx): Promise<ToolResult> {
      const manager = ctx.subagents;
      if (!manager) return { content: '子 Agent 管理器不可用。', isError: true };
      const subSessionId = String(args['subSessionId'] ?? '').trim();
      if (!subSessionId) {
        return { content: '缺少 subSessionId 参数。', isError: true };
      }
      const ok = manager.cancel(ctx.sessionId, subSessionId);
      if (!ok) {
        return {
          content: `未找到运行中的子任务：${subSessionId}（可能已经结束）。`,
          isError: true,
        };
      }
      return {
        content: `已取消子任务：${subSessionId}`,
        metadata: { subSessionId, cancelled: true },
      };
    },
  };
}

/** 一次性拿到两个子任务控制工具。 */
export function subagentControlTools(): ToolDefinition[] {
  return [subagentStatusTool(), subagentCancelTool()];
}
