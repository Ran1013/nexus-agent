import type {
  CronTask,
  ProviderView,
  SessionSummary,
  SessionView,
  Settings,
  SkillSummary,
} from '@nexus/protocol';
import type { DaemonConnection } from './daemonClient.js';

export interface RuntimeStreamEvent {
  type: string;
  [key: string]: unknown;
}

/** 守护进程 HTTP 客户端（薄客户端，CLI 与 Web 共用同一套接口）。 */
export class NexusClient {
  constructor(private readonly connection: DaemonConnection) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.connection.baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.connection.token}`,
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`请求失败 ${res.status} ${path}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  health(): Promise<{ ok: boolean; version: string; pid: number }> {
    return this.request('/api/health');
  }

  listSessions(): Promise<SessionSummary[]> {
    return this.request('/api/sessions');
  }

  createSession(body: { mode: 'chat' | 'build'; workspacePath?: string; title?: string }): Promise<SessionView> {
    return this.request('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
  }

  getSession(id: string): Promise<SessionView> {
    return this.request(`/api/sessions/${id}`);
  }

  deleteSession(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${id}`, { method: 'DELETE' });
  }

  submit(id: string, content: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${id}/submit`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
  }

  stop(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${id}/stop`, { method: 'POST' });
  }

  decideApproval(id: string, approvalId: string, decision: 'allowed-once' | 'rejected'): Promise<unknown> {
    return this.request(`/api/sessions/${id}/approvals/${approvalId}`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
  }

  answerQuestion(id: string, questionId: string, answer: string | string[]): Promise<unknown> {
    return this.request(`/api/sessions/${id}/questions/${questionId}`, {
      method: 'POST',
      body: JSON.stringify({ answer }),
    });
  }

  planDecision(id: string, decision: 'approve' | 'revise', feedback?: string): Promise<unknown> {
    return this.request(`/api/sessions/${id}/plan/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision, feedback }),
    });
  }

  listProviders(): Promise<{ providers: ProviderView[] }> {
    return this.request('/api/models');
  }

  saveProvider(payload: unknown): Promise<unknown> {
    return this.request('/api/models', { method: 'PUT', body: JSON.stringify(payload) });
  }

  testProvider(providerId: string, modelId?: string): Promise<{ ok: boolean; output?: string; error?: string }> {
    return this.request('/api/models/test', {
      method: 'POST',
      body: JSON.stringify({ providerId, modelId }),
    });
  }

  listMcp(): Promise<{ servers: Record<string, unknown>[] }> {
    return this.request('/api/mcp');
  }

  saveMcp(payload: unknown): Promise<unknown> {
    return this.request('/api/mcp', { method: 'PUT', body: JSON.stringify(payload) });
  }

  reloadMcp(): Promise<unknown> {
    return this.request('/api/mcp/reload', { method: 'POST' });
  }

  listSkills(): Promise<SkillSummary[]> {
    return this.request('/api/skills');
  }

  listCron(): Promise<{ tasks: CronTask[] }> {
    return this.request('/api/cron');
  }

  saveCron(payload: unknown): Promise<CronTask> {
    return this.request('/api/cron', { method: 'POST', body: JSON.stringify(payload) });
  }

  removeCron(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/cron/${id}`, { method: 'DELETE' });
  }

  runCron(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/cron/${id}/run`, { method: 'POST' });
  }

  getSettings(): Promise<Settings> {
    return this.request('/api/settings');
  }

  saveSettings(patch: Partial<Settings>): Promise<Settings> {
    return this.request('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
  }

  /** 订阅会话 SSE 事件流。 */
  async *events(sessionId: string, signal?: AbortSignal): AsyncGenerator<RuntimeStreamEvent> {
    const res = await fetch(`${this.connection.baseUrl}/api/sessions/${sessionId}/events`, {
      headers: { Authorization: `Bearer ${this.connection.token}` },
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`无法订阅事件流：${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of raw.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            try {
              yield JSON.parse(payload) as RuntimeStreamEvent;
            } catch {
              /* 忽略心跳等非 JSON 负载 */
            }
          }
          idx = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
