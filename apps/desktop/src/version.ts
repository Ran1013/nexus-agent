/**
 * 构建期注入的版本号（由 `scripts/bundle-sidecar.mjs` 通过 esbuild `define` 替换）。
 *
 * 单文件 Sidecar 运行时读不到 `package.json`，因此版本必须在打包时写死。
 */
declare const __NEXUS_DESKTOP_VERSION__: string;

export const DESKTOP_VERSION: string =
  typeof __NEXUS_DESKTOP_VERSION__ === 'string' ? __NEXUS_DESKTOP_VERSION__ : '0.0.0';
