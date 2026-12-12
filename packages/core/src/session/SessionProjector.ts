import type {
  CheckpointSummary,
  GoalState,
  MessageView,
  PermissionPreset,
  PlanState,
  QuestionView,
  SessionEvent,
  SessionSummary,
  SessionView,
  ToolStepView,
} from '@nexus/protocol';
import type { AttachmentRef, SessionEnvironment } from '@nexus/protocol';
import type { LlmImagePart } from '../llm/types.js';

type Ev = SessionEvent;

function isType<T extends Ev['type']>(e: Ev, type: T): e is Extract<Ev, { type: T }> {
  return e.type === type;
}

/** 柯里化类型守卫，供 Array.find / filter 使用。 */
function hasType<T extends Ev['type']>(
  type: T,
): (e: Ev) => e is Extract<Ev, { type: T }> {
  return (e): e is Extract<Ev, { type: T }> => e.type === type;
}

/* ------------------------- 模型消息投影 ------------------------- */

export interface ModelToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolCalls?: ModelToolCall[];
  reasoning?: string;
  /** V3：user 消息携带的图片附件元数据（送模型前按需水合）。 */
  attachments?: AttachmentRef[];
  /** V3：水合后的图片载荷。 */
  images?: LlmImagePart[];
}

/**
 * 从追加式事件日志投影出符合 LLM 协议的消息序列。
 * 规则：从最新一次 `context/compacted` 起算（若无则从头），摘要作为首条上下文保留。
 */
export function deriveModelMessages(events: Ev[]): ModelMessage[] {
  const lastCompactedIdx = findLastIndex(events, (e) => e.type === 'context/compacted');
  const start = lastCompactedIdx >= 0 ? lastCompactedIdx : 0;
  const slice = events.slice(start);

  const messages: ModelMessage[] = [];

  let systemSnapshot: string | null = null;
  for (const e of events) {
    if (isType(e, 'system/snapshot')) systemSnapshot = e.content;
  }
  if (systemSnapshot) messages.push({ role: 'system', content: systemSnapshot });

  if (lastCompactedIdx >= 0) {
    const compacted = events[lastCompactedIdx];
    if (compacted && isType(compacted, 'context/compacted')) {
      messages.push({
        role: 'user',
        content: `[对话历史摘要]\n${compacted.summary}`,
      });
    }
  }

  for (const e of slice) {
    if (isType(e, 'user/message')) {
      messages.push({
        role: 'user',
        content: e.content,
        attachments: e.attachments ?? [],
      });
    } else if (isType(e, 'assistant/message')) {
      const msg: ModelMessage = { role: 'assistant', content: e.content };
      if (e.reasoning) msg.reasoning = e.reasoning;
      if (e.toolCalls.length > 0) {
        msg.toolCalls = e.toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args }));
      }
      messages.push(msg);
    } else if (isType(e, 'tool/result')) {
      messages.push({
        role: 'tool',
        toolCallId: e.callId,
        content: e.isError ? `[tool error] ${e.content}` : e.content,
      });
    } else if (isType(e, 'checkpoint/restored')) {
      // 回滚不删除历史对话，但必须让模型知道「此前的修改已被撤销」。
      messages.push({
        role: 'user',
        content: `[系统通知] 用户已将工作区文件回滚至检查点 ${e.checkpointId}（还原文件：${e.restoredPaths.join('、') || '无'}，移除新建文件：${e.deletedPaths.join('、') || '无'}）。此前对话中对这些文件的旧修改已被撤销，后续操作请重新 read_file 以当前最新文件为准。`,
      });
    }
  }

  return messages;
}

function findLastIndex<T>(arr: T[], predicate: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const item = arr[i];
    if (item !== undefined && predicate(item)) return i;
  }
  return -1;
}

/* -------------------------- 会话视图投影 -------------------------- */

