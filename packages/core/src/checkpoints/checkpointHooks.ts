import type { ToolContext } from '../tools/types.js';

/**
 * 写操作前的零侵入检查点钩子。
 *
 * 规则：
 * - 本地会话（`env.kind === 'local'`）：在首次修改型工具前拍一个**工作区全量快照**；
 * - 远程 SSH 会话（`env.kind === 'ssh'`）：在首次覆写 / 新建远端文件前做**写前单文件备份**；
 * - 纯只读轮次（read_file / glob / grep / 只读 bash）**零快照开销**；
 * - 同一轮最多产生一个检查点。
 *
 * 铁律：快照 100% 落在 `<stateRoot>/checkpoints/`，绝不向业务工作区写入任何
 * 影子文件、commit、branch 或 stash。
 */
export async function captureBeforeWrite(
  ctx: ToolContext,
  triggerTool: string,
  absPath: string,
  targetPath: string | undefined,
): Promise<void> {
  const manager = ctx.checkpoints;
  if (!manager) return;
  const turnId = ctx.turnId;
  if (!turnId) return;

  const session = ctx.session;
  if (!session) return;

  if (ctx.env.kind === 'ssh') {
    if (!targetPath) return;
    await manager.captureRemoteFileBeforeWrite({
      session,
      turnId,
      env: ctx.env,
      targetPath: ctx.env.kind === 'ssh' ? await ctx.env.resolvePath(targetPath) : targetPath,
      triggerTool,
      reason: `${triggerTool} 写入远端文件前的写前备份`,
    });
    return;
  }

  const checkpointId = await manager.ensureLocalTurnCheckpoint({
    session,
    turnId,
    triggerTool,
    reason: `${triggerTool} 修改工作区前的零侵入快照`,
    workspaceRoot: ctx.workspaceRoot,
    environmentKind: 'local',
  });
  if (!checkpointId) return;
  // 显式操作的文件即使落在默认忽略目录中（如 dist/manifest.json、.env.local）
  // 也必须纳入本轮快照清单，否则回滚时无法还原。
  if (absPath && triggerTool !== 'bash') {
    await manager.captureExplicitLocalFile(
      checkpointId,
      session.id,
      absPath,
      ctx.workspaceRoot,
    );
  }
}
