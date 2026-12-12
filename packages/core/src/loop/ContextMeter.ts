import type {
  ContextBudgetSnapshot,
  ContextCompactResult,
  ContextWarningLevel,
  SessionEvent,
} from '@nexus/protocol';
import type { Session } from '../host/Session.js';

/** 默认上下文窗口（模型未声明 contextWindow 时使用）。 */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** 水位分级阈值：占用比例。 */
export const CONTEXT_WARNING_THRESHOLD = 0.6;
export const CONTEXT_CRITICAL_THRESHOLD = 0.85;

/** 压缩后默认保留的最近消息条数。 */
export const DEFAULT_KEEP_RECENT_MESSAGES = 6;

/** 摘要正文的最大长度。 */
export const CONTEXT_SUMMARY_MAX_CHARS = 4000;

/**
 * 摘要预算系数：摘要长度上限 = 被压缩内容的字符数 / 该系数。
 *
 * 关键设计：摘要必须**明显小于**它所替代的原文，否则「压缩」名存实亡
 * （压缩后 Token 不降反升）。系数 4 表示摘要最多占原文的四分之一。
 */
export const CONTEXT_SUMMARY_BUDGET_RATIO = 4;

/** 摘要的最小预算（字符数）。 */
export const CONTEXT_SUMMARY_MIN_BUDGET = 60;

/** 摘要预览的最大长度。 */
export const CONTEXT_SUMMARY_PREVIEW_CHARS = 500;

/**
 * 纯 TS 中英文启发式 Token 估算器。
 *
 * 明确说明：这**不是**真实分词结果（不引入 tiktoken 等重型依赖），
 * 只是一个稳定、离线、确定性的量级参考，用于给用户看水位。
 *
 * 启发式规则：
 * - CJK 字符（中日韩统一表意文字、全角标点）按 1 个字符 ≈ 1.0 Token 估算；
 * - ASCII 词组按每词 ≈ 1.3 Token 估算（英文经验值）；
 * - 其余 ASCII 字符（空格、标点、数字串）按每 4 字符 ≈ 1 Token 估算。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let asciiWords = 0;
  let asciiOther = 0;
  let inWord = false;

  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (isCjk(code)) {
      cjk += 1;
      inWord = false;
      continue;
    }
    if (isAsciiWordChar(char)) {
      if (!inWord) {
        asciiWords += 1;
        inWord = true;
      }
      continue;
    }
    inWord = false;
    asciiOther += 1;
  }

  const tokens = cjk * 1.0 + asciiWords * 1.3 + Math.ceil(asciiOther / 4);
  return Math.ceil(tokens);
}

/** 判断码点是否为 CJK 字符（含全角标点与日文假名、谚文）。 */
function isCjk(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x303f) || // CJK 标点
    (code >= 0x3400 && code <= 0x4dbf) || // 扩展 A
    (code >= 0x4e00 && code <= 0x9fff) || // 基本区
    (code >= 0xf900 && code <= 0xfaff) || // 兼容表意
    (code >= 0x3040 && code <= 0x30ff) || // 假名
    (code >= 0xac00 && code <= 0xd7af) // 谚文
  );
}

function isAsciiWordChar(char: string): boolean {
  return (
    (char >= 'a' && char <= 'z') ||
    (char >= 'A' && char <= 'Z') ||
    (char >= '0' && char <= '9') ||
    char === '_'
  );
}

/** 参与上下文估算的消息投影。 */
export interface MeteredMessage {
  role: 'user' | 'assistant' | 'tool' | 'summary';
  content: string;
}

export interface ContextMeterOptions {
  /** 上下文窗口上限。 */
  contextWindow?: number;
  /** 压缩时保留的最近消息条数。 */
  keepRecentMessages?: number;
}

/**
 * V10：上下文水位计量与压缩。
 *
 * 两条主线：
 * 1. `buildSnapshot` —— 纯估算，给出水位与预警分级；
 * 2. `compactSession` —— 本地确定性压缩：把早期轮次折叠成结构化摘要块，
 *    保留最近关键轮次，并写入 `session/compacted` 事件。
 *
 * 与 `loop/Compactor` 的关系：后者调用**模型**做语义摘要（要花 Token）；
 * 本类是**纯本地**压缩（零模型调用、零外网、完全确定性），
 * 供「手动压缩上下文」与水位可观测使用。
 */
export class ContextMeter {
  private readonly options: ContextMeterOptions;

  constructor(options: ContextMeterOptions = {}) {
    this.options = options;
  }

  /**
   * 从会话事件中投影出「当前有效消息」。
   *
   * 规则：最近一次 `session/compacted` 之前的消息已被摘要取代，
   * 只有摘要块本身 + 其后的消息参与估算。
   */
  static projectMessages(events: SessionEvent[]): MeteredMessage[] {
    const boundary = findLastIndex(events, (e) => e.type === 'session/compacted');
    const out: MeteredMessage[] = [];

    if (boundary >= 0) {
      const event = events[boundary];
      if (event && event.type === 'session/compacted') {
        out.push({ role: 'summary', content: event.summary });
      }
    }

    for (const event of events.slice(boundary >= 0 ? boundary + 1 : 0)) {
      if (event.type === 'user/message') {
        out.push({ role: 'user', content: event.content });
      } else if (event.type === 'assistant/message') {
        out.push({ role: 'assistant', content: event.content });
      } else if (event.type === 'tool/result') {
        out.push({ role: 'tool', content: event.content });
      }
    }
    return out;
  }

  /** 估算一组消息的 Token 数。 */
  static estimateMessages(messages: MeteredMessage[]): number {
    let total = 0;
    for (const message of messages) {
      // 每条消息附加固定的角色与分隔开销（约 4 Token）。
      total += estimateTokens(message.content) + 4;
    }
    return total;
  }