export function projectSessionView(
  sessionId: string,
  events: Ev[],
  options?: { status?: SessionView['status']; usageSummary?: SessionView['usageSummary'] },
): SessionView {
  const created = events.find(hasType('session/created'));
  const mode = created?.mode ?? 'chat';
  const workspacePath = created?.workspacePath ?? '';

  let permissionPreset: PermissionPreset = 'workspace-write';
  let providerId: string | null = null;
  let modelId: string | null = null;
  let plan: PlanState = { phase: 'off' };
  let goal: GoalState = {
    phase: 'complete',
    goal: '',
    roundsStarted: 0,
    maxRounds: 50,
    activation: 'disarmed',
    revision: 0,
  };

  const environment: SessionEnvironment = created?.environment ?? { kind: 'local' };
  const checkpoints: CheckpointSummary[] = [];
  const checkpointByTurnId = new Map<string, string>();

  const messages: MessageView[] = [];
  const toolStepByCallId = new Map<string, ToolStepView>();
  const subagentByCallId = new Map<string, NonNullable<ToolStepView['subagent']>>();
  const assistantByCallId = new Map<string, MessageView>();
  let pendingApproval: SessionView['pendingApproval'] = null;
  let pendingQuestion: QuestionView | null = null;
  let running = false;
  let lastError: string | null = null;

  for (const e of events) {
    if (isType(e, 'permission/change')) {
      permissionPreset = e.preset;
    } else if (isType(e, 'model/change')) {
      providerId = e.providerId;
      modelId = e.modelId;
    } else if (isType(e, 'plan/change')) {
      plan = {
        phase: e.phase,
        title: e.title ?? plan.title,
        markdownPlan: e.markdownPlan ?? plan.markdownPlan,
        feedback: e.feedback ?? plan.feedback,
        updatedAt: e.timestamp,
      };
    } else if (isType(e, 'goal/change')) {
      goal = {
        phase: e.phase,
        goal: e.goal,
        summary: e.summary ?? goal.summary,
        roundsStarted: e.roundsStarted,
        maxRounds: e.maxRounds,
        activation: e.activation,
        revision: goal.revision + 1,
      };
    } else if (isType(e, 'user/message')) {
      messages.push({
        id: e.id,
        role: 'user',
        content: e.content,
        toolSteps: [],
        source: e.source,
        attachments: e.attachments ?? [],
        origin: e.origin,
        ...(e.inputMode ? { inputMode: e.inputMode } : {}),
        eventSeq: e.seq,
        timestamp: e.timestamp,
      });
    } else if (isType(e, 'assistant/message')) {
      const view: MessageView = {
        id: e.id,
        role: 'assistant',
        content: e.content,
        reasoning: e.reasoning,
        toolSteps: [],
        source: 'user',
        attachments: [],
        eventSeq: e.seq,
        timestamp: e.timestamp,
      };
      messages.push(view);
      for (const call of e.toolCalls) assistantByCallId.set(call.id, view);
    } else if (isType(e, 'tool/call')) {
      const step: ToolStepView = {
        callId: e.callId,
        name: e.name,
        args: e.args,
        status: 'running',
        content: '',
        isError: false,
      };
      toolStepByCallId.set(e.callId, step);
      const owner = assistantByCallId.get(e.callId);
      if (owner) owner.toolSteps.push(step);
      else {
        // 工具调用先于 assistant 落盘（异常顺序）时，单独挂一条消息
        const holder: MessageView = {
          id: `holder-${e.callId}`,
          role: 'assistant',
          content: '',
          toolSteps: [step],
          attachments: [],
          eventSeq: e.seq,
          timestamp: e.timestamp,
        };
        messages.push(holder);
        assistantByCallId.set(e.callId, holder);
      }
      if (e.name === 'ask_user' && !pendingQuestion) {
        pendingQuestion = buildQuestion(e.callId, e.args);
      }
    } else if (isType(e, 'tool/result')) {
      const step = toolStepByCallId.get(e.callId);
      if (step) {
        step.status = e.isError ? 'error' : 'done';
        step.content = e.content;
        step.isError = e.isError;
        step.durationMs = e.durationMs;
        step.spillPath = e.spillPath;
      }
      if (e.name === 'ask_user') pendingQuestion = null;
    } else if (isType(e, 'approval/asked')) {
      pendingApproval = {
        approvalId: e.approvalId,
        toolName: e.toolName,
        title: e.title,
        detail: e.detail,
        reason: e.reason,
        target: e.target,
        params: e.params,
        createdAt: e.timestamp,
      };
    } else if (isType(e, 'approval/decided')) {
      if (pendingApproval?.approvalId === e.approvalId) pendingApproval = null;
    } else if (isType(e, 'turn/start')) {
      running = true;
    } else if (isType(e, 'turn/end')) {
      running = false;
      if (e.reason === 'error' && e.error) lastError = e.error;
    } else if (isType(e, 'checkpoint/created')) {
      checkpointByTurnId.set(e.turnId, e.checkpointId);
      checkpoints.push({
        id: e.checkpointId,
        sessionId,
        turnId: e.turnId,
        createdAt: e.timestamp,
        triggerTool: e.triggerTool,
        reason: e.reason,
        environmentKind: environment.kind === 'ssh' ? 'ssh' : 'local',
        scope: e.scope,
        fileCount: e.fileCount,
        workspacePath,
      });
    } else if (isType(e, 'checkpoint/restored')) {
      // 回滚事件不删除任何历史消息，只在模型上下文中注入系统通知。
    } else if (isType(e, 'subagent/spawned')) {
      subagentByCallId.set(e.subSessionId, {
        subSessionId: e.subSessionId,
        role: e.role,
        status: 'running',
        summary: '',
      });
    } else if (isType(e, 'subagent/completed')) {
      const sub = subagentByCallId.get(e.subSessionId);
      if (sub) {
        sub.status = e.status;
        sub.summary = e.summary;
        sub.worktreePath = e.worktreePath;
        sub.diffStat = e.diffStat;
      }
    }
  }

  // 把「触发了检查点的轮次」关联到该轮的消息气泡上（前端显示「回滚到此轮前」入口）
  if (checkpointByTurnId.size > 0) {
    const turnOfMessage = new Map<string, string>();
    let currentTurnId: string | undefined;
    for (const e of events) {
      if (isType(e, 'turn/start')) currentTurnId = e.turnId;
      else if (isType(e, 'turn/end')) currentTurnId = undefined;
      else if ((isType(e, 'user/message') || isType(e, 'assistant/message')) && currentTurnId) {
        turnOfMessage.set(e.id, currentTurnId);
      }
    }
    for (const message of messages) {
      const turnId = turnOfMessage.get(message.id);
      if (!turnId) continue;
      const checkpointId = checkpointByTurnId.get(turnId);
      if (checkpointId) message.checkpointId = checkpointId;
    }
  }

  // 把子 Agent 信息挂到对应工具步骤上
  for (const step of toolStepByCallId.values()) {
    if (step.name === 'spawn_subagent') {
      const sub = [...subagentByCallId.values()].find((s) => s.role && step.content.includes(s.role));
      if (sub) step.subagent = sub;
    }
  }

  const status: SessionView['status'] =
    options?.status ??
    (pendingApproval
      ? 'waiting-approval'
      : pendingQuestion
        ? 'waiting-question'
        : plan.phase === 'reviewing'
          ? 'waiting-plan'
          : running
            ? 'running'
            : lastError
              ? 'error'
              : 'idle');

  const createdAt = created?.timestamp ?? new Date().toISOString();
  const updatedAt = events.length > 0 ? (events[events.length - 1]?.timestamp ?? createdAt) : createdAt;

  return {
    sessionId,
    mode,
    workspacePath,
    title: created?.title ?? deriveTitle(messages),
    createdAt,
    updatedAt,
    status,
    permissionPreset,
    providerId,
    modelId,
    plan,
    goal,
    messages,
    pendingApproval,
    pendingQuestion,
    parentSessionId: created?.parentSessionId ?? null,
    forkedFromSessionId: created?.forkedFromSessionId ?? null,
    forkedFromEventSeq: created?.forkedFromEventSeq ?? null,
    environment,
    checkpoints: checkpoints.reverse(),
    ...(options?.usageSummary ? { usageSummary: options.usageSummary } : {}),
  };
}

