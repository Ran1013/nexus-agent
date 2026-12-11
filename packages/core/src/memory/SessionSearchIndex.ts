import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SessionSearchHit } from '@nexus/protocol';
import { nexusPaths } from '../paths.js';

interface CachedMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

interface CachedSession {
  mtimeMs: number;
  title: string;
  workspacePath: string;
  messages: CachedMessage[];
}

export interface SessionSearchOptions {
  /** 返回条数上限（默认 10，硬上限 30）。 */
  limit?: number;
  /** 只搜索该工作目录下的会话。 */
  workspaceOnly?: boolean;
  /** 限定工作目录。 */
  workspacePath?: string;
  /** 是否包含当前会话自身。 */
  includeCurrentSession?: boolean;
  /** 显式排除的会话 ID。 */
  excludeSessionId?: string;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const SNIPPET_RADIUS = 80;

/**
 * 跨会话关键词检索：零外部依赖，直接扫描 <stateRoot>/sessions 下的 log.jsonl。
 *
 * - 只扫描顶层主会话目录，跳过 subagents 子目录
 * - 以 `mtimeMs` 做增量缓存：文件未变化就不重新解析
 * - 只索引 user/message 与 assistant/message，跳过高噪的 tool/result
 */
export class SessionSearchIndex {
  readonly stateRoot: string;
  private readonly cache = new Map<string, CachedSession>();

  constructor(options: { stateRoot: string }) {
    this.stateRoot = path.resolve(options.stateRoot);
  }

  /** 清空缓存（会话日志被外部改写时使用）。 */
  invalidate(): void {
    this.cache.clear();
  }

  async search(query: string, options: SessionSearchOptions = {}): Promise<SessionSearchHit[]> {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (terms.length === 0) return [];

    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const sessionsDir = nexusPaths(this.stateRoot).sessionsDir;

    let entries: fs.Dirent[] = [];
    try {
      entries = await fsp.readdir(sessionsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const hits: (SessionSearchHit & { distinct: number; total: number })[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'subagents') continue;
      const sessionId = entry.name;
      if (!options.includeCurrentSession && sessionId === options.excludeSessionId) continue;

      const logPath = path.join(sessionsDir, sessionId, 'log.jsonl');
      const stat = await fsp.stat(logPath).catch(() => null);
      if (!stat) continue;

      const cached = this.cache.get(sessionId);
      let doc: CachedSession;
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        doc = cached;
      } else {
        doc = await parseSessionLog(logPath, stat.mtimeMs);
        this.cache.set(sessionId, doc);
      }

      if (options.workspaceOnly || options.workspacePath) {
        const want = options.workspacePath;
        if (want && path.resolve(doc.workspacePath) !== path.resolve(want)) continue;
        if (options.workspaceOnly && !want) continue;
      }

      for (const message of doc.messages) {
        const lower = message.content.toLowerCase();
        const matched: string[] = [];
        let total = 0;
        for (const term of terms) {
          const count = countOccurrences(lower, term);
          if (count > 0) {
            matched.push(term);
            total += count;
          }
        }
        if (matched.length === 0) continue;
        hits.push({
          sessionId,
          title: doc.title,
          workspacePath: doc.workspacePath,
          role: message.role,
          snippet: buildSnippet(message.content, terms),
          timestamp: message.timestamp,
          matchedTerms: matched,
          distinct: matched.length,
          total,
        });
      }
    }

    hits.sort((a, b) => {
      if (b.distinct !== a.distinct) return b.distinct - a.distinct;
      if (b.total !== a.total) return b.total - a.total;
      return b.timestamp.localeCompare(a.timestamp);
    });

    return hits.slice(0, limit).map(({ distinct, total, ...hit }) => {
      void distinct;
      void total;
      return hit;
    });
  }
}

/** 解析单个会话日志，抽取标题、工作目录与对话正文。 */
async function parseSessionLog(logPath: string, mtimeMs: number): Promise<CachedSession> {
  const raw = await fsp.readFile(logPath, 'utf8').catch(() => '');
  const doc: CachedSession = { mtimeMs, title: '', workspacePath: '', messages: [] };
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(event['type'] ?? '');
    if (type === 'session/created') {
      doc.workspacePath = String(event['workspacePath'] ?? '');
      const title = event['title'];
      doc.title = typeof title === 'string' && title.trim() ? title : '';
    } else if (type === 'user/message') {
      const content = String(event['content'] ?? '');
      if (!content.trim()) continue;
      doc.messages.push({ role: 'user', content, timestamp: String(event['timestamp'] ?? '') });
    } else if (type === 'assistant/message') {
      const content = String(event['content'] ?? '');
      if (!content.trim()) continue;
      doc.messages.push({ role: 'assistant', content, timestamp: String(event['timestamp'] ?? '') });
    }
  }
  if (!doc.title) doc.title = '新会话';
  return doc;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

/** 以首个命中词为中心截取片段，并折叠换行。 */
function buildSnippet(content: string, terms: string[]): string {
  const lower = content.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (at === -1 || idx < at)) at = idx;
  }
  if (at === -1) at = 0;
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(content.length, at + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < content.length ? '…' : '';
  const body = content
    .slice(start, end)
    .replace(/\s*\n+\s*/g, ' ')
    .trim();
  return `${prefix}${body}${suffix}`;
}
