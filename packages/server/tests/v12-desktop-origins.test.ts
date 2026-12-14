import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  DESKTOP_ORIGINS,
  createAuthMiddleware,
  parseExtraOrigins,
  resolveAllowedOrigins,
} from '../src/auth.js';

/**
 * V12 桌面端 Origin 白名单测试。
 *
 * 全离线：只用 Hono 的内存请求（`app.request`），不启动任何真实端口，
 * 也不触碰用户的 `~/.nexus-agent`。
 */

function buildApp(options: {
  token?: string;
  extraOrigins?: string[];
  desktopMode?: boolean;
  env?: Record<string, string | undefined>;
}): Hono {
  const app = new Hono();
  const token = options.token ?? 'test-token';
  app.use(
    '/api/*',
    createAuthMiddleware({
      token,
      getPort: () => 3721,
      extraOrigins: options.extraOrigins,
      desktopMode: options.desktopMode,
      env: options.env as NodeJS.ProcessEnv | undefined,
    }),
  );
  app.get('/api/ping', (c) => c.json({ ok: true }));
  return app;
}

describe('V12 桌面端 Origin 白名单', () => {
  it('桌面模式放行 tauri://localhost 与 http://tauri.localhost', () => {
    const allowed = resolveAllowedOrigins({
      port: 3721,
      desktopMode: true,
      env: { NEXUS_DESKTOP_MODE: '1' },
    });
    expect(allowed.has('tauri://localhost')).toBe(true);
    expect(allowed.has('http://tauri.localhost')).toBe(true);
    expect(allowed.has('https://tauri.localhost')).toBe(true);
    expect(DESKTOP_ORIGINS.length).toBe(3);
  });

  it('桌面模式仍然拒绝未知外部 Origin', async () => {
    const app = buildApp({ desktopMode: true });
    const res = await app.request('/api/ping', {
      headers: { Authorization: 'Bearer test-token', Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('桌面模式允许本机同源与 tauri Origin', async () => {
    const app = buildApp({ desktopMode: true });
    const sameOrigin = await app.request('/api/ping', {
      headers: { Authorization: 'Bearer test-token', Origin: 'http://127.0.0.1:3721' },
    });
    expect(sameOrigin.status).toBe(200);

    const tauriOrigin = await app.request('/api/ping', {
      headers: { Authorization: 'Bearer test-token', Origin: 'tauri://localhost' },
    });
    expect(tauriOrigin.status).toBe(200);
  });

  it('非桌面模式不放行 tauri Origin', async () => {
    const app = buildApp({ desktopMode: false });
    const res = await app.request('/api/ping', {
      headers: { Authorization: 'Bearer test-token', Origin: 'tauri://localhost' },
    });
    expect(res.status).toBe(403);
  });

  it('NEXUS_EXTRA_ORIGINS 追加的来源被放行', async () => {
    const env = { NEXUS_EXTRA_ORIGINS: 'http://127.0.0.1:5173, http://localhost:5173' };
    const app = buildApp({ desktopMode: false, env });
    const allowed = resolveAllowedOrigins({
      port: 3721,
      env: env as NodeJS.ProcessEnv,
    });
    expect(allowed.has('http://127.0.0.1:5173')).toBe(true);
    expect(allowed.has('http://localhost:5173')).toBe(true);

    const res = await app.request('/api/ping', {
      headers: { Authorization: 'Bearer test-token', Origin: 'http://127.0.0.1:5173' },
    });
    expect(res.status).toBe(200);
  });

  it('缺少或错误令牌一律 401（与 Origin 无关）', async () => {
    const app = buildApp({ desktopMode: true });
    expect((await app.request('/api/ping')).status).toBe(401);
    expect(
      (
        await app.request('/api/ping', {
          headers: { Authorization: 'Bearer wrong', Origin: 'tauri://localhost' },
        })
      ).status,
    ).toBe(401);
  });

  it('parseExtraOrigins 去掉空白与空项', () => {
    expect(parseExtraOrigins(undefined)).toEqual([]);
    expect(parseExtraOrigins('')).toEqual([]);
    expect(parseExtraOrigins(' a , ,b ')).toEqual(['a', 'b']);
  });
});
