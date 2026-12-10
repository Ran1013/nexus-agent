import { randomUUID } from 'node:crypto';
import type { RuntimeStreamEvent } from '@nexus/protocol';
import type { ExecutionEnvironment } from '../env/types.js';
import type { PathFence } from '../sandbox/PathFence.js';
import type { ApprovalService } from '../approval/ApprovalService.js';
import type { QuestionService } from '../approval/QuestionService.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import type { LlmProvider, LlmStreamChunk, LlmToolCall } from '../llm/types.js';
import { deriveModelMessages } from '../session/SessionProjector.js';
import type { Session } from '../host/Session.js';
import {
  SystemPromptAssembler,
  readProjectInstructions,
  type SkillCatalogEntry,
} from './SystemPromptAssembler.js';
import { createToolGuards } from '../tools/guards.js';

export type TurnSource = 'user' | 'goal' | 'cron' | 'plugin';

export interface AgentLoopOptions {
  session: Session;
  provider: LlmProvider;
  model: string;
  registry: ToolRegistry;
  approval: ApprovalService;
  questions: QuestionService;
  fence: PathFence;
  env: ExecutionEnvironment;
  stateRoot: string;
  assembler: SystemPromptAssembler;
  skills: SkillCatalogEntry[];
  skillLoader?: import('../skills/SkillLoader.js').SkillLoader;
  plan?: import('../plan/PlanMode.js').PlanMode;
  subagents?: import('../subagent/SubagentManager.js').SubagentManager;
  goal?: import('../goal/GoalDriver.js').GoalDriver;
  plugins?: import('../plugins/PluginRegistry.js').PluginRegistry;
  stepBudget?: number;
  /** 排除的工具名（例如深度上限时移除 spawn_subagent）。 */
  excludeTools?: string[];
  /** 子 Agent 嵌套深度，0 表示顶层会话。 */
  depth?: number;
  seatbeltAvailable?: boolean;
}

export interface TurnOutcome {
  turnId: string;
  reason: 'completed' | 'cancelled' | 'error' | 'budget_exhausted';
  error?: string;
  steps: number;
}

/**
 * Agent 主循环：一个 Turn（用户/系统触发）包含多个 Step（一次 LLM 调用 + 工具执行）。
 * 模型可见上下文完全由 log.jsonl 投影而来，保证 Model-Visible = Logged。
 */
export class AgentLoop {
  private readonly options: AgentLoopOptions;
  private abortController: AbortController | null = null;

  constructor(options: AgentLoopOptions) {
    this.options = options;
  }

  get session(): Session {
    return this.options.session;
  }

  /** 中止当前活跃 Turn。 */
  cancel(): void {
    this.abortController?.abort();
  }

  isRunning(): boolean {
    return this.abortController !== null;
  }

  private emit(event: RuntimeStreamEvent): void {
    this.options.session.emitRuntime(event);
  }

