import type { SessionSummary } from '@nexus/protocol';

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function formatDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} min ${seconds} s`;
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function formatRelative(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diff = Date.now() - date.getTime();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`;
  return date.toLocaleDateString('zh-CN');
}

export type SessionGroupLabel = '今天' | '昨天' | '最近 7 天' | '更早';

export function sessionGroupLabel(iso: string): SessionGroupLabel {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '更早';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const updated = date.getTime();
  if (updated >= startOfToday) return '今天';
  if (updated >= startOfToday - 24 * 3600_000) return '昨天';
  if (updated >= startOfToday - 7 * 24 * 3600_000) return '最近 7 天';
  return '更早';
}

export function groupSessions(sessions: SessionSummary[]): Array<{
  label: SessionGroupLabel;
  items: SessionSummary[];
}> {
  const order: SessionGroupLabel[] = ['今天', '昨天', '最近 7 天', '更早'];
  const buckets = new Map<SessionGroupLabel, SessionSummary[]>();
  for (const session of sessions) {
    const label = sessionGroupLabel(session.updatedAt || session.createdAt);
    const list = buckets.get(label) ?? [];
    list.push(session);
    buckets.set(label, list);
  }
  return order
    .filter((label) => (buckets.get(label)?.length ?? 0) > 0)
    .map((label) => ({ label, items: buckets.get(label) ?? [] }));
}

export function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function truncate(text: string, max = 160): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}
