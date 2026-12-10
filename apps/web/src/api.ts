import type {
  CronTask,
  CreateSessionRequest,
  HealthResponse,
  McpServerConfig,
  McpServerUpsert,
  PermissionPreset,
  ProviderView,
  ProviderUpsertRequest,
  RuntimeStreamEvent,
  SessionSummary,
  SessionView,
  Settings,
  SkillSummary,
  TestModelRequest,
} from '@nexus/protocol';

export const TOKEN_STORAGE_KEY = 'nexus.token';

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function readToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function writeToken(token: string): void {
  sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearToken(): void {
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

/** 从 `#token=xxx` 中提取访问令牌。 */
export function extractTokenFromHash(hash: string): string | null {
  const matched = /[#&]token=([^&]+)/.exec(hash);
  const raw = matched?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function authHeaders(): Record<string, string> {
  const token = readToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (err) {
    throw new ApiError(`无法连接守护进程：${(err as Error).message}`, 0);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const detail = text && text.length < 500 ? text : '';
    throw new ApiError(detail || `请求失败：HTTP ${res.status}`, res.status);
  }

  if (res.status === 204) return undefined as T;
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return undefined as T;
  return (await res.json()) as T;
}

export interface CronCreateBody {
  name: string;
  cronExpr: string;
  prompt: string;
  workspacePath?: string | null;
  sessionId?: string | null;
  permissionPreset?: PermissionPreset;
  enabled?: boolean;
}

export const api = {
  health: () => request<HealthResponse>('/api/health'),

  listSessions: () => request<SessionSummary[]>('/api/sessions'),
  createSession: (body: CreateSessionRequest) =>
    request<SessionView>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
  getSession: (sessionId: string) => request<SessionView>(`/api/sessions/${encodeURIComponent(sessionId)}`),
  deleteSession: (sessionId: string) =>
    request<void>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  submit: (sessionId: string, content: string) =>
    request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/submit`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),
  stop: (sessionId: string) =>
    request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' }),
  approve: (
    sessionId: string,
    approvalId: string,
    decision: 'allowed-once' | 'rejected',
    note?: string,
  ) =>
    request<void>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: 'POST', body: JSON.stringify(note ? { decision, note } : { decision }) },
    ),
  answerQuestion: (
    sessionId: string,
    questionId: string,
    answer: string | string[],
  ) =>
    request<void>(
      `/api/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}`,
      { method: 'POST', body: JSON.stringify({ answer }) },
    ),
  planDecision: (
    sessionId: string,
    decision: 'approve' | 'revise',
    feedback?: string,
  ) =>
    request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/plan/decision`, {
      method: 'POST',
      body: JSON.stringify(feedback ? { decision, feedback } : { decision }),
    }),

  listModels: () => request<{ providers: ProviderView[] }>('/api/models'),
  upsertModel: (body: ProviderUpsertRequest) =>
    request<void>('/api/models', { method: 'PUT', body: JSON.stringify(body) }),
  testModel: (body: TestModelRequest) =>
    request<{ ok?: boolean; message?: string; error?: string }>('/api/models/test', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listMcp: () => request<{ servers: McpServerConfig[] }>('/api/mcp'),
  upsertMcp: (body: McpServerUpsert) =>
    request<void>('/api/mcp', { method: 'PUT', body: JSON.stringify(body) }),
  reloadMcp: (name: string) =>
    request<void>(`/api/mcp/${encodeURIComponent(name)}/reload`, { method: 'POST' }),

  listSkills: () => request<SkillSummary[]>('/api/skills'),

  listCron: () => request<{ tasks: CronTask[] }>('/api/cron'),
  createCron: (body: CronCreateBody) =>
    request<CronTask>('/api/cron', { method: 'POST', body: JSON.stringify(body) }),
  updateCron: (id: string, body: Partial<CronTask>) =>
    request<void>(`/api/cron/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteCron: (id: string) =>
    request<void>(`/api/cron/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runCron: (id: string) =>
    request<void>(`/api/cron/${encodeURIComponent(id)}/run`, { method: 'POST' }),

  getSettings: () => request<Settings>('/api/settings'),
  updateSettings: (body: Partial<Settings>) =>
    request<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
};

export interface SseHandlers {
  onEvent: (event: RuntimeStreamEvent) => void;
  onOpen?: () => void;
  onError: (err: Error) => void;
}

/**
 * 用 fetch 打开 SSE 流（EventSource 无法携带 Authorization 头）。
 * 返回取消函数。
 */
export function openSessionStream(sessionId: string, handlers: SseHandlers): () => void {
  const controller = new AbortController();

  void (async () => {
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/events`,
        { headers: authHeaders(), signal: controller.signal },
      );
      if (!res.ok || !res.body) {
        throw new ApiError(`SSE 连接失败：HTTP ${res.status}`, res.status);
      }
      handlers.onOpen?.();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const payload = rawBlock
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('\n');
          if (payload) {
            try {
              handlers.onEvent(JSON.parse(payload) as RuntimeStreamEvent);
            } catch {
              // 忽略无法解析的心跳/非 JSON 数据
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      throw new Error('SSE 连接已关闭');
    } catch (err) {
      if (controller.signal.aborted) return;
      handlers.onError(err instanceof Error ? err : new Error(String(err)));
    }
  })();

  return () => controller.abort();
}
