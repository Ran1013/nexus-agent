import { afterEach, describe, expect, it } from 'vitest';
import { isDesktopRuntime, openExternalUrl } from '../src/lib/desktop';

/**
 * V12 桌面端运行环境探测测试。
 *
 * 纯内存桩：不启动浏览器、不访问网络。
 */
const globalScope = globalThis as unknown as { window?: unknown };

afterEach(() => {
  delete globalScope.window;
});

describe('V12 桌面端运行环境探测', () => {
  it('没有 window 时判定为非桌面端', () => {
    expect(isDesktopRuntime()).toBe(false);
  });

  it('存在 __TAURI_INTERNALS__ 时判定为桌面端', () => {
    globalScope.window = { __TAURI_INTERNALS__: {} };
    expect(isDesktopRuntime()).toBe(true);
  });

  it('普通浏览器（无 Tauri 内部对象）判定为非桌面端', () => {
    globalScope.window = { open: () => null };
    expect(isDesktopRuntime()).toBe(false);
  });

  it('openExternalUrl 走新标签页并返回是否成功', () => {
    const opened: string[] = [];
    globalScope.window = {
      open: (url: string, target: string) => {
        opened.push(`${url}|${target}`);
        return {};
      },
    };
    expect(openExternalUrl('http://127.0.0.1:3721/')).toBe(true);
    expect(opened).toEqual(['http://127.0.0.1:3721/|_blank']);
  });

  it('弹窗被拦截时返回 false', () => {
    globalScope.window = { open: () => null };
    expect(openExternalUrl('http://127.0.0.1:3721/')).toBe(false);
  });

  it('空链接不会触发打开动作', () => {
    globalScope.window = { open: () => ({}) };
    expect(openExternalUrl('')).toBe(false);
  });
});
