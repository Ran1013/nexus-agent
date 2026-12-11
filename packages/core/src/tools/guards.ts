import os from 'node:os';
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

  /**
   * 命令文本中是否命中受保护路径。
   *
   * 同时检测原始命令与「把 ~ / $HOME / $NEXUS_HOME 展开后」的命令，
   * 避免模型用 `~/.nexus-agent/memory/x.md` 这类别名绕过绝对路径比对。
   */
  const hitsProtectedPath = (cmd: string): string | undefined => {
    const protectedPaths = fence.protectedPaths;
    for (const variant of expandCommandVariants(cmd, fence.rawStateRoot)) {
      for (const p of protectedPaths) {
        if (containsPathToken(variant, p)) return p;
      }
    }
    return undefined;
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

      // 受保护路径的**命令级硬拦截**：
      // Seatbelt 不可用（测试环境 / Linux / 用户关闭开关）时，围栏只能拦文件工具；
      // 这里补一道命令级拦截，保证模型无法通过 bash 读写密钥 / 记忆 / 草稿。
      // 该拦截不可通过一次性审批提权。
      const protectedHit = hitsProtectedPath(cmd);
      if (protectedHit) {
        throw new ToolDeniedError(
          `操作被拒绝：命令试图访问受保护路径（${protectedHit}）。记忆与草稿只能通过内核提案链路写入。`,
        );
      }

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

/* ------------------------------ 命令级拦截 ------------------------------ */

/**
 * 判断命令文本里是否出现了目标路径（按「路径片段」而非子串匹配）。
 *
 * 子串匹配会把 `/state/memory` 误判成 `/state/memory-backup`，
 * 因此这里要求路径片段的边界（前后不是路径字符）。
 */
export function containsPathToken(text: string, target: string): boolean {
  if (!target) return false;
  let index = text.indexOf(target);
  while (index !== -1) {
    const before = index === 0 ? '' : text[index - 1] ?? '';
    const after = text[index + target.length] ?? '';
    // 前边界：不能是路径字符（否则命中的是别的目录的同名后缀）
    const beforeOk = before === '' || !/[\w./\-]/.test(before);
    // 后边界：'/' 表示命中受保护目录下的子路径，仍然算命中
    const afterOk = after === '' || after === '/' || !/[\w.\-]/.test(after);
    if (beforeOk && afterOk) return true;
    index = text.indexOf(target, index + 1);
  }
  return false;
}

/**
 * 展开命令里的家目录 / 状态根目录别名，返回所有待检测的候选命令文本。
 *
 * 覆盖 `~`、`$HOME`、`${HOME}`、`$NEXUS_HOME`、`${NEXUS_HOME}`。
 */
export function expandCommandVariants(cmd: string, nexusHome?: string): string[] {
  const home = os.homedir();
  const stateRoot = nexusHome ?? process.env['NEXUS_HOME'] ?? '';
  const variants = new Set<string>([cmd]);

  // `~` 只在词首展开（~/x），避免把 a~b 误当路径
  if (/(^|[\s'"(=])~/.test(cmd)) {
    variants.add(cmd.replace(/(^|[\s'"(=])~\//g, `$1${home}/`));
    variants.add(cmd.replace(/(^|[\s'"(=])~$/g, `$1${home}`));
  }

  const expandEnv = (tokens: string[], to: string): void => {
    if (!to) return;
    for (const token of tokens) {
      if (!cmd.includes(token)) continue;
      variants.add(cmd.split(token).join(to));
    }
  };

  expandEnv(['$HOME', '${HOME}'], home);
  expandEnv(['$NEXUS_HOME', '${NEXUS_HOME}'], stateRoot);

  return [...variants];
}
