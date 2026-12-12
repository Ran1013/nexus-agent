import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SubagentRecord, SubagentStatus } from '@nexus/protocol';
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

/** 后台派发的返回结果（立即返回，任务在后台推进）。 */
export interface SubagentDispatch {
  role: string;
  subSessionId: string;
  mode: SubagentMode;
  status: SubagentStatus;
}

/** 子任务事件日志条目（看板展开视图）。 */
export interface SubagentEventEntry {
  type: string;
  step: number;
  toolName: string | null;
  message: string;
  status: string;
  timestamp: string;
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

/** 后台派发队列条目。 */
interface QueuedTask {
  parent: Session;
  task: SubagentTask;
  depth: number;
  subSessionId: string;
  controller: AbortController;
}

/** 运行中的子任务句柄。 */
interface RunningTask {
  subSessionId: string;
  parentSessionId: string;
  controller: AbortController;
  loop: AgentLoop | null;
}

/**
 * 主从子 Agent 委派。
 *
 * - 每个子任务拥有独立 sub-session 日志（sessions/<id>/subagents/<subId>/log.jsonl）
 * - 嵌套深度上限 maxDepth=2，达到上限时移除 spawn_subagent / goal_manage 工具
 * - 子 Agent 审批策略强制 never：遇需审批操作立即确定性拒绝，绝不弹窗阻塞用户
 * - mode='worktree' 时在临时目录创建 Git worktree 隔离修改
 * - V9：每个子任务绑定独立 AbortController，可单独取消；
 *   支持 background 非阻塞派发、实时进度事件、index.json 持久化与 worktree 安全清理
 */
export class SubagentManager {
  private readonly options: SubagentManagerOptions;
  private readonly maxDepth: number;
  private readonly maxConcurrency: number;
  private active = 0;

  /** 运行中的后台 / 同步子任务句柄（按 subSessionId 索引）。 */
  private readonly running = new Map<string, RunningTask>();
  /** 后台派发队列。 */
  private readonly queue: QueuedTask[] = [];
  /** 各父会话的子任务索引（内存缓存，落盘在 sessions/<parentId>/subagents/index.json）。 */
  private readonly indexes = new Map<string, SubagentRecord[]>();
  /** 已完成初始化（收敛僵尸状态）的父会话。 */
  private readonly initialized = new Set<string>();
  /** 写盘串行化（避免并发写同一份 index.json 互相覆盖）。 */
  private writeChain: Promise<void> = Promise.resolve();
  /** 父会话引用（派发时登记，worktree 清理时定位工作目录）。 */
  private readonly parentSessions = new Map<string, Session>();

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

  /**
   * 初始化子任务索引：把遗留的 `running` 状态收敛为 `cancelled`。
   *
   * 守护进程重启后，上一轮未跑完的子任务不可能再继续，
   * 必须显式标记为已取消，绝不能让看板一直显示「运行中」。
   */
  async init(): Promise<void> {
    const root = path.join(this.options.stateRoot, 'sessions');
    let entries: string[] = [];
    try {
      entries = await fsp.readdir(root);
    } catch {
      return;
    }
    for (const parentId of entries) {
      await this.loadIndex(parentId);
    }
  }

