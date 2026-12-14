import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  ApprovalDecisionRequestSchema,
  BrowserConfigRequestSchema,
  CheckpointStoreStatusSchema,
  CreateSessionRequestSchema,
  CronUpsertSchema,
  DraftAcceptRequestSchema,
  FeishuChannelUpdateRequestSchema,
  McpServerUpsertSchema,
  MemoryRollbackRequestSchema,
  MemorySaveRequestSchema,
  MemoryScopeSchema,
  PlanDecisionRequestSchema,
  ProviderUpsertRequestSchema,
  QuestionAnswerRequestSchema,
  RollbackRequestSchema,
  SettingsSchema,
  SkillImportRequestSchema,
  SkillToggleRequestSchema,
  SkillUpsertRequestSchema,
  ExtendBudgetRequestSchema,
  UsageSummaryResponseSchema,
  SessionBudgetSnapshotSchema,
  SshProfileSchema,
  SubmitRequestSchema,
  ForkSessionRequestSchema,
  CreateKnowledgeCollectionRequestSchema,
  FeishuDocImportRequestSchema,
  FeishuDocExportRequestSchema,
  TestModelRequestSchema,
  WebToolsTestRequestSchema,
  WebToolsUpdateRequestSchema,
  WebhookCreateRequestSchema,
  WebhookUpdateRequestSchema,
  type FeishuChannelView,
  type ProviderView,
  type WebToolsConfig,
  type WebToolsConfigView,
} from '@nexus/protocol';
import type { HarnessHost } from '@nexus/core';
import { NexusError, SecretSealer, effectiveProvider } from '@nexus/core';
import type { PublicHttpClient } from '@nexus/core';
import { createAuthMiddleware } from './auth.js';

export interface AppOptions {
  host: HarnessHost;
  token: string;
  /** 实际监听端口（可动态回填）。 */
  getPort: () => number;
  /** Web 前端构建产物目录（存在则托管）。 */
  staticDir?: string;
  version?: string;
  /**
   * 额外允许的 Origin（与 `NEXUS_EXTRA_ORIGINS` 合并）。
   *
   * V12：桌面端通过环境变量 `NEXUS_DESKTOP_MODE=1` 放行 Tauri 的 Origin。
   */
  extraOrigins?: string[];
  /** 是否处于桌面端模式（放行 Tauri Origin）。 */
  desktopMode?: boolean;
  /**
   * 注入的公网 HTTP 客户端（仅 `POST /api/web-tools/test` 使用）。
   * 测试用它离线模拟 401 / 500 等错误状态码；生产环境留空即可。
   */
  webHttpClient?: PublicHttpClient;
}

function toProviderView(provider: {
  id: string;
  name: string;
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  models: unknown[];
  enabled: boolean;
  apiKey?: string;
}): ProviderView {
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    models: provider.models as ProviderView['models'],
    enabled: provider.enabled,
    hasApiKey: Boolean(provider.apiKey),
    maskedApiKey: SecretSealer.mask(provider.apiKey),
  };
}

/** 把 env / headers 的每个值掩码化，绝不返回明文密钥。 */
function maskRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, SecretSealer.mask(value) ?? '***']),
  );
}

/**
 * 构造 `Content-Disposition: attachment` 响应头（RFC 5987）。
 *
 * 安全红线：文档附件必须以附件形式下载，绝不允许浏览器内联渲染。
 * 文件名同时给出 ASCII 兜底与 UTF-8 百分号编码，避免中文名乱码与头部注入。
 */
export function contentDispositionAttachment(filename: string): string {
  const fallback = filename
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 120);
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback || 'download'}"; filename*=UTF-8''${encoded}`;
}

/** 把查询参数安全地转成 number（缺省或非法返回 undefined）。 */
function toOptionalNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 把联网配置转换为对外视图：**绝不返回明文 apiKey**。
 *
 * 安全红线（P0-1）：`writeWebConfig` 返回的是含明文密钥的 `WebToolsConfig`，
 * 任何 HTTP 响应都不得直接回显它，只能经过本函数脱敏。
 */
export function toWebToolsView(config: WebToolsConfig): WebToolsConfigView {
  return {
    fetchEnabled: config.fetchEnabled,
    searchEnabled: config.searchEnabled,
    activeProvider: config.activeProvider,
    providers: {
      tavily: {
        hasApiKey: Boolean(config.providers.tavily.apiKey),
        maskedApiKey: SecretSealer.mask(config.providers.tavily.apiKey),
      },
      brave: {
        hasApiKey: Boolean(config.providers.brave.apiKey),
        maskedApiKey: SecretSealer.mask(config.providers.brave.apiKey),
      },
      bocha: {
        hasApiKey: Boolean(config.providers.bocha.apiKey),
        maskedApiKey: SecretSealer.mask(config.providers.bocha.apiKey),
      },
      duckduckgo: {
        endpoint: config.providers.duckduckgo.endpoint ?? 'https://html.duckduckgo.com/html/',
      },
    },
    effectiveSearchProvider: effectiveProvider(config),
  };
}

/**
 * 合并「前端回传的掩码值」与「磁盘上的真实值」。
 *
 * GET /api/mcp 返回的是掩码（如 `***9999`），前端 / CLI 编辑保存时会把掩码原样回传；
 * 若直接落盘，真实密钥就会被覆盖成 `***9999`，MCP Server 随之失效。
 * 因此这里识别掩码并保留旧真实值。
 */
