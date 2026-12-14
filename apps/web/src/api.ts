import type {
  AttachmentRef,
  CheckpointStoreStatus,
  CheckpointSummary,
  CronTask,
  CreateSessionRequest,
  DraftDetail,
  FeishuChannelView,
  HealthResponse,
  McpServerConfig,
  McpServerUpsert,
  MemoryDocument,
  MemoryScope,
  MemoryVersion,
  PermissionPreset,
  ProviderView,
  ProviderUpsertRequest,
  RuntimeStreamEvent,
  SessionEnvironment,
  SessionBudgetSnapshot,
  SessionSearchHit,
  SessionSummary,
  SessionView,
  Settings,
  SkillSummary,
  SshProfileView,
  TestModelRequest,
  UsageSummaryResponse,
  WebToolsConfigView,
  KnowledgeCollection,
  KnowledgeSearchResponse,
  KnowledgeSyncResult,
  FeishuDocListResponse,
  FeishuDocContent,
  BrowserConfig,
  BrowserStatus,
  BrowserStatusResponse,
  SubagentRecord,
  SubagentEventsResponse,
  CronRunPage,
  CronDeliveryConfig,
  WebhookListResponse,
  WebhookSecretResponse,
  WebhookView,
  ContextBudgetSnapshot,
  ContextCompactResult,
  MemoryConflict,
  SkillDetail,
  SkillTemplate,
  PluginSummary,
} from '@nexus/protocol';

export interface MemoryOverview {
  layers: { user: MemoryDocument; global: MemoryDocument; project: MemoryDocument };
  knownProjects: { projectHash: string; workspaceRoot: string; updatedAt: string | null }[];
  /** V10：三层记忆中的全部 `#标签`。 */
  tags: string[];
  /** V10：当前生效的标签筛选（未筛选时为空串）。 */
  tag?: string;
}

/** V6：文档附件提取文本视图（与 `GET /api/attachments/:id/text` 对齐）。 */
export interface AttachmentTextView {
  id: string;
  name: string;
  mime: string;
  kind: string;
  pageCount: number | null;
  sheetCount: number | null;
  textChars: number;
  extractionWarning: string | null;
  content: string;
  totalChars: number;
  offset: number;
  nextOffset: number | null;
  hasMore: boolean;
  matches: { line: number; text: string }[];
}

/** 通道运行态（与内核 ChannelStatusSnapshot 对齐）。 */
export interface ChannelStatusSnapshot {
  id: string;
  enabled: boolean;
  state: 'disabled' | 'connecting' | 'connected' | 'error';
  lastConnectedAt?: string | null;
  lastError?: string | null;
  boundSessions?: number;
  recentRejectedSenders?: { senderId: string; name?: string; rejectedAt: string }[];
}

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

/** `consumeTokenFromLocation` 需要的最小位置信息（便于单测注入）。 */
export interface HashTokenLocation {
  hash: string;
  pathname: string;
  search: string;
  /** 浏览器提供的 `history.replaceState`（测试里可省略）。 */
  replaceState?: (data: unknown, unused: string, url: string) => void;
}

/**
 * 从当前 URL 中取出访问令牌，并**立即把 hash 清掉**。
 *
 * 安全红线：访问令牌绝不能留在地址栏里——它会进入浏览器历史记录、被截图、
 * 也会出现在用户的复制粘贴里。桌面端（Tauri）通过 `#token=` 传参时尤其要注意。
 *
 * 返回取到的令牌；没有令牌时返回 null（此时不改动 URL）。
 */
export function consumeTokenFromLocation(location: HashTokenLocation): string | null {
  const token = extractTokenFromHash(location.hash);
  if (!token) return null;
  location.replaceState?.(null, '', `${location.pathname}${location.search}`);
  return token;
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

/** 带 Bearer 鉴权的纯文本请求（绝不把 token 拼进 URL）。 */
async function requestText(path: string): Promise<string> {
  const res = await fetch(path, { headers: authHeaders() });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ApiError(detail.slice(0, 300) || `请求失败：HTTP ${res.status}`, res.status);
  }
  return await res.text();
}

/** 带 Bearer 鉴权的二进制请求（Blob 下载）。 */
async function requestBlob(path: string): Promise<Blob> {
  const res = await fetch(path, { headers: authHeaders() });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ApiError(detail.slice(0, 300) || `请求失败：HTTP ${res.status}`, res.status);
  }
  return await res.blob();
}

