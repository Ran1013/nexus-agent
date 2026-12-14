#!/usr/bin/env node
/**
 * Node 22+ SEA（Single Executable Application）Sidecar 生成器。
 *
 * 产出：`apps/desktop/src-tauri/binaries/nexus-daemon-<target-triple>[.exe]`
 *
 * 流程：
 * 1. 用 `node --experimental-sea-config` 生成 SEA blob；
 * 2. 复制当前 `node` 可执行文件到目标文件名；
 * 3. 用 `postject` 把 blob 以 `NODE_SEA_BLOB` 资源注入二进制；
 * 4. macOS 额外做一次临时签名（`codesign --remove-signature` + `codesign --sign -`）；
 * 5. 执行 `--version` 冒烟验证。
 *
 * 说明：本脚本**不属于离线门禁**（需要 npx 下载 postject），
 * 只在打包安装包（`pnpm --filter @nexus/desktop run build:sea`）时执行。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');

const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const bundleFile = path.join(appRoot, 'dist', 'nexus-daemon.cjs');
const buildDir = path.join(appRoot, 'dist', 'sea');
const binariesDir = path.join(appRoot, 'src-tauri', 'binaries');

/** Node 官方文档规定的 SEA 哨兵熔丝。 */
const SENTINEL_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function parseArgs(argv) {
  const options = { targetTriple: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target-triple') {
      options.targetTriple = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--target-triple=')) {
      options.targetTriple = arg.slice('--target-triple='.length);
    }
  }
  return options;
}

function resolveTriple() {
  const override = parseArgs(process.argv.slice(2)).targetTriple;
  if (override) return override;
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc';
  throw new Error(`当前平台 ${process.platform} 不发布桌面安装包`);
}

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options });
}

function main() {
  const triple = resolveTriple();
  const binaryName = `nexus-daemon-${triple}${process.platform === 'win32' ? '.exe' : ''}`;
  const binaryPath = path.join(binariesDir, binaryName);

  if (!fs.existsSync(bundleFile)) {
    throw new Error(
      `未找到 Sidecar 打包产物：${bundleFile}。请先执行 \`pnpm --filter @nexus/desktop run build\`。`,
    );
  }

  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(binariesDir, { recursive: true });

  const blobPath = path.join(buildDir, `${triple}.sea-blob`);
  const seaConfigPath = path.join(buildDir, `${triple}.sea-config.json`);

  const seaConfig = {
    main: bundleFile,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  fs.writeFileSync(seaConfigPath, `${JSON.stringify(seaConfig, null, 2)}\n`);

  console.log(`[build-sea] 生成 SEA blob：${path.relative(appRoot, blobPath)}`);
  run(process.execPath, ['--experimental-sea-config', seaConfigPath]);

  if (!fs.existsSync(blobPath)) {
    throw new Error('SEA blob 未生成，请检查 Node 版本（需要 Node 22 及以上）');
  }

  fs.copyFileSync(process.execPath, binaryPath);
  if (process.platform !== 'win32') fs.chmodSync(binaryPath, 0o755);

  if (process.platform === 'darwin') {
    // macOS：注入 SEA blob 前必须先移除原有签名，否则 postject 会破坏 Mach-O 签名结构。
    run('codesign', ['--remove-signature', binaryPath]);
  }

  console.log(`[build-sea] 注入 blob → ${path.relative(appRoot, binaryPath)}`);
  // postject 通过 npx 临时获取：使用仓库内的缓存目录，避免依赖用户 home 下的 npm 缓存。
  const npmCache = path.resolve(appRoot, '..', '..', '.npm-cache');
  fs.mkdirSync(npmCache, { recursive: true });
  const postjectArgs = [
    '--yes',
    'postject@1.0.0-alpha.6',
    binaryPath,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    SENTINEL_FUSE,
  ];
  if (process.platform === 'darwin') {
    // macOS Node 22 SEA 强制要求指定 Mach-O 段名为 NODE_SEA，否则运行时找不到注入的脚本。
    postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  }
  run(process.platform === 'win32' ? 'npx.cmd' : 'npx', postjectArgs, {
    env: { ...process.env, npm_config_cache: npmCache },
    shell: process.platform === 'win32',
  });

  if (process.platform === 'darwin') {
    // 注入完成后做临时（ad-hoc）签名，确保 Apple Silicon / Gatekeeper 可执行。
    run('codesign', ['--sign', '-', binaryPath]);
  }

  const smoke = execFileSync(binaryPath, ['--version'], { encoding: 'utf8' });
  const parsed = JSON.parse(smoke.trim());
  if (parsed.version !== pkg.version) {
    throw new Error(
      `SEA 冒烟验证失败：期望版本 ${pkg.version}，实际 ${String(parsed.version)}`,
    );
  }
  console.log(`[build-sea] 冒烟验证通过：nexus-daemon ${parsed.version}`);
}

try {
  main();
} catch (err) {
  console.error(`[build-sea] 生成失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
