import type { SessionEvent } from '@nexus/protocol';
import type { Session } from '../host/Session.js';

/**
 * V7：会话复盘 Markdown 导出。
 *
 * 安全红线（导出文件会被用户到处分享）：
 * - **必须脱敏**：API Key（`sk-...`）、Bearer 令牌、`nx1:` 密文、PEM 私钥块
 *   一律替换成 `[REDACTED]`，绝不落到导出文件里；
 * - 工具调用结果折叠在 `<details>` 里，正文只保留结构化摘要。
 */

/** 命中即脱敏的敏感模式。 */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bnx1:[A-Za-z0-9+/=_-]+/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/gi,
];

/** 脱敏占位符。 */
export const REDACTED = '[REDACTED]';

/**
 * 脱敏文本中的密钥 / 令牌 / 密文 / 私钥块。
 *
 * 顺序有意义：先处理 PEM 私钥块（跨行），再处理单行令牌。
 */
export function sanitizeExportText(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/**
 * 导出会话为结构化 Markdown 复盘报告。
 */
export function exportSessionMarkdown(session: Session): string {
  const events = session.events;
  const created = events.find((event) => event.type === 'session/created');
  const title = created && created.type === 'session/created' ? (created.title ?? '新会话') : '新会话';
  const lines: string[] = [];

  lines.push(`# 会话复盘：${sanitizeExportText(title)}`);
  lines.push('');
  lines.push(`- 会话 ID：\`${session.id}\``);
  if (created && created.type === 'session/created' && created.forkedFromSessionId) {
    lines.push(`- 分支来源：\`${created.forkedFromSessionId}\`（截断点 seq=${created.forkedFromEventSeq ?? '未知'}）`);
  }
  lines.push(`- 工作区：\`${sanitizeExportText(session.workspaceRoot)}\``);
  lines.push(
    `- 模型：\`${session.providerId ?? '未设置'}/${session.modelId ?? '未设置'}\``,
  );
  lines.push(`- 执行环境：${session.environment.kind}`);
  lines.push(`- 导出时间：${new Date().toISOString()}`);
  lines.push('');

  // 附件清单
  const attachments = collectAttachments(events);
  if (attachments.length > 0) {
    lines.push('## 附件清单');
    lines.push('');
    for (const item of attachments) {
      lines.push(`- \`${item.name || item.id}\`（${item.kind} / ${item.mime} / ${item.size} 字节）`);
    }
    lines.push('');
  }

  lines.push('## 对话正文');
  lines.push('');

  const toolCalls = new Map<
    string,
    { name: string; args: Record<string, unknown>; turnId: string; stepId: string }
  >();
  const toolResults = new Map<
    string,
    { content: string; isError: boolean; durationMs?: number; name: string }
  >();

  for (const event of events) {
    if (event.type === 'tool/call') {
      toolCalls.set(event.callId, {
        name: event.name,
        args: event.args,
        turnId: event.turnId,
        stepId: event.stepId,
      });
      continue;
    }
    if (event.type === 'tool/result') {
      toolResults.set(event.callId, {
        content: event.content,
        isError: event.isError,
        durationMs: event.durationMs,
        name: event.name,
      });
    }
  }

  for (const event of events) {
    if (event.type === 'user/message') {
      lines.push(`### 👤 用户 · ${event.timestamp}`);
      lines.push('');
      lines.push(sanitizeExportText(event.content) || '（空消息）');
      lines.push('');
      for (const attachment of event.attachments ?? []) {
        lines.push(`- 附件：\`${sanitizeExportText(attachment.name || attachment.id)}\`（${attachment.kind ?? 'image'} / ${attachment.mime}）`);
      }
      if ((event.attachments ?? []).length > 0) lines.push('');
      continue;
    }
    if (event.type === 'assistant/message') {
      lines.push(`### 🤖 助手 · ${event.timestamp}`);
      lines.push('');
      if (event.reasoning) {
        lines.push('> 思考过程（摘要）：');
        lines.push('>');
        for (const line of event.reasoning.split('\n').slice(0, 5)) {
          lines.push(`> ${sanitizeExportText(line)}`);
        }
        lines.push('');
      }
      lines.push(sanitizeExportText(event.content) || '（无正文）');
      lines.push('');
      for (const call of event.toolCalls ?? []) {
        const result = toolResults.get(call.id);
        const duration = result?.durationMs !== undefined ? `（耗时 ${result.durationMs}ms）` : '';
        lines.push(
          `<details><summary>🔧 工具调用：${sanitizeExportText(call.name)}${duration}</summary>`,
        );
        lines.push('');
        lines.push('参数：');
        lines.push('');
        lines.push('```json');
        lines.push(sanitizeExportText(safeJson(call.args)));
        lines.push('```');
        lines.push('');
        if (result) {
          lines.push(`结果${result.isError ? '（失败）' : ''}：`);
          lines.push('');
          lines.push('```text');
          lines.push(truncate(sanitizeExportText(result.content), 2000));
          lines.push('```');
        }
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
      continue;
    }
    if (event.type === 'turn/end' && event.reason !== 'completed') {
      lines.push(`> ⚠️ 轮次结束：${event.reason}${event.error ? ` — ${sanitizeExportText(event.error)}` : ''}`);
      lines.push('');
    }
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

/** 汇总会话里的全部附件。 */
function collectAttachments(events: SessionEvent[]): {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: string;
}[] {
  const out: { id: string; name: string; mime: string; size: number; kind: string }[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.type !== 'user/message') continue;
    for (const attachment of event.attachments ?? []) {
      if (seen.has(attachment.id)) continue;
      seen.add(attachment.id);
      out.push({
        id: attachment.id,
        name: attachment.name,
        mime: attachment.mime,
        size: attachment.size,
        kind: attachment.kind ?? 'image',
      });
    }
  }
  return out;
}

/** 安全序列化工具参数（循环引用时退化为字符串）。 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

/** 截断长文本。 */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`;
}
