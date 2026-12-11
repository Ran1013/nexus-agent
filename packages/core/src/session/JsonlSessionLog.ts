import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionEventSchema, type SessionEvent } from '@nexus/protocol';
import type { z } from 'zod';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * 事件的**输入**类型（Schema 的 input 侧，带 default 的字段可省略）。
 * 自动补齐 seq / timestamp / id（按事件类型精确分发）。
 */
export type NewEventInput = {
  [K in SessionEvent['type']]: DistributiveOmit<
    Extract<z.input<typeof SessionEventSchema>, { type: K }>,
    'seq' | 'timestamp' | 'id'
  >;
}[SessionEvent['type']];

export interface OpenLogResult {
  log: JsonlSessionLog;
  events: SessionEvent[];
  repaired: boolean;
}

/**
 * 追加式 JSON Lines 会话日志：会话的唯一权威事实源。
 *
 * - 原子追加写 + 串行写队列（避免并发写交错）
 * - 打开时自愈：截断半截行、补齐未闭合的 approval/asked、tool/call、turn/start
 */
export class JsonlSessionLog {
  readonly filePath: string;
  private events: SessionEvent[];
  private seq = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private repaired = false;

  private constructor(filePath: string, events: SessionEvent[]) {
    this.filePath = filePath;
    this.events = events;
    this.seq = events.length > 0 ? (events[events.length - 1]?.seq ?? 0) : 0;
  }

  /** 打开或创建日志文件，并执行崩溃自愈。 */
  static async open(filePath: string): Promise<OpenLogResult> {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const raw = await fsp.readFile(filePath, 'utf8').catch(() => '');
    const lines = raw.length > 0 ? raw.split('\n') : [];

    const events: SessionEvent[] = [];
    const validLines: string[] = [];
    let truncated = false;

    for (const line of lines) {
      if (line.trim() === '') {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // 半截 JSON：截断到此处，重新写入完整内容
        truncated = true;
        break;
      }
      const result = SessionEventSchema.safeParse(parsed);
      if (!result.success) {
        truncated = true;
        break;
      }
      events.push(result.data);
      validLines.push(line);
    }

    const log = new JsonlSessionLog(filePath, events);
    if (truncated) {
      // 直接用校验通过的原始行重建文件内容。
      // 不能用「字节数」去切 JS 字符串（含中文时字节数远大于字符数，切片会越过截断点，
      // 把末尾损坏的半截 JSON 一起保留下来）。
      const keep = validLines.join('\n');
      await fsp.writeFile(filePath, keep ? `${keep}\n` : '', { mode: 0o600 });
      log.repaired = true;
    }

    const healed = await log.healUnclosed();
    return { log, events: [...log.events], repaired: log.repaired || healed };
  }

