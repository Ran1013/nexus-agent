import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApprovalService } from '../approval/ApprovalService.js';
import { QuestionService } from '../approval/QuestionService.js';
import { PathFence } from '../sandbox/PathFence.js';
import { LocalExecutionEnvironment } from '../env/LocalExecutionEnvironment.js';
import type { ExecutionEnvironment } from '../env/types.js';
import { knownRemoteHomeOf, resolveEffectiveWorkspaceRoot } from '../env/types.js';
import { AgentLoop } from '../loop/AgentLoop.js';
import { SystemPromptAssembler, type SkillCatalogEntry } from '../loop/SystemPromptAssembler.js';
import { JsonlSessionLog } from '../session/JsonlSessionLog.js';
import { Session } from '../host/Session.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import type { PluginRegistry } from '../plugins/PluginRegistry.js';
import type { LlmProvider } from '../llm/types.js';
import type { LlmCallUsage } from '../llm/types.js';
import type { ModelRouter } from '../llm/ModelRouter.js';
import { subagentDir } from '../paths.js';

export type SubagentMode = 'read-only' | 'inherit' | 'worktree';

export interface SubagentTask {
  role: string;
  prompt: string;
  mode?: SubagentMode;
  model?: string;
}

export interface SubagentResult {
  role: string;
  subSessionId: string;
  status: 'completed' | 'failed' | 'cancelled';
  summary: string;
  worktreePath?: string;
  diffStat?: string;
  error?: string;
}

export interface SubagentManagerOptions {
  stateRoot: string;
  tools: ToolRegistry;
  assembler: SystemPromptAssembler;
  skills: SkillCatalogEntry[];
  /**
   * 解析模型：必须基于**发起委派的父会话**返回 provider 与 model id。
   * 早期实现忽略父会话直接取「第一个会话」，多会话时会错绑模型。
   */
  resolveModel: (
    parent: Session,
  ) => { providerId: string | null; modelId: string | null; provider: LlmProvider | null };
  /** 按 providerId 解析 provider（支持 `providerId/modelId` 形式的模型覆盖）。 */
  resolveProvider?: (providerId: string) => LlmProvider | null;
  /**
   * 插件注册表：子 Agent 也挂载插件（记忆注入等），
   * 但轮次深度 > 0 时不会触发自动复盘（由 DistillPlugin 的 depth 闸门保证）。
   */
  plugins?: PluginRegistry;
  maxDepth?: number;
  maxConcurrency?: number;
  /**
   * V4：子 Agent 的执行环境工厂（继承父会话环境）。
   * 远程 SSH 会话下必须复用同一套 SSH 环境，绝不能退回本地环境。
   */
  createEnvironment?: (parent: Session, overrideRoot?: string) => ExecutionEnvironment;
  /**
   * V5：模型路由器。
   *
   * - `read-only` 子 Agent 默认走 `fast` 槽位（便宜快速模型）；
   * - `inherit` / `worktree` 沿用 `primary` 槽位；
   * - 任务显式指定模型时以显式模型为准，不参与角色路由。
   */
  modelRouter?: ModelRouter;
  /** V5：子 Agent 用量回调（用于写入用量账本）。 */
  onUsage?: (usage: LlmCallUsage, sessionId: string) => void;
}

/** 子 Agent 一律屏蔽的交互 / 顶层专属工具。 */
const INTERACTIVE_TOOLS = ['ask_user', 'plan_submit', 'goal_manage'];

/**
 * 主从子 Agent 委派。
 *
 * - 每个子任务拥有独立 sub-session 日志（sessions/<id>/subagents/<subId>/log.jsonl）
 * - 嵌套深度上限 maxDepth=2，达到上限时移除 spawn_subagent / goal_manage 工具
 * - 子 Agent 审批策略强制 never：遇需审批操作立即确定性拒绝，绝不弹窗阻塞用户
 * - mode='worktree' 时在临时目录创建 Git worktree 隔离修改
 */
export class SubagentManager {
  private readonly options: SubagentManagerOptions;
  private readonly maxDepth: number;
  private readonly maxConcurrency: number;
  private active = 0;

  constructor(options: SubagentManagerOptions) {
    this.options = options;
    this.maxDepth = options.maxDepth ?? 2;
    this.maxConcurrency = options.maxConcurrency ?? 4;
  }

  /** 当前运行中的子 Agent 数量。 */
  get activeCount(): number {
    return this.active;
  }

  get depthLimit(): number {
    return this.maxDepth;
  }

