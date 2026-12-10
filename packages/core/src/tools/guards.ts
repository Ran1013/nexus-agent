import type { PermissionPreset } from '@nexus/protocol';
import type { PathFence } from '../sandbox/PathFence.js';
import type { ApprovalService } from '../approval/ApprovalService.js';
import { classifyCommand, isReadOnlyCommand } from '../sandbox/dangerousCommands.js';
import { ToolDeniedError, type CommandGuardVerdict, type ToolGuards } from './types.js';

export interface GuardOptions {
  fence: PathFence;
  approval: ApprovalService;
  permissionPreset: PermissionPreset;
  mode: 'plan' | 'execute';
}

/**
 * 工具网关守卫：权限预设、受保护路径、高危命令的确定性强制点。
 * 这里是真正的代码级拦截，不依赖模型自觉。
 */
export function createToolGuards(options: GuardOptions): ToolGuards {
  const { fence, approval, permissionPreset, mode } = options;

  const ask = async (
    reason: string,
    title: string,
    target: string,
    params: Record<string, unknown>,
  ): Promise<void> => {
    const decision = await approval.request({
      toolName: title,
      title,
      reason,
      target,
      params,
    });
    if (decision !== 'allowed-once') {
      throw new ToolDeniedError(`操作被拒绝：${reason}`);
    }
  };

  return {
    async allowRead(absPath: string): Promise<void> {
      const verdict = fence.checkRead(absPath, permissionPreset);
      if (verdict.kind === 'deny') {
        throw new ToolDeniedError(`操作被拒绝：${verdict.reason}（${verdict.path}）`);
      }
      if (verdict.kind === 'approve') {
        await ask(verdict.reason, 'read_file', verdict.path, { path: verdict.path });
      }
    },

    async allowWrite(absPath: string): Promise<void> {
      if (mode === 'plan') {
        throw new ToolDeniedError('当前处于 /plan 规划模式，禁止任何写文件操作');
      }
      const verdict = fence.checkWrite(absPath, permissionPreset);
      if (verdict.kind === 'deny') {
        throw new ToolDeniedError(`操作被拒绝：${verdict.reason}（${verdict.path}）`);
      }
      if (verdict.kind === 'approve') {
        await ask(verdict.reason, 'write_file', verdict.path, { path: verdict.path });
      }
    },

    async allowCommand(cmd: string): Promise<CommandGuardVerdict> {
      let escalated = false;

      if (mode === 'plan' && !isReadOnlyCommand(cmd)) {
        throw new ToolDeniedError('当前处于 /plan 规划模式，禁止执行会修改系统的命令');
      }
      const verdict = classifyCommand(cmd);
      if (verdict.dangerous) {
        await ask(`高危命令：${verdict.reason}`, 'bash', cmd, { cmd });
        escalated = true;
      } else if (permissionPreset === 'read-only' && !isReadOnlyCommand(cmd)) {
        await ask('当前权限预设为只读，执行该命令需要一次性批准', 'bash', cmd, { cmd });
        escalated = true;
      }

      return { escalated };
    },
  };
}
