import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  CronDeliveryConfig,
  WebhookConfig,
  WebhookCreateRequest,
  WebhookUpdateRequest,
  WebhookView,
} from '@nexus/protocol';
import { nexusPaths, type NexusPaths } from '../paths.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { SecretSealer } from '../security/SecretSealer.js';
import { sanitizeExportText } from '../session/SessionExporter.js';

export interface WebhookStoreOptions {
  stateRoot: string;
  /** 密钥封存器（复用宿主的本地密钥文件）。 */
  sealer: SecretSealer;
  /** 时间戳允许的偏移窗口（毫秒，默认 ±5 分钟）。 */
  timestampWindowMs?: number;
  /** 注入时钟（测试用，保证确定性）。 */
  now?: () => number;
}

/** 单个请求体的体积上限：256 KB。 */
export const WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

/** 默认时间戳防重放窗口：±5 分钟。 */
export const WEBHOOK_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

/** 默认单 hook 限流：每分钟 10 次。 */
export const WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN = 10;

/** 入站 Webhook 的校验结果。 */
export type WebhookVerification =
  | { ok: true; hook: WebhookConfig }
  | { ok: false; reason: 'not_found' | 'disabled' | 'bad_signature' | 'stale_timestamp' | 'body_too_large' | 'rate_limited'; message: string };

interface WebhookFile {
  webhooks: WebhookConfig[];
}

/** 滑动窗口限流器：记录每个 hook 最近一分钟内的请求时间戳。 */
class SlidingWindowLimiter {
  private readonly windows = new Map<string, number[]>();

  /** 记一次请求；返回是否放行。 */
  hit(key: string, limit: number, now: number): boolean {
    const cutoff = now - 60_000;
    const hits = (this.windows.get(key) ?? []).filter((t) => t > cutoff);
    if (hits.length >= limit) {
      this.windows.set(key, hits);
      return false;
    }
    hits.push(now);
    this.windows.set(key, hits);
    return true;
  }

  /** 清理某个 key 的窗口（hook 被删除时调用）。 */
  forget(key: string): void {
    this.windows.delete(key);
  }

  /** 清空全部窗口（测试与宿主退出时调用）。 */
  clear(): void {
    this.windows.clear();
  }
}

/**
 * V10：入站 Webhook 仓库。
 *
 * 安全红线：
 * - 密钥一律经 `SecretSealer` 加密（`nx1:` 密文）落盘在 `<stateRoot>/webhooks.json`；
 * - 对外视图**绝不**含明文密钥，只给 `hasSecret` 与掩码；
 * - 入站签名校验用 `crypto.timingSafeEqual`（定长比较，杜绝时序侧信道）；
 * - 时间戳 ±5 分钟窗口防重放；
 * - 请求体 256 KB 上限 + 单 hook 每分钟限流。
 */