  /** 并行执行一组子任务（最多 4 个并发），保持 V1–V8 的同步语义。 */
  async spawn(parent: Session, tasks: SubagentTask[], depth: number): Promise<SubagentResult[]> {
    this.parentSessions.set(parent.id, parent);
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

  /**
   * V9：后台非阻塞派发。
   *
   * 立即返回已派发的子任务 id；子任务在后台并发推进（并发上限仍是 4）。
   */
  async spawnBackground(
    parent: Session,
    tasks: SubagentTask[],
    depth: number,
  ): Promise<SubagentDispatch[]> {
    this.parentSessions.set(parent.id, parent);
    await this.loadIndex(parent.id);
    const limited = tasks.slice(0, this.maxConcurrency);
    const dispatches: SubagentDispatch[] = [];

    for (const task of limited) {
      const subSessionId = randomUUID();
      const mode = task.mode ?? 'read-only';
      const controller = new AbortController();
      const now = new Date().toISOString();
      const record: SubagentRecord = {
        subSessionId,
        parentSessionId: parent.id,
        role: task.role,
        mode,
        status: 'running',
        background: true,
        prompt: task.prompt,
        summary: '',
        error: null,
        worktreePath: null,
        diffStat: null,
        worktreeCleaned: false,
        latestStep: '已派发，等待执行',
        stepCount: 0,
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      this.upsertRecord(record);
      await this.persistIndex(parent.id);
      await parent.append({
        type: 'subagent/spawned',
        parentSessionId: parent.id,
        subSessionId,
        role: task.role,
        prompt: task.prompt,
        mode,
        depth: depth + 1,
        background: true,
      });

      this.queue.push({ parent, task, depth, subSessionId, controller });
      dispatches.push({
        role: task.role,
        subSessionId,
        mode,
        status: 'running',
      });
    }

    void this.drainQueue();
    return dispatches;
  }

  /** 取消单个运行中或排队中的子任务（严格校验父会话归属，不影响兄弟任务）。 */
  cancel(parentSessionId: string, subSessionId: string): boolean {
    const handle = this.running.get(subSessionId);
    if (handle) {
      if (handle.parentSessionId !== parentSessionId) return false;
      handle.controller.abort();
      handle.loop?.cancel();
      this.patchRecord(parentSessionId, subSessionId, {
        status: 'cancelled',
        error: '任务已被取消',
        latestStep: '已取消',
        finishedAt: new Date().toISOString(),
      });
      void this.persistIndex(parentSessionId);
      return true;
    }
    const queuedIdx = this.queue.findIndex(
      (item) => item.subSessionId === subSessionId && item.parent.id === parentSessionId,
    );
    if (queuedIdx >= 0) {
      const [removed] = this.queue.splice(queuedIdx, 1);
      removed?.controller.abort();
      this.patchRecord(parentSessionId, subSessionId, {
        status: 'cancelled',
        error: '任务已被取消',
        latestStep: '已取消',
        finishedAt: new Date().toISOString(),
      });
      void this.persistIndex(parentSessionId);
      return true;
    }
    return false;
  }

  /** 取消全部运行中的子任务（守护进程退出时调用）。 */
  async cancelAll(): Promise<void> {
    for (const handle of [...this.running.values()]) {
      handle.controller.abort();
      handle.loop?.cancel();
      this.patchRecord(handle.parentSessionId, handle.subSessionId, {
        status: 'cancelled',
        error: '宿主已关闭，任务被取消',
        latestStep: '已取消',
        finishedAt: new Date().toISOString(),
      });
    }
    this.queue.length = 0;
    for (const parentId of this.indexes.keys()) {
      await this.persistIndex(parentId);
    }
  }

  /** 列出某个父会话的全部子任务记录。 */
  async listSubagents(parentSessionId: string): Promise<SubagentRecord[]> {
    await this.loadIndex(parentSessionId);
    return [...(this.indexes.get(parentSessionId) ?? [])];
  }

  /** 读取某个子任务的完整事件日志（看板展开视图）。 */
  async readSubagentEvents(
    parentSessionId: string,
    subSessionId: string,
  ): Promise<SubagentEventEntry[]> {
    const file = path.join(
      subagentDir(this.options.stateRoot, parentSessionId, subSessionId),
      'log.jsonl',
    );
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch {
      return [];
    }
    const entries: SubagentEventEntry[] = [];
    let step = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(event['type'] ?? '');
      const timestamp = String(event['timestamp'] ?? '');
      if (type === 'tool/call') {
        step += 1;
        entries.push({
          type,
          step,
          toolName: String(event['name'] ?? ''),
          message: `调用工具 ${String(event['name'] ?? '')}`,
          status: 'running',
          timestamp,
        });
        continue;
      }
      if (type === 'tool/result') {
        entries.push({
          type,
          step,
          toolName: String(event['name'] ?? ''),
          message: `工具 ${String(event['name'] ?? '')} ${
            event['isError'] === true ? '执行失败' : '执行完成'
          }`,
          status: event['isError'] === true ? 'failed' : 'running',
          timestamp,
        });
        continue;
      }
      if (type === 'assistant/message') {
        const content = String(event['content'] ?? '').trim();
        if (!content) continue;
        entries.push({
          type,
          step,
          toolName: null,
          message: content.slice(0, 500),
          status: 'running',
          timestamp,
        });
        continue;
      }
      if (type === 'turn/end') {
        entries.push({
          type,
          step,
          toolName: null,
          message: `本轮结束（${String(event['reason'] ?? 'completed')}）`,
          status: String(event['reason'] ?? 'completed'),
          timestamp,
        });
      }
    }
    return entries;
  }

  /**
   * V9：安全清理 worktree。
   *
   * 只允许清理位于系统临时目录且名字匹配 `nexus-worktree-*` 的目录，
   * 绝不允许通过参数注入去删除任意路径。
   */
  async cleanupWorktree(
    parentSessionId: string,
    subSessionId: string,
  ): Promise<{ ok: boolean; message: string }> {
    await this.loadIndex(parentSessionId);
    const record = this.findRecord(parentSessionId, subSessionId);
    if (!record) {
      return { ok: false, message: '未找到该子任务记录。' };
    }
    const target = record.worktreePath;
    if (!target) {
      return { ok: false, message: '该子任务没有关联的 worktree。' };
    }
    if (record.worktreeCleaned) {
      return { ok: false, message: '该 worktree 已被清理。' };
    }
    const resolved = path.resolve(target);
    const tmpRoot = path.resolve(os.tmpdir());
    const relative = path.relative(tmpRoot, resolved);
    const insideTmp = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    const baseName = path.basename(resolved);
    if (!insideTmp || !/^nexus-worktree-[A-Za-z0-9_-]+$/.test(baseName)) {
      return {
        ok: false,
        message: `拒绝清理：路径不在临时目录的 nexus-worktree-* 之内（${resolved}）`,
      };
    }

    const parent = this.parentSessions.get(parentSessionId);
    const env = parent
      ? this.options.createEnvironment
        ? this.options.createEnvironment(parent)
        : new LocalExecutionEnvironment({ workspaceRoot: parent.workspaceRoot })
      : new LocalExecutionEnvironment({ workspaceRoot: this.options.stateRoot });
    const removal = await env.execCommand(
      {
        cmd: `git worktree remove --force ${JSON.stringify(resolved)}`,
        cwd: parent?.workspaceRoot ?? this.options.stateRoot,
        timeoutMs: 30_000,
      },
      new AbortController().signal,
    );
    if (removal.exitCode !== 0) {
      return {
        ok: false,
        message: `git worktree remove 失败：${(removal.stderr || removal.stdout).trim()}`,
      };
    }
    await fsp.rm(resolved, { recursive: true, force: true }).catch(() => undefined);
    this.patchRecord(parentSessionId, subSessionId, {
      worktreeCleaned: true,
      worktreePath: null,
      latestStep: 'worktree 已清理',
    });
    await this.persistIndex(parentSessionId);
    return { ok: true, message: `已清理 worktree：${resolved}` };
  }

  /* --------------------------- 内部实现 --------------------------- */

  /** 后台队列调度（并发上限 maxConcurrency）。 */
  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0 && this.active < this.maxConcurrency) {
      const item = this.queue.shift();
      if (!item) return;
      this.active += 1;
      void this.runOne(item.parent, item.task, item.depth, {
        subSessionId: item.subSessionId,
        controller: item.controller,
        background: true,
      })
        .catch(() => undefined)
        .finally(() => {
          this.active -= 1;
          void this.drainQueue();
        });
    }
  }

