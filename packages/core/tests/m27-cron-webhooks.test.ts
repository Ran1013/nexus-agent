import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CronRunStore } from '../src/cron/CronRunStore.js';
import { WebhookStore, WEBHOOK_MAX_BODY_BYTES } from '../src/cron/WebhookStore.js';
import { CronScheduler, buildDeliveryText, truncateSummary } from '../src/cron/CronScheduler.js';
import { ConfigStore } from '../src/config/ConfigStore.js';
import { nexusPaths } from '../src/paths.js';
import { SecretSealer } from '../src/security/SecretSealer.js';
import { PathFence } from '../src/sandbox/PathFence.js';
import type { CronRunRecord } from '@nexus/protocol';

/**
 * V10 M1：Cron 运行历史 / 失败重试 / 飞书主动推送 / 入站 HMAC Webhook。
 *
 * 全部离线：不访问公网、不触碰真实 ~/.nexus-agent、不留孤儿定时器。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRunRecord(overrides: Partial<CronRunRecord> = {}): CronRunRecord {
  return {
    runId: `run_${Math.random().toString(16).slice(2)}`,
    taskId: 'task-1',
    triggerSource: 'manual',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    status: 'success',
    attempts: 1,
    sessionId: 'sess-1',
    summary: '完成',
    deliveredTo: 'none',
    deliveryRef: null,
    error: null,
    ...overrides,
  };
}

function makeStore(stateRoot: string): WebhookStore {
  return new WebhookStore({
    stateRoot,
    sealer: new SecretSealer(nexusPaths(stateRoot).localKeyFile),
  });
}

/* ------------------------------------------------------------------ */
/* CronRunStore                                                        */
/* ------------------------------------------------------------------ */