  /** 执行一个完整 Turn。 */
  async runTurn(prompt: string, source: TurnSource = 'user'): Promise<TurnOutcome> {
    const { session } = this.options;
    const turnId = randomUUID();
    const controller = new AbortController();
    this.abortController = controller;

    const stepBudget = this.options.stepBudget ?? 24;
    let steps = 0;
    let reason: TurnOutcome['reason'] = 'completed';
    let error: string | undefined;

    try {
      await session.append({ type: 'turn/start', turnId, prompt, source });
      if (prompt) {
        await session.append({ type: 'user/message', content: prompt, source });
      }

      const systemPrompt = await this.buildSystemPrompt();
      const lastSnapshot = [...session.events]
        .reverse()
        .find((e) => e.type === 'system/snapshot');
      if (!lastSnapshot || lastSnapshot.content !== systemPrompt) {
        await session.append({ type: 'system/snapshot', content: systemPrompt });
      }

      const seenCalls = new Set<string>();

      while (steps < stepBudget) {
        if (controller.signal.aborted) {
          reason = 'cancelled';
          break;
        }

        const stepId = randomUUID();
        const stepIndex = steps;
        await session.append({ type: 'step/start', turnId, stepId, index: stepIndex });
        steps += 1;

        const messages = deriveModelMessages(session.events);
        if (this.options.plugins) {
          // 直接传入 messages 引用：插件在 onBeforeStep 中追加的临时上下文会真正送进本步请求
          await this.options.plugins.runBeforeStep({
            session,
            stepId,
            index: stepIndex,
            messages,
          });
        }
        const tools = this.options.registry.toLlmTools(this.options.excludeTools ?? []);

        let text = '';
        let reasoning = '';
        const toolCalls: LlmToolCall[] = [];
        let usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
        let sawToolUse = false;

        try {
          const stream = this.options.provider.streamChat(
            {
              model: this.options.model,
              messages: messages.map((m) => ({
                role: m.role,
                content: m.content,
                toolCallId: m.toolCallId,
                toolCalls: m.toolCalls,
              })),
              tools: tools.length > 0 ? tools : undefined,
              apiKey: undefined,
            },
            controller.signal,
          );

          for await (const chunk of stream) {
            if (controller.signal.aborted) {
              reason = 'cancelled';
              break;
            }
            this.handleChunk(chunk, { turnId, stepId, text: text as string });
            if (chunk.type === 'text') {
              text += chunk.text;
            } else if (chunk.type === 'reasoning') {
              reasoning += chunk.text;
            } else if (chunk.type === 'tool_call') {
              toolCalls.push({ id: chunk.id, name: chunk.name, args: chunk.args });
              sawToolUse = true;
            } else if (chunk.type === 'usage') {
              usage = chunk.usage;
            }
          }
        } catch (err) {
          error = (err as Error).message;
          reason = 'error';
          await session.append({
            type: 'assistant/message',
            content: text,
            reasoning: reasoning || undefined,
            toolCalls: [],
          });
          await session.append({ type: 'step/end', turnId, stepId, index: stepIndex, reason: 'error' });
          break;
        }

        await session.append({
          type: 'assistant/message',
          content: text,
          reasoning: reasoning || undefined,
          toolCalls: toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
          usage,
        });

        if (reason === 'cancelled') {
          // 取消发生在工具执行之前：已收到的 toolCalls 必须补上对应的 tool/result，
          // 否则日志里会留下永远匹配不到结果的 assistant.toolCalls，下一轮请求必然 400。
          await this.writeCancelledToolCalls(turnId, stepId, toolCalls);
          await session.append({
            type: 'step/end',
            turnId,
            stepId,
            index: stepIndex,
            reason: 'cancelled',
          });
          break;
        }

        if (sawToolUse && toolCalls.length > 0) {
          try {
            await this.executeToolCalls(turnId, stepId, toolCalls, controller.signal, seenCalls);
          } catch (err) {
            error = (err as Error).message;
            reason = 'error';
            await session.append({
              type: 'step/end',
              turnId,
              stepId,
              index: stepIndex,
              reason: 'error',
            });
            break;
          }
        }

        // step/end 必须写在工具执行完成之后，保证「工具结果先于步骤结束」落盘
        await session.append({
          type: 'step/end',
          turnId,
          stepId,
          index: stepIndex,
          reason: 'completed',
        });

        if (!sawToolUse || toolCalls.length === 0) break;
      }

      if (reason === 'completed' && steps >= stepBudget) {
        reason = 'budget_exhausted';
        await session.append({
          type: 'assistant/message',
          content: `已达到单轮步数上限（${stepBudget}），已停止本轮执行。`,
          toolCalls: [],
        });
      }
    } catch (err) {
      reason = 'error';
      error = (err as Error).message;
    } finally {
      await session.append({ type: 'turn/end', turnId, reason, error });
      this.abortController = null;
      if (this.options.plugins) {
        await this.options.plugins.runAfterTurn({
          session,
          outcome: { turnId, reason, error, steps },
        });
      }
    }

    return { turnId, reason, error, steps };
  }

