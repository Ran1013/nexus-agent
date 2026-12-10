import type { MiddlewareHandler } from 'hono';

export interface AuthOptions {
  token: string;
  /** 当前实际监听端口（端口 0 自动分配时在监听后回填）。 */
  getPort: () => number;
  /** 允许的额外来源（例如 Web 开发服务器端口）。 */
  extraOrigins?: string[];
}

/**
 * 本地接口防越权：
 * 1. 除静态资源与 /api/health 外的所有 API 必须携带 `Authorization: Bearer <token>`
 * 2. 若请求带 Origin 头，必须是本机同源（防 DNS Rebinding / 本地网页 CSRF）
 */
export function createAuthMiddleware(options: AuthOptions): MiddlewareHandler {
  return async (c, next) => {
    const port = options.getPort();
    const allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...(options.extraOrigins ?? []),
    ]);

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