export class WebhookStore {
  readonly stateRoot: string;
  readonly paths: NexusPaths;
  private readonly sealer: SecretSealer;
  private readonly timestampWindowMs: number;
  private readonly now: () => number;
  private readonly limiter = new SlidingWindowLimiter();
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: WebhookStoreOptions) {
    this.stateRoot = path.resolve(options.stateRoot);
    this.paths = nexusPaths(this.stateRoot);
    this.sealer = options.sealer;
    this.timestampWindowMs = options.timestampWindowMs ?? WEBHOOK_TIMESTAMP_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /* ------------------------------ 持久化 ------------------------------ */

  private async load(): Promise<WebhookConfig[]> {
    const raw = await fsp.readFile(this.paths.webhooksFile, 'utf8').catch(() => '');
    if (!raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw) as WebhookFile;
      return Array.isArray(parsed.webhooks) ? parsed.webhooks : [];
    } catch {
      return [];
    }
  }

  private async save(webhooks: WebhookConfig[]): Promise<void> {
    await fsp.mkdir(path.dirname(this.paths.webhooksFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.paths.webhooksFile}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, `${JSON.stringify({ webhooks }, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, this.paths.webhooksFile);
    await fsp.chmod(this.paths.webhooksFile, 0o600).catch(() => undefined);
  }

  /** 串行执行写事务（load -> 修改 -> save 全过程在锁内）。 */
  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(fn, fn);
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /* -------------------------------- 查询 ------------------------------- */

  /** 全部 hook 的脱敏视图。 */
  async listViews(): Promise<WebhookView[]> {
    const hooks = await this.load();
    return hooks.map((hook) => this.toView(hook));
  }

  /** 取某个 hook 的内部定义（含密文密钥）。 */
  async getConfig(id: string): Promise<WebhookConfig | undefined> {
    const hooks = await this.load();
    return hooks.find((hook) => hook.id === id);
  }

  /** 取某个 hook 的脱敏视图。 */
  async getView(id: string): Promise<WebhookView | undefined> {
    const hook = await this.getConfig(id);
    return hook ? this.toView(hook) : undefined;
  }

  /** 把内部定义转成脱敏视图（绝不回显明文密钥）。 */
  toView(hook: WebhookConfig): WebhookView {
    let masked: string | null = null;
    try {
      masked = SecretSealer.mask(this.sealer.decrypt(hook.secret));
    } catch {
      masked = null;
    }
    return {
      id: hook.id,
      name: hook.name,
      enabled: hook.enabled,
      promptTemplate: hook.promptTemplate,
      workspacePath: hook.workspacePath,
      permissionPreset: hook.permissionPreset,
      delivery: hook.delivery,
      rateLimitPerMin: hook.rateLimitPerMin,
      createdAt: hook.createdAt,
      updatedAt: hook.updatedAt,
      hasSecret: Boolean(hook.secret),
      maskedSecret: masked,
    };
  }

  /* -------------------------------- 新建 ------------------------------- */

  /**
   * 新建一个 hook。
   *
   * 返回值里的 `secret` 是**明文**，只在这一次调用中出现（供用户复制到外部系统）。
   * 落盘的一律是 `nx1:` 密文。
   */
  async create(
    request: WebhookCreateRequest,
  ): Promise<{ hook: WebhookView; secret: string }> {
    return this.withWriteLock(async () => {
      const hooks = await this.load();
      const plainSecret = request.secret ?? randomBytes(24).toString('hex');
      const now = new Date().toISOString();
      const hook: WebhookConfig = {
        id: `wh_${randomBytes(8).toString('hex')}`,
        name: request.name.trim(),
        enabled: request.enabled ?? true,
        secret: this.sealer.encrypt(plainSecret),
        promptTemplate: request.promptTemplate,
        workspacePath: request.workspacePath ?? null,
        permissionPreset: request.permissionPreset ?? 'workspace-write',
        delivery: (request.delivery ?? { mode: 'none' }) as CronDeliveryConfig,
        rateLimitPerMin: request.rateLimitPerMin ?? WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN,
        createdAt: now,
        updatedAt: now,
      };
      hooks.push(hook);
      await this.save(hooks);
      return { hook: this.toView(hook), secret: plainSecret };
    });
  }

  /* -------------------------------- 更新 ------------------------------- */

  /**
   * 更新 hook。
   *
   * 轮换密钥时新明文**绝不**回显：调用方自己提供了明文，回显只会平白增加泄露面。
   */
  async update(
    id: string,
    request: WebhookUpdateRequest,
  ): Promise<{ hook: WebhookView }> {
    return this.withWriteLock(async () => {
      const hooks = await this.load();
      const index = hooks.findIndex((hook) => hook.id === id);
      if (index < 0) throw new NotFoundError('Webhook 不存在');
      const current = hooks[index] as WebhookConfig;
      let encrypted = current.secret;
      if (request.secret !== undefined) {
        encrypted = this.sealer.encrypt(request.secret);
      }
      const next: WebhookConfig = {
        ...current,
        name: request.name?.trim() ?? current.name,
        enabled: request.enabled ?? current.enabled,
        secret: encrypted,
        promptTemplate: request.promptTemplate ?? current.promptTemplate,
        workspacePath:
          request.workspacePath === undefined ? current.workspacePath : request.workspacePath,
        permissionPreset: request.permissionPreset ?? current.permissionPreset,
        delivery: (request.delivery
          ? { ...current.delivery, ...request.delivery }
          : current.delivery) as CronDeliveryConfig,
        rateLimitPerMin: request.rateLimitPerMin ?? current.rateLimitPerMin,
        updatedAt: new Date().toISOString(),
      };
      hooks[index] = next;
      await this.save(hooks);
      // 安全红线：更新响应**绝不**回显明文密钥。
      // 轮换密钥时明文由调用方自己提供（它本来就持有），回显只会平白增加泄露面。
      return { hook: this.toView(next) };
    });
  }

  /* -------------------------------- 删除 ------------------------------- */

  /** 删除 hook（同时清掉它的限流窗口）。 */
  async remove(id: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const hooks = await this.load();
      const next = hooks.filter((hook) => hook.id !== id);
      if (next.length === hooks.length) return false;
      await this.save(next);
      this.limiter.forget(id);
      return true;
    });
  }

  /* ------------------------------ 签名校验 ----------------------------- */

  /**
   * 计算入站签名：`sha256=<hex>`。
   *
   * 签名覆盖 `timestamp + '.' + rawBody`，把时间戳纳入签名范围，
   * 攻击者无法在不破坏签名的前提下重放旧时间戳。
   */
  static sign(secret: string, timestamp: string, rawBody: string): string {
    const digest = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`, 'utf8')
      .digest('hex');
    return `sha256=${digest}`;
  }

  /**
   * 校验入站签名（定长比较，防时序侧信道）。
   *
   * 返回 true 表示签名合法；格式错误或长度不一致一律视为不合法。
   */
  static verifySignature(
    rawBody: string,
    signature: string,
    timestamp: string,
    secret: string,
  ): boolean {
    if (!signature.startsWith('sha256=')) return false;
    const provided = signature.slice('sha256='.length).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(provided)) return false;
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`, 'utf8')
      .digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /**
   * 完整的入站校验：hook 存在 → 启用 → 体积 → 时间戳 → 签名 → 限流。
   *
   * 顺序刻意如此：**先做廉价的体积与时间戳检查，再做 HMAC**，避免用
   * 无效请求把 CPU 耗在签名计算上。
   */
  async verifyInbound(input: {
    hookId: string;
    rawBody: string;
    signature: string | undefined;
    timestamp: string | undefined;
  }): Promise<WebhookVerification> {
    const hook = await this.getConfig(input.hookId);
    if (!hook) {
      return { ok: false, reason: 'not_found', message: 'Webhook 不存在' };
    }
    if (!hook.enabled) {
      return { ok: false, reason: 'disabled', message: 'Webhook 已停用' };
    }
    const bodyBytes = Buffer.byteLength(input.rawBody, 'utf8');
    if (bodyBytes > WEBHOOK_MAX_BODY_BYTES) {
      return {
        ok: false,
        reason: 'body_too_large',
        message: `请求体超过 ${WEBHOOK_MAX_BODY_BYTES} 字节上限`,
      };
    }
    if (!input.timestamp || !input.signature) {
      return { ok: false, reason: 'bad_signature', message: '缺少签名或时间戳头' };
    }
    const ts = Number(input.timestamp);
    if (!Number.isFinite(ts)) {
      return { ok: false, reason: 'stale_timestamp', message: '时间戳格式非法' };
    }
    const drift = Math.abs(this.now() - ts);
    if (drift > this.timestampWindowMs) {
      return {
        ok: false,
        reason: 'stale_timestamp',
        message: '时间戳超出 ±5 分钟防重放窗口',
      };
    }
    const secret = this.sealer.decrypt(hook.secret);
    if (!WebhookStore.verifySignature(input.rawBody, input.signature, input.timestamp, secret)) {
      return { ok: false, reason: 'bad_signature', message: '签名校验失败' };
    }
    if (!this.limiter.hit(hook.id, hook.rateLimitPerMin, this.now())) {
      return {
        ok: false,
        reason: 'rate_limited',
        message: `触发频率超过每分钟 ${hook.rateLimitPerMin} 次上限`,
      };
    }
    return { ok: true, hook };
  }

  /* ------------------------------ 模板渲染 ----------------------------- */

  /**
   * 渲染 `promptTemplate`：把 `{{payload}}` 替换为截断后的安全 JSON 文本。
   *
   * 载荷里的键值可能包含密钥样式字符串，渲染前统一脱敏；
   * JSON 序列化后截断到 8000 字符，避免撑爆上下文。
   */
  static renderPromptTemplate(
    template: string,
    payload: unknown,
    options: { maxPayloadChars?: number } = {},
  ): string {
    const maxChars = options.maxPayloadChars ?? 8000;
    let json: string;
    try {
      json = JSON.stringify(payload ?? null, null, 2) ?? 'null';
    } catch {
      json = '"[无法序列化的载荷]"';
    }
    json = sanitizeExportText(json);
    if (json.length > maxChars) {
      json = `${json.slice(0, maxChars)}…[已截断]`;
    }
    return template.replace(/\{\{\s*payload\s*\}\}/g, json);
  }

  /** 释放限流窗口（宿主退出时调用）。 */
  dispose(): void {
    this.limiter.clear();
  }

  /** 校验 hook id 的安全字符集（防止路径穿越 / 注入）。 */
  static assertValidId(id: string): void {
    if (!/^wh_[0-9a-f]{16}$/.test(id)) {
      throw new ValidationError(`非法 Webhook id：${id}`);
    }
  }
}
