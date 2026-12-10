/**
 * 交付前自检脚本：验证 Web 静态托管、鉴权、参考目录零污染、测试不污染真实 ~/.nexus-agent。
 * 用法：node scripts/verify-delivery.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecipheriv } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-'));
const webDist = path.join(root, 'apps', 'web', 'dist');
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/**
 * 解密 <stateRoot>/secrets/local.key 加密的 `nx1:iv:tag:data` 密文。
 * 自检脚本必须独立于被测代码实现解密，否则「密文正确」这件事无法自证。
 */
function decryptSecret(stateRootDir, payload) {
  if (typeof payload !== 'string' || !payload.startsWith('nx1:')) return null;
  const parts = payload.split(':');
  if (parts.length !== 4) return null;
  const key = fs.readFileSync(path.join(stateRootDir, 'secrets', 'local.key'));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64'));
  decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(parts[3], 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// 1. 启动守护进程（带 Web 静态目录）
const entry = path.join(root, 'apps', 'cli', 'dist', 'daemon-entry.js');
const child = spawn(process.execPath, [entry], {
  env: { ...process.env, NEXUS_HOME: stateRoot },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => process.stdout.write(`[daemon] ${d}`));
child.stderr.on('data', (d) => process.stderr.write(`[daemon:err] ${d}`));

async function waitDaemon() {
  for (let i = 0; i < 100; i += 1) {
    const file = path.join(stateRoot, 'daemon.json');
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const res = await fetch(`http://127.0.0.1:${parsed.port}/api/health`);
        if (res.ok) return true;
      } catch {
        /* 继续等待 */
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const health = await waitDaemon();
check('守护进程启动并响应 /api/health', health);

const info = JSON.parse(fs.readFileSync(path.join(stateRoot, 'daemon.json'), 'utf8'));
const base = `http://127.0.0.1:${info.port}`;
const auth = { Authorization: `Bearer ${info.token}` };

// 2. Web 静态资源
const index = await fetch(`${base}/`);
const html = await index.text();
check('GET / 返回 Web 前端 index.html', index.status === 200 && html.includes('<div id="root">'), `status=${index.status}`);

const assetMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
if (assetMatch) {
  const asset = await fetch(`${base}${assetMatch[1]}`);
  check('Web JS 资源可访问', asset.status === 200, `status=${asset.status}`);
} else {
  check('Web JS 资源可访问', false, '未找到资源引用');
}

// 3. 鉴权与来源校验
const noAuth = await fetch(`${base}/api/sessions`);
check('无 Token 访问 API 返回 401', noAuth.status === 401, `status=${noAuth.status}`);
const badOrigin = await fetch(`${base}/api/sessions`, {
  headers: { ...auth, Origin: 'http://evil.example.com' },
});
check('非法 Origin 返回 403', badOrigin.status === 403, `status=${badOrigin.status}`);
const goodOrigin = await fetch(`${base}/api/sessions`, { headers: { ...auth, Origin: base } });
check('同源 Origin 正常访问', goodOrigin.status === 200, `status=${goodOrigin.status}`);

// 4. 密钥脱敏
await fetch(`${base}/api/models`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    id: 'demo',
    name: 'Demo',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-secret-1234',
    models: [{ id: 'demo-chat' }],
  }),
});
const modelsRes = await (await fetch(`${base}/api/models`, { headers: auth })).json();
const rawModels = await (await fetch(`${base}/api/models`, { headers: auth })).text();
check('API 返回密钥已掩码', !rawModels.includes('sk-secret-1234'), modelsRes.providers[0]?.maskedApiKey ?? '');
const modelsFile = fs.readFileSync(path.join(stateRoot, 'config', 'models.json'), 'utf8');
check('models.json 中密钥为密文', !modelsFile.includes('sk-secret-1234') && modelsFile.includes('nx1:'));

// 4a. 多提供商写入：第二个提供商不得把第一个提供商的密钥写成明文
await fetch(`${base}/api/models`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    id: 'demo-2',
    name: 'Demo 2',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-secret-5678',
    models: [{ id: 'demo2-chat' }],
  }),
});
const modelsFile2 = fs.readFileSync(path.join(stateRoot, 'config', 'models.json'), 'utf8');
const providersOnDisk = JSON.parse(modelsFile2).providers;
check(
  '多提供商写入后所有密钥均为密文',
  !modelsFile2.includes('sk-secret-1234') &&
    !modelsFile2.includes('sk-secret-5678') &&
    (modelsFile2.match(/nx1:/g) ?? []).length >= 2,
  `密文数量=${(modelsFile2.match(/nx1:/g) ?? []).length}`,
);
check(
  '多提供商的密钥均可正确解密回原文',
  decryptSecret(stateRoot, providersOnDisk?.demo?.apiKey) === 'sk-secret-1234' &&
    decryptSecret(stateRoot, providersOnDisk?.['demo-2']?.apiKey) === 'sk-secret-5678',
);