  private handleChunk(
    chunk: LlmStreamChunk,
    ids: { turnId: string; stepId: string; text: string },
  ): void {
    if (chunk.type === 'text') {
      this.emit({
        type: 'runtime/text-delta',
        sessionId: this.options.session.id,
        turnId: ids.turnId,
        stepId: ids.stepId,
        delta: chunk.text,
      });
    } else if (chunk.type === 'reasoning') {
      this.emit({
        type: 'runtime/reasoning-delta',
        sessionId: this.options.session.id,
        turnId: ids.turnId,
        stepId: ids.stepId,
        delta: chunk.text,
      });
    }
  }

  /**
   * 轮次被取消时，为「模型已给出但尚未执行」的工具调用补写 tool/call + tool/result。
   * 保证日志永远满足：每个 assistant.toolCalls[i].id 都有对应的 tool/result。
   */
  private async writeCancelledToolCalls(
    turnId: string,
    stepId: string,
    toolCalls: LlmToolCall[],
  ): Promise<void> {
    const { session } = this.options;
    for (const call of toolCalls) {
      await session.append({
        type: 'tool/call',
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        args: call.args,
      });
      await session.append({
        type: 'tool/result',
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        content: 'Cancelled by user',
        isError: true,
      });
    }
  }

  private async executeToolCalls(
    turnId: string,
    stepId: string,
    toolCalls: LlmToolCall[],
    signal: AbortSignal,
    seenCalls: Set<string>,
  ): Promise<void> {
    const { session } = this.options;
    const tasks = toolCalls.map(async (call) => {
      await session.append({
        type: 'tool/call',
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        args: call.args,
      });
      this.emit({
        type: 'runtime/tool-progress',
        sessionId: session.id,
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        phase: 'start',
      });

      const started = Date.now();
      const result = await this.options.registry.execute(call.name, call.args, {
        session,
        env: this.options.env,
        fence: this.options.fence,
        guards: createToolGuards({
          fence: this.options.fence,
          approval: this.options.approval,
          permissionPreset: session.permissionPreset,
          mode: session.planMode ?? 'execute',
        }),
        approval: this.options.approval,
        questions: this.options.questions,
        sessionId: session.id,
        workspaceRoot: session.workspaceRoot,
        stateRoot: this.options.stateRoot,
        spillDir: `${this.options.stateRoot}/spill`,
        permissionPreset: session.permissionPreset,
        mode: session.planMode ?? 'execute',
        depth: this.options.depth ?? 0,
        signal,
        seatbeltAvailable: this.options.seatbeltAvailable,
        plan: this.options.plan,
        skills: this.options.skillLoader,
        subagents: this.options.subagents,
        goal: this.options.goal,
      });

      await session.append({
        type: 'tool/result',
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        content: result.content,
        isError: result.isError ?? false,
        durationMs: Date.now() - started,
        spillPath: result.spillPath,
      });
      this.emit({
        type: 'runtime/tool-progress',
        sessionId: session.id,
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        phase: 'end',
        durationMs: Date.now() - started,
        isError: result.isError ?? false,
      });
      return { call, result };
    });

    const settled = await Promise.all(tasks);

    // 重复调用检测：同一轮内完全相同的工具调用出现两次即提醒
    for (const { call } of settled) {
      const key = `${call.name}:${JSON.stringify(call.args)}`;
      if (seenCalls.has(key)) {
        await session.append({
          type: 'user/message',
          content: `【系统提醒】你重复调用了完全相同的工具 ${call.name}。请换一种方案，或使用 ask_user 向用户确认后再继续。`,
          source: 'plugin',
        });
        break;
      }
      seenCalls.add(key);
    }
  }

  private async buildSystemPrompt(): Promise<string> {
    const { session, assembler } = this.options;
    return assembler.build({
      workspaceRoot: session.workspaceRoot,
      mode: session.mode,
      permissionPreset: session.permissionPreset,
      planMode: session.planMode === 'plan',
      toolNames: this.options.registry.list(this.options.excludeTools ?? []).map((t) => t.name),
      skills: this.options.skills,
      projectInstructions: await readProjectInstructionsSafe(session.workspaceRoot),
      model: this.options.model,
    });
  }
}

async function readProjectInstructionsSafe(root: string): Promise<string[]> {
  try {
    return await readProjectInstructions(root);
  } catch {
    return [];
  }
}
