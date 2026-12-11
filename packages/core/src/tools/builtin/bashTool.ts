import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildSeatbeltProfile, seatbeltWrap } from '../../sandbox/seatbelt.js';
import { containsPathToken } from '../guards.js';
import { captureBeforeWrite } from '../../checkpoints/checkpointHooks.js';
import { isReadOnlyCommand } from '../../sandbox/dangerousCommands.js';
import type { ToolContext, ToolDefinition, ToolResult } from '../types.js';

const SPILL_THRESHOLD_BYTES = 30 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

/**
 * 按权限档位解析本次命令允许写入的目录。
 *
 * - danger-full-access 或用户一次性提权 → 'all'（不限制写入范围）
 * - /plan 规划模式 → 仅临时目录
 * - read-only 预设 → 仅临时目录
 * - workspace-write → 工作区 + 临时目录
 */
function resolveWritableRoots(ctx: ToolContext, escalated: boolean): string[] | 'all' {
  if (ctx.permissionPreset === 'danger-full-access' || escalated) return 'all';
  const tmpRoots = [ctx.fence.tmpDir];
  // macOS 的 os.tmpdir() 通常是 /var/folders/... 的软链接，Seatbelt 需要真实路径与原始路径都放行
  if (!tmpRoots.includes(os.tmpdir())) tmpRoots.push(os.tmpdir());
  if (ctx.mode === 'plan' || ctx.permissionPreset === 'read-only') return tmpRoots;
  return [ctx.workspaceRoot, ...tmpRoots];
}

export const bashTool: ToolDefinition = {
  name: 'bash',
  description:
    '执行 Shell 命令，返回 stdout/stderr 与退出码。默认超时 60 秒（可传 timeoutMs，上限 10 分钟）。超过 30KB 的输出会落盘到 spill 目录并返回路径。',
  parameters: {
    type: 'object',
    properties: {
      cmd: { type: 'string', description: '要执行的命令' },
      cwd: { type: 'string', description: '工作目录（相对工作区根目录）' },
      timeoutMs: { type: 'number', description: '超时毫秒数，上限 600000' },
    },
    required: ['cmd'],
  },
  readOnly: false,
  mutates: true,
  async execute(args, ctx): Promise<ToolResult> {
    const cmd = String(args['cmd'] ?? '').trim();
    if (!cmd) return { content: '缺少参数 cmd', isError: true };
    const commandVerdict = await ctx.guards.allowCommand(cmd);

    const timeoutMs = Math.min(
      Math.max(Number(args['timeoutMs'] ?? DEFAULT_TIMEOUT_MS), 1000),
      MAX_TIMEOUT_MS,
    );
    const cwd = args['cwd'] ? String(args['cwd']) : ctx.workspaceRoot;
    const cwdAbs = await ctx.env.resolvePath(cwd);
    const realCwd = await ctx.fence.resolveReal(cwdAbs);
    await ctx.guards.allowRead(realCwd);

    ctx.onProgress?.(`执行: ${cmd}`);

    // 受保护路径（密钥 / 配置 / 长期记忆 / 项目记忆 / 草稿池）不得被 shell 直接触碰。
    // Seatbelt 不可用（如非 macOS）时，围栏只能拦文件工具，这里补一道命令级拦截，
    // 保证模型无法通过 `bash` 绕过「未经确认绝不落盘」的铁律。
    // （守卫层已做同等的硬拦截，这里作为第二道防线保留。）
    const protectedHit = ctx.fence.protectedPaths.find((p) => containsPathToken(cmd, p));
    if (protectedHit) {
      return {
        content: `命令涉及受保护路径（${protectedHit}），已拒绝执行。记忆与草稿只能通过内核提案链路写入。`,
        isError: true,
      };
    }

    // V4：非只读命令执行前先拍快照（只读探索轮次零快照开销）
    if (!isReadOnlyCommand(cmd)) {
      await captureBeforeWrite(ctx, 'bash', realCwd, undefined);
    }

    let finalCmd = cmd;
    // 远程 SSH 会话必须跳过本地 macOS sandbox-exec 包装：
    // 否则会把 `sandbox-exec -p ...` 发到远端 Linux 上，直接 command not found。
    const seatbeltAvailable = ctx.seatbeltAvailable === true && ctx.env.kind === 'local';
    if (seatbeltAvailable) {
      const profile = buildSeatbeltProfile({
        writableRoots: resolveWritableRoots(ctx, commandVerdict.escalated),
        protectedPaths: ctx.fence.protectedPaths,
        sensitivePaths: ctx.fence.sensitivePaths,
        allowSensitiveRead:
          ctx.permissionPreset === 'danger-full-access' || commandVerdict.escalated,
      });
      finalCmd = seatbeltWrap(cmd, profile);
    }

    const result = await ctx.env.execCommand(
      { cmd: finalCmd, cwd: realCwd, timeoutMs },
      ctx.signal,
    );

    const combined = `exit=${result.exitCode} timedOut=${result.timedOut}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`;
    if (Buffer.byteLength(combined, 'utf8') <= SPILL_THRESHOLD_BYTES) {
      return {
        content: combined,
        isError: result.exitCode !== 0,
        metadata: { exitCode: result.exitCode, durationMs: result.durationMs },
      };
    }

    const callId = `spill-${randomUUID()}`;
    await fsp.mkdir(ctx.spillDir, { recursive: true });
    const spillPath = path.join(ctx.spillDir, `${callId}.log`);
    await fsp.writeFile(spillPath, combined, 'utf8');
    const head = combined.slice(0, 4000);
    return {
      content: `${head}\n\n[输出过长，完整内容已写入 ${spillPath}，可使用 read_file 分段查看]`,
      spillPath,
      isError: result.exitCode !== 0,
      metadata: { exitCode: result.exitCode, durationMs: result.durationMs },
    };
  },
};