// 4b. MCP 配置：GET 不得返回明文，回传掩码值不得破坏真实密钥
await fetch(`${base}/api/mcp`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'demo-mcp',
    transport: 'stdio',
    command: 'definitely-not-a-real-binary-xyz',
    args: [],
    env: { API_TOKEN: 'secret-token-9999' },
    headers: {},
  }),
});
const rawMcp = await (await fetch(`${base}/api/mcp`, { headers: auth })).text();
check(
  'GET /api/mcp 不返回明文密钥',
  !rawMcp.includes('secret-token-9999') && rawMcp.includes('***9999'),
);
const mcpListed = JSON.parse(rawMcp);
const mcpServer = mcpListed.servers.find((s) => s.name === 'demo-mcp');
check('GET /api/mcp 附带连接状态与工具数', typeof mcpServer?.connected === 'boolean' && typeof mcpServer?.toolCount === 'number');
// 模拟 `nexus mcp remove`：把掩码值原样回写
await fetch(`${base}/api/mcp`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({ ...mcpServer, enabled: false }),
});
const mcpFile = fs.readFileSync(path.join(stateRoot, 'config', 'mcp.json'), 'utf8');
const mcpOnDisk = JSON.parse(mcpFile).mcpServers['demo-mcp'];
const decryptedToken = decryptSecret(stateRoot, mcpOnDisk?.env?.API_TOKEN);
check(
  '回传掩码值后 MCP 真实密钥未被覆盖（解密后仍等于原值）',
  decryptedToken === 'secret-token-9999',
  `解密结果=${decryptedToken ?? '(解密失败)'}`,
);

// 4b. CLI 与 Web 共享同一会话存储（同一守护进程）
const created = await fetch(`${base}/api/sessions`, {
  method: 'POST',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({ mode: 'chat', title: '互通校验' }),
});
const createdView = await created.json();
const listed = await (await fetch(`${base}/api/sessions`, { headers: auth })).json();
check(
  'CLI 与 Web 共享同一会话列表（同一守护进程状态）',
  created.status === 201 && listed.some((s) => s.sessionId === createdView.sessionId),
  `会话数=${listed.length}`,
);

// 5. 停止守护进程
child.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 500));

// 6. 参考目录零污染
const refs = ['deepseek-harness', 'emperor-agent', 'hermes-agent', 'wali'];
const workspaceRoot = path.resolve(root, '..');
const cutoff = fs.statSync(path.join(workspaceRoot, 'DEVELOPMENT_PLAN.md')).mtimeMs;
for (const ref of refs) {
  const dir = path.join(workspaceRoot, ref);
  if (!fs.existsSync(dir)) continue;
  let newer = 0;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (fs.statSync(full).mtimeMs > cutoff) newer += 1;
    }
  };
  walk(dir);
  check(`参考目录 ${ref} 无本次新增/修改文件`, newer === 0, `改动文件数=${newer}`);
}

// 7. 真实 ~/.nexus-agent 未被测试创建
const realHome = path.join(os.homedir(), '.nexus-agent');
check('测试未创建真实 ~/.nexus-agent', !fs.existsSync(realHome));

// 8. 包管理器锁文件保持单一（pnpm）
check(
  '仅保留 pnpm-lock.yaml，无冗余 package-lock.json / pnpm-lock.yaml.stale',
  fs.existsSync(path.join(root, 'pnpm-lock.yaml')) &&
    !fs.existsSync(path.join(root, 'package-lock.json')) &&
    !fs.existsSync(path.join(root, 'pnpm-lock.yaml.stale')),
);

const failed = results.filter((r) => !r.ok);
console.log(`\n自检完成：${results.length - failed.length}/${results.length} 项通过`);
process.exit(failed.length === 0 ? 0 : 1);
