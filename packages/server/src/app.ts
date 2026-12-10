import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  ApprovalDecisionRequestSchema,
  CreateSessionRequestSchema,
  CronUpsertSchema,
  McpServerUpsertSchema,
  PlanDecisionRequestSchema,
  ProviderUpsertRequestSchema,
  QuestionAnswerRequestSchema,
  SettingsSchema,
  SubmitRequestSchema,
  TestModelRequestSchema,
  type ProviderView,
} from '@nexus/protocol';
import type { HarnessHost } from '@nexus/core';
import { SecretSealer } from '@nexus/core';
import { createAuthMiddleware } from './auth.js';

export interface AppOptions {
  host: HarnessHost;
  token: string;
  /** 实际监听端口（可动态回填）。 */
  getPort: () => number;
  /** Web 前端构建产物目录（存在则托管）。 */
  staticDir?: string;
  version?: string;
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

export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  const { host } = options;

  app.get('/api/health', (c) =>
    c.json({
      ok: true as const,
      version: options.version ?? '1.0.0',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }),
  );

  app.use('/api/*', createAuthMiddleware({ token: options.token, getPort: options.getPort }));

  /* --------------------------- 会话 --------------------------- */

  app.get('/api/sessions', (c) => c.json(host.listSessionSummaries()));

  app.post('/api/sessions', async (c) => {
    const body = CreateSessionRequestSchema.parse(await c.req.json().catch(() => ({})));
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

  app.post('/api/sessions/:id/submit', async (c) => {
    const session = host.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = SubmitRequestSchema.parse(await c.req.json());
    await host.submit(session.id, body.content);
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
    host.config.writeProvider({
      id: body.id,
      name: body.name,
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey ?? existing?.apiKey,
      headers: body.headers ?? existing?.headers ?? {},
      models: (body.models ?? existing?.models ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        supportsTools: m.supportsTools ?? true,
        supportsReasoning: m.supportsReasoning ?? false,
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

  /* --------------------------- 技能与设置 --------------------------- */

  app.get('/api/skills', async (c) => {
    const sessions = host.listSessions();
    const workspace = sessions[0]?.workspacePath;
    const skills = await host.refreshSkills(workspace);
    return c.json(
      skills.map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        path: s.path,
      })),
    );
  });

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
    return c.json({ error: err.message }, 500);
  });

  return app;
}
