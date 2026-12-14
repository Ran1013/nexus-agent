#!/usr/bin/env node
/**
 * Sidecar 打包脚本。
 *
 * 产出两样东西：
 * 1. `apps/desktop/dist/nexus-daemon.cjs` —— 用 esbuild 把 Sidecar 入口打成**单文件**
 *    CommonJS（Node 22+ 可直接 `node dist/nexus-daemon.cjs` 运行）；
 * 2. `apps/desktop/src-tauri/resources/web-dist/` —— `apps/web/dist` 的同步副本，
 *    供 Tauri 打包进安装包（Sidecar 通过 `NEXUS_STATIC_DIR` 指向它）。
 *
 * 全程离线：不访问网络，不依赖 Rust 工具链。
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');

const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));

const entry = path.join(appRoot, 'src', 'sidecar-entry.ts');
const outFile = path.join(appRoot, 'dist', 'nexus-daemon.cjs');
const webDist = path.join(repoRoot, 'apps', 'web', 'dist');
const resourceDir = path.join(appRoot, 'src-tauri', 'resources', 'web-dist');

/** 递归复制目录（跳过目标目录自身，保证可重复执行）。 */
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entryItem of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entryItem.name);
    const dest = path.join(to, entryItem.name);
    if (entryItem.isDirectory()) copyDir(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

async function main() {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  await build({
    entryPoints: [entry],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    minify: false,
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    // 版本号在打包时写死：单文件 Sidecar 运行时读不到 package.json。
    define: {
      __NEXUS_DESKTOP_VERSION__: JSON.stringify(pkg.version),
    },
    banner: {
      js: '/* Nexus Agent Desktop Sidecar — 由 esbuild 生成，请勿手工修改 */',
    },
  });

  const sizeKb = Math.round(fs.statSync(outFile).size / 1024);
  console.log(`[bundle-sidecar] 已生成 ${path.relative(repoRoot, outFile)}（${sizeKb} KB）`);

  if (!fs.existsSync(path.join(webDist, 'index.html'))) {
    throw new Error(
      `未找到 Web 前端构建产物：${webDist}。请先执行 \`pnpm --filter @nexus/web build\`。`,
    );
  }

  // 每次同步前先清空目标目录，避免上一次构建残留的文件混进安装包。
  fs.rmSync(resourceDir, { recursive: true, force: true });
  copyDir(webDist, resourceDir);
  console.log(
    `[bundle-sidecar] 已同步 Web 静态资源 → ${path.relative(repoRoot, resourceDir)}`,
  );
}

main().catch((err) => {
  console.error(`[bundle-sidecar] 打包失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
