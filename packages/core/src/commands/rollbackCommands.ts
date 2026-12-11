import type { SlashCommand, SlashCommandContext } from './types.js';

/**
 * `/rollback` 斜杠命令：CLI / Web / 飞书三端共用同一实现。
 *
 * - `/rollback`：列出本会话检查点编号、时间、触发工具与文件数；
 * - `/rollback diff <checkpointId或序号>`：输出该检查点与当前工作区的变更摘要；
 * - `/rollback <checkpointId或序号> [可选单文件相对路径]`：执行整轮或单文件回滚。
 */
export interface RollbackCommandDeps {
  /** 列出本会话检查点。 */
  listCheckpoints: (ctx: SlashCommandContext) => Promise<
    { id: string; createdAt: string; triggerTool: string; fileCount: number; scope: string }[]
  >;
  /** 预览回滚差异。 */
  previewDiff: (
    ctx: SlashCommandContext,
    checkpointId: string,
  ) => Promise<{ totalAdditions: number; totalDeletions: number; changes: { path: string; status: string; additions: number; deletions: number }[] }>;
  /** 执行回滚。 */
  rollback: (
    ctx: SlashCommandContext,
    checkpointId: string,
    paths?: string[],
  ) => Promise<{ restoredPaths: string[]; deletedPaths: string[]; backupCheckpointId: string }>;
}

export function registerRollbackCommand(
  commands: { register: (cmd: SlashCommand) => void },
  deps: RollbackCommandDeps,
): void {
  commands.register({
    name: 'rollback',
    description: '查看工作区检查点并回滚到指定轮次前的状态',
    usage: '/rollback [diff <序号|id> | <序号|id> [单文件路径]]',
    async execute(ctx: SlashCommandContext): Promise<{ message: string; handled: boolean }> {
      const args = ctx.args.trim();
      const checkpoints = await deps.listCheckpoints(ctx);
      if (checkpoints.length === 0) {
        return { message: '本会话还没有任何检查点（纯只读轮次不会产生快照）。', handled: true };
      }

      if (args.length === 0) {
        const lines = checkpoints.map((cp, index) => {
          const no = checkpoints.length - index;
          return `${no}. ${cp.id.slice(0, 8)}  ${cp.createdAt}  触发=${cp.triggerTool}  文件数=${cp.fileCount}  范围=${cp.scope}`;
        });
        return {
          message: [
            `本会话共 ${checkpoints.length} 个检查点（编号从 ${checkpoints.length} 到 1）：`,
            ...lines,
            '',
            '用法：/rollback diff <编号|id> 预览差异，/rollback <编号|id> [单文件路径] 执行回滚。',
          ].join('\n'),
          handled: true,
        };
      }

      const [head, ...rest] = args.split(/\s+/);
      // `diff` 是子命令而非检查点标识，必须在解析目标之前先识别。
      if (head === 'diff') {
        const target = resolveCheckpointId(rest[0] ?? '', checkpoints);
        if (!target) {
          return { message: `找不到检查点：${rest[0] ?? ''}`, handled: true };
        }
        const preview = await deps.previewDiff(ctx, target);
        const lines = preview.changes.map(
          (c) => `- ${c.path}（${c.status}） +${c.additions}/-${c.deletions}`,
        );
        return {
          message: [
            `检查点 ${target.slice(0, 8)} 回滚预览：共 ${preview.changes.length} 个文件，+${preview.totalAdditions}/-${preview.totalDeletions}`,
            ...lines,
          ].join('\n'),
          handled: true,
        };
      }

      const target = resolveCheckpointId(head ?? '', checkpoints);
      if (!target) {
        return { message: `找不到检查点：${head}`, handled: true };
      }

      const paths = rest.length > 0 ? [rest[0] as string] : undefined;
      const result = await deps.rollback(ctx, target, paths);
      const lines = [
        `已回滚到检查点 ${target.slice(0, 8)}。`,
        `还原文件：${result.restoredPaths.join('、') || '无'}`,
        `移除新建文件：${result.deletedPaths.join('、') || '无'}`,
        `兜底快照：${result.backupCheckpointId.slice(0, 8)}（可用 /rollback 再次撤销本次回滚）`,
      ];
      return { message: lines.join('\n'), handled: true };
    },
  });
}

/** 把「序号」或「id 前缀」解析为完整检查点 id。 */
export function resolveCheckpointId(
  input: string,
  checkpoints: { id: string }[],
): string | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed);
    if (index < 1 || index > checkpoints.length) return undefined;
    return checkpoints[checkpoints.length - index]?.id;
  }
  const exact = checkpoints.find((cp) => cp.id === trimmed);
  if (exact) return exact.id;
  const prefixed = checkpoints.find((cp) => cp.id.startsWith(trimmed));
  return prefixed?.id;
}