function mergeSecretValues(
  incoming: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = { ...(existing ?? {}) };
  if (!incoming) return out;
  for (const [key, value] of Object.entries(incoming)) {
    const previous = existing?.[key];
    if (previous !== undefined && (value === '***' || value === SecretSealer.mask(previous))) {
      out[key] = previous;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * 合并单个密钥：前端回传掩码值时保留磁盘上的真实密钥。
 */
function mergeSecretValue(
  incoming: string | undefined,
  existing: string | undefined,
): string | undefined {
  if (incoming === undefined) return existing;
  if (existing !== undefined && (incoming === '***' || incoming === SecretSealer.mask(existing))) {
    return existing;
  }
  return incoming;
}

export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  const { host } = options;

  /**
   * 健康探针。
   *
   * V12：桌面端（Rust 宿主）用它判断本地引擎是否就绪，因此必须包含 `port`；
   * **绝不返回 token**（探针不需要鉴权，不能泄露访问令牌）。
   */
  app.get('/api/health', (c) =>
    c.json({
      ok: true as const,
      version: options.version ?? '1.0.0',
      pid: process.pid,
      port: options.getPort(),
      startedAt: new Date().toISOString(),
    }),
  );

  /* ---------------------- V10 入站 Webhook（不走 Bearer 鉴权） ---------------------- */

  /**
   * 入站 Webhook 触发端点。
   *
   * 安全红线（与 `/api/*` 的 Bearer 鉴权**完全独立**）：
   * - 不走 Bearer 中间件：外部系统没有本地 token，鉴权靠 HMAC 签名；
   * - 必须带 `X-Nexus-Signature: sha256=<hex>` 与 `X-Nexus-Timestamp`；
   * - 签名用 `crypto.timingSafeEqual` 定长比较；
   * - 时间戳 ±5 分钟窗口防重放；
   * - 请求体 256 KB 上限；
   * - 单 hook 每分钟限流。
   *
   * 本路由必须注册在 `app.use('/api/*')` **之前**：Hono 按注册顺序匹配，
   * 先注册才能真正绕开 Bearer 中间件。
   */
  app.post('/api/webhooks/inbound/:hookId', async (c) => {
    const hookId = c.req.param('hookId');
    const rawBody = await c.req.text();
    const signature = c.req.header('x-nexus-signature');
    const timestamp = c.req.header('x-nexus-timestamp');

    const verdict = await host.webhooks.verifyInbound({
      hookId,
      rawBody,
      signature,
      timestamp,
    });
    if (!verdict.ok) {
      // 状态码语义：限流 429、体积超限 413、其余一律 401（不泄露 hook 是否存在之外的信息）
      const status =
        verdict.reason === 'rate_limited'
          ? 429
          : verdict.reason === 'body_too_large'
            ? 413
            : 401;
      return c.json({ error: verdict.message, reason: verdict.reason }, status);
    }

    let payload: unknown = null;
    try {
      payload = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      payload = rawBody;
    }

    try {
      const record = await host.triggerWebhook(verdict.hook, payload);
      return c.json({ ok: true, runId: record.runId, taskId: record.taskId }, 202);
    } catch (err) {
      return c.json({ error: `触发失败：${(err as Error).message}` }, 500);
    }
  });

  app.use(
    '/api/*',
    createAuthMiddleware({
      token: options.token,
      getPort: options.getPort,
      extraOrigins: options.extraOrigins,
      desktopMode: options.desktopMode,
      env: process.env,
    }),
  );
  /* --------------------------- 会话 --------------------------- */

  app.get('/api/sessions', (c) => c.json(host.listSessionSummaries()));

  /* --------------------------- 跨会话检索 --------------------------- */

  // 必须注册在 /api/sessions/:id 之前，否则会被动态路由吞掉
  app.get('/api/sessions/search', async (c) => {
    const query = (c.req.query('q') ?? '').trim();
    if (!query) return c.json({ hits: [] });
    const limitRaw = Number(c.req.query('limit') ?? 10);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 10;
    const hits = await host.searchIndex.search(query, {
      limit,
      workspaceOnly: c.req.query('workspaceOnly') === 'true',
    });
    return c.json({ hits });
  });

  app.post('/api/sessions', async (c) => {
    const body = CreateSessionRequestSchema.parse(await c.req.json().catch(() => ({})));
    // 远程 SSH 会话：主机档案必须真实存在，否则 404（绝不静默退回本地会话）
    if (body.environment?.kind === 'ssh') {
      const profile = host.config.readSshProfile(body.environment.profileId);
      if (!profile) return c.json({ error: 'SSH 主机档案不存在' }, 404);
    }
    const session = await host.createSession(body);
    return c.json(session.view(), 201);
  });

  app.get('/api/sessions/:id', (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json(session.view());
  });

  app.delete('/api/sessions/:id', async (c) => {
    const ok = await host.deleteSession(c.req.param('id'));
    if (!ok) return c.json({ error: '会话不存在' }, 404);
    return c.json({ ok: true });
  });

  /**
   * V7：会话分叉。
   *
   * 会话运行中返回 409（避免分叉出半截历史）；成功返回 201 与新会话视图。
   */
  app.post('/api/sessions/:id/fork', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    if (session.view().status === 'running') {
      return c.json({ error: '会话正在运行中，请先停止再分叉' }, 409);
    }
    const body = ForkSessionRequestSchema.parse(await c.req.json().catch(() => ({})));
    const forked = await host.forkSession(session.id, body);
    return c.json(forked.view(), 201);
  });

  /**
   * V7：导出会话为脱敏 Markdown 复盘报告。
   *
   * 安全红线：强制 `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`，
   * 浏览器绝不内联渲染（防 XSS）。
   */
  app.get('/api/sessions/:id/export', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const markdown = await host.exportSessionMarkdown(session.id);
    const filename = `${session.title || session.id}.md`.replace(/[\\/:*?"<>|]/g, '_');
    return c.text(markdown, 200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': contentDispositionAttachment(filename),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=0',
    });
  });

  app.post('/api/sessions/:id/submit', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = SubmitRequestSchema.parse(await c.req.json());
    // 附件 id 必须真实存在，否则直接报错（绝不静默吞掉用户上传的图片）
    for (const id of body.attachmentIds) {
      await host.attachmentStore.get(id);
    }
    await host.submit(session.id, body.content, {
      attachmentIds: body.attachmentIds,
      inputMode: body.inputMode,
    });
    return c.json({ ok: true });
  });

  app.post('/api/sessions/:id/stop', async (c) => {
    const stopped = await host.stopSession(c.req.param('id'));
    return c.json({ ok: stopped });
  });

  app.get('/api/sessions/:id/events', (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);

    return streamSSE(c, async (stream) => {
      const send = (data: unknown): void => {
        void stream.writeSSE({ data: JSON.stringify(data) });
      };

      let lastState = '';
      const pushState = (): void => {
        const view = session.view();
        const serialized = JSON.stringify(view);
        if (serialized === lastState) return;
        lastState = serialized;
        send({ type: 'runtime/session-state', sessionId: session.id, view });
      };

      pushState();

      const unsubscribe = session.subscribe((event) => {
        send(event);
        pushState();
      });

      let closed = false;
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });

      let ticks = 0;
      while (!closed) {
        await stream.sleep(400);
        pushState();
        ticks += 1;
        if (ticks % 40 === 0) {
          await stream.writeSSE({ event: 'ping', data: JSON.stringify({ t: Date.now() }) });
        }
      }
    });
  });

  app.post('/api/sessions/:id/approvals/:approvalId', async (c) => {
    const body = ApprovalDecisionRequestSchema.parse(await c.req.json());
    const ok = await host.decideApproval(
      c.req.param('id'),
      c.req.param('approvalId'),
      body.decision,
      body.note,
    );
    if (!ok) return c.json({ error: '审批请求不存在或已结束' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/sessions/:id/questions/:questionId', async (c) => {
    const body = QuestionAnswerRequestSchema.parse(await c.req.json());
    const ok = await host.answerQuestion(c.req.param('id'), c.req.param('questionId'), body.answer);
    if (!ok) return c.json({ error: '问题不存在或已结束' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/sessions/:id/plan/decision', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = PlanDecisionRequestSchema.parse(await c.req.json());
    const message = await host.submitPlanDecision(session, body.decision, body.feedback);
    return c.json({ ok: true, message });
  });

  /* --------------------------- 模型 --------------------------- */

  app.get('/api/models', (c) => {
    const providers = host.config.readProviders();
    return c.json({ providers: Object.values(providers).map(toProviderView) });
  });

  app.put('/api/models', async (c) => {
    const body = ProviderUpsertRequestSchema.parse(await c.req.json());
    const existing = host.config.readProviders()[body.id];
    // 掩码回传保护：前端拿到的是 `***a1b2`，直接落盘会把真实密钥覆盖掉
    const apiKey = mergeSecretValue(body.apiKey, existing?.apiKey);
    host.config.writeProvider({
      id: body.id,
      name: body.name,
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      apiKey,
      headers: body.headers ?? existing?.headers ?? {},
      models: (body.models ?? existing?.models ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        supportsTools: m.supportsTools ?? true,
        supportsReasoning: m.supportsReasoning ?? false,
        supportsVision: m.supportsVision,
        // V5：单价（USD / 100 万 Token），留空时回退内置价表
        inputPricePer1M: m.inputPricePer1M,
        outputPricePer1M: m.outputPricePer1M,
        cacheReadPricePer1M: m.cacheReadPricePer1M,
        cacheWritePricePer1M: m.cacheWritePricePer1M,
      })),
      enabled: body.enabled ?? existing?.enabled ?? true,
    });
    return c.json({ ok: true });
  });

  app.post('/api/models/test', async (c) => {
    const body = TestModelRequestSchema.parse(await c.req.json());
    const provider = host.config.readProviders()[body.providerId];
    if (!provider) return c.json({ ok: false, error: '提供方不存在' }, 404);
    const { buildProvider } = await import('@nexus/core');
    const instance = buildProvider(provider);
    const model = body.modelId ?? provider.models[0]?.id ?? '';
    try {
      const chunks: string[] = [];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      for await (const chunk of instance.streamChat(
        { model, messages: [{ role: 'user', content: 'ping' }], maxTokens: 16 },
        controller.signal,
      )) {
        if (chunk.type === 'text') chunks.push(chunk.text);
      }
      clearTimeout(timer);
      return c.json({ ok: true, output: chunks.join('').slice(0, 200) });
    } catch (err) {
      return c.json({ ok: false, error: (err as Error).message }, 200);
    }
  });

  /* --------------------------- MCP --------------------------- */

  app.get('/api/mcp', (c) => {
    const config = host.config.readMcp();
    const statuses = new Map(host.listMcpStatuses().map((s) => [s.name, s]));
    const servers = Object.values(config.mcpServers).map((server) => {
      const status = statuses.get(server.name);
      return {
        ...server,
        // 绝不返回明文密钥
        env: maskRecord(server.env),
        headers: maskRecord(server.headers),
        connected: status?.connected ?? false,
        toolCount: status?.toolCount ?? 0,
      };
    });
    return c.json({ servers });
  });

  app.put('/api/mcp', async (c) => {
    const body = McpServerUpsertSchema.parse(await c.req.json());
    const config = host.config.readMcp();
    const existing = config.mcpServers[body.name];
    config.mcpServers[body.name] = {
      name: body.name,
      transport: body.transport,
      command: body.command ?? existing?.command,
      args: body.args ?? existing?.args ?? [],
      // 未传 env / headers 时保留旧值；传了掩码值时也保留旧真实值
      env: mergeSecretValues(body.env, existing?.env),
      url: body.url ?? existing?.url,
      headers: mergeSecretValues(body.headers, existing?.headers),
      enabled: body.enabled ?? existing?.enabled ?? true,
    };
    host.config.writeMcp(config);
    await host.reloadMcpServers();
    return c.json({ ok: true, statuses: host.listMcpStatuses() });
  });

  app.post('/api/mcp/:name/reload', async (c) => {
    await host.reloadMcpServers();
    return c.json({ ok: true, statuses: host.listMcpStatuses() });
  });

  /* --------------------------- 长期记忆与草稿 --------------------------- */

  /**
   * 读取三层长期记忆。
   *
   * V10：支持 `?tag=<标签>` 过滤——只返回命中该标签的行，
   * 并一并返回全量标签列表（前端标签筛选芯片栏用）。
   */
  app.get('/api/memory', async (c) => {
    const workspacePath = c.req.query('workspacePath') || undefined;
    const tag = c.req.query('tag')?.trim() || '';
    const tags = await host.memoryStore.listTags(workspacePath);
    if (tag) {
      const filtered = await host.memoryStore.readByTag(tag, workspacePath);
      return c.json({ layers: filtered.layers, tags: filtered.tags, tag, knownProjects: await host.memoryStore.knownProjects() });
    }
    const layers = {
      user: await host.memoryStore.read('user', workspacePath),
      global: await host.memoryStore.read('global', workspacePath),
      project: await host.memoryStore.read('project', workspacePath),
    };
    return c.json({ layers, tags, knownProjects: await host.memoryStore.knownProjects() });
  });

  app.put('/api/memory', async (c) => {
    const body = MemorySaveRequestSchema.parse(await c.req.json());
    const document = await host.memoryStore.write(body.scope, body.content, {
      workspaceRoot: body.workspacePath,
    });
    return c.json({ ok: true, document });
  });

  app.get('/api/memory/versions', async (c) => {
    const scope = c.req.query('scope');
    const parsed = MemoryScopeSchema.safeParse(scope);
    if (!parsed.success) return c.json({ error: 'scope 参数非法' }, 400);
    const workspacePath = c.req.query('workspacePath') || undefined;
    const versions = await host.memoryStore.listVersions(parsed.data, workspacePath);
    return c.json({ versions });
  });

  app.post('/api/memory/rollback', async (c) => {
    const body = MemoryRollbackRequestSchema.parse(await c.req.json());
    const document = await host.memoryStore.rollback(body.scope, body.versionId, body.workspacePath);
    return c.json({ ok: true, document });
  });

  app.get('/api/drafts', async (c) => {
    const status = c.req.query('status') ?? 'all';
    const sessionId = c.req.query('sessionId');
    const drafts = await host.draftStore.list(status === 'pending' ? 'pending' : 'all');
    const filtered = sessionId ? drafts.filter((d) => d.sessionId === sessionId) : drafts;
    const details = await Promise.all(filtered.map((d) => host.draftStore.detail(d)));
    return c.json({ drafts: details });
  });

  app.post('/api/drafts/:id/accept', async (c) => {
    const body = DraftAcceptRequestSchema.parse(await c.req.json().catch(() => ({})));
    const result = await host.draftStore.accept(c.req.param('id'), {
      content: body.content,
      targetScope: body.targetScope,
    });
    return c.json({ ok: true, path: result.path, draft: result.draft });
  });

  app.post('/api/drafts/:id/discard', async (c) => {
    const draft = await host.draftStore.discard(c.req.param('id'));
    return c.json({ ok: true, draft });
  });

  /* --------------------------- 技能与设置 --------------------------- */

  /**
   * V11：技能工作台。
   *
   * 路由顺序铁律：`/api/skills/templates`、`/api/skills/import` 这类静态段
   * 必须注册在 `/api/skills/:name` **之前**，否则会被动态路由吞掉。
   */

  /** 解析当前用于扫描项目技能的工作区（取最近一个会话的工作目录）。 */
  const currentWorkspace = (): string | undefined => {
    const sessions = host.listSessions();
    return sessions[0]?.workspacePath;
  };

  app.get('/api/skills', async (c) => {
    const workspace = currentWorkspace();
    const skills = await host.refreshSkills(workspace);
    const disabled = await host.skillManager.disabledSkills();
    return c.json(
      skills.map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        path: s.path,
        enabled: !disabled.has(s.name),
      })),
    );
  });

  /** 列出内置技能模板库。 */
  app.get('/api/skills/templates', async (c) => {
    const templates = await host.skillManager.listTemplates();
    return c.json({ templates });
  });

  /** 一键安装内置模板。 */
  app.post('/api/skills/templates/:templateName/install', async (c) => {
    const templateName = c.req.param('templateName');
    const scope = (c.req.query('scope') === 'project' ? 'project' : 'user') as
      | 'user'
      | 'project';
    const workspace = c.req.query('workspacePath') ?? currentWorkspace();
    const skill = await host.skillManager.installTemplate(templateName, scope, workspace);
    await host.refreshSkills(workspace);
    return c.json({ ok: true, skill }, 201);
  });

  /** 导入技能 Markdown（完整安全校验）。 */
  app.post('/api/skills/import', async (c) => {
    const body = SkillImportRequestSchema.parse(await c.req.json().catch(() => ({})));
    const workspace = body.workspaceRoot ?? currentWorkspace();
    const skill = await host.skillManager.importMarkdown(body.markdown, body.scope, workspace);
    await host.refreshSkills(workspace);
    return c.json({ ok: true, skill }, 201);
  });

  /** 读取单个技能的完整 SKILL.md 与元数据。 */
  app.get('/api/skills/:name', async (c) => {
    const name = c.req.param('name');
    const workspace = currentWorkspace();
    const found = await host.skillManager.readBody(name, workspace);
    if (!found) return c.json({ error: '技能不存在' }, 404);
    return c.json({
      skill: found.detail,
      markdown: found.content,
      resources: found.resources,
    });
  });

  /** 新建 / 更新技能。 */
  app.put('/api/skills/:name', async (c) => {
    const name = c.req.param('name');
    const body = SkillUpsertRequestSchema.omit({ name: true }).parse(
      await c.req.json().catch(() => ({})),
    );
    const workspace = body.workspaceRoot ?? currentWorkspace();
    const skill = await host.skillManager.save({
      name,
      markdown: body.markdown,
      scope: body.scope,
      workspaceRoot: workspace,
    });
    await host.refreshSkills(workspace);
    return c.json({ ok: true, skill });
  });

  /** 技能启停。 */
  app.patch('/api/skills/:name/toggle', async (c) => {
    const name = c.req.param('name');
    const body = SkillToggleRequestSchema.parse(await c.req.json().catch(() => ({})));
    await host.skillManager.setEnabled(name, body.enabled);
    await host.refreshSkills(currentWorkspace());
    return c.json({ ok: true, name, enabled: body.enabled });
  });

  /**
   * 删除技能。
   *
   * 未显式指定 `scope` 时，先按技能实际来源定位：
   * 用户级技能在 `<stateRoot>/skills/`，项目级技能在 `<workspace>/.nexus/skills/`，
   * 两者都能删掉，不会因为默认 user 作用域而让项目级技能永远删不掉。
   */
  app.delete('/api/skills/:name', async (c) => {
    const name = c.req.param('name');
    const workspace = currentWorkspace();
    const scopeParam = c.req.query('scope');
    const scope =
      scopeParam === 'project' || scopeParam === 'user'
        ? (scopeParam as 'user' | 'project')
        : (await host.skillManager.get(name, workspace))?.source ?? 'user';
    const ok = await host.skillManager.remove(name, scope, workspace);
    if (!ok) return c.json({ error: '技能不存在' }, 404);
    await host.refreshSkills(workspace);
    return c.json({ ok: true });
  });

  /**
   * 导出技能为 `.md` 文件。
   *
   * 安全红线：必须带 `Content-Disposition: attachment`（禁止浏览器内联渲染）
   * 与 `X-Content-Type-Options: nosniff`（禁止 MIME 嗅探）。
   */
  app.get('/api/skills/:name/export', async (c) => {
    const name = c.req.param('name');
    const workspace = currentWorkspace();
    const found = await host.skillManager.readBody(name, workspace);
    if (!found) return c.json({ error: '技能不存在' }, 404);
    const filename = `${name}.md`;
    return new Response(found.content, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': contentDispositionAttachment(filename),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  });

  /** 插件挂载摘要（只读）。 */
  app.get('/api/plugins', (c) => c.json({ plugins: host.listPluginSummaries() }));

  app.get('/api/settings', (c) => c.json(host.config.readSettings()));

  app.put('/api/settings', async (c) => {
    const body = SettingsSchema.partial().parse(await c.req.json());
    return c.json(host.config.writeSettings(body));
  });

  /* --------------------------- Cron --------------------------- */

  app.get('/api/cron', (c) => c.json({ tasks: host.cron.list() }));

  app.post('/api/cron', async (c) => {
    const body = CronUpsertSchema.parse(await c.req.json());
    const task = await host.cron.upsert(body);
    return c.json(task, 201);
  });

  app.patch('/api/cron/:id', async (c) => {
    const body = CronUpsertSchema.partial().parse(await c.req.json());
    const existing = host.cron.list().find((t) => t.id === c.req.param('id'));
    if (!existing) return c.json({ error: '任务不存在' }, 404);
    const task = await host.cron.upsert({ ...existing, ...body, id: existing.id });
    return c.json(task);
  });

  app.delete('/api/cron/:id', (c) => {
    const ok = host.cron.remove(c.req.param('id'));
    if (!ok) return c.json({ error: '任务不存在' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/cron/:id/run', async (c) => {
    const ok = await host.cron.runNow(c.req.param('id'));
    if (!ok) return c.json({ error: '任务不存在' }, 404);
    return c.json({ ok: true });
  });

  /**
   * V10：查看某个定时任务的历史运行记录（按时间倒序分页）。
   */
  app.get('/api/cron/:id/runs', async (c) => {
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const offsetRaw = Number(c.req.query('offset') ?? 0);
    const page = await host.cronRuns.page(c.req.param('id'), {
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
    });
    return c.json(page);
  });

  /* --------------------------- V10 入站 Webhook 管理 --------------------------- */

  /**
   * 列出全部入站 Webhook。
   *
   * 安全红线：**只返回脱敏视图**（含 `hasSecret` 与掩码），绝不回显明文密钥。
   */
  app.get('/api/webhooks', async (c) => {
    return c.json({ webhooks: await host.webhooks.listViews() });
  });

  /**
   * 新建入站 Webhook。
   *
   * 明文密钥只在**这一次**响应里返回（供用户复制到外部系统），
   * 落盘的一律是 `nx1:` 密文。
   */
  app.post('/api/webhooks', async (c) => {
    const body = WebhookCreateRequestSchema.parse(await c.req.json());
    const created = await host.webhooks.create(body);
    return c.json(created, 201);
  });

  /**
   * 更新入站 Webhook。
   *
   * 安全红线：响应**绝不**回显任何明文密钥（连轮换密钥也不例外——
   * 明文由调用方自己提供，回显只会平白增加泄露面）。
   */
  app.patch('/api/webhooks/:id', async (c) => {
    const body = WebhookUpdateRequestSchema.parse(await c.req.json());
    try {
      const updated = await host.webhooks.update(c.req.param('id'), body);
      return c.json(updated);
    } catch (err) {
      if (err instanceof NexusError) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  /** 删除入站 Webhook。 */
  app.delete('/api/webhooks/:id', async (c) => {
    const ok = await host.webhooks.remove(c.req.param('id'));
    if (!ok) return c.json({ error: 'Webhook 不存在' }, 404);
    return c.json({ ok: true });
  });

  /* --------------------------- V10 上下文与记忆 --------------------------- */

  /** 查看会话上下文水位。 */
  app.get('/api/sessions/:id/context', (c) => {
    try {
      const snapshot = host.getContextSnapshot(c.req.param('id'));
      return c.json({ sessionId: c.req.param('id'), snapshot });
    } catch (err) {
      if (err instanceof NexusError) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  /** 手动压缩会话上下文。 */
  app.post('/api/sessions/:id/compact', async (c) => {
    try {
      const result = await host.compactSessionContext(c.req.param('id'));
      return c.json(result);
    } catch (err) {
      if (err instanceof NexusError) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  /* --------------------------- 附件（图片 + 文档） --------------------------- */

  /**
   * 上传附件（图片或文档）。
   * 同时兼容 JSON（base64）与 multipart/form-data 两种请求格式。
   *
   * V6：文档走真实魔数校验与纯 TS 解析，伪装文件直接 400。
   */
  app.post('/api/attachments', async (c) => {
    const contentType = c.req.header('content-type') ?? '';

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const file = form.get('file');
      if (!(file instanceof File)) {
        return c.json({ error: '缺少 file 表单字段' }, 400);
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      const ref = await host.attachmentStore.save({
        raw: buffer,
        name: file.name,
        mime: file.type,
      });
      return c.json(ref, 201);
    }

    const body = z
      .object({
        name: z.string().optional(),
        mime: z.string().optional(),
        base64: z.string().min(1),
      })
      .parse(await c.req.json().catch(() => ({})));
    const payload = body.base64.includes(',')
      ? body.base64.slice(body.base64.indexOf(',') + 1)
      : body.base64;
    let buffer: Buffer;
    try {
      buffer = Buffer.from(payload, 'base64');
    } catch {
      return c.json({ error: 'base64 内容非法' }, 400);
    }
    const ref = await host.attachmentStore.save({
      raw: buffer,
      name: body.name,
      mime: body.mime,
    });
    return c.json(ref, 201);
  });

  /**
   * 读取附件原始二进制。
   * 安全红线：必须经过 Bearer 鉴权中间件；绝不把 token 拼进 URL Query。
   *
   * V6：文档附件强制 `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`，
   * 杜绝浏览器内联渲染触发 XSS。
   */
  app.get('/api/attachments/:id', async (c) => {
    const ref = await host.attachmentStore.get(c.req.param('id'));
    const buffer = await host.attachmentStore.readBytes(ref.id);
    const headers: Record<string, string> = {
      'Content-Type': ref.mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    };
    if (ref.kind === 'document') {
      headers['Content-Disposition'] = contentDispositionAttachment(ref.name);
    }
    return c.body(buffer as unknown as ArrayBuffer, 200, headers);
  });

  /**
   * V6：读取文档附件的提取文本（分页 / 关键词检索）。
   *
   * 查询参数：`offset`、`limit`、`query`。
   */
  app.get('/api/attachments/:id/text', async (c) => {
    const ref = await host.attachmentStore.get(c.req.param('id'));
    if (ref.kind !== 'document') {
      return c.json({ error: '该附件不是文档，没有可提取文本' }, 400);
    }
    const offset = toOptionalNumber(c.req.query('offset'));
    const limit = toOptionalNumber(c.req.query('limit'));
    const query = c.req.query('query')?.trim();
    const result = await host.attachmentStore.readExtractedText(ref.id, {
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(query ? { query } : {}),
    });
    return c.json({
      id: ref.id,
      name: ref.name,
      mime: ref.mime,
      kind: ref.kind,
      pageCount: ref.pageCount ?? null,
      sheetCount: ref.sheetCount ?? null,
      textChars: ref.textChars ?? result.totalChars,
      extractionWarning: ref.extractionWarning ?? null,
      content: result.content,
      totalChars: result.totalChars,
      offset: result.offset,
      nextOffset: result.nextOffset,
      hasMore: result.hasMore,
      matches: result.matches ?? [],
    });
  });

  /* --------------------------- V8 语音代理 --------------------------- */

  /**
   * V8：语音转写代理（multipart 或 JSON base64）。
   *
   * 安全红线：位于 `/api/*` Bearer + Origin 鉴权之下，
   * 绝不向前端回显任何 Provider apiKey。
   */
  app.post('/api/voice/transcribe', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    let audio: Buffer;
    let mime: string | undefined;
    let filename: string | undefined;
    let lang: string | undefined;

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const file = form.get('file');
      if (!(file instanceof File)) {
        return c.json({ error: '缺少 file 表单字段' }, 400);
      }
      audio = Buffer.from(await file.arrayBuffer());
      mime = file.type;
      filename = file.name;
      const langField = form.get('lang');
      lang = typeof langField === 'string' && langField.trim() ? langField.trim() : undefined;
    } else {
      const body = z
        .object({
          base64: z.string().min(1),
          mime: z.string().optional(),
          filename: z.string().optional(),
          lang: z.string().optional(),
        })
        .parse(await c.req.json().catch(() => ({})));
      const payload = body.base64.includes(',')
        ? body.base64.slice(body.base64.indexOf(',') + 1)
        : body.base64;
      audio = Buffer.from(payload, 'base64');
      mime = body.mime;
      filename = body.filename;
      lang = body.lang;
    }

    const result = await host.voiceService.transcribe({ audio, mime, filename, lang });
    return c.json(result);
  });

  /**
   * V8：语音合成代理（返回音频二进制）。
   *
   * 安全红线：`nosniff` + `no-store`，绝不缓存语音内容。
   */
  app.post('/api/voice/speak', async (c) => {
    const body = z
      .object({
        text: z.string().min(1),
        voice: z.string().optional(),
        rate: z.number().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    const result = await host.voiceService.synthesize({
      text: body.text,
      voice: body.voice,
      rate: body.rate,
    });
    return c.body(result.audio as unknown as ArrayBuffer, 200, {
      'Content-Type': result.contentType,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
  });

  /* --------------------------- V8 飞书云文档 --------------------------- */

  /** 列出飞书云空间文件。 */
  app.get('/api/feishu/docs', async (c) => {
    const folderToken = c.req.query('folderToken')?.trim();
    const pageToken = c.req.query('pageToken')?.trim();
    const listed = await host.feishuDocs.list({
      ...(folderToken ? { folderToken } : {}),
      ...(pageToken ? { pageToken } : {}),
    });
    return c.json(listed);
  });

  /** 读取飞书云文档正文（已解析为纯文本）。 */
  app.get('/api/feishu/docs/:token', async (c) => {
    const content = await host.feishuDocs.read(c.req.param('token'));
    return c.json(content);
  });

  /** 把飞书云文档导入为本地附件。 */
  app.post('/api/feishu/docs/import', async (c) => {
    const body = FeishuDocImportRequestSchema.parse(await c.req.json().catch(() => ({})));
    const ref = await host.feishuDocs.importToken(body.token, body.name);
    return c.json(ref, 201);
  });

  /** 把本地附件导出为飞书云文档。 */
  app.post('/api/feishu/docs/export', async (c) => {
    const body = FeishuDocExportRequestSchema.parse(await c.req.json().catch(() => ({})));
    const result = await host.feishuDocs.exportAttachment(body.attachmentId, body.title);
    return c.json(result);
  });

  /* --------------------------- V9 浏览器自动化 --------------------------- */

  /** 读取浏览器配置与运行态。 */
  app.get('/api/browser/config', (c) => {
    return c.json({
      config: host.config.readBrowserConfig(),
      status: host.browser.getStatus(),
    });
  });

  /** 更新浏览器配置（cdpUrl 仅允许回环地址，非法直接 400；关键连接项变更时重置旧实例）。 */
  app.put('/api/browser/config', async (c) => {
    const body = BrowserConfigRequestSchema.parse(await c.req.json().catch(() => ({})));
    const prev = host.config.readBrowserConfig();
    const config = host.config.writeBrowserConfig(body);
    if (
      !config.enabled ||
      config.mode !== prev.mode ||
      config.cdpUrl !== prev.cdpUrl ||
      config.executablePath !== prev.executablePath
    ) {
      await host.browser.stop();
    }
    return c.json({ config, status: host.browser.getStatus() });
  });

  /** 探测浏览器可用性（不真正拉起实例）。 */
  app.post('/api/browser/probe', async (c) => {
    const probe = await host.browser.probe();
    return c.json(probe);
  });

  /** 停止浏览器会话（关闭进程、断开连接）。 */
  app.post('/api/browser/stop', async (c) => {
    await host.browser.stop();
    return c.json({ ok: true, status: host.browser.getStatus() });
  });

  /* --------------------------- V9 子任务看板 --------------------------- */

  /** 列出某个会话的全部子任务。 */
  app.get('/api/sessions/:id/subagents', async (c) => {
    const subagents = await host.subagents.listSubagents(c.req.param('id'));
    return c.json({ subagents });
  });

  /** 读取某个子任务的事件日志。 */
  app.get('/api/sessions/:id/subagents/:subId/events', async (c) => {
    const events = await host.subagents.readSubagentEvents(
      c.req.param('id'),
      c.req.param('subId'),
    );
    return c.json({ subSessionId: c.req.param('subId'), events });
  });

  /** 取消单个运行中的子任务。 */
  app.post('/api/sessions/:id/subagents/:subId/cancel', async (c) => {
    const ok = host.subagents.cancel(c.req.param('id'), c.req.param('subId'));
    return c.json({ ok, message: ok ? '已取消子任务' : '未找到运行中的子任务' });
  });

  /** 安全清理子任务的 worktree。 */
  app.delete('/api/sessions/:id/subagents/:subId/worktree', async (c) => {
    const result = await host.subagents.cleanupWorktree(
      c.req.param('id'),
      c.req.param('subId'),
    );
    return c.json(result, result.ok ? 200 : 400);
  });

  /* --------------------------- V7 离线知识库 --------------------------- */

  /** 列出全部知识库集合。 */
  app.get('/api/kb', async (c) => {
    const collections = await host.knowledgeStore.list();
    return c.json({ collections });
  });

  /** 检索知识库（必须注册在 /api/kb 之后的独立路径上）。 */
  app.get('/api/kb/search', async (c) => {
    const query = (c.req.query('q') ?? '').trim();
    if (!query) return c.json({ query: '', hits: [], collectionIds: [], totalMs: 0 });
    const collectionId = c.req.query('collectionId')?.trim();
    const topKRaw = Number(c.req.query('topK') ?? 8);
    const topK = Number.isFinite(topKRaw) ? topKRaw : 8;
    const result = await host.knowledgeStore.search(query, {
      ...(collectionId ? { collectionIds: [collectionId] } : {}),
      topK,
    });
    return c.json(result);
  });

  /** 新建知识库集合（默认立即同步）。 */
  app.post('/api/kb', async (c) => {
    const body = CreateKnowledgeCollectionRequestSchema.parse(await c.req.json());
    const created = await host.knowledgeStore.create({
      name: body.name,
      rootPath: body.rootPath,
      sync: body.sync,
    });
    return c.json(created, 201);
  });

  /** 增量同步某个集合。 */
  app.post('/api/kb/:id/sync', async (c) => {
    const id = c.req.param('id');
    const collection = await host.knowledgeStore.get(id);
    if (!collection) return c.json({ error: '知识库集合不存在' }, 404);
    const result = await host.knowledgeStore.sync(id);
    return c.json(result);
  });

  /** 删除知识库集合。 */
  app.delete('/api/kb/:id', async (c) => {
    const ok = await host.knowledgeStore.remove(c.req.param('id'));
    if (!ok) return c.json({ error: '知识库集合不存在' }, 404);
    return c.json({ ok: true });
  });

  /* --------------------------- 联网工具 --------------------------- */

  app.get('/api/web-tools', (c) => {
    const config = host.config.readWebConfig();
    return c.json(toWebToolsView(config));
  });

  app.put('/api/web-tools', async (c) => {
    const body = WebToolsUpdateRequestSchema.parse(await c.req.json());
    const current = host.config.readWebConfig();
    const next = host.config.writeWebConfig({
      fetchEnabled: body.fetchEnabled ?? current.fetchEnabled,
      searchEnabled: body.searchEnabled ?? current.searchEnabled,
      activeProvider: body.activeProvider ?? current.activeProvider,
      providers: {
        tavily: {
          apiKey: mergeSecretValue(
            body.providers?.tavily?.apiKey,
            current.providers.tavily.apiKey,
          ),
        },
        brave: {
          apiKey: mergeSecretValue(
            body.providers?.brave?.apiKey,
            current.providers.brave.apiKey,
          ),
        },
        bocha: {
          apiKey: mergeSecretValue(
            body.providers?.bocha?.apiKey,
            current.providers.bocha.apiKey,
          ),
        },
        duckduckgo: {
          endpoint:
            body.providers?.duckduckgo?.endpoint ??
            current.providers.duckduckgo.endpoint ??
            'https://html.duckduckgo.com/html/',
        },
      },
    });
    // 安全红线：响应体只回传脱敏视图，绝不包含明文 apiKey
    return c.json({ ok: true, config: toWebToolsView(next) });
  });

  app.post('/api/web-tools/test', async (c) => {
    const body = WebToolsTestRequestSchema.parse(await c.req.json().catch(() => ({})));
    const config = host.config.readWebConfig();
    const provider = body.provider ?? effectiveProvider(config);
    try {
      const { WebSearchService } = await import('@nexus/core');
      const service = new WebSearchService({ config, http: options.webHttpClient });
      if (body.url) {
        const { PublicHttpClient } = await import('@nexus/core');
        const response = await (options.webHttpClient ?? new PublicHttpClient()).get({
          url: body.url,
          maxBytes: 65536,
        });
        return c.json({ ok: response.status < 400, status: response.status });
      }
      const result = await service.search(body.query ?? 'nexus agent', { provider });
      return c.json({ ok: true, provider: result.provider, count: result.results.length });
    } catch (err) {
      return c.json({ ok: false, error: (err as Error).message }, 200);
    }
  });

  /* --------------------------- 外部通道 --------------------------- */

  app.get('/api/channels', (c) => {
    const config = host.config.readChannelsConfig();
    const view: FeishuChannelView = {
      enabled: config.enabled,
      domain: config.domain,
      appId: config.appId,
      hasAppSecret: Boolean(config.appSecret),
      maskedAppSecret: SecretSealer.mask(config.appSecret),
      allowedOpenIds: config.allowedOpenIds,
      defaultWorkspacePath: config.defaultWorkspacePath,
      notifyChatId: config.notifyChatId,
      pushCronResults: config.pushCronResults,
      pushGoalUpdates: config.pushGoalUpdates,
    };
    return c.json({ feishu: view, statuses: host.channels.listStatuses() });
  });

  app.put('/api/channels/feishu', async (c) => {
    const body = FeishuChannelUpdateRequestSchema.parse(await c.req.json());
    const current = host.config.readChannelsConfig();
    host.config.writeChannelsConfig({
      enabled: body.enabled ?? current.enabled,
      domain: body.domain ?? current.domain,
      appId: body.appId ?? current.appId,
      appSecret: mergeSecretValue(body.appSecret, current.appSecret),
      allowedOpenIds: body.allowedOpenIds ?? current.allowedOpenIds,
      defaultWorkspacePath:
        body.defaultWorkspacePath === undefined
          ? current.defaultWorkspacePath
          : body.defaultWorkspacePath,
      notifyChatId:
        body.notifyChatId === undefined ? current.notifyChatId : body.notifyChatId,
      pushCronResults: body.pushCronResults ?? current.pushCronResults,
      pushGoalUpdates: body.pushGoalUpdates ?? current.pushGoalUpdates,
    });
    // 配置变更后热重载连接
    await host.channels.reload('feishu');
    return c.json({ ok: true, statuses: host.channels.listStatuses() });
  });

  app.post('/api/channels/feishu/test', async (c) => {
    const adapter = host.plugins.getChannels().find((ch) => ch.id === 'feishu');
    if (!adapter) return c.json({ ok: false, error: '飞书通道未注册' }, 404);
    const probe = (adapter as unknown as { probeAuth?: () => Promise<{ ok: boolean; botName?: string; error?: string }> })
      .probeAuth;
    if (!probe) {
      // 适配器未暴露探测能力时退化为读取配置判断凭据是否齐全
      const config = host.config.readChannelsConfig();
      if (!config.appId || !config.appSecret) {
        return c.json({ ok: false, error: 'App ID 或 App Secret 未配置' });
      }
      return c.json({ ok: true, botName: '（未探测）' });
    }
    const result = await probe.call(adapter);
    return c.json(result);
  });

  /* --------------------------- V4 变更与检查点 --------------------------- */

  app.get('/api/sessions/:id/diff', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const env = host.createEnvironment(session);
    const diff = await host.workspaceDiff.getWorkspaceDiff({
      sessionId: session.id,
      env,
      workspaceRoot: session.workspaceRoot,
    });
    return c.json(diff);
  });

  app.get('/api/sessions/:id/checkpoints', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const checkpoints = await host.checkpoints.listCheckpoints(session.id);
    return c.json({ checkpoints });
  });

  app.get('/api/sessions/:id/checkpoints/:checkpointId/diff', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const env = host.createEnvironment(session);
    const preview = await host.checkpoints.previewRollback({
      sessionId: session.id,
      env,
      checkpointId: c.req.param('checkpointId'),
    });
    return c.json(preview);
  });

  app.post('/api/sessions/:id/checkpoints/:checkpointId/rollback', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    // 运行中的会话回滚会造成并发写冲突，必须先停止当前轮次
    if (session.view().status === 'running') {
      return c.json({ error: '会话正在运行，请先停止当前轮次再回滚' }, 409);
    }
    const body = RollbackRequestSchema.parse(await c.req.json().catch(() => ({})));
    const env = host.createEnvironment(session);
    const result = await host.checkpoints.rollback({
      session,
      env,
      checkpointId: c.req.param('checkpointId'),
      paths: body.paths,
    });
    session.emitRuntime({
      type: 'runtime/session-state',
      sessionId: session.id,
      view: session.view(),
    });
    return c.json({ ok: true, ...result, view: session.view() });
  });

  app.get('/api/checkpoints/status', async (c) => {
    const status = await host.checkpoints.status();
    return c.json(CheckpointStoreStatusSchema.parse(status));
  });

  app.post('/api/checkpoints/prune', async (c) => {
    await host.checkpoints.pruneIfNeeded();
    const status = await host.checkpoints.status();
    return c.json(CheckpointStoreStatusSchema.parse(status));
  });

  app.post('/api/checkpoints/clear', async (c) => {
    await host.checkpoints.clear();
    const status = await host.checkpoints.status();
    return c.json(CheckpointStoreStatusSchema.parse(status));
  });

  /* --------------------------- V5 用量与预算 --------------------------- */

  app.get('/api/usage/summary', async (c) => {
    const daysRaw = Number(c.req.query('days') ?? 7);
    const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(365, Math.trunc(daysRaw))) : 7;
    const summary = await host.usageLedger.querySummary({ days });
    return c.json(UsageSummaryResponseSchema.parse(summary));
  });

  app.get('/api/sessions/:id/usage', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const budget = await host.budgetSnapshot(session);
    const records = await host.usageLedger.listSessionRecords(session.id);
    return c.json({
      budget: SessionBudgetSnapshotSchema.parse(budget),
      records: records.map((record) => ({
        timestamp: record.timestamp,
        role: record.role,
        source: record.source,
        providerId: record.providerId,
        modelId: record.modelId,
        fallbackFrom: record.fallbackFrom,
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        cacheReadTokens: record.cacheReadTokens,
        totalTokens: record.totalTokens,
        estimatedCostUsd: record.estimatedCostUsd,
      })),
    });
  });

  app.post('/api/sessions/:id/budget/extend', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const parsed = ExtendBudgetRequestSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!parsed.success) {
      return c.json({ error: '追加额度参数非法：必须至少提供一项大于 0 的额度' }, 400);
    }
    await session.append({
      type: 'budget/extended',
      extraCostUsd: parsed.data.extraCostUsd ?? 0,
      extraTokens: parsed.data.extraTokens ?? 0,
      note: parsed.data.note,
    });
    const budget = await host.refreshSessionUsage(session);
    return c.json({
      ok: true,
      budget: SessionBudgetSnapshotSchema.parse(budget),
      view: session.view(),
    });
  });

  /* --------------------------- V4 远程 SSH 主机档案 --------------------------- */

  app.get('/api/ssh/profiles', (c) => {
    // 绝不返回明文 privateKey
    return c.json({ profiles: host.config.readSshProfileViews() });
  });

  app.put('/api/ssh/profiles/:id', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = SshProfileSchema.parse({ ...(body as Record<string, unknown>), id: c.req.param('id') });
    const view = host.config.upsertSshProfile(parsed);
    return c.json(view);
  });

  app.delete('/api/ssh/profiles/:id', (c) => {
    const ok = host.config.removeSshProfile(c.req.param('id'));
    if (!ok) return c.json({ error: 'SSH 主机档案不存在' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/ssh/profiles/:id/test', async (c) => {
    const profile = host.config.readSshProfile(c.req.param('id'));
    if (!profile) return c.json({ error: 'SSH 主机档案不存在' }, 404);
    const result = await host.probeSshProfile(profile);
    return c.json(result);
  });

  /* --------------------------- 静态资源 --------------------------- */

  if (options.staticDir) {
    app.use('/*', serveStatic({ root: options.staticDir, rewriteRequestPath: (p) => p }));
    app.get('*', async (c) => {
      const indexPath = `${options.staticDir}/index.html`;
      const { readFile } = await import('node:fs/promises');
      try {
        const html = await readFile(indexPath, 'utf8');
        return c.html(html);
      } catch {
        return c.text('Web 前端尚未构建（缺少 apps/web/dist）', 404);
      }
    });
  }

  app.onError((err, c) => {
    if (err instanceof z.ZodError) {
      return c.json({ error: '参数校验失败', issues: err.issues }, 400);
    }
    // 内核已分类的错误：参数校验 / MemoryGuard 拦截 -> 400，资源不存在 -> 404
    if (err instanceof NexusError) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: err.message }, 500);
  });

  return app;
}
