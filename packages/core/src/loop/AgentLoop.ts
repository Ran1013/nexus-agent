import { randomUUID } from 'node:crypto';
import {
  DOCUMENT_INLINE_CHAR_LIMIT,
  DOCUMENT_PREVIEW_CHARS,
  type RuntimeStreamEvent,
  type AttachmentRef,
  type MessageOrigin,
} from '@nexus/protocol';
import type { ExecutionEnvironment } from '../env/types.js';
import type { PathFence } from '../sandbox/PathFence.js';
import type { ApprovalService } from '../approval/ApprovalService.js';
import type { QuestionService } from '../approval/QuestionService.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import type { LlmProvider, LlmStreamChunk, LlmToolCall, LlmImagePart } from '../llm/types.js';
import { deriveModelMessages, type ModelMessage } from '../session/SessionProjector.js';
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
  /** V3：图片附件仓库（用于把历史附件水合为 Base64 视觉载荷）。 */
  attachmentStore?: import('../attachments/AttachmentStore.js').AttachmentStore;
  /** V7：离线知识库（供 kb_list / kb_search 工具检索）。 */
  knowledgeStore?: import('../knowledge/KnowledgeStore.js').KnowledgeStore;
  /** V8：飞书云文档服务（供 feishu_doc_* 工具使用）。 */
  feishuDocs?: import('../channels/feishu/FeishuDocService.js').FeishuDocService;
  /** V9：浏览器会话管理器（供 browser_* 工具使用）。 */
  browser?: import('../browser/BrowserSessionManager.js').BrowserSessionManager;
  /** V9：外部取消信号（用于单个子任务被取消时立刻中止当前 Turn）。 */
  signal?: AbortSignal;
  /** V3：当前会话模型是否支持视觉识图。 */
  supportsVision?: boolean;
  /** V3：当前会话模型 id（用于非视觉拦截提示）。 */
  providerId?: string;
  /** V4：零侵入快照管理器。 */
  checkpoints?: import('../checkpoints/CheckpointManager.js').CheckpointManager;
  /** V5：多模型角色路由器（提供角色解析与 429/5xx 故障自动回退）。 */
  modelRouter?: import('../llm/ModelRouter.js').ModelRouter;
  /** V5：本次轮次的角色槽位（默认 primary）。 */
  modelRole?: 'primary' | 'fast' | 'reasoning';
  /** V5：会话主模型（角色解析的 primary 兜底来源）。 */
  sessionPrimary?: { providerId: string | null; modelId: string | null };
  /** V5：每次 LLM 调用结束后的用量回调（用于写入用量账本）。 */
  onUsage?: (usage: import('../llm/types.js').LlmCallUsage) => void | Promise<void>;
  /**
   * V5：每次 LLM 调用**之前**的预算闸门。
   *
   * 返回 `allowed: false` 时立即优雅结束本轮（reason = 'budget_exhausted'），
   * 保留全部历史消息、工具结果与工作区现场，绝不抛未捕获异常。
   */
  beforeLlmCall?: () => Promise<import('../usage/BudgetGuard.js').BudgetCallGate>;
  /** V5：用量费用估算（命中用户自定义单价或内置价表）。 */
  estimateCost?: (usage: import('../llm/types.js').LlmCallUsage) => number | null;
}

export interface TurnOutcome {
  turnId: string;
  reason: 'completed' | 'cancelled' | 'error' | 'budget_exhausted';
  error?: string;
  steps: number;
  /** 本轮实际执行的工具调用总数（V2 复盘触发依据）。 */
  toolCallCount: number;
  /** 本轮触发来源：user / goal / cron / plugin。 */
  source: TurnSource;
  /** 子 Agent 嵌套深度，0 表示顶层会话。 */
  depth: number;
}

/** 单轮执行的可选开关。 */
export interface RunTurnOptions {
  /**
   * 是否把 prompt 作为 `user/message` 落盘。
   * `/plan` 等场景由宿主先落盘用户原始输入，这里传 false 避免出现两条连续用户气泡。
   */
  recordUserMessage?: boolean;
  /** V3：本轮消息携带的图片附件（已由宿主解析为元数据）。 */
  attachments?: AttachmentRef[];
  /** V3：消息来源通道。 */
  origin?: MessageOrigin;
  /** V8：输入方式（voice = 语音转写写入）。 */
  inputMode?: 'text' | 'voice';
}