/** 带 Bearer 鉴权的二进制 POST 请求（语音合成等场景）。 */
async function requestBlobPost(path: string, body: unknown): Promise<Blob> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ApiError(detail.slice(0, 300) || `请求失败：HTTP ${res.status}`, res.status);
  }
  return await res.blob();
}

export interface CronCreateBody {
  name: string;
  cronExpr: string;
  prompt: string;
  workspacePath?: string | null;
  sessionId?: string | null;
  permissionPreset?: PermissionPreset;
  enabled?: boolean;
  /** V10：失败后的最大重试次数（0~3）。 */
  maxRetries?: number;
  /** V10：两次重试之间的等待毫秒数。 */
  retryDelayMs?: number;
  /** V10：执行完成后的推送配置。 */
  delivery?: Partial<CronDeliveryConfig>;
}

export const api = {
  health: () => request<HealthResponse>('/api/health'),


  /* --------------------------- V9 浏览器与子任务 --------------------------- */

  /** V9：读取浏览器配置与运行态。 */
  getBrowserConfig: () => request<BrowserStatusResponse>('/api/browser/config'),
  /** V9：更新浏览器配置。 */
  saveBrowserConfig: (body: Partial<BrowserConfig>) =>
    request<BrowserStatusResponse>('/api/browser/config', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  /** V9：探测浏览器可用性。 */
  probeBrowser: () =>
    request<{ ok: boolean; detail: string }>('/api/browser/probe', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /** V9：停止浏览器会话。 */
  stopBrowser: () =>
    request<{ ok: boolean; status: BrowserStatus }>('/api/browser/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /** V9：列出会话的全部子任务。 */
  listSubagents: (sessionId: string) =>
    request<{ subagents: SubagentRecord[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents`,
    ),
  /** V9：读取子任务事件日志。 */
  subagentEvents: (sessionId: string, subSessionId: string) =>
    request<SubagentEventsResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subSessionId)}/events`,
    ),
  /** V9：取消单个运行中的子任务。 */
  cancelSubagent: (sessionId: string, subSessionId: string) =>
    request<{ ok: boolean; message: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subSessionId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  /** V9：安全清理子任务的 worktree。 */
  cleanupSubagentWorktree: (sessionId: string, subSessionId: string) =>
    request<{ ok: boolean; message: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subSessionId)}/worktree`,
      { method: 'DELETE' },
    ),

  listSessions: () => request<SessionSummary[]>('/api/sessions'),
  createSession: (body: CreateSessionRequest) =>
    request<SessionView>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
  getSession: (sessionId: string) => request<SessionView>(`/api/sessions/${encodeURIComponent(sessionId)}`),
  deleteSession: (sessionId: string) =>
    request<void>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  submit: (
    sessionId: string,
    content: string,
    attachmentIds: string[] = [],
    inputMode: 'text' | 'voice' = 'text',
  ) =>
    request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/submit`, {
      method: 'POST',
      body: JSON.stringify({ content, attachmentIds, inputMode }),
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

  /* --------------------------- V11 技能插件工作台 --------------------------- */

  /** V11：读取单个技能的完整 SKILL.md 与元数据。 */
  getSkill: (name: string) =>
    request<{ skill: SkillDetail; markdown: string; resources: string[] }>(
      `/api/skills/${encodeURIComponent(name)}`,
    ),

  /** V11：列出内置技能模板库。 */
  listSkillTemplates: () => request<{ templates: SkillTemplate[] }>('/api/skills/templates'),

  /** V11：一键安装内置模板。 */
  installSkillTemplate: (name: string) =>
    request<{ ok: boolean; skill: SkillDetail }>(
      `/api/skills/templates/${encodeURIComponent(name)}/install`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  /** V11：新建 / 更新技能（走完整安全校验）。 */
  saveSkill: (name: string, markdown: string) =>
    request<{ ok: boolean; skill: SkillDetail }>(`/api/skills/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ markdown }),
    }),

  /** V11：技能启停。 */
  toggleSkill: (name: string, enabled: boolean) =>
    request<{ ok: boolean }>(`/api/skills/${encodeURIComponent(name)}/toggle`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),

  /** V11：删除技能。 */
  deleteSkill: (name: string) =>
    request<{ ok: boolean }>(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  /** V11：导入技能 Markdown。 */
  importSkill: (markdown: string) =>
    request<{ ok: boolean; skill: SkillDetail }>('/api/skills/import', {
      method: 'POST',
      body: JSON.stringify({ markdown }),
    }),

  /** V11：列出已注册插件的挂载摘要。 */
  listPlugins: () => request<{ plugins: PluginSummary[] }>('/api/plugins'),

  /** V11：导出技能为 `.md`（服务端强制 attachment + nosniff）。 */
  exportSkill: (name: string) =>
    requestBlob(`/api/skills/${encodeURIComponent(name)}/export`),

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

  /* --------------------------- V10 自动化与可观测 --------------------------- */

  /** V10：读取某个定时任务的历史运行记录。 */
  listCronRuns: (id: string, limit = 50) =>
    request<CronRunPage>(`/api/cron/${encodeURIComponent(id)}/runs?limit=${limit}`),

  /** V10：列出入站 Webhook（仅脱敏视图）。 */
  listWebhooks: () => request<WebhookListResponse>('/api/webhooks'),

  /** V10：新建入站 Webhook（本次响应会回显一次明文密钥）。 */
  createWebhook: (body: {
    name: string;
    promptTemplate: string;
    secret?: string;
    enabled?: boolean;
    rateLimitPerMin?: number;
    delivery?: Partial<CronDeliveryConfig>;
  }) =>
    request<WebhookSecretResponse>('/api/webhooks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** V10：更新入站 Webhook（响应绝不回显明文密钥）。 */
  updateWebhook: (id: string, body: Partial<WebhookView>) =>
    request<{ hook: WebhookView }>(`/api/webhooks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  /** V10：删除入站 Webhook。 */
  deleteWebhook: (id: string) =>
    request<void>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** V10：读取会话上下文水位。 */
  getSessionContext: (sessionId: string) =>
    request<{ sessionId: string; snapshot: ContextBudgetSnapshot }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/context`,
    ),

  /** V10：手动压缩会话上下文。 */
  compactSession: (sessionId: string) =>
    request<ContextCompactResult>(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: 'POST',
    }),

  getSettings: () => request<Settings>('/api/settings'),
  updateSettings: (body: Partial<Settings>) =>
    request<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),

  /* --------------------------- V2 记忆与草稿 --------------------------- */

  listMemory: (workspacePath?: string, tag?: string) => {
    const params = new URLSearchParams();
    if (workspacePath) params.set('workspacePath', workspacePath);
    if (tag) params.set('tag', tag);
    const query = params.toString();
    return request<MemoryOverview>(`/api/memory${query ? `?${query}` : ''}`);
  },
  saveMemory: (body: { scope: MemoryScope; content: string; workspacePath?: string }) =>
    request<{ ok: boolean }>('/api/memory', { method: 'PUT', body: JSON.stringify(body) }),
  listMemoryVersions: (scope: MemoryScope, workspacePath?: string) => {
    const params = new URLSearchParams({ scope });
    if (workspacePath) params.set('workspacePath', workspacePath);
    return request<{ versions: MemoryVersion[] }>(`/api/memory/versions?${params.toString()}`);
  },
  rollbackMemory: (body: { scope: MemoryScope; versionId: string; workspacePath?: string }) =>
    request<{ ok: boolean }>('/api/memory/rollback', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listDrafts: (status: 'pending' | 'all' = 'all', sessionId?: string) => {
    const params = new URLSearchParams({ status });
    if (sessionId) params.set('sessionId', sessionId);
    return request<{ drafts: DraftDetail[] }>(`/api/drafts?${params.toString()}`);
  },
  acceptDraft: (id: string, body: { content?: string; targetScope?: 'user' | 'project' }) =>
    request<{ ok: boolean; path: string }>(`/api/drafts/${encodeURIComponent(id)}/accept`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  discardDraft: (id: string) =>
    request<{ ok: boolean }>(`/api/drafts/${encodeURIComponent(id)}/discard`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /* --------------------------- V4 变更与检查点 --------------------------- */

  /** 当前工作区未提交变更（Git HEAD 优先 / 会话基线快照回退）。 */
  getWorkspaceDiff: (sessionId: string) =>
    request<{
      basis: 'git-head' | 'baseline-checkpoint' | 'empty';
      branch?: string | null;
      changes: {
        path: string;
        status: 'added' | 'modified' | 'deleted';
        additions: number;
        deletions: number;
        binary?: boolean;
        diffLines: { type: 'context' | 'add' | 'del'; text: string }[];
      }[];
      totalAdditions: number;
      totalDeletions: number;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/diff`),

  listCheckpoints: (sessionId: string) =>
    request<{ checkpoints: CheckpointSummary[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`,
    ),

  previewCheckpoint: (sessionId: string, checkpointId: string) =>
    request<{
      checkpoint: CheckpointSummary;
      changes: {
        path: string;
        status: 'added' | 'modified' | 'deleted';
        additions: number;
        deletions: number;
        binary?: boolean;
        diffLines: { type: 'context' | 'add' | 'del'; text: string }[];
      }[];
      totalAdditions: number;
      totalDeletions: number;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/diff`),

  rollbackCheckpoint: (sessionId: string, checkpointId: string, paths?: string[]) =>
    request<{
      ok: boolean;
      restoredPaths: string[];
      deletedPaths: string[];
      backupCheckpointId: string;
    }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/rollback`,
      { method: 'POST', body: JSON.stringify(paths && paths.length > 0 ? { paths } : {}) },
    ),

  checkpointStatus: () => request<CheckpointStoreStatus>('/api/checkpoints/status'),
  pruneCheckpoints: () =>
    request<CheckpointStoreStatus>('/api/checkpoints/prune', { method: 'POST', body: JSON.stringify({}) }),
  clearCheckpoints: () =>
    request<CheckpointStoreStatus>('/api/checkpoints/clear', { method: 'POST', body: JSON.stringify({}) }),

  /* --------------------------- V5 用量与预算 --------------------------- */

  /** 用量汇总（近 N 天）。 */
  usageSummary: (days = 7) =>
    request<UsageSummaryResponse>(`/api/usage/summary?days=${Math.max(1, Math.min(365, Math.trunc(days)))}`),

  /** 会话用量与预算快照。 */
  sessionUsage: (sessionId: string) =>
    request<{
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
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/usage`),

  /** 为当前会话临时追加预算额度。 */
  extendBudget: (
    sessionId: string,
    body: { extraCostUsd?: number; extraTokens?: number; note?: string },
  ) =>
    request<{ ok: boolean; budget: SessionBudgetSnapshot; view: SessionView }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/budget/extend`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  /* --------------------------- V4 远程 SSH 主机 --------------------------- */

  listSshProfiles: () => request<{ profiles: SshProfileView[] }>('/api/ssh/profiles'),

  saveSshProfile: (id: string, body: Partial<SshProfileView> & { privateKey?: string }) =>
    request<SshProfileView>(`/api/ssh/profiles/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  removeSshProfile: (id: string) =>
    request<{ ok: boolean }>(`/api/ssh/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  testSshProfile: (id: string) =>
    request<{ ok: boolean; uname?: string; remoteHome?: string; error?: string }>(
      `/api/ssh/profiles/${encodeURIComponent(id)}/test`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  searchSessions: (query: string, limit = 10) => {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    return request<{ hits: SessionSearchHit[] }>(`/api/sessions/search?${params.toString()}`);
  },

  /* --------------------------- V3 图片与联网与通道 --------------------------- */

  /** 上传图片附件（base64）。 */
  uploadAttachment: (body: { name: string; mime?: string; base64: string }) =>
    request<AttachmentRef>('/api/attachments', { method: 'POST', body: JSON.stringify(body) }),

  /**
   * 读取图片二进制。
   * 必须带 Bearer 鉴权（绝不把 token 拼进 URL Query）。
   */
  fetchAttachmentBlob: async (id: string): Promise<Blob> => {
    const res = await fetch(`/api/attachments/${encodeURIComponent(id)}`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new ApiError(`图片读取失败：HTTP ${res.status}`, res.status);
    return await res.blob();
  },

  /**
   * V6：读取文档附件的提取文本（分页 / 关键词检索）。
   * 必须带 Bearer 鉴权（绝不把 token 拼进 URL Query）。
   */
  fetchAttachmentText: async (id: string, offset?: number): Promise<AttachmentTextView> => {
    const params = new URLSearchParams();
    if (offset !== undefined) params.set('offset', String(offset));
    const query = params.toString();
    const res = await fetch(
      `/api/attachments/${encodeURIComponent(id)}/text${query ? `?${query}` : ''}`,
      { headers: authHeaders() },
    );
    if (!res.ok) throw new ApiError(`提取文本读取失败：HTTP ${res.status}`, res.status);
    return (await res.json()) as AttachmentTextView;
  },

  /* --------------------------- V7 会话分支与知识库 --------------------------- */

  /** V7：会话分叉。 */
  forkSession: (
    sessionId: string,
    body: { atMessageIndex?: number; atEventSeq?: number; title?: string } = {},
  ) =>
    request<SessionView>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** V7：导出会话为脱敏 Markdown（纯文本）。 */
  exportSessionMarkdown: (sessionId: string) =>
    requestText(`/api/sessions/${encodeURIComponent(sessionId)}/export`),

  /** V7：导出并下载为 Blob（本地保存 .md）。 */
  exportSessionBlob: (sessionId: string) =>
    requestBlob(`/api/sessions/${encodeURIComponent(sessionId)}/export`),

  /** V7：列出知识库集合。 */
  listKnowledge: () => request<{ collections: KnowledgeCollection[] }>('/api/kb'),

  /** V7：新建知识库集合。 */
  createKnowledge: (body: { name: string; rootPath: string; sync?: boolean }) =>
    request<{ collection: KnowledgeCollection; sync?: KnowledgeSyncResult }>('/api/kb', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** V7：增量同步知识库集合。 */
  syncKnowledge: (id: string) =>
    request<KnowledgeSyncResult>(`/api/kb/${encodeURIComponent(id)}/sync`, { method: 'POST' }),

  /** V7：删除知识库集合。 */
  deleteKnowledge: (id: string) =>
    request<{ ok: boolean }>(`/api/kb/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** V7：检索知识库。 */
  searchKnowledge: (params: { query: string; collectionId?: string; topK?: number }) => {
    const search = new URLSearchParams({ q: params.query });
    if (params.collectionId) search.set('collectionId', params.collectionId);
    if (params.topK !== undefined) search.set('topK', String(params.topK));
    return request<KnowledgeSearchResponse>(`/api/kb/search?${search.toString()}`);
  },

  getWebTools: () => request<WebToolsConfigView>('/api/web-tools'),
  saveWebTools: (body: unknown) =>
    request<{ ok: boolean }>('/api/web-tools', { method: 'PUT', body: JSON.stringify(body) }),
  testWebTools: (body: { provider?: string; url?: string; query?: string }) =>
    request<{ ok: boolean; error?: string; provider?: string; count?: number }>('/api/web-tools/test', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getChannels: () =>
    request<{ feishu: FeishuChannelView; statuses: ChannelStatusSnapshot[] }>('/api/channels'),
  saveFeishuChannel: (body: unknown) =>
    request<{ ok: boolean }>('/api/channels/feishu', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  testFeishuChannel: () =>
    request<{ ok: boolean; botName?: string; error?: string }>('/api/channels/feishu/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /* ------------------------- V8：语音代理 ------------------------- */

  /** V8：语音转写（base64 音频 → 文本）。 */
  transcribeVoice: (body: {
    base64: string;
    mime?: string;
    filename?: string;
    lang?: string;
  }) =>
    request<{ text: string; providerId: string; model: string }>('/api/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** V8：语音合成（返回音频 Blob）。 */
  speakVoice: (body: { text: string; voice?: string; rate?: number }) =>
    requestBlobPost('/api/voice/speak', body),

  /* ------------------------- V8：飞书云文档 ------------------------- */

  /** V8：列出飞书云空间文件。 */
  listFeishuDocs: (params: { folderToken?: string; pageToken?: string } = {}) => {
    const search = new URLSearchParams();
    if (params.folderToken) search.set('folderToken', params.folderToken);
    if (params.pageToken) search.set('pageToken', params.pageToken);
    const query = search.toString();
    return request<FeishuDocListResponse>(`/api/feishu/docs${query ? `?${query}` : ''}`);
  },

  /** V8：读取飞书云文档正文。 */
  readFeishuDoc: (token: string) =>
    request<FeishuDocContent>(`/api/feishu/docs/${encodeURIComponent(token)}`),

  /** V8：把飞书云文档导入为本地附件。 */
  importFeishuDoc: (token: string, name?: string) =>
    request<AttachmentRef>('/api/feishu/docs/import', {
      method: 'POST',
      body: JSON.stringify({ token, ...(name ? { name } : {}) }),
    }),

  /** V8：把本地附件导出为飞书云文档。 */
  exportFeishuDoc: (attachmentId: string, title?: string) =>
    request<{ documentId: string; url?: string }>('/api/feishu/docs/export', {
      method: 'POST',
      body: JSON.stringify({ attachmentId, ...(title ? { title } : {}) }),
    }),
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
