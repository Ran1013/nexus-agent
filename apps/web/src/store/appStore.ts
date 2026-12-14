import { create } from 'zustand';
import type {
  CronTask,
  DraftDetail,
  McpServerConfig,
  MemoryDocument,
  MemoryScope,
  MemoryVersion,
  PermissionPreset,
  ProviderView,
  RuntimeStreamEvent,
  SessionEnvironment,
  SessionSearchHit,
  SessionSummary,
  SessionView,
  Settings,
  SkillSummary,
  SshProfileView,
  SubagentRecord,
  ToolStepView,
} from '@nexus/protocol';
import {
  api,
  clearToken,
  consumeTokenFromLocation,
  openSessionStream,
  readToken,
  writeToken,
} from '../api';
import { isDesktopRuntime } from '../lib/desktop';

export type NavKey = 'chat' | 'memory' | 'cron' | 'capabilities' | 'settings';

export interface Toast {
  id: number;
  kind: 'error' | 'success' | 'info';
  text: string;
}

/** V9：子任务事件日志条目（与后端 `SubagentEventsResponse` 对齐）。 */
export interface SubagentEventView {
  type: string;
  step: number;
  toolName: string | null;
  message: string;
  status: string;
  timestamp: string;
}

export interface StreamBuffer {
  turnId: string;
  text: string;
  reasoning: string;
  tools: ToolStepView[];
}

export interface ModelFormState {
  id: string;
  name: string;
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  models: string;
  /** 模型 ID -> 视觉识图开关（undefined 表示按模型名自动推断）。 */
  vision: Record<string, boolean>;
}

export interface McpFormState {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command: string;
  args: string;
  url: string;
  env: string;
}

export interface CronFormState {
  name: string;
  cronExpr: string;
  prompt: string;
  workspacePath: string;
  permissionPreset: PermissionPreset;
  enabled: boolean;
}

const emptyModelForm: ModelFormState = {
  id: '',
  name: '',
  protocol: 'openai',
  baseUrl: '',
  apiKey: '',
  models: '',
  vision: {},
};

const emptyMcpForm: McpFormState = {
  name: '',
  transport: 'stdio',
  command: '',
  args: '',
  url: '',
  env: '',
};

const emptyCronForm: CronFormState = {
  name: '',
  cronExpr: '',
  prompt: '',
  workspacePath: '',
  permissionPreset: 'workspace-write',
  enabled: true,
};

export interface AppState {
  boot: 'booting' | 'need-token' | 'ready';
  bootError: string | null;
  hasToken: boolean;
  daemonVersion: string | null;
  /** V12：是否运行在 Tauri 桌面宿主内（影响文案与外部链接行为）。 */
  desktopMode: boolean;

  nav: NavKey;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  view: SessionView | null;
  stream: StreamBuffer | null;
  connected: boolean;
  sseError: string | null;

  providers: ProviderView[];
  skills: SkillSummary[];
  mcpServers: McpServerConfig[];
  cronTasks: CronTask[];
  settings: Settings | null;

  /* V11：首次启动引导向导是否处于展示中。 */
  onboardingVisible: boolean;

  /* V4：远程 SSH 主机档案 */
  sshProfiles: SshProfileView[];

  /** V4：「变更与回滚」抽屉开关。 */
  changesDrawerOpen: boolean;
  /** V4：抽屉打开时应直接定位的检查点 id。 */
  changesDrawerCheckpointId: string | null;

  /* V9：后台并行子任务看板 */
  /** 当前会话的全部子任务记录。 */
  subagents: SubagentRecord[];
  /** 展开查看的事件日志（按子任务 id 索引）。 */
  subagentEvents: Record<string, SubagentEventView[]>;
  /** 当前展开的子任务 id。 */
  expandedSubagentId: string | null;
  /** 子任务看板抽屉开关。 */
  subagentsDrawerOpen: boolean;