/** 非视觉模型下的友好拦截提示。 */
export function nonVisionMessage(providerId: string, modelId: string): string {
  return (
    `当前模型（${providerId}/${modelId}）未开启或不支持视觉识图，无法查看你发送的图片。` +
    '请通过 /model 切换到支持视觉的模型（如 GPT-4o、Claude Sonnet 4、Gemini、Qwen-VL 等），' +
    '或在 Web「能力中心 → 模型」中开启该模型的「视觉识图」开关后重试。'
  );
}

/** 附件名转义（避免破坏 `<nexus_attachment ...>` 标签的属性解析）。 */
function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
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
  async runTurn(
    prompt: string,
    source: TurnSource = 'user',
    options: RunTurnOptions = {},
  ): Promise<TurnOutcome> {
    const { session } = this.options;
    const turnId = randomUUID();
    const controller = new AbortController();
    this.abortController = controller;
    // V9：外部取消信号与内部控制器联动（单任务取消）
    const externalSignal = this.options.signal;
    const onExternalAbort = (): void => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const stepBudget = this.options.stepBudget ?? 24;
    let steps = 0;
    let toolCallCount = 0;
    let reason: TurnOutcome['reason'] = 'completed';
    let error: string | undefined;
    const depth = this.options.depth ?? 0;

    try {
      await session.append({ type: 'turn/start', turnId, prompt, source });
      if ((prompt || (options.attachments?.length ?? 0) > 0) && options.recordUserMessage !== false) {
        await session.append({
          type: 'user/message',
          content: prompt,
          source,
          attachments: options.attachments ?? [],
          origin: options.origin,
          ...(options.inputMode === 'voice' ? { inputMode: 'voice' } : {}),
        });
      }

      // V3 场景 A：当前消息携带**图片**，但会话模型不支持视觉识图。
      // V6：纯文档消息（kind === 'document'）绝不触发本拦截，
      // 纯文本模型照样能读文档正文。
      const hasImages = (options.attachments ?? []).some(
        (attachment) => (attachment.kind ?? 'image') === 'image',
      );
      if (hasImages && !this.options.supportsVision) {
        await session.append({
          type: 'assistant/message',
          content: nonVisionMessage(
            this.options.providerId ?? 'unknown',
            this.options.model || 'unknown',
          ),
          toolCalls: [],
        });
        return { turnId, reason: 'completed', error: undefined, steps, toolCallCount, source, depth };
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
        // 只有确实存在图片附件时才走水合（纯文本会话不引入任何额外 await，保持热路径零开销）
        if (messages.some((m) => m.role === 'user' && (m.attachments?.length ?? 0) > 0)) {
          await this.hydrateAttachments(messages);
        }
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

        // V5：预算闸门 —— 每次 LLM 调用之前检查，超限立即优雅结束本轮。
        if (this.options.beforeLlmCall) {
          // 预算闸门自身出错时**放行**（记账故障绝不能阻断正常对话）
          let gate: import('../usage/BudgetGuard.js').BudgetCallGate = { allowed: true };
          try {
            gate = await this.options.beforeLlmCall();
          } catch {
            gate = { allowed: true };
          }
          if (!gate.allowed) {
            const exceeded = gate.exceeded;
            const dimension = exceeded?.dimension ?? 'session_cost';
            const currentValue = exceeded?.currentValue ?? 0;
            const limitValue = exceeded?.limitValue ?? 0;
            const ratio = exceeded?.ratio ?? 1;
            const message =
              exceeded?.message ?? '预算已用尽，本轮已暂停（历史消息与工作区现场全部保留）。';
            await session.append({
              type: 'budget/exceeded',
              turnId,
              dimension,
              currentValue,
              limitValue,
              message,
            });
            this.emit({
              type: 'runtime/budget-warning',
              sessionId: session.id,
              level: 'exceeded',
              dimension,
              ratio,
              currentValue,
              limitValue,
              message,
            });
            await session.append({
              type: 'assistant/message',
              content: message,
              toolCalls: [],
            });
            await session.append({
              type: 'step/end',
              turnId,
              stepId,
              index: stepIndex,
              reason: 'budget_exhausted',
            });
            reason = 'budget_exhausted';
            break;
          }
          if (gate.warning) {
            this.emit({
              type: 'runtime/budget-warning',
              sessionId: session.id,
              level: 'warning',
              dimension: gate.warning.dimension,
              ratio: gate.warning.ratio,
              currentValue: gate.warning.currentValue,
              limitValue: gate.warning.limitValue,
              message: gate.warning.message,
            });
          }
        }

        let text = '';
        let reasoning = '';
        const toolCalls: LlmToolCall[] = [];
        let usage: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        } | undefined;
        // V5：落盘用量时附带实际生效模型与估算费用
        let usagePayload: import('@nexus/protocol').Usage | undefined;
        let sawToolUse = false;
        // V5：本次调用最终生效的模型（发生故障回退时会带上 fallbackFrom）
        let effectiveModel: {
          providerId?: string;
          modelId?: string;
          role?: 'primary' | 'fast' | 'reasoning';
          fallbackFrom?: string;
        } = {};

        try {
          const request = {
            messages: messages.map((m) => ({
              role: m.role,
              content: m.content,
              toolCallId: m.toolCallId,
              toolCalls: m.toolCalls,
              images: m.images,
            })),
            tools: tools.length > 0 ? tools : undefined,
            apiKey: undefined,
          };

          // V5：走路由器时按角色解析模型，并在 429/5xx/网络故障时自动切换备用模型。
          const stream = this.options.modelRouter
            ? this.options.modelRouter.streamWithFallback({
                role: this.options.modelRole ?? 'primary',
                sessionPrimary: this.options.sessionPrimary ?? null,
                request,
                signal: controller.signal,
                onTarget: (info) => {
                  effectiveModel = {
                    providerId: info.providerId,
                    modelId: info.modelId,
                    role: info.role,
                    fallbackFrom: info.fallbackFrom,
                  };
                },
              })
            : this.options.provider.streamChat(
                { model: this.options.model, ...request },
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
              // V5：Anthropic 等协议一次响应会发多段 usage（message_start 带输入与缓存，
              // message_delta 只带输出），整对象覆盖会把输入 / 缓存 Token 冲成 undefined，
              // 这里按字段做非 undefined 增量合并。
              usage = {
                inputTokens: chunk.usage.inputTokens ?? usage?.inputTokens,
                outputTokens: chunk.usage.outputTokens ?? usage?.outputTokens,
                totalTokens: chunk.usage.totalTokens ?? usage?.totalTokens,
                cacheReadTokens: chunk.usage.cacheReadTokens ?? usage?.cacheReadTokens,
                cacheWriteTokens: chunk.usage.cacheWriteTokens ?? usage?.cacheWriteTokens,
              };
            }
          }
          if (usage) {
            const callUsage = {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              totalTokens: usage.totalTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              ...effectiveModel,
            };
            const estimatedCostUsd = this.options.estimateCost?.(callUsage) ?? null;
            const finalUsage = { ...callUsage, estimatedCostUsd };
            try {
              await this.options.onUsage?.(finalUsage);
            } catch {
              // 用量记账失败绝不能影响本轮对话（账本只是可观测性，不是一致性依赖）
            }
            usagePayload = { ...usage, ...effectiveModel, estimatedCostUsd };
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
          // V5：用量事件同时携带实际生效的模型与角色（发生回退时含 fallbackFrom）
          usage: usagePayload,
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
            toolCallCount += await this.executeToolCalls(turnId, stepId, toolCalls, controller.signal, seenCalls);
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
      externalSignal?.removeEventListener('abort', onExternalAbort);
      await session.append({ type: 'turn/end', turnId, reason, error });
      this.abortController = null;
      if (this.options.plugins) {
        await this.options.plugins.runAfterTurn({
          session,
          outcome: { turnId, reason, error, steps, toolCallCount, source, depth },
        });
      }
    }

    return { turnId, reason, error, steps, toolCallCount, source, depth };
  }

  /**
   * 把消息里的附件水合为模型可用的上下文。
   *
   * - 图片附件（V3）：
   *   - 支持视觉：读取二进制 → Base64 → 写入 `message.images`；
   *   - 不支持视觉：降级为文本占位说明（场景 B），保证中途切换到纯文本模型时历史会话仍可继续。
   * - 文档附件（V6）：
   *   - 文本长度 <= `DOCUMENT_INLINE_CHAR_LIMIT`：整段注入 `<nexus_attachment>` 包裹的正文；
   *   - 超长或存在提取告警：只注入元信息 + 前 `DOCUMENT_PREVIEW_CHARS` 字预览，
   *     并明确提示模型可用 `read_attachment` 分页 / 检索阅读完整内容。
   */
  private async hydrateAttachments(messages: ModelMessage[]): Promise<void> {
    const store = this.options.attachmentStore;
    if (!store) return;
    const vision = this.options.supportsVision === true;

    for (const message of messages) {
      if (message.role !== 'user') continue;
      const refs = message.attachments ?? [];
      if (refs.length === 0) continue;

      const imageRefs = refs.filter((ref) => (ref.kind ?? 'image') === 'image');
      const documentRefs = refs.filter((ref) => ref.kind === 'document');

      // V6：文档附件与视觉能力无关，任何模型（含纯文本模型）都要注入正文
      let injected = '';
      for (const ref of documentRefs) {
        injected += await this.hydrateDocument(store, ref);
      }

      if (imageRefs.length === 0) {
        if (injected) message.content = `${message.content}${injected}`;
        // 文档已水合进正文，不再携带冗余附件标记
        message.attachments = [];
        continue;
      }

      if (!vision) {
        // 场景 B：历史图片降级为文本占位
        const note = imageRefs
          .map((r) => `\n[历史图片附件: ${r.name} (${r.mime}), 当前纯文本模型已省略图像内容]`)
          .join('');
        message.content = `${message.content}${injected}${note}`;
        message.attachments = [];
        continue;
      }

      const images: LlmImagePart[] = [];
      for (const ref of imageRefs) {
        try {
          const payload = await store.readBase64(ref.id);
          images.push({ mime: payload.mime, base64: payload.base64, name: ref.name });
        } catch {
          // 附件已丢失时跳过该图，不阻塞整轮对话
        }
      }
      if (images.length > 0) message.images = images;
      if (injected) message.content = `${message.content}${injected}`;
      // 文档已水合进正文，不再携带冗余附件标记
      message.attachments = [];
    }
  }

  /**
   * V6：按长度分级水合单个文档附件，返回要拼进 user 消息正文的片段。
   */
  private async hydrateDocument(
    store: import('../attachments/AttachmentStore.js').AttachmentStore,
    ref: AttachmentRef,
  ): Promise<string> {
    const warning = ref.extractionWarning;
    try {
      const page = await store.readExtractedText(ref.id, {
        offset: 0,
        limit: DOCUMENT_INLINE_CHAR_LIMIT,
      });
      const total = page.totalChars;
      if (!warning && total <= DOCUMENT_INLINE_CHAR_LIMIT) {
        return (
          `\n<nexus_attachment id="${ref.id}" name="${escapeAttribute(ref.name)}" ` +
          `kind="document" mime="${ref.mime}" chars="${total}">\n${page.content}\n</nexus_attachment>`
        );
      }
      // 超长或带告警：只给预览 + 工具引导
      const preview = page.content.slice(0, DOCUMENT_PREVIEW_CHARS);
      const meta = [
        `文件: ${ref.name}`,
        `类型: ${ref.mime}`,
        `总字符数: ${total}`,
        ref.pageCount ? `页数: ${ref.pageCount}` : '',
        ref.sheetCount ? `工作表数: ${ref.sheetCount}` : '',
        warning ? `提取告警: ${warning}` : '',
      ]
        .filter((line) => line.length > 0)
        .join(' | ');
      return (
        `\n<nexus_attachment id="${ref.id}" name="${escapeAttribute(ref.name)}" ` +
        `kind="document" mime="${ref.mime}" chars="${total}" preview="true">\n` +
        `【文档信息】${meta}\n【前 ${preview.length} 字符预览】\n${preview}\n</nexus_attachment>\n` +
        `文档较长，请使用 read_attachment(attachmentId="${ref.id}") 分页或检索阅读完整内容。`
      );
    } catch {
      return (
        `\n<nexus_attachment id="${ref.id}" name="${escapeAttribute(ref.name)}" ` +
        `kind="document" mime="${ref.mime}" error="true">\n` +
        `（文档提取文本不可用，请改用其他方式获取内容。）\n</nexus_attachment>`
      );
    }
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
  ): Promise<number> {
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
        checkpoints: this.options.checkpoints,
        attachmentStore: this.options.attachmentStore,
        knowledgeStore: this.options.knowledgeStore,
        feishuDocs: this.options.feishuDocs,
        browser: this.options.browser,
        turnId,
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

    return settled.length;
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
      projectInstructions: await readProjectInstructionsSafe(session.workspaceRoot, this.options.env),
      model: this.options.model,
      environment: session.environment,
    });
  }
}

async function readProjectInstructionsSafe(
  root: string,
  env?: ExecutionEnvironment,
): Promise<string[]> {
  try {
    return await readProjectInstructions(root, env);
  } catch {
    return [];
  }
}
