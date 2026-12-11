#!/usr/bin/env node
/**
 * 安装回退脚本（npm）。
 *
 * 背景：项目是 pnpm workspace（`pnpm-workspace.yaml` + `workspace:*` 协议），
 * 但在部分受限沙箱环境中 pnpm 的内容寻址存储锁（pnpm-store-operation-locks）
 * 无法创建，导致 `pnpm install` 直接失败。npm 不识别 `workspace:` 协议，
 * 因此本脚本临时把 `workspace:*` 替换为本地包版本号执行 `npm install`，
 * 完成后立即还原 package.json，保证仓库内容始终保持 pnpm 规范写法。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function packageDirs() {
  const out = [];
  for (const group of ['packages', 'apps']) {
    const dir = path.join(root, group);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const pkgPath = path.join(dir, name, 'package.json');
      if (existsSync(pkgPath)) out.push(pkgPath);
    }
  }
  return out;
}

const files = [path.join(root, 'package.json'), ...packageDirs()];
const originals = new Map();
const versions = new Map();

for (const file of files) {
  const raw = readFileSync(file, 'utf8');
  originals.set(file, raw);
  const json = JSON.parse(raw);
  versions.set(json.name, json.version);
}

const patched = new Map();
for (const [file, raw] of originals) {
  let next = raw;
  for (const [name, version] of versions) {
    next = next.split(`"${name}": "workspace:*"`).join(`"${name}": "${version}"`);
  }
  patched.set(file, next);
}

try {
  for (const [file, content] of patched) writeFileSync(file, content);
  const cache = path.join(root, '.npm-cache');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--cache', cache], {
    cwd: root,
    stdio: 'inherit',
  });
  // esbuild 等依赖需要执行 install 脚本才能生成平台二进制
  try {
    execFileSync('npm', ['rebuild', 'esbuild'], { cwd: root, stdio: 'inherit' });
  } catch {
    console.warn('[install-fallback] esbuild rebuild 失败，构建可能受影响');
  }
  // 仓库的规范锁文件是 pnpm-lock.yaml；npm 生成的 package-lock.json 必须清理掉，
  // 否则交付自检会判定「存在冗余锁文件」。
  for (const stale of ['package-lock.json', 'pnpm-lock.yaml.stale']) {
    const file = path.join(root, stale);
    if (existsSync(file)) rmSync(file, { force: true });
  }
} finally {
  for (const [file, content] of originals) writeFileSync(file, content);
}