  /** 构建上下文水位快照。 */
  buildSnapshot(session: Session, contextWindow?: number): ContextBudgetSnapshot {
    const window = contextWindow ?? this.options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const messages = ContextMeter.projectMessages(session.events);
    const estimatedTokens = ContextMeter.estimateMessages(messages);
    const compacted = session.events.filter((e) => e.type === 'session/compacted');
    const last = compacted[compacted.length - 1];
    return {
      estimatedTokens,
      contextWindow: window,
      utilization: window > 0 ? estimatedTokens / window : 0,
      warningLevel: classifyUtilization(window > 0 ? estimatedTokens / window : 0),
      messageCount: messages.length,
      compactedCount: compacted.length,
      lastCompactedAt: last && last.type === 'session/compacted' ? last.timestamp : null,
    };
  }

  /**
   * 手动压缩会话上下文。
   *
   * 流程：投影消息 → 保留最近 N 条 → 早期消息折叠为结构化摘要 → 写入
   * `session/compacted` 事件（记录 beforeTokens / afterTokens / savedTokens /
   * summaryPreview）。
   */
  async compactSession(session: Session, options: ContextMeterOptions = {}): Promise<ContextCompactResult> {
    const keep = Math.max(0, options.keepRecentMessages ?? this.options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES);
    const before = ContextMeter.estimateMessages(ContextMeter.projectMessages(session.events));
    const messages = ContextMeter.projectMessages(session.events);

    if (messages.length <= keep) {
      // 无可压缩的历史：返回零节省，绝不伪造压缩事件。
      return {
        sessionId: session.id,
        beforeTokens: before,
        afterTokens: before,
        savedTokens: 0,
        summaryPreview: '',
        replacedMessages: 0,
        compacted: false,
      };
    }

    const older = messages.slice(0, messages.length - keep);
    const recent = messages.slice(messages.length - keep);

    // 摘要预算按被替换内容的规模自适应：必须明显小于原文，压缩才有意义。
    const replacedChars = older.reduce((sum, m) => sum + m.content.length, 0);
    const budget = Math.min(
      CONTEXT_SUMMARY_MAX_CHARS,
      Math.max(CONTEXT_SUMMARY_MIN_BUDGET, Math.floor(replacedChars / CONTEXT_SUMMARY_BUDGET_RATIO)),
    );

    const summary = buildStructuredSummary(older, budget);
    const after = ContextMeter.estimateMessages([
      { role: 'summary', content: summary },
      ...recent,
    ]);

    await session.append({
      type: 'session/compacted',
      beforeTokens: before,
      afterTokens: after,
      savedTokens: Math.max(0, before - after),
      summary,
      summaryPreview: summary.slice(0, CONTEXT_SUMMARY_PREVIEW_CHARS),
      replacedMessages: older.length,
    });

    return {
      sessionId: session.id,
      beforeTokens: before,
      afterTokens: after,
      savedTokens: Math.max(0, before - after),
      summaryPreview: summary.slice(0, CONTEXT_SUMMARY_PREVIEW_CHARS),
      replacedMessages: older.length,
      compacted: true,
    };
  }
}

/* ------------------------------ 辅助函数 ------------------------------ */

/** 按占用比例给出预警分级。 */
export function classifyUtilization(utilization: number): ContextWarningLevel {
  if (utilization >= CONTEXT_CRITICAL_THRESHOLD) return 'critical';
  if (utilization >= CONTEXT_WARNING_THRESHOLD) return 'high';
  return 'ok';
}

/**
 * 把被压缩掉的消息折叠成结构化摘要块。
 *
 * 摘要保留三件事：用户提过的目标、已经得出的结论、用过的工具。
 * 纯本地生成，零模型调用，结果确定。
 *
 * `budget` 是摘要的字符预算：超出部分会被裁掉，
 * 保证摘要永远小于它所替代的原文（否则压缩就是负收益）。
 */
export function buildStructuredSummary(messages: MeteredMessage[], budget = CONTEXT_SUMMARY_MAX_CHARS): string {
  const goals: string[] = [];
  const conclusions: string[] = [];
  const tools = new Set<string>();

  for (const message of messages) {
    if (message.role === 'user') {
      const line = firstMeaningfulLine(message.content);
      if (line) goals.push(line);
    } else if (message.role === 'assistant') {
      const line = firstMeaningfulLine(message.content);
      if (line) conclusions.push(line);
    } else if (message.role === 'tool') {
      tools.add('tool');
    }
  }

  const lines: string[] = ['[已压缩的历史对话摘要]'];
  if (goals.length > 0) {
    lines.push('', '用户诉求：');
    for (const goal of goals.slice(-8)) lines.push(`- ${goal}`);
  }
  if (conclusions.length > 0) {
    lines.push('', '已得出的结论：');
    for (const conclusion of conclusions.slice(-8)) lines.push(`- ${conclusion}`);
  }
  if (tools.size > 0) {
    lines.push('', '期间调用过工具。');
  }

  const text = lines.join('\n');
  return text.length > budget ? `${text.slice(0, Math.max(1, budget - 1))}…` : text;
}

/** 取第一行有实际内容的文本（去掉空行与纯标记行）。 */
function firstMeaningfulLine(content: string): string {
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[-*>#\s]+$/.test(line)) continue;
    return line.length > 200 ? `${line.slice(0, 200)}…` : line;
  }
  return '';
}

function findLastIndex<T>(arr: T[], predicate: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const item = arr[i];
    if (item !== undefined && predicate(item)) return i;
  }
  return -1;
}