  /** 并行执行一组子任务（最多 4 个并发）。 */
  async spawn(parent: Session, tasks: SubagentTask[], depth: number): Promise<SubagentResult[]> {
    const limited = tasks.slice(0, this.maxConcurrency);
    const results: SubagentResult[] = [];
    const queue = [...limited];

    const worker = async (): Promise<void> => {
      for (;;) {
        const task = queue.shift();
        if (!task) return;
        this.active += 1;
        try {
          results.push(await this.runOne(parent, task, depth));
        } finally {
          this.active -= 1;
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(this.maxConcurrency, limited.length) }, () => worker()),
    );
    return results;
  }

  private async runOne(
    parent: Session,
    task: SubagentTask,
    depth: number,
  ): Promise<SubagentResult> {
    const subSessionId = randomUUID();
    const requestedMode = task.mode ?? 'read-only';
    const childDepth = depth + 1;

    let worktreePath: string | undefined;
    try {
      // 远程 SSH 会话：worktree 依赖本地 Git，绝不拿远端路径调本地 git。
      // 自动安全降级为 read-only 子代理。
      const effectiveMode: SubagentMode =
        requestedMode === 'worktree' && parent.environment.kind === 'ssh'
          ? 'read-only'
          : requestedMode;
      const mode = effectiveMode;
      if (effectiveMode === 'worktree') {
        worktreePath = await this.createWorktree(parent.workspaceRoot);
        if (!worktreePath) {
          return {
            role: task.role,
            subSessionId,
            status: 'failed',
            summary: '当前工作区不是 Git 仓库，无法创建 worktree 隔离环境。',
          };
        }
      }

      const workspaceRoot = worktreePath ?? parent.workspaceRoot;
      const dir = subagentDir(this.options.stateRoot, parent.id, subSessionId);
      await fsp.mkdir(dir, { recursive: true });
      const { log, events } = await JsonlSessionLog.open(path.join(dir, 'log.jsonl'));

      const child = new Session({
        id: subSessionId,
        mode: 'build',
        workspaceRoot,
        stateRoot: this.options.stateRoot,
        log,
        events,
        permissionPreset: mode === 'read-only' ? 'read-only' : parent.permissionPreset,
        providerId: parent.providerId,
        modelId: parent.modelId,
        title: task.role,
        parentSessionId: parent.id,
      });
      await child.append({
        type: 'session/created',
        mode: 'build',
        workspacePath: workspaceRoot,
        title: task.role,
        parentSessionId: parent.id,
      });

      await parent.append({
        type: 'subagent/spawned',
        parentSessionId: parent.id,
        subSessionId,
        role: task.role,
        prompt: task.prompt,
        mode,
        depth: childDepth,
      });

      const resolved = this.resolveTaskModel(parent, task, mode);
      const { providerId, modelId, provider } = resolved;
      if (!provider || !modelId) {
        const failed: SubagentResult = {
          role: task.role,
          subSessionId,
          status: 'failed',
          summary: '未配置可用模型，无法启动子 Agent。',
          worktreePath,
        };
        await parent.append({
          type: 'subagent/completed',
          parentSessionId: parent.id,
          subSessionId,
          role: task.role,
          status: 'failed',
          summary: failed.summary,
          worktreePath,
        });
        return failed;
      }

      // 子 Agent 审批策略固定 never
      const approval = new ApprovalService({ policy: 'never' });
      const questions = new QuestionService({ timeoutMs: 60_000 });
      // V4：子 Agent 继承父会话的执行环境；远程会话沿用 POSIX 围栏。
      const env = this.options.createEnvironment
        ? this.options.createEnvironment(parent, workspaceRoot)
        : new LocalExecutionEnvironment({ workspaceRoot });
      const fence = new PathFence({
        stateRoot: this.options.stateRoot,
        workspaceRoot: await resolveEffectiveWorkspaceRoot(env),
        remote: env.kind !== 'local',
        remoteHome: knownRemoteHomeOf(env),
      });

      // 子 Agent 一律屏蔽交互 / 顶层专属工具；达到深度上限时再屏蔽 spawn_subagent
      const excluded = new Set<string>();
      if (childDepth >= 1) {
        for (const name of INTERACTIVE_TOOLS) excluded.add(name);
      }
      if (childDepth >= this.maxDepth) {
        excluded.add('spawn_subagent');
      }
      const excludeTools = [...excluded];

      const loop = new AgentLoop({
        session: child,
        provider,
        model: modelId,
        // V5：子 Agent 走角色路由（read-only → fast 槽位），并支持故障自动回退。
        modelRouter: task.model?.trim() ? undefined : this.options.modelRouter,
        modelRole: mode === 'read-only' ? 'fast' : 'primary',
        sessionPrimary: {
          providerId: parent.providerId ?? null,
          modelId: parent.modelId ?? null,
        },
        // V5：子 Agent 用量统一记入账本（归属父会话）
        onUsage: async (usage) => {
          await this.options.onUsage?.(usage, child.id);
        },
        registry: this.options.tools,
        approval,
        questions,
        fence,
        env,
        stateRoot: this.options.stateRoot,
        assembler: this.options.assembler,
        skills: this.options.skills,
        excludeTools,
        depth: childDepth,
        subagents: this,
        plugins: this.options.plugins,
        seatbeltAvailable: env.kind === 'local',
      });

      const remoteNotice =
        requestedMode === 'worktree' && effectiveMode === 'read-only'
          ? '\n\n[说明] 远程 SSH 会话暂不支持本地 Git worktree，已按只读子代理执行。'
          : '';
      const prompt = `你是主 Agent 的子 Agent，职责：${task.role}\n\n任务：\n${task.prompt}${remoteNotice}\n\n请完成该任务并给出结构化结论摘要。`;
      const outcome = await loop.runTurn(prompt, 'user');

      const lastAssistant = [...child.events]
        .reverse()
        .find((e) => e.type === 'assistant/message');
      const summary =
        lastAssistant && lastAssistant.type === 'assistant/message'
          ? lastAssistant.content.trim()
          : '(子 Agent 未产生文本结论)';

      const diffStat = worktreePath ? await this.collectDiffStat(worktreePath) : undefined;

      const result: SubagentResult = {
        role: task.role,
        subSessionId,
        status: outcome.reason === 'completed' ? 'completed' : 'failed',
        summary,
        worktreePath,
        diffStat,
      };
      await parent.append({
        type: 'subagent/completed',
        parentSessionId: parent.id,
        subSessionId,
        role: task.role,
        status: result.status,
        summary,
        worktreePath,
        diffStat,
      });
      return result;
    } catch (err) {
      const message = (err as Error).message;
      await parent.append({
        type: 'subagent/completed',
        parentSessionId: parent.id,
        subSessionId,
        role: task.role,
        status: 'failed',
        summary: message,
        worktreePath,
      });
      return { role: task.role, subSessionId, status: 'failed', summary: message, worktreePath };
    }
  }