  /* V2：三层记忆与草稿 */
  memoryLayers: { user: MemoryDocument; global: MemoryDocument; project: MemoryDocument } | null;
  knownProjects: { projectHash: string; workspaceRoot: string; updatedAt: string | null }[];
  memoryVersions: MemoryVersion[];
  memoryWorkspace: string;
  /** V10：三层记忆中的全部 `#标签`（标签筛选芯片栏）。 */
  memoryTags: string[];
  /** V10：当前生效的标签筛选（空串 = 不筛选）。 */
  memoryTag: string;
  drafts: DraftDetail[];
  searchHits: SessionSearchHit[];

  toasts: Toast[];
  busy: boolean;

  modelForm: ModelFormState | null;
  mcpForm: McpFormState | null;
  cronForm: CronFormState | null;
  cronEditingId: string | null;

  bootstrap: () => Promise<void>;
  signIn: (token: string) => Promise<boolean>;
  signOut: () => void;
  pushToast: (kind: Toast['kind'], text: string) => void;
  dismissToast: (id: number) => void;

  navigate: (nav: NavKey) => void;
  refreshSessions: () => Promise<void>;
  createSession: (
    mode: 'chat' | 'build',
    workspacePath?: string,
    environment?: SessionEnvironment,
  ) => Promise<void>;
  openSession: (sessionId: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  submit: (
    content: string,
    attachmentIds?: string[],
    inputMode?: 'text' | 'voice',
  ) => Promise<void>;
  stop: () => Promise<void>;
  respondApproval: (decision: 'allowed-once' | 'rejected', note?: string) => Promise<void>;
  respondQuestion: (answer: string | string[]) => Promise<void>;
  respondPlan: (decision: 'approve' | 'revise', feedback?: string) => Promise<void>;
  switchModel: (providerId: string, modelId: string) => Promise<void>;
  switchPermission: (preset: PermissionPreset) => Promise<void>;

  loadModels: () => Promise<void>;
  /** V5：保存某个 Provider 的模型单价（USD / 100 万 Token）。 */
  saveProviderPrices: (provider: ProviderView) => Promise<void>;
  loadSkills: () => Promise<void>;
  loadMcp: () => Promise<void>;
  loadCron: () => Promise<void>;
  loadSettings: () => Promise<void>;
  /* V11：重新打开 / 完成首次启动引导向导。 */
  openOnboarding: () => void;
  completeOnboarding: () => Promise<void>;
  loadSshProfiles: () => Promise<void>;
  openChangesDrawer: (checkpointId?: string) => void;
  closeChangesDrawer: () => void;
  /* V9：子任务看板 */
  loadSubagents: () => Promise<void>;
  openSubagentEvents: (subSessionId: string) => Promise<void>;
  closeSubagentEvents: () => void;
  cancelSubagent: (subSessionId: string) => Promise<boolean>;
  cleanupSubagentWorktree: (subSessionId: string) => Promise<{ ok: boolean; message: string }>;
  openSubagentsDrawer: () => void;
  closeSubagentsDrawer: () => void;
  /** 重新拉取当前会话视图（不重连 SSE，不清空流式缓冲）。 */
  refreshCurrentView: () => Promise<void>;

  setModelForm: (form: ModelFormState | null) => void;
  saveModel: () => Promise<void>;
  testModel: (providerId: string, modelId?: string) => Promise<void>;

  setMcpForm: (form: McpFormState | null) => void;
  saveMcp: () => Promise<void>;
  reloadMcp: (name: string) => Promise<void>;

  setCronForm: (form: CronFormState | null) => void;
  setCronEditingId: (id: string | null) => void;
  createCronTask: () => Promise<void>;
  updateCronTask: (id: string, patch: Partial<CronTask>) => Promise<void>;
  deleteCronTask: (id: string) => Promise<void>;
  runCronTask: (id: string) => Promise<void>;

  saveSettings: (patch: Partial<Settings>) => Promise<void>;

  /* V2：记忆与草稿 */
  loadMemory: (workspacePath?: string) => Promise<void>;
  saveMemoryLayer: (scope: MemoryScope, content: string) => Promise<void>;
  loadMemoryVersions: (scope: MemoryScope) => Promise<void>;
  rollbackMemory: (scope: MemoryScope, versionId: string) => Promise<void>;
  setMemoryWorkspace: (workspacePath: string) => void;
  /** V10：按 `#标签` 筛选记忆（空串表示取消筛选）。 */
  setMemoryTag: (tag: string) => Promise<void>;
  loadDrafts: (status?: 'pending' | 'all') => Promise<void>;
  acceptDraft: (
    id: string,
    payload?: { content?: string; targetScope?: 'user' | 'project' },
  ) => Promise<void>;
  discardDraft: (id: string) => Promise<void>;
  searchSessions: (query: string) => Promise<void>;
  /** V7：从某条消息分叉出分支会话并切换过去。 */
  forkFromMessage: (eventSeq: number) => Promise<void>;
  /** V7：把当前会话导出为脱敏 Markdown 并触发本地下载。 */
  exportCurrentSession: () => Promise<void>;
}

let toastSeq = 0;
let sseAbort: (() => void) | null = null;
let sseRetries = 0;
let sseTimer: number | null = null;

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function mergeToolSteps(messages: ToolStepView[], tools: ToolStepView[]): ToolStepView[] {
  if (tools.length === 0) return messages;
  const merged = [...messages];
  for (const tool of tools) {
    const index = merged.findIndex((item) => item.callId === tool.callId);
    if (index === -1) {
      merged.push(tool);
    } else {
      const existing = merged[index];
      if (!existing) continue;
      merged[index] = {
        ...existing,
        ...tool,
        content: tool.content || existing.content,
        args: Object.keys(tool.args).length ? tool.args : existing.args,
      };
    }
  }
  return merged;
}

export const useAppStore = create<AppState>((set, get) => {
  const report = (err: unknown) => {
    get().pushToast('error', errorText(err));
  };

  const applySessionState = (view: SessionView) => {
    const stream = get().stream;
    let messages = view.messages;
    if (stream && stream.tools.length) {
      const lastIndex = messages.length - 1;
      const last = lastIndex >= 0 ? messages[lastIndex] : undefined;
      if (last && last.role === 'assistant') {
        messages = [...messages];
        messages[lastIndex] = { ...last, toolSteps: mergeToolSteps(last.toolSteps, stream.tools) };
        view = { ...view, messages };
      }
    }
    const buffered = stream && stream.text.length > 0 ? stream.text : '';
    const lastIndex = messages.length - 1;
    const last = lastIndex >= 0 ? messages[lastIndex] : undefined;
    const alreadyPersisted =
      !!buffered && !!last && last.role === 'assistant' && last.content.includes(buffered);

    set({
      view,
      stream: alreadyPersisted ? null : get().stream,
      sessions: get().sessions.map((item) =>
        item.sessionId === view.sessionId
          ? {
              ...item,
              status: view.status,
              title: view.title,
              messageCount: view.messages.length,
              hasPendingApproval: !!view.pendingApproval,
              updatedAt: view.updatedAt,
            }
          : item,
      ),
    });
  };

  const handleEvent = (event: RuntimeStreamEvent) => {
    const state = get();
    if (event.type === 'runtime/drafts-updated') {
      void get().loadDrafts();
      if (event.pendingCount > 0) {
        get().pushToast('info', `新增 ${event.pendingCount} 份待审阅的记忆 / 技能草稿`);
      }
      return;
    }
    if (event.type === 'runtime/memory-warning') {
      get().pushToast('info', event.message || '某层长期记忆超过 8KB 上限，已按行截断');
      return;
    }
    if (event.type === 'runtime/subagent-progress') {
      // V9：子任务实时进度 → 立即刷新看板（徽章计数随之更新）
      void get().loadSubagents();
      return;
    }
    if (event.type === 'runtime/session-state') {
      applySessionState(event.view as SessionView);
      return;
    }
    if (event.type === 'runtime/text-delta') {
      const current = state.stream;
      if (current && current.turnId !== event.turnId) {
        set({ stream: { turnId: event.turnId, text: event.delta, reasoning: '', tools: [] } });
        return;
      }
      set({
        stream: current
          ? { ...current, text: current.text + event.delta }
          : { turnId: event.turnId, text: event.delta, reasoning: '', tools: [] },
      });
      return;
    }
    if (event.type === 'runtime/reasoning-delta') {
      const current = state.stream;
      if (current && current.turnId !== event.turnId) {
        set({ stream: { turnId: event.turnId, text: '', reasoning: event.delta, tools: [] } });
        return;
      }
      set({
        stream: current
          ? { ...current, reasoning: current.reasoning + event.delta }
          : { turnId: event.turnId, text: '', reasoning: event.delta, tools: [] },
      });
      return;
    }
    if (event.type === 'runtime/tool-progress') {
      const current = state.stream;
      const tools = current ? [...current.tools] : [];
      const index = tools.findIndex((item) => item.callId === event.callId);
      const step: ToolStepView =
        index >= 0
          ? {
              ...(tools[index] as ToolStepView),
              status: event.phase === 'end' ? (event.isError ? 'error' : 'done') : 'running',
              content:
                event.phase === 'end' && event.detail
                  ? event.detail
                  : event.detail ?? (tools[index]?.content ?? ''),
              durationMs: event.durationMs ?? tools[index]?.durationMs,
              isError: event.isError ?? tools[index]?.isError ?? false,
            }
          : {
              callId: event.callId,
              name: event.name,
              args: {},
              status: event.phase === 'end' ? (event.isError ? 'error' : 'done') : 'running',
              content: event.detail ?? '',
              isError: event.isError ?? false,
              durationMs: event.durationMs,
            };
      if (index >= 0) tools[index] = step;
      else tools.push(step);
      set({ stream: { turnId: event.turnId, text: current?.text ?? '', reasoning: current?.reasoning ?? '', tools } });
    }
  };

  const connect = (sessionId: string) => {
    if (sseAbort) sseAbort();
    if (sseTimer !== null) {
      window.clearTimeout(sseTimer);
      sseTimer = null;
    }
    sseAbort = openSessionStream(sessionId, {
      onEvent: handleEvent,
      onOpen: () => {
        sseRetries = 0;
        set({ connected: true, sseError: null });
      },
      onError: (err) => {
        set({ connected: false, sseError: errorText(err) });
        if (sseRetries >= 5) {
          set({
            sseError: `事件流连接失败（已重试 ${sseRetries} 次）：${errorText(err)}`,
          });
          return;
        }
        const delay = Math.min(8000, 500 * 2 ** sseRetries);
        sseRetries += 1;
        sseTimer = window.setTimeout(() => {
          if (get().activeSessionId === sessionId) connect(sessionId);
        }, delay);
      },
    });
  };

  return {
    boot: 'booting',
    bootError: null,
    hasToken: false,
    daemonVersion: null,
    desktopMode: false,

    nav: 'chat',
    sessions: [],
    activeSessionId: null,
    view: null,
    stream: null,
    connected: false,
    sseError: null,

    providers: [],
    skills: [],
    mcpServers: [],
    cronTasks: [],
    settings: null,
    onboardingVisible: false,
    sshProfiles: [],
    changesDrawerOpen: false,
    changesDrawerCheckpointId: null,
    subagents: [],
    subagentEvents: {},
    expandedSubagentId: null,
    subagentsDrawerOpen: false,

    memoryLayers: null,
    knownProjects: [],
    memoryVersions: [],
    memoryWorkspace: '',
    memoryTags: [],
    memoryTag: '',
    drafts: [],
    searchHits: [],

    toasts: [],
    busy: false,

    modelForm: null,
    mcpForm: null,
    cronForm: null,
    cronEditingId: null,

    async bootstrap() {
      // 桌面端通过 `#token=` 传参：取出后立刻清掉 hash，令牌不进历史记录。
      const hashToken = consumeTokenFromLocation({
        hash: window.location.hash,
        pathname: window.location.pathname,
        search: window.location.search,
        replaceState: (data, unused, url) => window.history.replaceState(data, unused, url),
      });
      if (hashToken) writeToken(hashToken);
      set({ desktopMode: isDesktopRuntime() });
      const token = readToken();
      if (!token) {
        set({ boot: 'need-token', hasToken: false });
        return;
      }
      const ok = await get().signIn(token);
      if (!ok) set({ boot: 'need-token', hasToken: false });
    },

    async signIn(token) {
      writeToken(token);
      try {
        const health = await api.health();
        set({ daemonVersion: health.version, hasToken: true, boot: 'ready', bootError: null });
      } catch (err) {
        clearToken();
        set({
          boot: 'need-token',
          hasToken: false,
          bootError: errorText(err),
        });
        return false;
      }
      await Promise.all([
        get().refreshSessions(),
        get().loadModels(),
        get().loadSkills(),
        get().loadMcp(),
        get().loadCron(),
        get().loadSettings(),
      ]);
      // V11：既没有配置任何模型提供方、也没完成过引导时，展示首次启动向导。
      const state = get();
      const needsOnboarding =
        state.providers.length === 0 &&
        state.settings?.onboardingCompleted !== true;
      if (needsOnboarding) set({ onboardingVisible: true });
      return true;
    },

    signOut() {
      clearToken();
      if (sseAbort) sseAbort();
      sseAbort = null;
      set({
        boot: 'need-token',
        hasToken: false,
        view: null,
        stream: null,
        activeSessionId: null,
        sessions: [],
        connected: false,
      });
    },

    pushToast(kind, text) {
      toastSeq += 1;
      const id = toastSeq;
      set((state) => ({ toasts: [...state.toasts, { id, kind, text }] }));
      window.setTimeout(() => {
        get().dismissToast(id);
      }, kind === 'error' ? 8000 : 3500);
    },

    dismissToast(id) {
      set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }));
    },