  /** 补齐未闭合的审批 / 工具调用 / 轮次。 */
  private async healUnclosed(): Promise<boolean> {
    let healed = false;

    const decided = new Set(
      this.events
        .filter((e) => e.type === 'approval/decided')
        .map((e) => (e as Extract<SessionEvent, { type: 'approval/decided' }>).approvalId),
    );
    for (const event of this.events) {
      if (event.type !== 'approval/asked') continue;
      if (decided.has(event.approvalId)) continue;
      await this.append({
        type: 'approval/decided',
        approvalId: event.approvalId,
        decision: 'unavailable',
        note: 'Process restarted before the approval was answered',
      });
      healed = true;
    }

    const results = new Set(
      this.events
        .filter((e) => e.type === 'tool/result')
        .map((e) => (e as Extract<SessionEvent, { type: 'tool/result' }>).callId),
    );
    const callIndex = new Map<
      string,
      { turnId: string; stepId: string; name: string }
    >();
    for (const event of this.events) {
      if (event.type !== 'tool/call') continue;
      const c = event as Extract<SessionEvent, { type: 'tool/call' }>;
      callIndex.set(c.callId, { turnId: c.turnId, stepId: c.stepId, name: c.name });
    }

    const openCalls = this.events.filter(
      (e) => e.type === 'tool/call' && !results.has((e as Extract<SessionEvent, { type: 'tool/call' }>).callId),
    );
    for (const call of openCalls) {
      const c = call as Extract<SessionEvent, { type: 'tool/call' }>;
      await this.append({
        type: 'tool/result',
        turnId: c.turnId,
        stepId: c.stepId,
        callId: c.callId,
        name: c.name,
        content: 'Interrupted by process restart',
        isError: true,
      });
      results.add(c.callId);
      healed = true;
    }

    // assistant/message 里声明了 toolCalls 但没有对应 tool/result 的，同样补齐。
    // 否则下一轮请求会因为缺少匹配的 tool_result 被模型 API 直接拒绝（400）。
    let fallbackTurnId = '';
    let fallbackStepId = '';
    for (const event of this.events) {
      if (event.type === 'turn/start') fallbackTurnId = event.turnId;
      if (event.type === 'step/start') fallbackStepId = event.stepId;
      if (event.type !== 'assistant/message') continue;
      for (const call of event.toolCalls) {
        if (results.has(call.id)) continue;
        const known = callIndex.get(call.id);
        await this.append({
          type: 'tool/result',
          turnId: known?.turnId ?? fallbackTurnId,
          stepId: known?.stepId ?? fallbackStepId,
          callId: call.id,
          name: known?.name ?? call.name,
          content: 'Interrupted by process restart',
          isError: true,
        });
        results.add(call.id);
        healed = true;
      }
    }

    // 未闭合的 step / turn
    const endedSteps = new Set(
      this.events
        .filter((e) => e.type === 'step/end')
        .map((e) => (e as Extract<SessionEvent, { type: 'step/end' }>).stepId),
    );
    const startedSteps = this.events.filter(
      (e) => e.type === 'step/start' && !endedSteps.has((e as Extract<SessionEvent, { type: 'step/start' }>).stepId),
    );
    for (const step of startedSteps) {
      const s = step as Extract<SessionEvent, { type: 'step/start' }>;
      await this.append({
        type: 'step/end',
        turnId: s.turnId,
        stepId: s.stepId,
        index: s.index,
        reason: 'error',
      });
      healed = true;
    }

    const endedTurns = new Set(
      this.events
        .filter((e) => e.type === 'turn/end')
        .map((e) => (e as Extract<SessionEvent, { type: 'turn/end' }>).turnId),
    );
    const startedTurns = this.events.filter(
      (e) => e.type === 'turn/start' && !endedTurns.has((e as Extract<SessionEvent, { type: 'turn/start' }>).turnId),
    );
    for (const turn of startedTurns) {
      const t = turn as Extract<SessionEvent, { type: 'turn/start' }>;
      await this.append({
        type: 'turn/end',
        turnId: t.turnId,
        reason: 'error',
        error: 'Interrupted by process restart',
      });
      healed = true;
    }

    return healed;
  }

  /** 追加一条事件（自动补 seq / timestamp / id）。 */
  async append(input: NewEventInput): Promise<SessionEvent> {
    const run = async (): Promise<SessionEvent> => {
      this.seq += 1;
      const event = {
        ...(input as Record<string, unknown>),
        seq: this.seq,
        timestamp: new Date().toISOString(),
        id: randomUUID(),
      } as SessionEvent;
      const parsed = SessionEventSchema.parse(event);
      await fsp.appendFile(this.filePath, `${JSON.stringify(parsed)}\n`, { mode: 0o600 });
      this.events.push(parsed);
      return parsed;
    };
    const task = this.writeChain.then(run, run);
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** 批量追加，保持顺序。 */
  async appendMany(inputs: NewEventInput[]): Promise<SessionEvent[]> {
    const out: SessionEvent[] = [];
    for (const input of inputs) out.push(await this.append(input));
    return out;
  }

  getEvents(): SessionEvent[] {
    return [...this.events];
  }

  get wasRepaired(): boolean {
    return this.repaired;
  }

  /** 等待所有挂起的写入落盘。 */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  static exists(filePath: string): boolean {
    return fs.existsSync(filePath);
  }
}
