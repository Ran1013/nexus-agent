import type { MiddlewareHandler } from 'hono';

export interface AuthOptions {
  token: string;
  /** 当前实际监听端口（端口 0 自动分配时在监听后回填）。 */
  getPort: () => number;
  /** 允许的额外来源（例如 Web 开发服务器端口）。 */
  extraOrigins?: string[];
  /** 是否处于桌面端模式（Tauri 宿主内嵌加载）。 */
  desktopMode?: boolean;
  /** 环境变量（默认 `process.env`，测试可注入）。 */
  env?: NodeJS.ProcessEnv;
}

/**
 * Tauri 2.0 桌面端可能出现的 Origin。
 *
 * 桌面端主窗口实际加载的是 `http://127.0.0.1:<port>/`（同源），因此正常情况下
 * Origin 一定在白名单里。这里放行这些值只是**双保险**：即使将来改成在
 * `tauri://localhost` 里加载前端，也不会因为 Origin 校验被拦下。
 */
export const DESKTOP_ORIGINS: readonly string[] = [
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
];

/** 解析 `NEXUS_EXTRA_ORIGINS`（逗号分隔），去除空白与空项。 */
export function parseExtraOrigins(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 判断是否处于桌面端模式（`NEXUS_DESKTOP_MODE=1`）。 */
export function isDesktopMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['NEXUS_DESKTOP_MODE'] === '1';
}

export interface AllowedOriginOptions {
  /** 当前实际监听端口。 */
  port: number;
  /** 显式传入的额外来源。 */
  extraOrigins?: string[];
  /** 是否放行 Tauri 桌面端 Origin。 */
  desktopMode?: boolean;
  /** 环境变量（便于测试注入）。 */
  env?: NodeJS.ProcessEnv;
}

/**
 * 计算允许的 Origin 集合。
 *
 * 组成：
 * 1. 本机同源：`http://127.0.0.1:<port>` 与 `http://localhost:<port>`；
 * 2. 额外来源：显式传入的 `extraOrigins` + 环境变量 `NEXUS_EXTRA_ORIGINS`；
 * 3. 桌面端来源：桌面模式下追加 Tauri 的三个 Origin。
 */
export function resolveAllowedOrigins(options: AllowedOriginOptions): Set<string> {
  const env = options.env ?? process.env;
  const allowed = new Set<string>([
    `http://127.0.0.1:${options.port}`,
    `http://localhost:${options.port}`,
  ]);

  for (const origin of parseExtraOrigins(env['NEXUS_EXTRA_ORIGINS'])) allowed.add(origin);
  for (const origin of options.extraOrigins ?? []) {
    const trimmed = origin.trim();
    if (trimmed.length > 0) allowed.add(trimmed);
  }

  const desktop = options.desktopMode ?? isDesktopMode(env);
  if (desktop) for (const origin of DESKTOP_ORIGINS) allowed.add(origin);

  return allowed;
}

/**
 * 本地接口防越权：
 * 1. 除静态资源与 /api/health 外的所有 API 必须携带 `Authorization: Bearer <token>`
 * 2. 若请求带 Origin 头，必须是本机同源（防 DNS Rebinding / 本地网页 CSRF）
 */
export function createAuthMiddleware(options: AuthOptions): MiddlewareHandler {
  return async (c, next) => {
    const port = options.getPort();
    const allowedOrigins = resolveAllowedOrigins({
      port,
      extraOrigins: options.extraOrigins,
      desktopMode: options.desktopMode,
      env: options.env,
    });

    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || token !== options.token) {
      return c.json({ error: '未授权：缺少或错误的 Bearer Token' }, 401);
    }

    const origin = c.req.header('origin');
    if (origin && !allowedOrigins.has(origin)) {
      return c.json({ error: `非法来源：${origin}` }, 403);
    }

    await next();
  };
}