describe('V10 M1：Cron 运行历史仓库', () => {
  it('运行记录按任务落盘为 JSONL，文件权限 0600', async () => {
    const stateRoot = tempDir('nexus-m27-cronruns-');
    const store = new CronRunStore({ stateRoot });
    await store.append(makeRunRecord({ taskId: 'task-a' }));

    const file = store.fileFor('task-a');
    expect(fs.existsSync(file)).toBe(true);
    expect(file).toContain(path.join('cron', 'runs'));
    expect(file.endsWith('task-a.jsonl')).toBe(true);
    const mode = fs.statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('追加多条记录后按时间倒序读取', async () => {
    const stateRoot = tempDir('nexus-m27-cronruns-');
    const store = new CronRunStore({ stateRoot });
    await store.append(makeRunRecord({ taskId: 'task-a', startedAt: '2026-01-01T00:00:00.000Z' }));
    await store.append(makeRunRecord({ taskId: 'task-a', startedAt: '2026-01-02T00:00:00.000Z' }));
    await store.append(makeRunRecord({ taskId: 'task-a', startedAt: '2026-01-03T00:00:00.000Z' }));

    const list = await store.list('task-a');
    expect(list).toHaveLength(3);
    expect(list[0]!.startedAt).toBe('2026-01-03T00:00:00.000Z');
    expect(list[2]!.startedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('单任务最多保留最新 200 条', async () => {
    const stateRoot = tempDir('nexus-m27-cronruns-');
    const store = new CronRunStore({ stateRoot });
    for (let i = 0; i < 205; i += 1) {
      await store.append(
        makeRunRecord({
          taskId: 'task-a',
          startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        }),
      );
    }
    const list = await store.list('task-a');
    expect(list).toHaveLength(200);
    // 保留的是最新 200 条（第 0~4 条已被裁掉）
    expect(list[0]!.startedAt).toBe(new Date(Date.UTC(2026, 0, 1, 0, 3, 24)).toISOString());
    expect(list[199]!.startedAt).toBe(new Date(Date.UTC(2026, 0, 1, 0, 0, 5)).toISOString());
  });

  it('分页读取返回总数与切片', async () => {
    const stateRoot = tempDir('nexus-m27-cronruns-');
    const store = new CronRunStore({ stateRoot });
    for (let i = 0; i < 5; i += 1) {
      await store.append(
        makeRunRecord({ taskId: 'task-a', startedAt: `2026-01-0${i + 1}T00:00:00.000Z` }),
      );
    }
    const page = await store.page('task-a', { limit: 2, offset: 1 });
    expect(page.total).toBe(5);
    expect(page.limit).toBe(2);
    expect(page.offset).toBe(1);
    expect(page.records).toHaveLength(2);
    expect(page.records[0]!.startedAt).toBe('2026-01-04T00:00:00.000Z');
    expect(page.records[1]!.startedAt).toBe('2026-01-03T00:00:00.000Z');
  });

  it('任务 id 做文件名安全化，杜绝路径穿越', async () => {
    const stateRoot = tempDir('nexus-m27-cronruns-');
    const store = new CronRunStore({ stateRoot });
    const file = store.fileFor('../../etc/passwd');
    expect(file.startsWith(nexusPaths(stateRoot).cronRunsDir)).toBe(true);
    expect(file).not.toContain('..');
  });
});

/* ------------------------------------------------------------------ */
/* WebhookStore：密钥与视图                                            */
/* ------------------------------------------------------------------ */

describe('V10 M1：Webhook 密钥存储与脱敏视图', () => {
  it('密钥以 nx1: 密文落盘，明文绝不出现', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { secret } = await store.create({
      name: '测试 hook',
      secret: 'super-secret-value-123',
      promptTemplate: '处理 {{payload}}',
    });
    expect(secret).toBe('super-secret-value-123');

    const raw = fs.readFileSync(nexusPaths(stateRoot).webhooksFile, 'utf8');
    expect(raw).toContain('nx1:');
    expect(raw).not.toContain('super-secret-value-123');
    expect(fs.statSync(nexusPaths(stateRoot).webhooksFile).mode & 0o777).toBe(0o600);
  });

  it('脱敏视图含 hasSecret 与掩码，且不含明文', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: '测试 hook',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    expect(hook.hasSecret).toBe(true);
    expect(hook.maskedSecret).toBe('***mnop');
    expect(JSON.stringify(hook)).not.toContain(secret);
  });

  it('列表接口全部返回脱敏视图，无明文回显', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    await store.create({ name: 'A', secret: 'secret-aaaaaaaa', promptTemplate: 'x' });
    await store.create({ name: 'B', secret: 'secret-bbbbbbbb', promptTemplate: 'y' });
    const views = await store.listViews();
    expect(views).toHaveLength(2);
    const serialized = JSON.stringify(views);
    expect(serialized).not.toContain('secret-aaaaaaaa');
    expect(serialized).not.toContain('secret-bbbbbbbb');
  });

  it('更新 hook 时绝不回显明文密钥（轮换也不例外）', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook } = await store.create({
      name: 'A',
      secret: 'secret-aaaaaaaa',
      promptTemplate: 'x',
    });
    const updated = await store.update(hook.id, { name: 'A2' });
    expect(updated).not.toHaveProperty('secret');
    expect(JSON.stringify(updated.hook)).not.toContain('secret-aaaaaaaa');

    // 轮换密钥：明文由调用方提供，响应**绝不**回显
    const rotated = await store.update(hook.id, { secret: 'brand-new-secret' });
    expect(rotated).not.toHaveProperty('secret');
    expect(JSON.stringify(rotated.hook)).not.toContain('brand-new-secret');

    // 但新密钥确实生效了（用新密钥签名可以通过校验）
    const body = 'payload';
    const timestamp = String(Date.now());
    const result = await store.verifyInbound({
      hookId: hook.id,
      rawBody: body,
      signature: WebhookStore.sign('brand-new-secret', timestamp, body),
      timestamp,
    });
    expect(result.ok).toBe(true);

    const raw = fs.readFileSync(nexusPaths(stateRoot).webhooksFile, 'utf8');
    expect(raw).not.toContain('brand-new-secret');
    expect(raw).toContain('nx1:');
  });

  it('删除 hook 后列表为空', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook } = await store.create({ name: 'A', promptTemplate: 'x' });
    expect(await store.remove(hook.id)).toBe(true);
    expect(await store.listViews()).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* WebhookStore：签名校验                                              */
/* ------------------------------------------------------------------ */

describe('V10 M1：入站 Webhook 的 HMAC 校验与防护', () => {
  it('合法签名通过校验', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    const body = JSON.stringify({ hello: 'world' });
    const timestamp = String(Date.now());
    const signature = WebhookStore.sign(secret, timestamp, body);
    const result = await store.verifyInbound({
      hookId: hook.id,
      rawBody: body,
      signature,
      timestamp,
    });
    expect(result.ok).toBe(true);
  });

  it('篡改签名被拒绝', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    const body = JSON.stringify({ hello: 'world' });
    const timestamp = String(Date.now());
    const bad = WebhookStore.sign('wrong-secret-value', timestamp, body);
    const result = await store.verifyInbound({
      hookId: hook.id,
      rawBody: body,
      signature: bad,
      timestamp,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('bad_signature');
  });

  it('请求体被篡改（签名不变）同样被拒绝', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    const timestamp = String(Date.now());
    const signature = WebhookStore.sign(secret, timestamp, 'original');
    const result = await store.verifyInbound({
      hookId: hook.id,
      rawBody: 'tampered',
      signature,
      timestamp,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('bad_signature');
  });

  it('过期时间戳（超出 ±5 分钟）被拒绝', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    const body = 'payload';
    const stale = String(Date.now() - 6 * 60 * 1000);
    const signature = WebhookStore.sign(secret, stale, body);
    const result = await store.verifyInbound({
      hookId: hook.id,
      rawBody: body,
      signature,
      timestamp: stale,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('stale_timestamp');
  });

  it('超过 256 KB 的请求体被拒绝', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    const body = 'x'.repeat(WEBHOOK_MAX_BODY_BYTES + 1);
    const timestamp = String(Date.now());
    const signature = WebhookStore.sign(secret, timestamp, body);
    const result = await store.verifyInbound({
      hookId: hook.id,
      rawBody: body,
      signature,
      timestamp,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('body_too_large');
  });

  it('超出每分钟限流后被拦截', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
      rateLimitPerMin: 2,
    });
    const body = 'payload';
    const timestamp = String(Date.now());
    const signature = WebhookStore.sign(secret, timestamp, body);
    const call = () =>
      store.verifyInbound({ hookId: hook.id, rawBody: body, signature, timestamp });

    expect((await call()).ok).toBe(true);
    expect((await call()).ok).toBe(true);
    const third = await call();
    expect(third.ok).toBe(false);
    expect(third.ok === false && third.reason).toBe('rate_limited');
  });

  it('不存在的 hook 与已停用的 hook 被拒绝', async () => {
    const stateRoot = tempDir('nexus-m27-webhook-');
    const store = makeStore(stateRoot);
    const { hook, secret } = await store.create({
      name: 'A',
      secret: 'abcdefghijklmnop',
      promptTemplate: 'x',
    });
    const body = 'payload';
    const timestamp = String(Date.now());
    const signature = WebhookStore.sign(secret, timestamp, body);

    const missing = await store.verifyInbound({
      hookId: 'wh_0000000000000000',
      rawBody: body,
      signature,
      timestamp,
    });
    expect(missing.ok === false && missing.reason).toBe('not_found');

    await store.update(hook.id, { enabled: false });
    const disabled = await store.verifyInbound({
      hookId: hook.id,
      rawBody: body,
      signature,
      timestamp,
    });
    expect(disabled.ok === false && disabled.reason).toBe('disabled');
  });

  it('签名格式非法（前缀错误 / 长度不对）一律拒绝', () => {
    const body = 'payload';
    const timestamp = String(Date.now());
    expect(WebhookStore.verifySignature(body, 'md5=abc', timestamp, 'secret')).toBe(false);
    expect(WebhookStore.verifySignature(body, 'sha256=zzzz', timestamp, 'secret')).toBe(false);
    expect(
      WebhookStore.verifySignature(body, `sha256=${'a'.repeat(63)}`, timestamp, 'secret'),
    ).toBe(false);
  });

  it('模板渲染把 {{payload}} 替换为安全 JSON 文本', () => {
    const rendered = WebhookStore.renderPromptTemplate('收到：{{payload}}', { a: 1, b: 'two' });
    expect(rendered).toContain('"a": 1');
    expect(rendered).toContain('"b": "two"');
    expect(rendered).not.toContain('{{payload}}');
  });

  it('超长载荷被截断，避免撑爆上下文', () => {
    const rendered = WebhookStore.renderPromptTemplate(
      '{{payload}}',
      { blob: 'x'.repeat(20_000) },
      { maxPayloadChars: 500 },
    );
    expect(rendered.length).toBeLessThan(800);
    expect(rendered).toContain('已截断');
  });
});

/* ------------------------------------------------------------------ */
/* CronScheduler：重试与推送                                           */
/* ------------------------------------------------------------------ */

describe('V10 M1：Cron 失败重试与飞书推送', () => {
  it('失败后按 maxRetries 重试，重试成功则记录 attempts', async () => {
    const stateRoot = tempDir('nexus-m27-sched-');
    const runStore = new CronRunStore({ stateRoot });
    let attempts = 0;
    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      runStore,
      trigger: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('临时失败');
        return { sessionId: 'sess-1', summary: '第三次成功' };
      },
      sleep: async () => undefined,
    });
    const task = await scheduler.upsert({
      name: '重试任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      maxRetries: 2,
      retryDelayMs: 0,
    });
    await scheduler.runNow(task.id);

    expect(attempts).toBe(3);
    const page = await runStore.page(task.id);
    expect(page.records).toHaveLength(1);
    const record = page.records[0]!;
    expect(record.status).toBe('success');
    expect(record.attempts).toBe(3);
    expect(record.triggerSource).toBe('manual');
    expect(record.summary).toContain('第三次成功');
  });

  it('重试全部失败时记录 failed 与错误信息', async () => {
    const stateRoot = tempDir('nexus-m27-sched-');
    const runStore = new CronRunStore({ stateRoot });
    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      runStore,
      trigger: async () => {
        throw new Error('一直失败');
      },
      sleep: async () => undefined,
    });
    const task = await scheduler.upsert({
      name: '失败任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      maxRetries: 1,
      retryDelayMs: 0,
    });
    await scheduler.runNow(task.id);

    const record = (await runStore.list(task.id))[0]!;
    expect(record.status).toBe('failed');
    expect(record.attempts).toBe(2);
    expect(record.error).toContain('一直失败');
  });

  it('飞书聊天推送：正文已脱敏，且记录落地引用', async () => {
    const stateRoot = tempDir('nexus-m27-sched-');
    const runStore = new CronRunStore({ stateRoot });
    const sent: { chatId: string; text: string }[] = [];
    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      runStore,
      trigger: async () => ({
        sessionId: 'sess-1',
        summary: '结果包含密钥 sk-abcdefghijklmnopqrstuvwx 应当被抹掉',
      }),
      deliver: {
        sendChat: async (chatId, text) => {
          sent.push({ chatId, text });
          return 'om_123';
        },
        createDoc: async () => 'doc_1',
      },
    });
    const task = await scheduler.upsert({
      name: '推送任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      delivery: { mode: 'feishu-chat', chatId: 'oc_123' },
    });
    await scheduler.runNow(task.id);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.chatId).toBe('oc_123');
    expect(sent[0]!.text).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(sent[0]!.text).toContain('[REDACTED]');

    const record = (await runStore.list(task.id))[0]!;
    expect(record.deliveredTo).toBe('feishu-chat');
    expect(record.deliveryRef).toBe('om_123');
  });

  it('飞书文档推送：调用 createDoc 且标题带前缀', async () => {
    const stateRoot = tempDir('nexus-m27-sched-');
    const runStore = new CronRunStore({ stateRoot });
    const docs: { title: string; content: string }[] = [];
    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      runStore,
      trigger: async () => ({ summary: '文档正文' }),
      deliver: {
        sendChat: async () => '',
        createDoc: async (title, content) => {
          docs.push({ title, content });
          return 'https://example.feishu.cn/docs/doc_1';
        },
      },
    });
    const task = await scheduler.upsert({
      name: '文档任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      delivery: { mode: 'feishu-doc', docTitlePrefix: '巡检报告' },
    });
    await scheduler.runNow(task.id);

    expect(docs).toHaveLength(1);
    expect(docs[0]!.title).toContain('巡检报告');
    expect(docs[0]!.content).toContain('文档正文');
    const record = (await runStore.list(task.id))[0]!;
    expect(record.deliveredTo).toBe('feishu-doc');
    expect(record.deliveryRef).toContain('doc_1');
  });

  it('推送失败不影响任务本身的成败结论', async () => {
    const stateRoot = tempDir('nexus-m27-sched-');
    const runStore = new CronRunStore({ stateRoot });
    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      runStore,
      trigger: async () => ({ summary: 'ok' }),
      deliver: {
        sendChat: async () => {
          throw new Error('飞书不可达');
        },
        createDoc: async () => '',
      },
    });
    const task = await scheduler.upsert({
      name: '推送失败任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      delivery: { mode: 'feishu-chat', chatId: 'oc_1' },
    });
    await scheduler.runNow(task.id);

    const record = (await runStore.list(task.id))[0]!;
    expect(record.status).toBe('success');
    expect(record.deliveredTo).toBe('none');
  });

  it('webhook 来源的运行记录 triggerSource 为 webhook', async () => {
    const stateRoot = tempDir('nexus-m27-sched-');
    const runStore = new CronRunStore({ stateRoot });
    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      runStore,
      trigger: async () => ({ summary: 'x' }),
    });
    const task = await scheduler.upsert({
      name: 'Webhook 任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
    });
    const record = await scheduler.runWebhook(task, { sessionId: 'sess-w', summary: '来自 webhook' });
    expect(record.triggerSource).toBe('webhook');
    const stored = (await runStore.list(task.id))[0]!;
    expect(stored.triggerSource).toBe('webhook');
    expect(stored.sessionId).toBe('sess-w');
  });

  it('摘要截断到 2000 字', () => {
    expect(truncateSummary('x'.repeat(3000)).length).toBeLessThanOrEqual(2001);
    expect(truncateSummary('短')).toBe('短');
  });

  it('推送正文包含关键运行字段', () => {
    const record = makeRunRecord({ taskId: 't1', durationMs: 42, attempts: 2 });
    const text = buildDeliveryText('标题', record);
    expect(text).toContain('t1');
    expect(text).toContain('42 ms');
    expect(text).toContain('尝试次数：2');
  });
});

/* ------------------------------------------------------------------ */
/* PathFence 保护                                                      */
/* ------------------------------------------------------------------ */

describe('V10 M1：cron 与 webhooks.json 纳入受保护路径', () => {
  it('cron 运行历史目录与 webhooks.json 均不可读写', () => {
    const stateRoot = tempDir('nexus-m27-fence-');
    const workspace = tempDir('nexus-m27-ws-');
    const fence = new PathFence({ stateRoot, workspaceRoot: workspace });

    expect(fence.isProtected(path.join(stateRoot, 'cron', 'runs', 'a.jsonl'))).toBe(true);
    expect(fence.isProtected(path.join(stateRoot, 'webhooks.json'))).toBe(true);
    expect(fence.checkRead(path.join(stateRoot, 'webhooks.json'), 'danger-full-access').kind).toBe(
      'deny',
    );
    expect(fence.checkWrite(path.join(stateRoot, 'cron'), 'danger-full-access').kind).toBe('deny');
  });
});