  /**
   * 解析子 Agent 使用的模型：
   * - 未指定 → V5 走角色路由（`read-only` 用 fast 槽位，其余用 primary 槽位）；
   * - `modelId`（不含斜杠）→ 同 provider 下的模型覆盖
   * - `providerId/modelId` → 跨 provider 覆盖
   */
  private resolveTaskModel(
    parent: Session,
    task: SubagentTask,
    mode: SubagentMode,
  ): { providerId: string | null; modelId: string | null; provider: LlmProvider | null } {
    const base = this.options.resolveModel(parent);
    const spec = task.model?.trim();
    if (spec) {
      const idx = spec.indexOf('/');
      if (idx > 0) {
        const providerId = spec.slice(0, idx);
        const modelId = spec.slice(idx + 1);
        const provider = this.options.resolveProvider?.(providerId) ?? null;
        if (provider && modelId) return { providerId, modelId, provider };
      }
      if (base.provider) return { ...base, modelId: spec };
      return base;
    }

    // V5：角色路由（read-only → fast；inherit / worktree → primary）
    const router = this.options.modelRouter;
    if (router) {
      const role = mode === 'read-only' ? 'fast' : 'primary';
      const routed = router.resolve(role, {
        providerId: base.providerId,
        modelId: base.modelId,
      });
      if (routed) {
        return {
          providerId: routed.providerId,
          modelId: routed.modelId,
          provider: routed.provider,
        };
      }
    }
    return base;
  }

  private async createWorktree(workspaceRoot: string): Promise<string | undefined> {
    const env = new LocalExecutionEnvironment({ workspaceRoot });
    const check = await env.execCommand(
      { cmd: 'git rev-parse --is-inside-work-tree', cwd: workspaceRoot, timeoutMs: 10_000 },
      new AbortController().signal,
    );
    if (check.exitCode !== 0 || !check.stdout.includes('true')) return undefined;

    const target = path.join(
      fs_tmpdir(),
      `nexus-worktree-${randomUUID().slice(0, 8)}`,
    );
    const add = await env.execCommand(
      { cmd: `git worktree add --detach ${JSON.stringify(target)}`, cwd: workspaceRoot, timeoutMs: 60_000 },
      new AbortController().signal,
    );
    if (add.exitCode !== 0) return undefined;
    return target;
  }

  private async collectDiffStat(worktreePath: string): Promise<string | undefined> {
    const env = new LocalExecutionEnvironment({ workspaceRoot: worktreePath });
    const stat = await env.execCommand(
      { cmd: 'git status --porcelain && git diff --stat', cwd: worktreePath, timeoutMs: 20_000 },
      new AbortController().signal,
    );
    const output = `${stat.stdout}${stat.stderr}`.trim();
    return output.length > 0 ? output : undefined;
  }
}

function fs_tmpdir(): string {
  return os.tmpdir();
}
