/**
 * 桌面端（Tauri 2.0）运行环境探测。
 *
 * 桌面端把 Web 前端**同源加载**在 `http://127.0.0.1:<port>/` 上，因此绝大多数
 * 逻辑与普通浏览器完全一致。这里只做两件小事：
 *
 * 1. `isDesktopRuntime()`：判断当前是否运行在 Tauri 宿主里（用于微调文案与链接行为）；
 * 2. `openExternalUrl()`：统一的外部链接打开方式，保证普通浏览器里的默认行为
 *    （新标签页）不被破坏。
 */

/** Tauri 2.0 注入到 window 上的内部对象。 */
interface TauriInternalsWindow {
  __TAURI_INTERNALS__?: unknown;
}

/** 是否运行在 Tauri 桌面宿主内。 */
export function isDesktopRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const scope = window as unknown as TauriInternalsWindow;
  return scope.__TAURI_INTERNALS__ !== undefined && scope.__TAURI_INTERNALS__ !== null;
}

/**
 * 打开一个外部链接。
 *
 * - 普通浏览器：新标签页打开（默认行为不变）；
 * - 桌面端：同样走新标签页，但因为加载源是本机回环地址，用户看到的仍是本地页面。
 *
 * 返回是否成功调用了打开动作（被拦截时返回 false，调用方可自行降级）。
 */
export function openExternalUrl(url: string): boolean {
  if (typeof window === 'undefined' || !url) return false;
  const opened = window.open(url, '_blank', 'noopener,noreferrer');
  return opened !== null;
}