function deriveTitle(messages: MessageView[]): string {
  const firstUser = messages.find((m) => m.role === 'user');
  if (!firstUser) return '新会话';
  const line = firstUser.content.split('\n')[0] ?? '';
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

function buildQuestion(callId: string, args: Record<string, unknown>): QuestionView {
  const rawOptions = Array.isArray(args['options']) ? (args['options'] as unknown[]) : [];
  const options = rawOptions
    .map((o) => {
      if (typeof o === 'string') return { label: o, value: o };
      if (o && typeof o === 'object') {
        const rec = o as Record<string, unknown>;
        const label = String(rec['label'] ?? rec['value'] ?? '');
        return { label, value: String(rec['value'] ?? label) };
      }
      return { label: String(o), value: String(o) };
    })
    .filter((o) => o.label.length > 0);
  return {
    questionId: `q-${callId}`,
    toolCallId: callId,
    prompt: String(args['prompt'] ?? args['question'] ?? '需要你的确认'),
    options,
    multiple: Boolean(args['multiple']),
  };
}

export function projectSessionSummary(sessionId: string, events: Ev[]): SessionSummary {
  const view = projectSessionView(sessionId, events);
  return {
    sessionId,
    mode: view.mode,
    workspacePath: view.workspacePath,
    title: view.title,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    status: view.status,
    messageCount: view.messages.length,
    hasPendingApproval: view.pendingApproval !== null,
    parentSessionId: view.parentSessionId,
    forkedFromSessionId: view.forkedFromSessionId,
    forkedFromEventSeq: view.forkedFromEventSeq,
    environment: view.environment,
  };
}
