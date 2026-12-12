import type {
  AttachmentRef,
  CheckpointStoreStatus,
  CheckpointSummary,
  SessionBudgetSnapshot,
  UsageSummaryResponse,
  CronTask,
  DraftDetail,
  MemoryDocument,
  MemoryVersion,
  ProviderView,
  SessionSearchHit,
  SessionEnvironment,
  SessionSummary,
  SessionView,
  Settings,
  SkillSummary,
  SshProfileView,
  FeishuChannelView,
  WebToolsConfigView,
  KnowledgeCollection,
  KnowledgeSearchResponse,
  KnowledgeSyncResult,
  FeishuDocContent,
  FeishuDocListResponse,
  BrowserConfig,
  BrowserStatus,
  BrowserStatusResponse,
  SubagentRecord,
  SubagentEventsResponse,
  CronRunPage,
  WebhookListResponse,
  WebhookSecretResponse,
  ContextSnapshotResponse,
  ContextCompactResult,
  SkillDetail,
  SkillTemplate,
  PluginSummary,
} from '@nexus/protocol';

export interface MemoryOverview {
  layers: { user: MemoryDocument; global: MemoryDocument; project: MemoryDocument };
  knownProjects: { projectHash: string; workspaceRoot: string; updatedAt: string | null }[];
}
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

  /** 纯文本响应请求（带 Bearer 鉴权，绝不把 token 拼进 URL）。 */
  private async requestText(path: string): Promise<string> {
    const res = await fetch(`${this.connection.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.connection.token}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`请求失败 ${res.status} ${path}: ${text.slice(0, 300)}`);
    }
    return await res.text();
  }

  /** V7：会话分叉。 */
  forkSession(
    id: string,
    body: { atMessageIndex?: number; atEventSeq?: number; title?: string } = {},
  ): Promise<SessionView> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** V7：导出会话为脱敏 Markdown。 */
  exportSessionMarkdown(id: string): Promise<string> {
    return this.requestText(`/api/sessions/${encodeURIComponent(id)}/export`);
  }

  /** V7：列出知识库集合。 */
  listKnowledge(): Promise<{ collections: KnowledgeCollection[] }> {
    return this.request('/api/kb');
  }

  /** V7：新建知识库集合。 */
  createKnowledge(body: {
    name: string;
    rootPath: string;
    sync?: boolean;
  }): Promise<{ collection: KnowledgeCollection; sync?: KnowledgeSyncResult }> {
    return this.request('/api/kb', { method: 'POST', body: JSON.stringify(body) });
  }

  /** V7：增量同步知识库集合。 */
  syncKnowledge(id: string): Promise<KnowledgeSyncResult> {
    return this.request(`/api/kb/${encodeURIComponent(id)}/sync`, { method: 'POST' });
  }

  /** V7：删除知识库集合。 */
  deleteKnowledge(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/kb/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /* --------------------------- V8 飞书云文档 --------------------------- */

  /** V8：列出飞书云空间文件。 */
  listFeishuDocs(
    params: { folderToken?: string; pageToken?: string } = {},
  ): Promise<FeishuDocListResponse> {
    const search = new URLSearchParams();
    if (params.folderToken) search.set('folderToken', params.folderToken);
    if (params.pageToken) search.set('pageToken', params.pageToken);
    const query = search.toString();
    return this.request(`/api/feishu/docs${query ? `?${query}` : ''}`);
  }

  /** V8：读取飞书云文档正文。 */
  readFeishuDoc(token: string): Promise<FeishuDocContent> {
    return this.request(`/api/feishu/docs/${encodeURIComponent(token)}`);
  }

  /** V8：把飞书云文档导入为本地附件。 */
  importFeishuDoc(token: string, name?: string): Promise<AttachmentRef> {
    return this.request('/api/feishu/docs/import', {
      method: 'POST',
      body: JSON.stringify({ token, ...(name ? { name } : {}) }),
    });
  }

  /** V8：把本地附件导出为飞书云文档。 */
  exportFeishuDoc(
    attachmentId: string,
    title?: string,
  ): Promise<{ documentId: string; url?: string }> {
    return this.request('/api/feishu/docs/export', {
      method: 'POST',
      body: JSON.stringify({ attachmentId, ...(title ? { title } : {}) }),
    });
  }

  /** V7：检索知识库。 */
  searchKnowledge(params: {
    query: string;
    collectionId?: string;
    topK?: number;
  }): Promise<KnowledgeSearchResponse> {
    const search = new URLSearchParams({ q: params.query });
    if (params.collectionId) search.set('collectionId', params.collectionId);
    if (params.topK !== undefined) search.set('topK', String(params.topK));
    return this.request(`/api/kb/search?${search.toString()}`);
  }

  listSessions(): Promise<SessionSummary[]> {
    return this.request('/api/sessions');
  }

  createSession(body: {
    mode: 'chat' | 'build';
    workspacePath?: string;
    title?: string;
    environment?: SessionEnvironment;
  }): Promise<SessionView> {
    return this.request('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
  }

  /* --------------------------- V4 检查点与 SSH --------------------------- */

  listSshProfiles(): Promise<{ profiles: SshProfileView[] }> {
    return this.request('/api/ssh/profiles');
  }

  saveSshProfile(id: string, body: Partial<SshProfileView> & { privateKey?: string }): Promise<SshProfileView> {
    return this.request(`/api/ssh/profiles/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  removeSshProfile(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/ssh/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  testSshProfile(id: string): Promise<{ ok: boolean; uname?: string; remoteHome?: string; error?: string }> {
    return this.request(`/api/ssh/profiles/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  listCheckpoints(sessionId: string): Promise<{ checkpoints: CheckpointSummary[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`);
  }

  previewCheckpoint(sessionId: string, checkpointId: string): Promise<{
    checkpoint: CheckpointSummary;
    changes: { path: string; status: string; additions: number; deletions: number }[];
    totalAdditions: number;
    totalDeletions: number;
  }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/diff`,
    );
  }

  rollbackCheckpoint(
    sessionId: string,
    checkpointId: string,
    paths?: string[],
  ): Promise<{ ok: boolean; restoredPaths: string[]; deletedPaths: string[]; backupCheckpointId: string }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/rollback`,
      { method: 'POST', body: JSON.stringify(paths && paths.length > 0 ? { paths } : {}) },
    );
  }

  checkpointStatus(): Promise<CheckpointStoreStatus> {
    return this.request('/api/checkpoints/status');
  }

  pruneCheckpoints(): Promise<CheckpointStoreStatus> {
    return this.request('/api/checkpoints/prune', { method: 'POST', body: JSON.stringify({}) });
  }

  clearCheckpoints(): Promise<CheckpointStoreStatus> {
    return this.request('/api/checkpoints/clear', { method: 'POST', body: JSON.stringify({}) });
  }

  getSession(id: string): Promise<SessionView> {
    return this.request(`/api/sessions/${id}`);
  }

  deleteSession(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${id}`, { method: 'DELETE' });
  }

  submit(id: string, content: string, attachmentIds?: string[]): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${id}/submit`, {
      method: 'POST',
      body: JSON.stringify({ content, attachmentIds: attachmentIds ?? [] }),
    });
  }

  /** 上传本地图片，返回附件元数据。 */
  uploadAttachment(payload: {
    name: string;
    mime?: string;
    base64: string;
  }): Promise<AttachmentRef> {
    return this.request('/api/attachments', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /** 读取联网工具配置（脱敏视图）。 */
  getWebTools(): Promise<WebToolsConfigView> {
    return this.request('/api/web-tools');
  }

  /** 保存联网工具配置。 */
  saveWebTools(payload: unknown): Promise<unknown> {
    return this.request('/api/web-tools', { method: 'PUT', body: JSON.stringify(payload) });
  }

  /** 读取通道总览。 */
  getChannels(): Promise<{ feishu: FeishuChannelView; statuses: unknown[] }> {
    return this.request('/api/channels');
  }

  /** 保存飞书通道配置。 */
  saveFeishuChannel(payload: unknown): Promise<unknown> {
    return this.request('/api/channels/feishu', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  /** 测试飞书通道连通性。 */
  testFeishuChannel(): Promise<{ ok: boolean; botName?: string; error?: string }> {
    return this.request('/api/channels/feishu/test', { method: 'POST', body: '{}' });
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

  /* --------------------------- V11 技能与插件 --------------------------- */

  /** 列出全部技能（含来源与启停状态）。 */
  listSkills(): Promise<SkillSummary[]> {
    return this.request('/api/skills');
  }

  /** 读取单个技能详情。 */
  getSkill(name: string): Promise<{ skill: SkillDetail; markdown: string; resources: string[] }> {
    return this.request(`/api/skills/${encodeURIComponent(name)}`);
  }

  /** 列出内置技能模板。 */
  listSkillTemplates(): Promise<{ templates: SkillTemplate[] }> {
    return this.request('/api/skills/templates');
  }

  /** 一键安装内置模板。 */
  installSkillTemplate(name: string): Promise<{ ok: boolean; skill: SkillDetail }> {
    return this.request(`/api/skills/templates/${encodeURIComponent(name)}/install`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /** 新建 / 更新技能。 */
  saveSkill(name: string, markdown: string): Promise<{ ok: boolean; skill: SkillDetail }> {
    return this.request(`/api/skills/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ markdown }),
    });
  }

  /** 技能启停。 */
  toggleSkill(name: string, enabled: boolean): Promise<{ ok: boolean }> {
    return this.request(`/api/skills/${encodeURIComponent(name)}/toggle`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  }

  /** 删除技能。 */
  deleteSkill(name: string): Promise<{ ok: boolean }> {
    return this.request(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  /** 导入技能 Markdown。 */
  importSkill(markdown: string): Promise<{ ok: boolean; skill: SkillDetail }> {
    return this.request('/api/skills/import', {
      method: 'POST',
      body: JSON.stringify({ markdown }),
    });
  }

  /** 插件挂载摘要。 */
  listPlugins(): Promise<{ plugins: PluginSummary[] }> {
    return this.request('/api/plugins');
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

  /* --------------------------- V10 自动化与可观测 --------------------------- */

  /** 查看定时任务的历史运行记录。 */
  listCronRuns(id: string, limit = 20): Promise<CronRunPage> {
    return this.request(`/api/cron/${id}/runs?limit=${Math.max(1, Math.trunc(limit))}`);
  }

  /** 列出入站 Webhook（仅脱敏视图）。 */
  listWebhooks(): Promise<WebhookListResponse> {
    return this.request('/api/webhooks');
  }

  /** 新建入站 Webhook（本次响应会回显一次明文密钥）。 */
  createWebhook(payload: unknown): Promise<WebhookSecretResponse> {
    return this.request('/api/webhooks', { method: 'POST', body: JSON.stringify(payload) });
  }

  /** 删除入站 Webhook。 */
  removeWebhook(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/webhooks/${id}`, { method: 'DELETE' });
  }

  /** 查看会话上下文水位。 */
  sessionContext(sessionId: string): Promise<ContextSnapshotResponse> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/context`);
  }

  /** 手动压缩会话上下文。 */
  compactSession(sessionId: string): Promise<ContextCompactResult> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, { method: 'POST' });
  }

  /* --------------------------- V5 用量与预算 --------------------------- */

  usageSummary(days = 7): Promise<UsageSummaryResponse> {
    return this.request(`/api/usage/summary?days=${Math.max(1, Math.min(365, Math.trunc(days)))}`);
  }

  sessionUsage(sessionId: string): Promise<{
    budget: SessionBudgetSnapshot;
    records: {
      timestamp: string;
      role: string;
      source: string;
      providerId: string;
      modelId: string;
      fallbackFrom?: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
    }[];
  }> {
    return this.request(`/api/sessions/${sessionId}/usage`);
  }

  extendBudget(
    sessionId: string,
    payload: { extraCostUsd?: number; extraTokens?: number; note?: string },
  ): Promise<{ ok: boolean; budget: SessionBudgetSnapshot; view: SessionView }> {
    return this.request(`/api/sessions/${sessionId}/budget/extend`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getSettings(): Promise<Settings> {
    return this.request('/api/settings');
  }

  saveSettings(patch: Partial<Settings>): Promise<Settings> {
    return this.request('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
  }

  /* --------------------------- V2 记忆与草稿 --------------------------- */

  listMemory(workspacePath?: string): Promise<MemoryOverview> {
    const query = workspacePath ? `?workspacePath=${encodeURIComponent(workspacePath)}` : '';
    return this.request(`/api/memory${query}`);
  }

  saveMemory(scope: 'user' | 'global' | 'project', content: string, workspacePath?: string): Promise<unknown> {
    return this.request('/api/memory', {
      method: 'PUT',
      body: JSON.stringify({ scope, content, workspacePath }),
    });
  }

  listMemoryVersions(
    scope: 'user' | 'global' | 'project',
    workspacePath?: string,
  ): Promise<{ versions: MemoryVersion[] }> {
    const params = new URLSearchParams({ scope });
    if (workspacePath) params.set('workspacePath', workspacePath);
    return this.request(`/api/memory/versions?${params.toString()}`);
  }

  rollbackMemory(
    scope: 'user' | 'global' | 'project',
    versionId: string,
    workspacePath?: string,
  ): Promise<unknown> {
    return this.request('/api/memory/rollback', {
      method: 'POST',
      body: JSON.stringify({ scope, versionId, workspacePath }),
    });
  }

  listDrafts(status: 'pending' | 'all' = 'all', sessionId?: string): Promise<{ drafts: DraftDetail[] }> {
    const params = new URLSearchParams({ status });
    if (sessionId) params.set('sessionId', sessionId);
    return this.request(`/api/drafts?${params.toString()}`);
  }

  acceptDraft(
    id: string,
    payload: { content?: string; targetScope?: 'user' | 'project' } = {},
  ): Promise<{ ok: boolean; path: string }> {
    return this.request(`/api/drafts/${id}/accept`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  discardDraft(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/drafts/${id}/discard`, { method: 'POST', body: JSON.stringify({}) });
  }

  searchSessions(query: string, limit = 10): Promise<{ hits: SessionSearchHit[] }> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    return this.request(`/api/sessions/search?${params.toString()}`);
  }


  /* --------------------------- V9 浏览器与子任务 --------------------------- */

  /** V9：读取浏览器配置与运行态。 */
  browserConfig(): Promise<BrowserStatusResponse> {
    return this.request('/api/browser/config');
  }

  /** V9：更新浏览器配置。 */
  updateBrowserConfig(body: Partial<BrowserConfig>): Promise<BrowserStatusResponse> {
    return this.request('/api/browser/config', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  /** V9：探测浏览器可用性。 */
  probeBrowser(): Promise<{ ok: boolean; detail: string }> {
    return this.request('/api/browser/probe', { method: 'POST', body: JSON.stringify({}) });
  }

  /** V9：停止浏览器会话。 */
  stopBrowser(): Promise<{ ok: boolean; status: BrowserStatus }> {
    return this.request('/api/browser/stop', { method: 'POST', body: JSON.stringify({}) });
  }

  /** V9：列出会话的全部子任务。 */
  listSubagents(sessionId: string): Promise<{ subagents: SubagentRecord[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/subagents`);
  }

  /** V9：读取子任务事件日志。 */
  subagentEvents(
    sessionId: string,
    subSessionId: string,
  ): Promise<SubagentEventsResponse> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subSessionId)}/events`,
    );
  }

  /** V9：取消单个运行中的子任务。 */
  cancelSubagent(
    sessionId: string,
    subSessionId: string,
  ): Promise<{ ok: boolean; message: string }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subSessionId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  }

  /** V9：安全清理子任务的 worktree。 */
  cleanupSubagentWorktree(
    sessionId: string,
    subSessionId: string,
  ): Promise<{ ok: boolean; message: string }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subSessionId)}/worktree`,
      { method: 'DELETE' },
    );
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
