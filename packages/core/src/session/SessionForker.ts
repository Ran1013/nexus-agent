import { ValidationError } from '../errors.js';
import type { SessionEvent } from '@nexus/protocol';

/**
 * V7：会话分叉（Fork）内核。
 *
 * 铁律：
 * - **原会话零篡改**：分叉只读取源事件，绝不写回源会话；
 * - **工具调用闭合保护**：任何 `assistant.toolCalls[i].id` 都必须有对应的 `tool/result`，
 *   否则新会话下一轮请求会被模型 API 直接 400。截断点落在未闭合区间时，
 *   自动向后对齐到完整边界；实在补不齐的尾部一律**剥离**未完成的工具调用。
 */

export interface ForkOptions {
  /** 源会话 id（写进新会话的 session/created，供溯源）。 */
  sourceSessionId?: string;
  /** 按事件 seq 截断（更精准）。 */
  atEventSeq?: number;
  /** 按消息序号截断（0 起，指向该条消息）。 */
  atMessageIndex?: number;
  /** 分支会话标题（缺省为「原标题 (分支)」）。 */
  title?: string;
}

export interface ForkResult {
  /** 分叉后的新事件序列（seq 已重新连续编号）。 */
  events: SessionEvent[];
  /** 分叉截断点对应的源事件 seq。 */
  forkedFromEventSeq: number;
  /** 因未闭合而被剥离的工具调用数。 */
  strippedToolCalls: number;
}

type MessageEvent = Extract<SessionEvent, { type: 'user/message' | 'assistant/message' }>;

function isMessageEvent(event: SessionEvent): event is MessageEvent {
  return event.type === 'user/message' || event.type === 'assistant/message';
}

/**
 * 按分叉点截取并重建事件序列。
 *
 * @param sourceEvents 源会话的完整事件序列。
 * @param options 分叉点与标题。
 */
export function forkSessionEvents(
  sourceEvents: SessionEvent[],
  options: ForkOptions = {},
): ForkResult {
  if (sourceEvents.length === 0) {
    throw new ValidationError('源会话没有任何事件，无法分叉');
  }
  const created = sourceEvents.find((event) => event.type === 'session/created');
  if (!created || created.type !== 'session/created') {
    throw new ValidationError('源会话缺少 session/created 事件，无法分叉');
  }

  const messages = sourceEvents.filter(isMessageEvent);
  let cutIndex: number;
  if (options.atEventSeq !== undefined) {
    const index = sourceEvents.findIndex((event) => event.seq === options.atEventSeq);
    if (index === -1) {
      throw new ValidationError(`分叉点事件不存在：seq=${options.atEventSeq}`);
    }
    cutIndex = index;
  } else if (options.atMessageIndex !== undefined) {
    if (options.atMessageIndex >= messages.length) {
      throw new ValidationError(
        `分叉消息序号越界：最多 ${messages.length} 条消息（当前 ${options.atMessageIndex}）`,
      );
    }
    const target = messages[options.atMessageIndex] as MessageEvent;
    cutIndex = sourceEvents.indexOf(target);
  } else {
    const last = messages[messages.length - 1];
    if (!last) {
      // 还没有任何消息：退化为「分叉全部已落盘事件」
      cutIndex = sourceEvents.length - 1;
    } else {
      cutIndex = sourceEvents.indexOf(last);
    }
  }

  // ---- 工具调用闭合保护：向后对齐 ----
  let end = cutIndex;
  const resultIds = new Set<string>();
  for (const event of sourceEvents.slice(0, end + 1)) {
    if (event.type === 'tool/result') resultIds.add(event.callId);
  }
  const stripped = new Set<string>();
  for (let guard = 0; guard < 64; guard += 1) {
    const pending = findUnclosedAssistantCalls(sourceEvents.slice(0, end + 1), resultIds);
    if (pending.length === 0) break;
    let extended = false;
    for (const callId of pending) {
      const resultIndex = sourceEvents.findIndex(
        (event, index) =>
          index > end && event.type === 'tool/result' && event.callId === callId,
      );
      if (resultIndex !== -1) {
        end = resultIndex;
        const event = sourceEvents[resultIndex];
        if (event && event.type === 'tool/result') resultIds.add(event.callId);
        extended = true;
      } else {
        // 源会话里也没有结果：只能剥离该未完成的工具调用
        stripped.add(callId);
      }
    }
    if (!extended) break;
  }

  // ---- 重建事件序列 ----
  const prefix = sourceEvents.slice(0, end + 1);
  const kept: SessionEvent[] = [];
  for (const event of prefix) {
    if (event.type === 'tool/call' && !resultIds.has(event.callId)) {
      // 没有结果的 tool/call 一并剥离
      stripped.add(event.callId);
      continue;
    }
    if (event.type === 'assistant/message') {
      const calls = event.toolCalls.filter((call) => !stripped.has(call.id));
      kept.push(
        calls.length === event.toolCalls.length
          ? event
          : ({ ...event, toolCalls: calls } as SessionEvent),
      );
      continue;
    }
    kept.push(event);
  }

  // ---- 关闭未闭合的 step / turn ----
  const closed = closeOpenStepsAndTurns(kept);

  // ---- 重写 session/created ----
  const sourceTitle = created.title ?? '新会话';
  const title = options.title?.trim() || `${sourceTitle} (分支)`;
  const forkedFromEventSeq = sourceEvents[cutIndex]?.seq ?? created.seq;
  const rebuilt: SessionEvent[] = [];
  let seq = 0;
  for (const event of closed) {
    seq += 1;
    if (event.type === 'session/created') {
      rebuilt.push({
        ...event,
        seq,
        title,
        forkedFromSessionId: options.sourceSessionId,
        forkedFromEventSeq,
      } as SessionEvent);
      continue;
    }
    rebuilt.push({ ...event, seq } as SessionEvent);
  }

  // ---- 活跃 Goal 一律置为 disarmed（绝不自动偷跑） ----
  const lastGoal = [...rebuilt].reverse().find((event) => event.type === 'goal/change');
  if (lastGoal && lastGoal.type === 'goal/change' && lastGoal.phase === 'active') {
    seq += 1;
    rebuilt.push({
      type: 'goal/change',
      seq,
      timestamp: new Date().toISOString(),
      id: `fork-goal-${seq}`,
      phase: lastGoal.phase,
      goal: lastGoal.goal,
      summary: lastGoal.summary,
      roundsStarted: lastGoal.roundsStarted,
      maxRounds: lastGoal.maxRounds,
      activation: 'disarmed',
    } as SessionEvent);
  }

  return { events: rebuilt, forkedFromEventSeq, strippedToolCalls: stripped.size };
}