  private async runOne(
    parent: Session,
    task: SubagentTask,
    depth: number,
    dispatch?: { subSessionId: string; controller: AbortController; background: boolean },
  ): Promise<SubagentResult> {
    const subSessionId = dispatch?.subSessionId ?? randomUUID();
    const requestedMode = task.mode ?? 'read-only';
    const childDepth = depth + 1;
    const controller = dispatch?.controller ?? new AbortController();
    const background = dispatch?.background === true;

    const handle: RunningTask = {
      subSessionId,
      parentSessionId: parent.id,
      controller,
      loop: null,
    };
    this.running.set(subSessionId, handle);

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
          const failed: SubagentResult = {
            role: task.role,
            subSessionId,
            status: 'failed',
            summary: '当前工作区不是 Git 仓库，无法创建 worktree 隔离环境。',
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
          await this.finishRecord(parent.id, subSessionId, {
            status: 'failed',
            summary: failed.summary,
            error: failed.summary,
            latestStep: 'worktree 创建失败',
          });
          return failed;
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

      if (!background) {
        await this.loadIndex(parent.id);
        const now = new Date().toISOString();
        this.upsertRecord({
          subSessionId,
          parentSessionId: parent.id,
          role: task.role,
          mode,
          status: 'running',
          background: false,
          prompt: task.prompt,
          summary: '',
          error: null,
          worktreePath: worktreePath ?? null,
          diffStat: null,
          worktreeCleaned: false,
          latestStep: '执行中',
          stepCount: 0,
          createdAt: now,
          updatedAt: now,
          finishedAt: null,
        });
        await this.persistIndex(parent.id);
        await parent.append({
          type: 'subagent/spawned',
          parentSessionId: parent.id,
          subSessionId,
          role: task.role,
          prompt: task.prompt,
          mode,
          depth: childDepth,
        });
      }

      // 实时进度：子会话的每一步工具调用都转发给父会话
      let step = 0;
      const unsubscribe = child.subscribe((event) => {
        if (event.type !== 'runtime/tool-progress') return;
        if (event.phase !== 'end') return;
        step += 1;
        void this.emitProgress(parent, {
          subSessionId,
          role: task.role,
          step,
          toolName: event.name,
          message: `工具 ${event.name} ${event.isError ? '失败' : '完成'}`,
          status: 'running',
        });
      });

      const resolved = this.resolveTaskModel(parent, task, mode);
      const { providerId, modelId, provider } = resolved;
      if (!provider || !modelId) {
        unsubscribe();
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
        await this.finishRecord(parent.id, subSessionId, {
          status: 'failed',
          summary: failed.summary,
          error: failed.summary,
          worktreePath: worktreePath ?? null,
          latestStep: '模型未就绪',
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
        // V9：外部取消信号（单任务取消）
        signal: controller.signal,
      });
      handle.loop = loop;

      const remoteNotice =
        requestedMode === 'worktree' && effectiveMode === 'read-only'
          ? '\n\n[说明] 远程 SSH 会话暂不支持本地 Git worktree，已按只读子代理执行。'
          : '';
      const prompt = `你是主 Agent 的子 Agent，职责：${task.role}\n\n任务：\n${task.prompt}${remoteNotice}\n\n请完成该任务并给出结构化结论摘要。`;
      const outcome = await loop.runTurn(prompt, 'user');

      unsubscribe();

      const lastAssistant = [...child.events]
        .reverse()
        .find((e) => e.type === 'assistant/message');
      const summary =
        lastAssistant && lastAssistant.type === 'assistant/message'
          ? lastAssistant.content.trim()
          : '(子 Agent 未产生文本结论)';

      const diffStat = worktreePath ? await this.collectDiffStat(worktreePath) : undefined;
      const cancelled = outcome.reason === 'cancelled';

      const result: SubagentResult = {
        role: task.role,
        subSessionId,
        status: cancelled ? 'cancelled' : outcome.reason === 'completed' ? 'completed' : 'failed',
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
      await this.finishRecord(parent.id, subSessionId, {
        status: result.status,
        summary,
        error:
          cancelled
            ? '任务已被取消'
            : result.status === 'failed'
              ? (outcome.error ?? '执行失败')
              : null,
        worktreePath: worktreePath ?? null,
        diffStat: diffStat ?? null,
        latestStep: cancelled ? '已取消' : '已完成',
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
      await this.finishRecord(parent.id, subSessionId, {
        status: 'failed',
        summary: message,
        error: message,
        worktreePath: worktreePath ?? null,
        latestStep: '执行异常',
      });
      return { role: task.role, subSessionId, status: 'failed', summary: message, worktreePath };
    } finally {
      this.running.delete(subSessionId);
    }
  }

  /** 向父会话写入并广播一条进度事件。 */
  private async emitProgress(
    parent: Session,
    payload: {
      subSessionId: string;
      role: string;
      step: number;
      toolName: string | null;
      message: string;
      status: SubagentStatus;
    },
  ): Promise<void> {
    await parent.append({
      type: 'subagent/progress',
      parentSessionId: parent.id,
      subSessionId: payload.subSessionId,
      role: payload.role,
      step: payload.step,
      toolName: payload.toolName,
      message: payload.message,
      status: payload.status,
    });
    parent.emitRuntime({
      type: 'runtime/subagent-progress',
      sessionId: parent.id,
      subSessionId: payload.subSessionId,
      role: payload.role,
      step: payload.step,
      toolName: payload.toolName,
      message: payload.message,
      status: payload.status,
    });
    this.patchRecord(parent.id, payload.subSessionId, {
      latestStep: payload.message,
      stepCount: payload.step,
    });
    await this.persistIndex(parent.id);
  }

  /* --------------------------- 索引持久化 --------------------------- */

  /** 读取（并在必要时初始化）某个父会话的子任务索引。 */
  private async loadIndex(parentSessionId: string): Promise<SubagentRecord[]> {
    if (this.initialized.has(parentSessionId)) {
      return this.indexes.get(parentSessionId) ?? [];
    }
    this.initialized.add(parentSessionId);
    const file = this.indexFile(parentSessionId);
    let records: SubagentRecord[] = [];
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as { records?: SubagentRecord[] };
      records = Array.isArray(parsed.records) ? parsed.records : [];
    } catch {
      records = [];
    }
    // 守护进程重启后，遗留的 running 状态一律收敛为 cancelled
    let changed = false;
    for (const record of records) {
      if (record.status === 'running') {
        record.status = 'cancelled';
        record.error = '守护进程重启，子任务已中断';
        record.latestStep = '已中断';
        record.finishedAt = record.finishedAt ?? new Date().toISOString();
        changed = true;
      }
    }
    this.indexes.set(parentSessionId, records);
    if (changed) {
      await this.persistIndex(parentSessionId);
    }
    return records;
  }

  private indexFile(parentSessionId: string): string {
    return path.join(
      this.options.stateRoot,
      'sessions',
      parentSessionId,
      'subagents',
      'index.json',
    );
  }

  private upsertRecord(record: SubagentRecord): void {
    const list = this.indexes.get(record.parentSessionId) ?? [];
    const idx = list.findIndex((r) => r.subSessionId === record.subSessionId);
    if (idx >= 0) list[idx] = record;
    else list.push(record);
    this.indexes.set(record.parentSessionId, list);
  }

  private findRecord(parentSessionId: string, subSessionId: string): SubagentRecord | undefined {
    return (this.indexes.get(parentSessionId) ?? []).find(
      (r) => r.subSessionId === subSessionId,
    );
  }

  private patchRecord(
    parentSessionId: string,
    subSessionId: string,
    patch: Partial<SubagentRecord>,
  ): void {
    const record = this.findRecord(parentSessionId, subSessionId);
    if (!record) return;
    Object.assign(record, patch, { updatedAt: new Date().toISOString() });
  }

  private async finishRecord(
    parentSessionId: string,
    subSessionId: string,
    patch: Partial<SubagentRecord>,
  ): Promise<void> {
    this.patchRecord(parentSessionId, subSessionId, {
      ...patch,
      finishedAt: new Date().toISOString(),
    });
    await this.persistIndex(parentSessionId);
  }

  /** 原子写入索引文件（0600 权限）。 */
  private async persistIndex(parentSessionId: string): Promise<void> {
    const write = async (): Promise<void> => {
      const records = this.indexes.get(parentSessionId) ?? [];
      const file = this.indexFile(parentSessionId);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      await fsp.writeFile(
        tmp,
        `${JSON.stringify({ updatedAt: new Date().toISOString(), records }, null, 2)}\n`,
        { mode: 0o600 },
      );
      await fsp.rename(tmp, file);
    };
    // 串行化写入，避免并发写互相覆盖
    const next = this.writeChain.then(write, write);
    this.writeChain = next.catch(() => undefined);
    await next;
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