    navigate(nav) {
      set({ nav });
    },

    async refreshSessions() {
      try {
        const sessions = await api.listSessions();
        set({ sessions });
      } catch (err) {
        report(err);
      }
    },

    async createSession(mode, workspacePath, environment) {
      set({ busy: true });
      try {
        const created = await api.createSession({
          mode,
          ...(workspacePath ? { workspacePath } : {}),
          ...(environment ? { environment } : {}),
        });
        await get().refreshSessions();
        set({
          activeSessionId: created.sessionId,
          view: created,
          stream: null,
          nav: 'chat',
        });
        connect(created.sessionId);
      } catch (err) {
        report(err);
      } finally {
        set({ busy: false });
      }
    },

    async forkFromMessage(eventSeq) {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        get().pushToast('error', '当前没有打开的会话');
        return;
      }
      set({ busy: true });
      try {
        const forked = await api.forkSession(sessionId, { atEventSeq: eventSeq });
        await get().refreshSessions();
        set({
          activeSessionId: forked.sessionId,
          view: forked,
          stream: null,
          nav: 'chat',
        });
        connect(forked.sessionId);
        get().pushToast('success', `已创建分支会话：${forked.sessionId}`);
      } catch (err) {
        report(err);
      } finally {
        set({ busy: false });
      }
    },

    async exportCurrentSession() {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        get().pushToast('error', '当前没有打开的会话');
        return;
      }
      try {
        const markdown = await api.exportSessionMarkdown(sessionId);
        const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `nexus-session-${sessionId}.md`;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        URL.revokeObjectURL(url);
        get().pushToast('success', '已导出 Markdown 复盘报告');
      } catch (err) {
        report(err);
      }
    },

    async openSession(sessionId) {
      if (sseAbort) sseAbort();
      sseAbort = null;
      set({ activeSessionId: sessionId, view: null, stream: null, connected: false });
      try {
        const view = await api.getSession(sessionId);
        set({ view });
        connect(sessionId);
      } catch (err) {
        report(err);
      }
    },

    async deleteSession(sessionId) {
      try {
        await api.deleteSession(sessionId);
        if (get().activeSessionId === sessionId) {
          if (sseAbort) sseAbort();
          sseAbort = null;
          set({ activeSessionId: null, view: null, stream: null, connected: false });
        }
        await get().refreshSessions();
        get().pushToast('success', '会话已删除');
      } catch (err) {
        report(err);
      }
    },

    async submit(content, attachmentIds, inputMode) {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        get().pushToast('error', '请先打开一个会话');
        return;
      }
      try {
        await api.submit(sessionId, content, attachmentIds ?? [], inputMode ?? 'text');
      } catch (err) {
        report(err);
      }
    },

    async stop() {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      try {
        await api.stop(sessionId);
        get().pushToast('info', '已请求中止当前轮次');
      } catch (err) {
        report(err);
      }
    },

    async respondApproval(decision, note) {
      const view = get().view;
      if (!view?.pendingApproval) return;
      try {
        await api.approve(view.sessionId, view.pendingApproval.approvalId, decision, note);
        set({ view: { ...view, pendingApproval: null } });
      } catch (err) {
        report(err);
      }
    },

    async respondQuestion(answer) {
      const view = get().view;
      if (!view?.pendingQuestion) return;
      try {
        await api.answerQuestion(view.sessionId, view.pendingQuestion.questionId, answer);
        set({ view: { ...view, pendingQuestion: null } });
      } catch (err) {
        report(err);
      }
    },

    async respondPlan(decision, feedback) {
      const view = get().view;
      if (!view) return;
      try {
        await api.planDecision(view.sessionId, decision, feedback);
        set({
          view: {
            ...view,
            plan: {
              ...view.plan,
              phase: decision === 'approve' ? 'active' : 'reviewing',
              ...(feedback ? { feedback } : {}),
            },
          },
        });
      } catch (err) {
        report(err);
      }
    },

    async switchModel(providerId, modelId) {
      await get().submit(`/model ${providerId}/${modelId}`);
    },

    async switchPermission(preset) {
      await get().submit(`/permissions ${preset}`);
    },

    async saveProviderPrices(provider) {
      try {
        await api.upsertModel({
          id: provider.id,
          name: provider.name,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          models: provider.models.map((model) => ({
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
            supportsTools: model.supportsTools,
            supportsReasoning: model.supportsReasoning,
            supportsVision: model.supportsVision,
            inputPricePer1M: model.inputPricePer1M,
            outputPricePer1M: model.outputPricePer1M,
            cacheReadPricePer1M: model.cacheReadPricePer1M,
            cacheWritePricePer1M: model.cacheWritePricePer1M,
          })),
        });
        await get().loadModels();
        get().pushToast('success', '模型单价已保存');
      } catch (err) {
        report(err);
      }
    },

    async loadModels() {
      try {
        const { providers } = await api.listModels();
        set({ providers });
      } catch (err) {
        report(err);
      }
    },

    async loadSkills() {
      try {
        set({ skills: await api.listSkills() });
      } catch (err) {
        report(err);
      }
    },

    async loadMcp() {
      try {
        const { servers } = await api.listMcp();
        set({ mcpServers: servers });
      } catch (err) {
        report(err);
      }
    },

    async loadCron() {
      try {
        const { tasks } = await api.listCron();
        set({ cronTasks: tasks });
      } catch (err) {
        report(err);
      }
    },

    /* --------------------------- V9 子任务看板 --------------------------- */

    async loadSubagents() {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        set({ subagents: [] });
        return;
      }
      try {
        const { subagents } = await api.listSubagents(sessionId);
        set({ subagents });
      } catch {
        /* 看板刷新失败不影响主流程 */
      }
    },

    async openSubagentEvents(subSessionId) {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      set({ expandedSubagentId: subSessionId });
      try {
        const response = await api.subagentEvents(sessionId, subSessionId);
        set((state) => ({
          subagentEvents: { ...state.subagentEvents, [subSessionId]: response.events },
        }));
      } catch {
        /* 事件日志读取失败不影响主流程 */
      }
    },

    closeSubagentEvents() {
      set({ expandedSubagentId: null });
    },

    async cancelSubagent(subSessionId) {
      const sessionId = get().activeSessionId;
      if (!sessionId) return false;
      const result = await api.cancelSubagent(sessionId, subSessionId);
      await get().loadSubagents();
      return result.ok;
    },

    async cleanupSubagentWorktree(subSessionId) {
      const sessionId = get().activeSessionId;
      if (!sessionId) return { ok: false, message: '没有活动会话' };
      const result = await api.cleanupSubagentWorktree(sessionId, subSessionId);
      await get().loadSubagents();
      return result;
    },

    openSubagentsDrawer() {
      set({ subagentsDrawerOpen: true });
      void get().loadSubagents();
    },

    closeSubagentsDrawer() {
      set({ subagentsDrawerOpen: false });
    },

    openChangesDrawer(checkpointId) {
      set({ changesDrawerOpen: true, changesDrawerCheckpointId: checkpointId ?? null });
    },

    closeChangesDrawer() {
      set({ changesDrawerOpen: false, changesDrawerCheckpointId: null });
    },

    async refreshCurrentView() {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      try {
        const view = await api.getSession(sessionId);
        set({ view });
      } catch (err) {
        report(err);
      }
    },

    async loadSshProfiles() {
      try {
        const { profiles } = await api.listSshProfiles();
        set({ sshProfiles: profiles });
      } catch (err) {
        report(err);
      }
    },

    async loadSettings() {
      try {
        set({ settings: await api.getSettings() });
      } catch (err) {
        report(err);
      }
    },

    openOnboarding() {
      set({ onboardingVisible: true });
    },

    async completeOnboarding() {
      try {
        const next = await api.updateSettings({ onboardingCompleted: true });
        set({ settings: next, onboardingVisible: false });
        get().pushToast('success', '引导已完成');
      } catch (err) {
        report(err);
      }
    },

    setModelForm(form) {
      set({ modelForm: form });
    },

    async saveModel() {
      const form = get().modelForm;
      if (!form) return;
      if (!form.id.trim() || !form.name.trim() || !form.baseUrl.trim()) {
        get().pushToast('error', 'ID、名称与 Base URL 均为必填');
        return;
      }
      try {
        await api.upsertModel({
          id: form.id.trim(),
          name: form.name.trim(),
          protocol: form.protocol,
          baseUrl: form.baseUrl.trim(),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
          models: form.models
            .split(/[\n,]+/)
            .map((item) => item.trim())
            .filter(Boolean)
            .map((id) => ({
              id,
              ...(form.vision[id] === undefined ? {} : { supportsVision: form.vision[id] }),
            })),
        });
        set({ modelForm: null });
        await get().loadModels();
        get().pushToast('success', '模型配置已保存');
      } catch (err) {
        report(err);
      }
    },

    async testModel(providerId, modelId) {
      try {
        const res = await api.testModel({
          providerId,
          ...(modelId ? { modelId } : {}),
        });
        const message =
          (res && typeof res === 'object' ? res.message ?? res.error : undefined) ??
          (res && typeof res === 'object' && res.ok === false ? '连接失败' : '连接正常');
        get().pushToast(res && typeof res === 'object' && res.ok === false ? 'error' : 'success', message);
      } catch (err) {
        report(err);
      }
    },

    setMcpForm(form) {
      set({ mcpForm: form });
    },

    async saveMcp() {
      const form = get().mcpForm;
      if (!form) return;
      if (!form.name.trim()) {
        get().pushToast('error', 'MCP 服务器名称为必填');
        return;
      }
      const payload = {
        name: form.name.trim(),
        transport: form.transport,
        ...(form.transport === 'stdio'
          ? {
              command: form.command.trim(),
              args: form.args.split(/\s+/).filter(Boolean),
              env: parseKeyValueLines(form.env),
            }
          : { url: form.url.trim(), headers: parseKeyValueLines(form.env) }),
        enabled: true,
      };
      try {
        await api.upsertMcp(payload);
        set({ mcpForm: null });
        await get().loadMcp();
        get().pushToast('success', 'MCP 配置已保存');
      } catch (err) {
        report(err);
      }
    },

    async reloadMcp(name) {
      try {
        await api.reloadMcp(name);
        await get().loadMcp();
        get().pushToast('success', `${name} 已重载`);
      } catch (err) {
        report(err);
      }
    },

    setCronForm(form) {
      set({ cronForm: form });
    },

    setCronEditingId(id) {
      set({ cronEditingId: id });
    },

    async createCronTask() {
      const form = get().cronForm;
      if (!form) return;
      if (!form.name.trim() || !form.cronExpr.trim() || !form.prompt.trim()) {
        get().pushToast('error', '名称、Cron 表达式与提示词均为必填');
        return;
      }
      try {
        await api.createCron({
          name: form.name.trim(),
          cronExpr: form.cronExpr.trim(),
          prompt: form.prompt.trim(),
          workspacePath: form.workspacePath.trim() || null,
          permissionPreset: form.permissionPreset,
          enabled: form.enabled,
        });
        set({ cronForm: null });
        await get().loadCron();
        get().pushToast('success', '定时任务已创建');
      } catch (err) {
        report(err);
      }
    },

    async updateCronTask(id, patch) {
      try {
        await api.updateCron(id, patch);
        await get().loadCron();
      } catch (err) {
        report(err);
      }
    },

    async deleteCronTask(id) {
      try {
        await api.deleteCron(id);
        await get().loadCron();
        get().pushToast('success', '定时任务已删除');
      } catch (err) {
        report(err);
      }
    },

    async runCronTask(id) {
      try {
        await api.runCron(id);
        await get().loadCron();
        get().pushToast('success', '已触发立即运行');
      } catch (err) {
        report(err);
      }
    },

    async saveSettings(patch) {
      try {
        const next = await api.updateSettings(patch);
        set({ settings: next });
        get().pushToast('success', '设置已保存');
      } catch (err) {
        report(err);
      }
    },

    /* --------------------------- V2 记忆与草稿 --------------------------- */

    async loadMemory(workspacePath) {
      try {
        const overview = await api.listMemory(workspacePath, get().memoryTag || undefined);
        set({
          memoryLayers: overview.layers,
          knownProjects: overview.knownProjects ?? [],
          memoryTags: overview.tags ?? [],
        });
      } catch (err) {
        report(err);
      }
    },

    /**
     * V10：按标签筛选记忆。
     *
     * 切换标签后立即重新拉取三层记忆（服务端按标签过滤行），
     * 并同步刷新标签列表（筛选后可见的标签集合可能变化）。
     */
    async setMemoryTag(tag) {
      set({ memoryTag: tag });
      await get().loadMemory(get().memoryWorkspace || undefined);
    },

    async saveMemoryLayer(scope, content) {
      try {
        await api.saveMemory({ scope, content, workspacePath: get().memoryWorkspace || undefined });
        await get().loadMemory(get().memoryWorkspace || undefined);
        await get().loadMemoryVersions(scope);
        get().pushToast('success', '记忆已保存（已自动生成历史快照）');
      } catch (err) {
        report(err);
      }
    },

    async loadMemoryVersions(scope) {
      try {
        const { versions } = await api.listMemoryVersions(scope, get().memoryWorkspace || undefined);
        set({ memoryVersions: versions });
      } catch (err) {
        report(err);
      }
    },

    async rollbackMemory(scope, versionId) {
      try {
        await api.rollbackMemory({
          scope,
          versionId,
          workspacePath: get().memoryWorkspace || undefined,
        });
        await get().loadMemory(get().memoryWorkspace || undefined);
        await get().loadMemoryVersions(scope);
        get().pushToast('success', '已回滚到所选版本');
      } catch (err) {
        report(err);
      }
    },

    setMemoryWorkspace(workspacePath) {
      set({ memoryWorkspace: workspacePath });
      void get().loadMemory(workspacePath || undefined);
    },

    async loadDrafts(status = 'all') {
      try {
        const { drafts } = await api.listDrafts(status);
        set({ drafts });
      } catch (err) {
        report(err);
      }
    },

    async acceptDraft(id, payload) {
      try {
        const result = await api.acceptDraft(id, payload ?? {});
        await get().loadDrafts();
        await get().loadMemory(get().memoryWorkspace || undefined);
        get().pushToast('success', `草稿已采纳并落盘：${result.path}`);
      } catch (err) {
        report(err);
      }
    },

    async discardDraft(id) {
      try {
        await api.discardDraft(id);
        await get().loadDrafts();
        get().pushToast('success', '草稿已丢弃');
      } catch (err) {
        report(err);
      }
    },

    async searchSessions(query) {
      const keyword = query.trim();
      if (!keyword) {
        set({ searchHits: [] });
        return;
      }
      try {
        const { hits } = await api.searchSessions(keyword, 10);
        set({ searchHits: hits });
      } catch (err) {
        report(err);
      }
    },
  };
});

export { emptyModelForm, emptyMcpForm, emptyCronForm };

export function parseKeyValueLines(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    result[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return result;
}