/** 找出前缀里「声明了工具调用但没有结果」的 callId。 */
function findUnclosedAssistantCalls(
  prefix: SessionEvent[],
  resultIds: Set<string>,
): string[] {
  const pending: string[] = [];
  for (const event of prefix) {
    if (event.type !== 'assistant/message') continue;
    for (const call of event.toolCalls) {
      if (!resultIds.has(call.id) && !pending.includes(call.id)) pending.push(call.id);
    }
  }
  return pending;
}

/** 补齐未闭合的 step/end 与 turn/end（避免重启自愈把分支标成错误）。 */
function closeOpenStepsAndTurns(events: SessionEvent[]): SessionEvent[] {
  const out = [...events];
  const endedSteps = new Set(
    events.filter((e) => e.type === 'step/end').map((e) => (e as { stepId: string }).stepId),
  );
  const endedTurns = new Set(
    events.filter((e) => e.type === 'turn/end').map((e) => (e as { turnId: string }).turnId),
  );
  let currentTurnId = '';
  let currentStepId = '';
  let stepIndex = 0;
  for (const event of events) {
    if (event.type === 'turn/start') currentTurnId = event.turnId;
    else if (event.type === 'step/start') {
      currentStepId = event.stepId;
      stepIndex = event.index;
    }
  }
  if (currentStepId && !endedSteps.has(currentStepId)) {
    out.push({
      type: 'step/end',
      seq: 0,
      timestamp: new Date().toISOString(),
      id: `fork-step-end-${currentStepId}`,
      turnId: currentTurnId,
      stepId: currentStepId,
      index: stepIndex,
      reason: 'completed',
    } as SessionEvent);
  }
  if (currentTurnId && !endedTurns.has(currentTurnId)) {
    out.push({
      type: 'turn/end',
      seq: 0,
      timestamp: new Date().toISOString(),
      id: `fork-turn-end-${currentTurnId}`,
      turnId: currentTurnId,
      reason: 'completed',
    } as SessionEvent);
  }
  return out;
}
