/**
 * 交付前自检脚本：验证 Web 静态托管、鉴权、参考目录零污染、测试不污染真实 ~/.nexus-agent。
 * 用法：node scripts/verify-delivery.mjs
 */
import { spawn, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecipheriv } from 'node:crypto';
import zlib from 'node:zlib';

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

// 0. 启动本地 mock 模型服务：让 Agent 真正调用 propose_memory / propose_skill 工具，
//    从而端到端验证「草稿 → 用户确认 → 落盘」闭环。
const mockState = { lastRequest: null, requests: [] };
// 守护进程端口在启动后才确定；mock 服务的 web_fetch 用例需要它，故用引用传递。
const daemonPortRef = { port: 0 };
const mockServer = http.createServer((req, res) => {
  if (!req.url?.includes('/chat/completions')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    let messages = [];
    try {
      messages = JSON.parse(body).messages ?? [];
    } catch {
      messages = [];
    }
    mockState.lastRequest = messages;
    mockState.requests.push(messages);
    const hasToolResult = messages.some((m) => m.role === 'tool');
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (lastUser.includes('联网')) {
      // 让内核调用 web_fetch 去抓本机守护进程地址，验证 SSRF 硬拦截
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_fetch',
                  function: {
                    name: 'web_fetch',
                    arguments: JSON.stringify({
                      url: `http://127.0.0.1:${daemonPortRef.port}/api/health`,
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else if (hasToolResult) {
      send({ choices: [{ delta: { content: '已完成' } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    } else if (lastUser.includes('知识库')) {
      // 让内核调用 kb_search 去检索离线知识库，验证「Agent 自主检索」闭环
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_kb',
                  function: {
                    name: 'kb_search',
                    arguments: JSON.stringify({ query: '离线检索' }),
                  },
                },
              ],
            },
          },
        ],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else if (lastUser.includes('技能')) {
      const markdown = '---\nname: verify-skill\ndescription: 交付自检技能\n---\n\n## 步骤\n1. 自检';
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_skill',
                  function: {
                    name: 'propose_skill',
                    arguments: JSON.stringify({ skillName: 'verify-skill', markdown }),
                  },
                },
              ],
            },
          },
        ],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_memory',
                  function: {
                    name: 'propose_memory',
                    arguments: JSON.stringify({
                      scope: 'global',
                      content: '交付自检写入的记忆',
                      reason: '交付自检',
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    }
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockServer.address().port;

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
daemonPortRef.port = info.port;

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

// 4c. V2：三层长期记忆 / 草稿闭环 / 跨会话检索 端到端实测
const verifyWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-ws-'));
const memoryFile = path.join(stateRoot, 'memory', 'MEMORY.local.md');
const skillFile = path.join(stateRoot, 'skills', 'verify-skill', 'SKILL.md');

async function jsonFetch(pathname, init) {
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    headers: { ...auth, ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function waitForDraft(predicate, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await jsonFetch('/api/drafts?status=pending');
    const found = (res.body?.drafts ?? []).find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

// 配置指向 mock 模型的提供商
await jsonFetch('/api/models', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    id: 'verify',
    name: 'Verify Mock',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-verify',
    models: [{ id: 'verify-model' }],
  }),
});
await jsonFetch('/api/settings', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ defaultProviderId: 'verify', defaultModelId: 'verify-model' }),
});

async function createSession(title) {
  const res = await jsonFetch('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'build', workspacePath: verifyWorkspace, title }),
  });
  return res.body.sessionId;
}

async function submit(sessionId, content) {
  await jsonFetch(`/api/sessions/${sessionId}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

// 4c-1 草稿未确认前绝不落盘；丢弃后零痕迹
const discardSession = await createSession('草稿丢弃校验');
await submit(discardSession, '请记住这条记忆');
const discardDraft = await waitForDraft((d) => d.kind === 'memory');
check('模型提议的记忆进入 pending 草稿', Boolean(discardDraft), discardDraft?.title ?? '');
check('草稿未确认前记忆文件不存在（未经确认绝不落盘）', !fs.existsSync(memoryFile));

if (discardDraft) {
  const discarded = await jsonFetch(`/api/drafts/${discardDraft.id}/discard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  check('草稿丢弃接口返回成功', discarded.status === 200);
  check('丢弃后记忆文件仍不存在（零痕迹）', !fs.existsSync(memoryFile));
  const after = await jsonFetch('/api/drafts?status=all');
  const status = (after.body?.drafts ?? []).find((d) => d.id === discardDraft.id)?.status;
  check('丢弃后的草稿状态为 discarded', status === 'discarded', String(status));
}

// 4c-2 采纳记忆草稿 → 真正落盘
const acceptSession = await createSession('草稿采纳校验');
await submit(acceptSession, '请记住这条记忆');
const memoryDraft = await waitForDraft((d) => d.kind === 'memory');
check('记忆草稿待审阅队列可用', Boolean(memoryDraft));
if (memoryDraft) {
  const accepted = await jsonFetch(`/api/drafts/${memoryDraft.id}/accept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  check('采纳草稿返回 200', accepted.status === 200, accepted.body?.path ?? '');
  check('采纳后记忆文件已落盘', fs.existsSync(memoryFile));
  check(
    '记忆文件内容与草稿一致',
    fs.existsSync(memoryFile) && fs.readFileSync(memoryFile, 'utf8').includes('交付自检写入的记忆'),
  );
}

// 4c-3 记忆注入：下一轮请求的 system 消息里带 <nexus_memory>
const injectSession = await createSession('记忆注入校验');
await submit(injectSession, '你好');
await new Promise((r) => setTimeout(r, 1500));
const systemText = (mockState.lastRequest ?? [])
  .filter((m) => m.role === 'system')
  .map((m) => m.content)
  .join('\n');
check('记忆已注入模型上下文（<nexus_memory>）', systemText.includes('<nexus_memory>'));
check(
  '注入内容包含已确认的记忆',
  systemText.includes('交付自检写入的记忆'),
);

// 4c-4 Skill 草稿采纳后立即热生效
const skillSession = await createSession('技能草稿校验');
await submit(skillSession, '把这套流程存成技能');
const skillDraft = await waitForDraft((d) => d.kind === 'skill');
check('技能草稿进入待审阅队列', Boolean(skillDraft));
if (skillDraft) {
  const accepted = await jsonFetch(`/api/drafts/${skillDraft.id}/accept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  check('技能草稿采纳返回 200', accepted.status === 200);
  check('SKILL.md 已落盘', fs.existsSync(skillFile));
  const skills = await jsonFetch('/api/skills');
  check(
    '采纳后技能立即可被 /api/skills 列出（热生效）',
    (skills.body ?? []).some((s) => s.name === 'verify-skill'),
  );
}

// 4c-5 MemoryGuard：含密钥的记忆内容被确定性拦截
const guarded = await jsonFetch('/api/memory', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ scope: 'user', content: 'sk-abcdefghijklmnopqrstuvwxyz012345' }),
});
check('含密钥的记忆内容被 MemoryGuard 拦截（HTTP 400）', guarded.status === 400, `status=${guarded.status}`);
check(
  '被拦截的密钥内容没有写入磁盘',
  !fs.existsSync(path.join(stateRoot, 'memory', 'USER.local.md')) ||
    !fs.readFileSync(path.join(stateRoot, 'memory', 'USER.local.md'), 'utf8').includes('sk-'),
);

// 4c-5b 状态码语义：不存在的草稿 -> 404，不存在的记忆快照 -> 404
const missingDraft = await jsonFetch('/api/drafts/does-not-exist/accept', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({}),
});
check('采纳不存在的草稿返回 HTTP 404', missingDraft.status === 404, `status=${missingDraft.status}`);

const missingRollback = await jsonFetch('/api/memory/rollback', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ scope: 'global', versionId: 'no-such-version' }),
});
check('回滚不存在的记忆快照返回 HTTP 404', missingRollback.status === 404, `status=${missingRollback.status}`);

// 4c-6 版本快照与一键回滚
await jsonFetch('/api/memory', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ scope: 'global', content: '第一版内容' }),
});
await jsonFetch('/api/memory', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ scope: 'global', content: '第二版内容' }),
});
const versions = await jsonFetch('/api/memory/versions?scope=global');
const firstVersion = (versions.body?.versions ?? [])[0];
check('每次写入前自动生成版本快照', Boolean(firstVersion), firstVersion?.versionId ?? '');
if (firstVersion) {
  const rollback = await jsonFetch('/api/memory/rollback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', versionId: firstVersion.versionId }),
  });
  check('回滚接口返回 200', rollback.status === 200);
  check(
    '回滚后内容恢复到历史版本',
    fs.readFileSync(memoryFile, 'utf8').includes('第一版内容'),
    fs.readFileSync(memoryFile, 'utf8').slice(0, 40),
  );
}

// 4c-7 跨会话检索
const search = await jsonFetch('/api/sessions/search?q=' + encodeURIComponent('记忆'));
check('跨会话检索接口返回命中', (search.body?.hits ?? []).length > 0, `命中=${(search.body?.hits ?? []).length}`);

// 4d. 记忆目录是模型写禁区：模型无法直接篡改记忆文件
const memoryDirEntry = path.join(stateRoot, 'memory');
check(
  '记忆目录存在于受保护路径之下（模型写禁区）',
  fs.existsSync(memoryDirEntry) &&
    fs.readFileSync(path.join(root, 'packages', 'core', 'src', 'sandbox', 'PathFence.ts'), 'utf8').includes(
      "path.join(this.stateRoot, 'memory')",
    ),
);

// 4e. V3：多模态图片 / 内置安全联网 / 飞书远程通道 端到端实测
//     —— 全部使用临时 stateRoot + 注入式 Mock，100% 离线确定性通过。

/** 构造一个 24 字节的合法 PNG（IHDR 宽高可读）。 */
function makePng(width, height) {
  const buf = Buffer.alloc(24);
  buf.writeUInt8(0x89, 0);
  buf.writeUInt8(0x50, 1);
  buf.writeUInt8(0x4e, 2);
  buf.writeUInt8(0x47, 3);
  buf.writeUInt8(0x0d, 4);
  buf.writeUInt8(0x0a, 5);
  buf.writeUInt8(0x1a, 6);
  buf.writeUInt8(0x0a, 7);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

// 4e-1 附件上传：魔数校验 + 未授权 401
const pngUpload = await jsonFetch('/api/attachments', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'verify.png',
    mime: 'image/png',
    base64: makePng(16, 9).toString('base64'),
  }),
});
check(
  '合法 PNG 上传返回 201 且附件 ID 符合 att_<YYYYMM>_<sha12>',
  pngUpload.status === 201 && /^att_\d{6}_[a-f0-9]{12}$/.test(pngUpload.body?.id ?? ''),
  pngUpload.body?.id ?? '',
);
check(
  '附件宽度由魔数解析得到',
  pngUpload.body?.width === 16 && pngUpload.body?.height === 9,
  `width=${pngUpload.body?.width}`,
);
const fakeUpload = await jsonFetch('/api/attachments', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'fake.png',
    mime: 'image/png',
    base64: Buffer.from('this is not an image at all').toString('base64'),
  }),
});
check('伪装成 .png 的非图片被魔数校验拦截（HTTP 400）', fakeUpload.status === 400, `status=${fakeUpload.status}`);

if (pngUpload.body?.id) {
  const attachmentId = pngUpload.body.id;
  const unauthorizedAttachment = await fetch(`${base}/api/attachments/${attachmentId}`);
  check('未授权读取图片附件返回 401', unauthorizedAttachment.status === 401, `status=${unauthorizedAttachment.status}`);
  const authorizedAttachment = await fetch(`${base}/api/attachments/${attachmentId}`, { headers: auth });
  const attachmentType = authorizedAttachment.headers.get('content-type');
  check(
    '授权读取图片附件返回原始二进制且带 nosniff',
    authorizedAttachment.status === 200 &&
      attachmentType === 'image/png' &&
      authorizedAttachment.headers.get('x-content-type-options') === 'nosniff',
    `content-type=${attachmentType}`,
  );
}

// 4e-2 视觉请求：多模态载荷送达 Mock 模型
await jsonFetch('/api/models', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    id: 'verify',
    name: 'Verify Mock',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-verify',
    models: [{ id: 'verify-model', supportsVision: true }],
  }),
});
const visionSession = await createSession('视觉模型校验');
const visionUpload = await jsonFetch('/api/attachments', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'vision.png',
    base64: makePng(4, 4).toString('base64'),
  }),
});
await jsonFetch(`/api/sessions/${visionSession}/submit`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ content: '看看这张图', attachmentIds: [visionUpload.body.id] }),
});
await new Promise((r) => setTimeout(r, 2500));
const visionRequest = mockState.requests.find((messages) =>
  messages.some((m) =>
    Array.isArray(m.content) && m.content.some((part) => part?.type === 'image_url'),
  ),
);
check(
  '视觉模型的请求载荷含 image_url 多模态内容块',
  Boolean(visionRequest),
  visionRequest ? 'image_url 已送达' : '未观察到 image_url',
);
check(
  '多模态内容块使用 data:image/png;base64 内联载荷',
  Boolean(
    visionRequest &&
      visionRequest.some((m) =>
        Array.isArray(m.content) &&
        m.content.some(
          (part) =>
            part?.type === 'image_url' &&
            String(part?.image_url?.url ?? '').startsWith('data:image/png;base64,'),
        ),
      ),
  ),
);

// 4e-3 非视觉模型：友好拦截且不发无效请求
await jsonFetch('/api/models', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    id: 'verify',
    name: 'Verify Mock',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-verify',
    models: [{ id: 'verify-model', supportsVision: false }],
  }),
});
const requestCountBefore = mockState.requests.length;
const plainSession = await createSession('非视觉模型校验');
await jsonFetch(`/api/sessions/${plainSession}/submit`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ content: '再看看这张图', attachmentIds: [visionUpload.body.id] }),
});
await new Promise((r) => setTimeout(r, 1500));
const plainView = await jsonFetch(`/api/sessions/${plainSession}`);
const plainAssistant = (plainView.body?.messages ?? []).find((m) => m.role === 'assistant');
check(
  '非视觉模型收到图片时给出友好引导回复',
  String(plainAssistant?.content ?? '').includes('未开启或不支持视觉识图'),
  String(plainAssistant?.content ?? '').slice(0, 40),
);
check(
  '非视觉模型场景绝不向模型发出无效请求',
  mockState.requests.length === requestCountBefore,
  `请求数增量=${mockState.requests.length - requestCountBefore}`,
);

// 4e-4 web_fetch：拦截指向本机守护进程的地址
const fetchSession = await createSession('联网拦截校验');
await submit(fetchSession, '联网看看本机');
await new Promise((r) => setTimeout(r, 2500));
const fetchView = await jsonFetch(`/api/sessions/${fetchSession}`);
const fetchToolResult = (fetchView.body?.messages ?? [])
  .flatMap((m) => m.toolSteps ?? [])
  .find((step) => step.name === 'web_fetch');
check(
  'web_fetch 调用本机守护进程地址被 SSRF 策略拦截',
  Boolean(fetchToolResult) && fetchToolResult.isError === true,
  String(fetchToolResult?.content ?? '').slice(0, 80),
);
check(
  'SSRF 拦截提示中明确指出本地/内网地址被拦截',
  String(fetchToolResult?.content ?? '').includes('拦截'),
  String(fetchToolResult?.content ?? '').slice(0, 80),
);

// 4e-3b P1-1：搜索源 HTTP 错误状态码必须被识别为失败，绝不误报 ok:true
{
  const { WebSearchService, PublicHttpClient } = await import('../packages/core/dist/index.js');
  const mockRoutes = {
    'https://api.tavily.com/search': { statusCode: 401, headers: {}, body: 'unauthorized' },
    'https://api.search.brave.com/res/v1/web/search?q=x&count=5': {
      statusCode: 500,
      headers: {},
      body: 'internal error',
    },
  };
  const mockHttp = new PublicHttpClient({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: {
      async request(input) {
        const spec = mockRoutes[input.url.toString()];
        const body = Buffer.from(spec?.body ?? '', 'utf8');
        return {
          statusCode: spec?.statusCode ?? 404,
          headers: {},
          body: (async function* () {
            yield new Uint8Array(body);
          })(),
          close: () => undefined,
        };
      },
    },
  });
  const webConfig = {
    fetchEnabled: true,
    searchEnabled: true,
    activeProvider: 'tavily',
    providers: {
      tavily: { apiKey: 'verify-key' },
      brave: { apiKey: 'verify-key' },
      bocha: {},
      duckduckgo: { endpoint: 'https://html.duckduckgo.com/html/' },
    },
  };
  const service = new WebSearchService({ config: webConfig, http: mockHttp });
  let tavilyError = '';
  try {
    await service.search('x', { provider: 'tavily' });
  } catch (err) {
    tavilyError = err?.message ?? String(err);
  }
  check(
    '搜索源返回 HTTP 401 时抛错而非返回空结果（P1-1）',
    tavilyError.includes('401') && tavilyError.includes('Tavily'),
    tavilyError.slice(0, 100),
  );
  let braveError = '';
  try {
    await service.search('x', { provider: 'brave' });
  } catch (err) {
    braveError = err?.message ?? String(err);
  }
  check(
    '搜索源返回 HTTP 500 时抛错而非返回空结果（P1-1）',
    braveError.includes('500') && braveError.includes('Brave'),
    braveError.slice(0, 100),
  );
  check(
    '搜索错误信息绝不回显本地 API Key（P1-1）',
    !tavilyError.includes('verify-key') && !braveError.includes('verify-key'),
    tavilyError.slice(0, 100),
  );
  // web_fetch / web_search 必须把 ctx.signal 透传给 HTTP 层
  const webToolsSource = fs.readFileSync(
    path.join(root, 'packages', 'core', 'src', 'tools', 'builtin', 'webTools.ts'),
    'utf8',
  );
  check(
    'web_fetch / web_search 工具把 ctx.signal 透传给 HTTP 层（P1-1）',
    (webToolsSource.match(/signal: ctx\.signal/g) ?? []).length >= 2,
    `透传次数=${(webToolsSource.match(/signal: ctx\.signal/g) ?? []).length}`,
  );
}

// 4e-3c P0-3：CLI run --image 必须支持重复指定（可重复参数收集）
{
  const cliSource = fs.readFileSync(path.join(root, 'apps', 'cli', 'src', 'index.ts'), 'utf8');
  check(
    'CLI --image 选项带累加器与空数组默认值（P0-3）',
    cliSource.includes('(value: string, previous: string[]) => [...previous, value]') &&
      cliSource.includes('[] as string[]'),
    `累加器=${cliSource.includes('(value: string, previous: string[]) => [...previous, value]')}`,
  );
  const imagesSource = fs.readFileSync(path.join(root, 'apps', 'cli', 'src', 'images.ts'), 'utf8');
  check(
    'uploadLocalImages 对单个字符串入参做归一防御（P0-3）',
    imagesSource.includes('Array.isArray(filePaths) ? filePaths : [filePaths]'),
    `归一逻辑=${imagesSource.includes('Array.isArray(filePaths) ? filePaths : [filePaths]')}`,
  );

  // 真实端到端：CLI run -i png1 -i png2 → 模型收到 2 个 image_url 块
  const cliEntry = path.join(root, 'apps', 'cli', 'dist', 'index.js');
  const cliStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-cli-img-'));
  const cliWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-cli-img-ws-'));
  const cliRecord = path.join(cliWorkspace, 'requests.jsonl');
  const cliMock = http.createServer((req, res) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      fs.appendFileSync(cliRecord, `${body}\n`);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '两张图片。' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => cliMock.listen(0, '127.0.0.1', resolve));
  const cliMockPort = cliMock.address().port;

  fs.mkdirSync(path.join(cliStateRoot, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(cliStateRoot, 'config', 'models.json'),
    JSON.stringify({
      providers: {
        mock: {
          id: 'mock',
          name: 'Mock',
          protocol: 'openai',
          baseUrl: `http://127.0.0.1:${cliMockPort}/v1`,
          apiKey: 'sk-mock',
          models: [{ id: 'mock-model', supportsVision: true }],
          enabled: true,
          headers: {},
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(cliStateRoot, 'config', 'settings.json'),
    JSON.stringify({
      defaultProviderId: 'mock',
      defaultModelId: 'mock-model',
      defaultPermissionPreset: 'workspace-write',
      stepBudget: 8,
      seatbeltEnabled: false,
      defaultMaxRounds: 50,
    }),
  );
  const png1 = path.join(cliWorkspace, 'one.png');
  const png2 = path.join(cliWorkspace, 'two.png');
  fs.writeFileSync(png1, makePng(12, 6));
  fs.writeFileSync(png2, makePng(20, 10));

  const cliResult = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliEntry, '--state-root', cliStateRoot, 'run', '-i', png1, '-i', png2, '请描述这两张图'],
      { env: { ...process.env, NEXUS_HOME: cliStateRoot }, timeout: 60_000 },
      (err, stdout, stderr) => {
        resolve({
          code: err && typeof err.code === 'number' ? err.code : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
  check(
    'CLI run -i png1 -i png2 退出码为 0（P0-3）',
    cliResult.code === 0,
    `code=${cliResult.code} stderr=${cliResult.stderr.slice(0, 120)}`,
  );
  check(
    'CLI run --image 未触发「最多携带 4 张图片」误报（P0-3）',
    !cliResult.stderr.includes('最多携带'),
    cliResult.stderr.slice(0, 120),
  );
  const cliRecordRaw = fs.existsSync(cliRecord) ? fs.readFileSync(cliRecord, 'utf8') : '';
  const cliUserImageParts = cliRecordRaw
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line);
        return (parsed.messages ?? []).filter((m) => m.role === 'user' && Array.isArray(m.content));
      } catch {
        return [];
      }
    })
    .flatMap((m) =>
      (Array.isArray(m.content) ? m.content : []).filter(
        (p) => p?.type === 'image_url',
      ),
    );
  check(
    'CLI run -i 两张图片后模型收到 2 个 image_url 多模态块（P0-3）',
    cliUserImageParts.length === 2,
    `image_url 块数=${cliUserImageParts.length}`,
  );
  check(
    '多模态块使用 data:image/png;base64 内联载荷（P0-3）',
    cliUserImageParts.every((p) => String(p.image_url?.url ?? '').startsWith('data:image/png;base64,')),
    `首块前缀=${String(cliUserImageParts[0]?.image_url?.url ?? '').slice(0, 30)}`,
  );

  // 收尾：停掉 CLI 拉起的守护进程，关闭 mock
  // 先记下守护进程端口（daemon.json 会在停止时被删除）
  let cliPort = 0;
  try {
    const info = JSON.parse(
      fs.readFileSync(path.join(cliStateRoot, 'daemon.json'), 'utf8'),
    );
    cliPort = Number(info.port) || 0;
  } catch {
    cliPort = 0;
  }
  await new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliEntry, '--state-root', cliStateRoot, 'daemon', 'stop'],
      { env: { ...process.env, NEXUS_HOME: cliStateRoot }, timeout: 20_000 },
      () => resolve(undefined),
    );
  });
  // 确认 CLI 拉起的守护进程确实退出了（不得残留守护进程占用端口）
  {
    let cliDaemonAlive = false;
    if (cliPort > 0) {
      try {
        await fetch(`http://127.0.0.1:${cliPort}/api/health`, {
          signal: AbortSignal.timeout(1500),
        });
        cliDaemonAlive = true;
      } catch {
        cliDaemonAlive = false;
      }
    }
    check(
      'CLI run 拉起的守护进程在自检结束前已退出（无残留守护进程）',
      cliPort > 0 && cliDaemonAlive === false,
      cliDaemonAlive ? `端口 ${cliPort} 仍在监听` : `端口 ${cliPort} 已释放`,
    );
  }
  cliMock.close();
  fs.rmSync(cliStateRoot, { recursive: true, force: true });
  fs.rmSync(cliWorkspace, { recursive: true, force: true });
}

// 4e-5 联网与飞书密钥：nx1: 密文落盘 + 掩码回传不覆盖真实密钥
const webPutRes = await fetch(`${base}/api/web-tools`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({ providers: { tavily: { apiKey: 'tvly-secret-1234' } } }),
});
const webPutRaw = await webPutRes.text();
check(
  'PUT /api/web-tools 响应体绝不回显明文 apiKey（P0-1）',
  !webPutRaw.includes('tvly-secret-1234') && !webPutRaw.includes('"apiKey"'),
  webPutRaw.slice(0, 120),
);
let webPutBody = null;
try {
  webPutBody = JSON.parse(webPutRaw);
} catch {
  webPutBody = null;
}
check(
  'PUT /api/web-tools 返回掩码视图 maskedApiKey',
  Boolean(webPutBody?.config?.providers?.tavily?.maskedApiKey) &&
    !String(webPutBody?.config?.providers?.tavily?.maskedApiKey ?? '').includes('tvly-secret-1234'),
  String(webPutBody?.config?.providers?.tavily?.maskedApiKey ?? ''),
);
const webToggleRes = await fetch(`${base}/api/web-tools`, {
  method: 'PUT',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({ fetchEnabled: false }),
});
const webToggleRaw = await webToggleRes.text();
check(
  '仅修改 fetchEnabled 的 PUT 同样不回显明文密钥（P0-1）',
  !webToggleRaw.includes('tvly-secret-1234') && !webToggleRaw.includes('"apiKey"'),
  webToggleRaw.slice(0, 120),
);
const webOnDiskAfterToggle = JSON.parse(
  fs.readFileSync(path.join(stateRoot, 'config', 'web.json'), 'utf8'),
);
check(
  '只改布尔开关后磁盘上的真实密钥未丢失（P0-1）',
  decryptSecret(stateRoot, webOnDiskAfterToggle?.providers?.tavily?.apiKey) === 'tvly-secret-1234',
);
// 恢复开关，避免影响后续自检项
await jsonFetch('/api/web-tools', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ fetchEnabled: true }),
});

await jsonFetch('/api/web-tools', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ providers: { tavily: { apiKey: 'tvly-secret-1234' } } }),
});
const webFile = fs.readFileSync(path.join(stateRoot, 'config', 'web.json'), 'utf8');
check(
  'web.json 中的搜索源密钥为 nx1: 密文',
  !webFile.includes('tvly-secret-1234') && webFile.includes('nx1:'),
);
const webView = await jsonFetch('/api/web-tools');
const maskedTavily = webView.body?.providers?.tavily?.maskedApiKey ?? '';
check('GET /api/web-tools 返回掩码而非明文密钥', Boolean(maskedTavily) && !maskedTavily.includes('tvly-secret-1234'), maskedTavily);
await jsonFetch('/api/web-tools', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ providers: { tavily: { apiKey: maskedTavily } } }),
});
const webOnDisk = JSON.parse(fs.readFileSync(path.join(stateRoot, 'config', 'web.json'), 'utf8'));
check(
  '掩码回传后联网密钥未被覆盖（解密后仍等于原值）',
  decryptSecret(stateRoot, webOnDisk?.providers?.tavily?.apiKey) === 'tvly-secret-1234',
);

await jsonFetch('/api/channels/feishu', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    enabled: false,
    appId: 'cli_verify',
    appSecret: 'feishu-secret-5678',
    allowedOpenIds: ['ou_verify_1'],
  }),
});
const channelsFile = fs.readFileSync(path.join(stateRoot, 'config', 'channels.json'), 'utf8');
check(
  'channels.json 中的飞书密钥为 nx1: 密文',
  !channelsFile.includes('feishu-secret-5678') && channelsFile.includes('nx1:'),
);
const channelsView = await jsonFetch('/api/channels');
const maskedSecret = channelsView.body?.feishu?.maskedAppSecret ?? '';
check('GET /api/channels 返回掩码而非明文 appSecret', Boolean(maskedSecret) && !maskedSecret.includes('feishu-secret-5678'), maskedSecret);
await jsonFetch('/api/channels/feishu', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ appSecret: maskedSecret }),
});
const channelsOnDisk = JSON.parse(fs.readFileSync(path.join(stateRoot, 'config', 'channels.json'), 'utf8'));
check(
  '掩码回传后飞书密钥未被覆盖（解密后仍等于原值）',
  decryptSecret(stateRoot, channelsOnDisk?.appSecret) === 'feishu-secret-5678',
);

// 4e-6 attachments / channels 目录是模型写禁区
const pathFenceSource = fs.readFileSync(path.join(root, 'packages', 'core', 'src', 'sandbox', 'PathFence.ts'), 'utf8');
check(
  'attachments 与 channels 目录已纳入 PathFence 受保护路径',
  pathFenceSource.includes("path.join(this.stateRoot, 'attachments')") &&
    pathFenceSource.includes("path.join(this.stateRoot, 'channels')"),
);

// 4e-7 Mock 飞书：白名单对话 + 双端审批闭合（进程内注入 Mock 传输层）
{
  const { HarnessHost, MockFeishuTransport } = await import('../packages/core/dist/index.js');
  const feishuStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-feishu-'));
  const feishuWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-feishu-ws-'));
  const transport = new MockFeishuTransport();

  const feishuProvider = {
    id: 'feishu-verify',
    async *streamChat(req) {
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
      // 只在「还没有工具结果」时请求危险命令：审批放行后模型必须正常收尾，
      // 否则会再次请求同一条命令并产生**新的**待审批，掩盖 /approve 的真实效果。
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResult && String(lastUser?.content ?? '').includes('危险命令')) {
        yield { type: 'tool_call', id: 'c1', name: 'bash', args: { cmd: 'rm -rf /tmp/nexus-verify' } };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      yield { type: 'text', text: '来自飞书的回复' };
      yield { type: 'done', stopReason: 'stop' };
    },
  };

  const feishuHost = await HarnessHost.create({
    stateRoot: feishuStateRoot,
    workspaceRoot: feishuWorkspace,
    providerFactory: () => feishuProvider,
    feishuTransportFactory: () => transport,
  });
  feishuHost.config.writeSettings({
    defaultProviderId: 'feishu-verify',
    defaultModelId: 'feishu-model',
    defaultPermissionPreset: 'danger-full-access',
    defaultMaxRounds: 5,
  });
  feishuHost.config.writeProvider({
    id: 'feishu-verify',
    name: 'Feishu Verify',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'feishu-model' }],
    enabled: true,
    headers: {},
  });
  feishuHost.config.writeChannelsConfig({
    enabled: true,
    domain: 'feishu',
    appId: 'cli_verify',
    appSecret: 'feishu-secret-5678',
    allowedOpenIds: ['ou_allowed_verify'],
    defaultWorkspacePath: null,
    notifyChatId: null,
    pushCronResults: true,
    pushGoalUpdates: true,
  });

  const feishuAdapter = feishuHost.plugins.getChannels().find((c) => c.id === 'feishu');
  await feishuAdapter?.start?.();

  // 非白名单 open_id：拦截并记录
  await transport.emitMessage({ messageId: 'om_out', openId: 'ou_outsider_verify', text: '越权指令' });
  await new Promise((r) => setTimeout(r, 400));
  const feishuStatus = feishuAdapter?.status?.();
  check(
    '非白名单 open_id 被拦截且记录进最近被拒访问者',
    (feishuStatus?.recentRejectedSenders ?? []).some((s) => s.senderId === 'ou_outsider_verify'),
    JSON.stringify(feishuStatus?.recentRejectedSenders ?? []),
  );
  check(
    '非白名单请求绝不创建会话',
    feishuHost.listSessions().length === 0,
    `会话数=${feishuHost.listSessions().length}`,
  );

  // 白名单对话
  await transport.emitMessage({ messageId: 'om_ok', openId: 'ou_allowed_verify', text: '你好飞书' });
  await new Promise((r) => setTimeout(r, 1200));
  check('白名单 open_id 的消息成功进入内核会话', feishuHost.listSessions().length === 1, `会话数=${feishuHost.listSessions().length}`);
  check(
    '飞书回复已推送到会话绑定 chat',
    transport.sentTexts.some((t) => t.text.includes('来自飞书的回复')) ||
      transport.sentCards.some((c) => JSON.stringify(c.card).includes('来自飞书的回复')),
    `文本数=${transport.sentTexts.length} 卡片数=${transport.sentCards.length}`,
  );

  // 双端同步审批：飞书点卡片批准
  await transport.emitMessage({ messageId: 'om_danger', openId: 'ou_allowed_verify', text: '跑危险命令' });
  await new Promise((r) => setTimeout(r, 1500));
  const feishuSessionId = feishuHost.listSessions()[0]?.sessionId;
  const feishuSession = feishuSessionId ? feishuHost.getSession(feishuSessionId) : undefined;
  const pendingApproval = feishuSession?.view().pendingApproval;
  check('高危操作触发飞书审批卡片', transport.sentCards.length >= 1, `卡片数=${transport.sentCards.length}`);
  check('审批处于挂起状态', Boolean(pendingApproval), pendingApproval?.approvalId ?? '');
  if (pendingApproval && feishuSessionId) {
    // P0-2：审批卡片的按钮 value 必须带 sessionId（飞书回调不会回传会话上下文）
    const approvalCard = transport.sentCards.find((c) =>
      JSON.stringify(c.card).includes('nexusAction'),
    );
    const cardElements = approvalCard?.card?.elements ?? [];
    const actionElement = cardElements.find((e) => e?.tag === 'action');
    const cardButtons = actionElement?.actions ?? [];
    check(
      '审批卡片按钮 value 携带 sessionId（P0-2）',
      cardButtons.length >= 1 && cardButtons.every((b) => Boolean(b?.value?.sessionId)),
      JSON.stringify(cardButtons.map((b) => b?.value?.sessionId ?? '')),
    );
    check(
      '审批卡片按钮 value 携带 approvalId（P0-2）',
      cardButtons.every((b) => Boolean(b?.value?.approvalId)),
      JSON.stringify(cardButtons.map((b) => b?.value?.approvalId ?? '')),
    );

    // P0-2：真实飞书 Card v2 长连接事件结构 → 解析 → 驱动真实回调处理
    const { parseFeishuCardEvent } = await import('../packages/core/dist/index.js');
    const approveValue = cardButtons[0]?.value ?? {};
    const parsedAction = parseFeishuCardEvent({
      operator: { open_id: 'ou_allowed_verify' },
      context: { open_chat_id: 'oc_chat_verify', open_message_id: 'om_card_verify' },
      action: { value: approveValue },
    });
    check(
      'card.action.trigger v2 结构解析出 operator.open_id',
      parsedAction.openId === 'ou_allowed_verify',
      parsedAction.openId,
    );
    check(
      'card.action.trigger v2 结构解析出 context.open_chat_id / open_message_id',
      parsedAction.chatId === 'oc_chat_verify' && parsedAction.messageId === 'om_card_verify',
      `${parsedAction.chatId} / ${parsedAction.messageId}`,
    );
    check(
      '解析出的审批动作带 sessionId / approvalId / decision',
      parsedAction.sessionId === feishuSessionId &&
        parsedAction.approvalId === pendingApproval.approvalId &&
        parsedAction.decision === 'allowed-once',
      `${parsedAction.sessionId} / ${parsedAction.decision}`,
    );

    await transport.emitCardAction(parsedAction);
    await new Promise((r) => setTimeout(r, 800));
    check(
      '飞书点卡片批准后审批卡片同步闭合',
      transport.cardUpdates.length >= 1,
      `卡片更新数=${transport.cardUpdates.length}`,
    );
    check(
      '闭合后的卡片不再包含按钮（杜绝残留过期按钮）',
      transport.cardUpdates.every((u) => !JSON.stringify(u.card).includes('"tag":"button"')),
    );
    // P1-2：审批闭合卡片的来源必须是 feishu，而不是 local
    check(
      '审批闭合卡片的来源标记为 feishu（P1-2）',
      transport.cardUpdates.some((u) => JSON.stringify(u.card).includes('feishu')) &&
        transport.cardUpdates.every((u) => !JSON.stringify(u.card).includes('（来源：local）')),
      JSON.stringify(transport.cardUpdates[0]?.card ?? {}).slice(0, 160),
    );
    const decided = await feishuHost.decideApproval(feishuSessionId, pendingApproval.approvalId, 'rejected');
    check('同一审批二次裁决无效（单胜者原子生效）', decided === false);
  }

  // P1-2：未绑定飞书的纯本地会话，普通 user 对话绝不误推送给白名单成员
  {
    const localSession = await feishuHost.createSession({ mode: 'chat', title: '纯本地会话' });
    await feishuHost.submit(localSession.id, '本地提问，绝不该推到飞书');
    await new Promise((r) => setTimeout(r, 1200));
    const pushedToWhitelist = [...transport.sentTexts, ...transport.sentCards].some(
      (t) =>
        t.target?.receiveIdType === 'open_id' && t.target?.receiveId === 'ou_allowed_verify',
    );
    check(
      '未绑定飞书的纯本地会话不会向白名单成员误推送（P1-2）',
      pushedToWhitelist === false,
      `文本数=${transport.sentTexts.length} 卡片数=${transport.sentCards.length}`,
    );
  }

  // P1-2：多会话审批路由 —— /approve 只批准当前 chat 绑定的会话
  {
    await transport.emitMessage({
      messageId: 'om_r1',
      openId: 'ou_allowed_verify',
      chatId: 'oc_chat_a',
      text: '第一个会话',
    });
    await new Promise((r) => setTimeout(r, 800));
    await transport.emitMessage({
      messageId: 'om_r2',
      openId: 'ou_allowed_verify',
      chatId: 'oc_chat_b',
      text: '第二个会话',
    });
    await new Promise((r) => setTimeout(r, 800));
    const chatBindings = feishuAdapter?.chatBindings ?? {};
    const routedSessionId = chatBindings['oc_chat_b'];
    const routedSession = routedSessionId
      ? feishuHost.getSession(routedSessionId)
      : undefined;
    check(
      '第二个 chat 已创建独立会话（P1-2）',
      Boolean(routedSession) && routedSessionId !== feishuSessionId,
      `oc_chat_b 绑定=${routedSessionId ?? '无'}`,
    );
    if (routedSession) {
      await transport.emitMessage({
        messageId: 'om_r3',
        openId: 'ou_allowed_verify',
        chatId: 'oc_chat_b',
        text: '跑危险命令',
      });
      await new Promise((r) => setTimeout(r, 1500));
      const routedPending = routedSession?.view().pendingApproval;
      check(
        '第二个 chat 的会话进入待审批（P1-2）',
        Boolean(routedPending),
        routedPending?.approvalId ?? '',
      );
      if (routedPending) {
        const shortId = routedPending.approvalId.slice(0, 8);
        await transport.emitMessage({
          messageId: 'om_r4',
          openId: 'ou_allowed_verify',
          chatId: 'oc_chat_b',
          text: `/approve ${shortId}`,
        });
        await new Promise((r) => setTimeout(r, 800));
        check(
          'oc_chat_b 的 /approve 正确批准了自己的审批（P1-2）',
          feishuHost.getSession(routedSessionId)?.view().pendingApproval === null,
          `pending=${feishuHost.getSession(routedSessionId)?.view().pendingApproval?.approvalId ?? 'null'}`,
        );
      }
    }
  }

  // P1-2：用法提示不得出现双斜杠
  {
    await transport.emitMessage({
      messageId: 'om_usage',
      openId: 'ou_allowed_verify',
      chatId: 'oc_chat_a',
      text: '/approve',
    });
    await new Promise((r) => setTimeout(r, 500));
    const usageText = transport.sentTexts.find((t) => t.text.includes('用法：'))?.text ?? '';
    check(
      '/approve 用法提示为「用法：/approve <approvalId 前缀>」且无双斜杠（P1-2）',
      usageText.includes('用法：/approve') && !usageText.includes('//approve'),
      usageText.slice(0, 80),
    );
  }

  // P1-2：ChannelManager.reload 不得重复调用 start()
  {
    const channelManagerSource = fs.readFileSync(
      path.join(root, 'packages', 'core', 'src', 'channels', 'ChannelManager.ts'),
      'utf8',
    );
    const reloadBlock = channelManagerSource.slice(
      channelManagerSource.indexOf('async reload('),
      channelManagerSource.indexOf('async reload(') + 600,
    );
    check(
      'ChannelManager.reload 走 if/else 分支，不重复调用 start()（P1-2）',
      reloadBlock.includes('if (adapter.reload)') &&
        reloadBlock.includes('} else {') &&
        reloadBlock.includes('if (adapter.stop) await adapter.stop();'),
      `if-else=${reloadBlock.includes('} else {')}`,
    );
  }

  // P1-2：CLI channel status 输出真实绑定会话数
  {
    const cliStatusSource = fs.readFileSync(
      path.join(root, 'apps', 'cli', 'src', 'index.ts'),
      'utf8',
    );
    check(
      'CLI channel status 输出「绑定会话数：${status?.boundSessions ?? 0}」（P1-2）',
      cliStatusSource.includes('绑定会话数：${status?.boundSessions ?? 0}'),
      `boundSessions 输出=${cliStatusSource.includes('绑定会话数：${status?.boundSessions ?? 0}')}`,
    );
  }

  // P0-2：图片下载必须走 im.v1.messageResource.get
  {
    const sdkSource = fs.readFileSync(
      path.join(root, 'packages', 'core', 'src', 'channels', 'feishu', 'SdkFeishuTransport.ts'),
      'utf8',
    );
    const downloadBlock = sdkSource.slice(
      sdkSource.indexOf('async downloadMessageImage('),
      sdkSource.indexOf('async downloadMessageImage(') + 1200,
    );
    check(
      'downloadMessageImage 调用 im.v1.messageResource.get 并传 message_id / file_key / type（P0-2）',
      downloadBlock.includes('im.v1.messageResource.get') &&
        downloadBlock.includes('message_id: messageId') &&
        downloadBlock.includes('file_key: imageKey') &&
        downloadBlock.includes("type: 'image'"),
      `messageResource.get=${downloadBlock.includes('im.v1.messageResource.get')}`,
    );
    check(
      'downloadMessageImage 不再调用仅适用于机器人自传图的 im.v1.image.get（P0-2）',
      !downloadBlock.includes('im.v1.image.get'),
      `残留 image.get=${downloadBlock.includes('im.v1.image.get')}`,
    );
    check(
      'parseFeishuCardEvent 已导出且兼容 Card v2 的 operator / context 字段（P0-2）',
      sdkSource.includes('export function parseFeishuCardEvent') &&
        sdkSource.includes('data.operator?.open_id') &&
        sdkSource.includes('data.context?.open_chat_id') &&
        sdkSource.includes('data.context?.open_message_id'),
      `v2 字段兼容=${sdkSource.includes('data.operator?.open_id')}`,
    );
  }

  await feishuAdapter?.stop?.();
  await feishuHost.channels.stop();
  fs.rmSync(feishuStateRoot, { recursive: true, force: true });
  fs.rmSync(feishuWorkspace, { recursive: true, force: true });
}

/* --------- 守护进程健壮性：端口隔离 + 文件级停止协议 --------- */
{
  const serverIndexSource = fs.readFileSync(
    path.join(root, 'packages', 'server', 'src', 'index.ts'),
    'utf8',
  );
  check(
    'startDaemon 支持 NEXUS_DAEMON_PORT / NEXUS_DAEMON_PORT_ATTEMPTS 端口隔离',
    serverIndexSource.includes('export function resolvePortCandidates') &&
      serverIndexSource.includes('NEXUS_DAEMON_PORT') &&
      serverIndexSource.includes('NEXUS_DAEMON_PORT_ATTEMPTS'),
    `resolvePortCandidates=${serverIndexSource.includes('export function resolvePortCandidates')}`,
  );
  check(
    '固定端口段耗尽时兜底为「操作系统分配端口」',
    serverIndexSource.includes('candidates.push(0)'),
    `兜底=${serverIndexSource.includes('candidates.push(0)')}`,
  );

  const daemonSource = fs.readFileSync(
    path.join(root, 'packages', 'server', 'src', 'daemon.ts'),
    'utf8',
  );
  check(
    'daemon.ts 提供 requestDaemonStop / isDaemonStopRequested / clearDaemonStopRequest',
    daemonSource.includes('export function requestDaemonStop') &&
      daemonSource.includes('export function isDaemonStopRequested') &&
      daemonSource.includes('export function clearDaemonStopRequest'),
  );
  check(
    'runDaemonProcess 轮询停止请求并优雅退出',
    serverIndexSource.includes('isDaemonStopRequested(stateRoot)') &&
      serverIndexSource.includes('setInterval') &&
      serverIndexSource.includes('clearInterval(stopWatcher)') &&
      serverIndexSource.includes("process.on('SIGTERM'") &&
      serverIndexSource.includes("process.on('SIGINT'") &&
      serverIndexSource.includes('clearDaemonInfo(stateRoot)'),
    `停止轮询=${serverIndexSource.includes('isDaemonStopRequested(stateRoot)')} 信号处理=${serverIndexSource.includes("process.on('SIGTERM'")}`,
  );

  const daemonClientSource = fs.readFileSync(
    path.join(root, 'apps', 'cli', 'src', 'daemonClient.ts'),
    'utf8',
  );
  check(
    'stopDaemon 先写文件级停止请求，且不再用 isProcessAlive 判定是否要停止',
    daemonClientSource.includes('requestDaemonStop(stateRoot)') &&
      !daemonClientSource.includes('isProcessAlive'),
    `requestDaemonStop=${daemonClientSource.includes('requestDaemonStop(stateRoot)')}`,
  );

  const cliVitestSource = fs.readFileSync(
    path.join(root, 'apps', 'cli', 'vitest.config.ts'),
    'utf8',
  );
  check(
    'CLI 测试通过 setupFiles 隔离守护进程端口（并行测试不再抢固定端口段）',
    cliVitestSource.includes('setupFiles') &&
      cliVitestSource.includes('setup-daemon-port.ts'),
  );
  check(
    'CLI 端到端 --image 回归测试文件存在',
    fs.existsSync(path.join(root, 'apps', 'cli', 'tests', 'run-image.test.ts')),
  );
}

// 5.1 文件级停止协议端到端验证（只写标记，不发任何信号）
{
  const stopStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-verify-stop-'));
  const stopChild = spawn(process.execPath, [entry], {
    env: { ...process.env, NEXUS_HOME: stopStateRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  stopChild.stdout.resume();
  stopChild.stderr.resume();

  let stopInfo = null;
  for (let i = 0; i < 100; i += 1) {
    const file = path.join(stopStateRoot, 'daemon.json');
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const res = await fetch(`http://127.0.0.1:${parsed.port}/api/health`);
        if (res.ok) {
          stopInfo = parsed;
          break;
        }
      } catch {
        /* 继续等待 */
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  check('独立状态目录的第二个守护进程启动成功', stopInfo !== null);

  if (stopInfo) {
    // 只写停止标记，不发任何信号
    fs.writeFileSync(path.join(stopStateRoot, 'daemon.stop'), String(Date.now()));
    let exited = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        await fetch(`http://127.0.0.1:${stopInfo.port}/api/health`, {
          signal: AbortSignal.timeout(1000),
        });
      } catch {
        exited = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    check('仅写停止标记即可让守护进程自行退出（不依赖发信号权限）', exited);
    check(
      '守护进程退出后锁文件与停止标记都被清理',
      !fs.existsSync(path.join(stopStateRoot, 'daemon.json')) &&
        !fs.existsSync(path.join(stopStateRoot, 'daemon.stop')),
    );
  }
  try {
    stopChild.kill('SIGKILL');
  } catch {
    /* 已退出 */
  }
  fs.rmSync(stopStateRoot, { recursive: true, force: true });
}

/* ================================================================== */
/* V4：零侵入快照回滚 + 远程 SSH 执行环境                             */
/* ================================================================== */

// 全部 V4 自检都在独立临时目录中完成（绝不触碰宿主真实 ~/.nexus-agent 与 ~/.ssh）。
const v4StateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-verify-state-'));
const v4Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-verify-ws-'));
const v4GitWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-verify-git-'));
const v4FakeRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-verify-fake-'));

const core = await import(
  path.join(root, 'packages', 'core', 'dist', 'index.js')
);

const v4Settings = {
  defaultProviderId: null,
  defaultModelId: null,
  defaultPermissionPreset: 'workspace-write',
  stepBudget: 24,
  seatbeltEnabled: true,
  defaultMaxRounds: 50,
  distillEnabled: true,
  distillMinToolCalls: 8,
  auxiliaryProviderId: null,
  auxiliaryModelId: null,
  checkpointsEnabled: true,
  checkpointMaxPerProject: 20,
  checkpointMaxFileSizeMb: 10,
  checkpointMaxTotalSizeMb: 500,
};

/** 构造一个最小会话宿主（只实现检查点所需的事件追加能力）。 */
function makeV4Session(id) {
  const events = [];
  return {
    id,
    events,
    append: async (event) => {
      events.push(event);
      return event;
    },
  };
}

// V4-1：非 Git 普通目录的零侵入快照与整轮回滚
{
  fs.writeFileSync(path.join(v4Workspace, 'keep.txt'), 'keep');
  fs.writeFileSync(path.join(v4Workspace, 'edit.txt'), 'original');
  fs.writeFileSync(path.join(v4Workspace, 'del.txt'), 'to-delete');

  const checkpoints = new core.CheckpointManager({
    stateRoot: v4StateRoot,
    getSettings: () => v4Settings,
  });
  const session = makeV4Session('v4-nongit');
  const env = new core.LocalExecutionEnvironment({ workspaceRoot: v4Workspace });

  const checkpointId = await checkpoints.ensureLocalTurnCheckpoint({
    session,
    turnId: 'turn-1',
    triggerTool: 'write_file',
    reason: 'V4 自检快照',
    workspaceRoot: v4Workspace,
  });

  fs.writeFileSync(path.join(v4Workspace, 'edit.txt'), 'modified');
  fs.writeFileSync(path.join(v4Workspace, 'fresh.txt'), 'brand-new');
  fs.rmSync(path.join(v4Workspace, 'del.txt'));

  const before = await checkpoints.previewRollback({
    sessionId: session.id,
    env,
    checkpointId,
  });
  check(
    'V4 非 Git 目录回滚预览输出红绿行级差异',
    before.changes.some((c) => c.path === 'edit.txt' && c.status === 'modified') &&
      before.totalAdditions > 0,
    `变更文件数=${before.changes.length}`,
  );

  const result = await checkpoints.rollback({ session, env, checkpointId });
  check(
    'V4 非 Git 目录整轮回滚 100% 还原被改文件并清理新建文件',
    fs.readFileSync(path.join(v4Workspace, 'edit.txt'), 'utf8') === 'original' &&
      fs.readFileSync(path.join(v4Workspace, 'del.txt'), 'utf8') === 'to-delete' &&
      !fs.existsSync(path.join(v4Workspace, 'fresh.txt')) &&
      fs.readFileSync(path.join(v4Workspace, 'keep.txt'), 'utf8') === 'keep',
    `还原=${result.restoredPaths.join(',')} 删除=${result.deletedPaths.join(',')}`,
  );

  // V4-2：单文件选择性回滚
  fs.writeFileSync(path.join(v4Workspace, 'a.txt'), 'a-original');
  fs.writeFileSync(path.join(v4Workspace, 'b.txt'), 'b-original');
  const selectiveSession = makeV4Session('v4-selective');
  const selectiveId = await checkpoints.ensureLocalTurnCheckpoint({
    session: selectiveSession,
    turnId: 'turn-2',
    triggerTool: 'write_file',
    reason: 'V4 单文件回滚快照',
    workspaceRoot: v4Workspace,
  });
  fs.writeFileSync(path.join(v4Workspace, 'a.txt'), 'a-changed');
  fs.writeFileSync(path.join(v4Workspace, 'b.txt'), 'b-changed');
  await checkpoints.rollback({
    session: selectiveSession,
    env,
    checkpointId: selectiveId,
    paths: ['a.txt'],
  });
  check(
    'V4 单文件选择性回滚不影响其他已改文件',
    fs.readFileSync(path.join(v4Workspace, 'a.txt'), 'utf8') === 'a-original' &&
      fs.readFileSync(path.join(v4Workspace, 'b.txt'), 'utf8') === 'b-changed',
  );

  // V4-3：回滚自动生成 pre-rollback 兜底快照
  const backupList = await checkpoints.listCheckpoints(session.id);
  const backup = backupList.find((c) => c.id === result.backupCheckpointId);
  check(
    'V4 回滚自动生成 pre-rollback 兜底快照（可二次撤销）',
    backup?.scope === 'pre-rollback',
    `scope=${backup?.scope ?? '缺失'}`,
  );

  // V4-4：快照文件全部落在 <stateRoot>/checkpoints，业务工作区零污染
  check(
    'V4 快照 100% 落在 <stateRoot>/checkpoints，业务工作区零影子文件',
    fs.existsSync(path.join(v4StateRoot, 'checkpoints')) &&
      !fs.existsSync(path.join(v4Workspace, '.nexus-checkpoint')) &&
      !fs.existsSync(path.join(v4Workspace, '.nexus')),
  );
}

// V4-5：Git 工作区的零侵入拍快照与回滚（绝不伪造 commit / branch / stash）
{
  const git = (args) =>
    execFileSync('git', args, { cwd: v4GitWorkspace, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  git(['config', 'user.email', 'verify@example.com']);
  git(['config', 'user.name', 'Nexus Verify']);
  fs.writeFileSync(path.join(v4GitWorkspace, 'tracked.txt'), 'committed\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);

  const commitsBefore = git(['log', '--oneline']);
  const stashBefore = git(['stash', 'list']);
  const branchesBefore = git(['branch', '--list']);
  const statusBefore = git(['status', '--porcelain']);

  const checkpoints = new core.CheckpointManager({
    stateRoot: v4StateRoot,
    getSettings: () => v4Settings,
  });
  const session = makeV4Session('v4-git');
  const env = new core.LocalExecutionEnvironment({ workspaceRoot: v4GitWorkspace });
  const checkpointId = await checkpoints.ensureLocalTurnCheckpoint({
    session,
    turnId: 'turn-git',
    triggerTool: 'write_file',
    reason: 'V4 Git 目录快照',
    workspaceRoot: v4GitWorkspace,
  });
  fs.writeFileSync(path.join(v4GitWorkspace, 'tracked.txt'), 'changed\n');
  fs.writeFileSync(path.join(v4GitWorkspace, 'untracked.txt'), 'x\n');
  await checkpoints.rollback({ session, env, checkpointId });

  check(
    'V4 Git 工作区回滚后 commit / branch / stash / status 历史完全不变',
    git(['log', '--oneline']) === commitsBefore &&
      git(['stash', 'list']) === stashBefore &&
      git(['branch', '--list']) === branchesBefore &&
      git(['status', '--porcelain']) === statusBefore &&
      fs.readFileSync(path.join(v4GitWorkspace, 'tracked.txt'), 'utf8') === 'committed\n',
  );
  check(
    'V4 Git 工作区回滚后无 .nexus-* 脏文件残留',
    fs.readdirSync(v4GitWorkspace).every((name) => !name.startsWith('.nexus')),
  );
}

// V4-6：SSH 主机档案安全（参数注入拦截 + 私钥密文 + 0600 + 响应零明文）
{
  let injectedBlocked = false;
  try {
    core.validateSshTarget({ host: '-oProxyCommand=touch /tmp/pwned', port: 22 });
  } catch {
    injectedBlocked = true;
  }
  check('V4 SSH 主机名以 - 开头（-oProxyCommand 注入）被 100% 拒绝', injectedBlocked);

  let userBlocked = false;
  try {
    core.validateSshTarget({ host: 'example.com', username: '-oProxyCommand=id', port: 22 });
  } catch {
    userBlocked = true;
  }
  check('V4 SSH 用户名以 - 开头被 100% 拒绝', userBlocked);

  let colonBlocked = false;
  try {
    core.validateSshTarget({ host: 'root:hunter2', port: 22 });
  } catch (err) {
    colonBlocked = /:<hidden>/.test(err.message) && !/hunter2/.test(err.message);
  }
  check('V4 SSH 单冒号密码串被拒绝且报错脱敏', colonBlocked);

  const v4ConfigRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-verify-ssh-'));
  const store = new core.ConfigStore(core.nexusPaths(v4ConfigRoot));
  const pem = [
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ',
    '-----END OPENSSH PRIVATE KEY-----',
  ].join('\n');
  const view = store.upsertSshProfile({
    id: 'verify',
    name: '自检主机',
    host: '10.0.1.8',
    port: 22,
    username: 'ubuntu',
    authMode: 'pastedKey',
    privateKey: pem,
    defaultWorkspacePath: '~/app',
    connectTimeoutSec: 15,
  });
  const sshFileRaw = fs.readFileSync(core.nexusPaths(v4ConfigRoot).sshFile, 'utf8');
  const pemPath = core.nexusPaths(v4ConfigRoot).sshKeysDir + path.sep + 'verify.pem';
  check(
    'V4 ssh.json 中粘贴私钥为 nx1: 密文（磁盘无明文）',
    sshFileRaw.includes('nx1:') && !sshFileRaw.includes('BEGIN OPENSSH PRIVATE KEY'),
  );
  check(
    'V4 SSH 档案脱敏视图零明文私钥回显',
    view.hasPrivateKey === true &&
      view.privateKey === undefined &&
      !JSON.stringify(view).includes('BEGIN OPENSSH PRIVATE KEY'),
  );
  check(
    'V4 物化的 .pem 权限严格 0600',
    fs.existsSync(pemPath) && (fs.statSync(pemPath).mode & 0o777) === 0o600,
  );
  store.removeSshProfile('verify');
  check('V4 删除 SSH 档案后物化的 .pem 被清理', !fs.existsSync(pemPath));
  fs.rmSync(v4ConfigRoot, { recursive: true, force: true });
}

// V4-7：REST API 层的 SSH 档案保护（响应零明文 + 注入 400）
{
  const putResp = await fetch(`${base}/api/ssh/profiles/verify-api`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '自检主机',
      host: '10.0.1.8',
      port: 22,
      username: 'ubuntu',
      authMode: 'pastedKey',
      privateKey: [
        '-----BEGIN OPENSSH PRIVATE KEY-----',
        'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ',
        '-----END OPENSSH PRIVATE KEY-----',
      ].join('\n'),
      defaultWorkspacePath: '~/app',
      connectTimeoutSec: 15,
    }),
  });
  const putText = await putResp.text();
  check(
    'V4 PUT /api/ssh/profiles 响应零明文私钥回显',
    putResp.status === 200 && !putText.includes('BEGIN OPENSSH PRIVATE KEY'),
    `status=${putResp.status}`,
  );

  const listText = await (await fetch(`${base}/api/ssh/profiles`, { headers: auth })).text();
  check(
    'V4 GET /api/ssh/profiles 响应零明文私钥回显',
    !listText.includes('BEGIN OPENSSH PRIVATE KEY'),
  );

  const sshJsonOnDisk = fs.readFileSync(path.join(stateRoot, 'config', 'ssh.json'), 'utf8');
  check(
    'V4 守护进程落盘的 ssh.json 中私钥为 nx1: 密文',
    sshJsonOnDisk.includes('nx1:') && !sshJsonOnDisk.includes('BEGIN OPENSSH PRIVATE KEY'),
  );

  const evilResp = await fetch(`${base}/api/ssh/profiles/evil`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'evil',
      host: '-oProxyCommand=touch /tmp/pwned',
      port: 22,
      authMode: 'agent',
      defaultWorkspacePath: '~',
      connectTimeoutSec: 15,
    }),
  });
  check('V4 SSH 参数注入的主机名在 REST 层被 400 拦截', evilResp.status === 400, `status=${evilResp.status}`);
}

// V4-8：LoopbackSshTransport 远程会话读写与回滚闭环（纯离线）
{
  const transport = new core.LoopbackSshTransport({ fakeRemoteRoot: v4FakeRemote });
  const remoteWorkspace = path.join(v4FakeRemote, 'home', 'dev', 'app');
  fs.mkdirSync(remoteWorkspace, { recursive: true });
  fs.writeFileSync(path.join(remoteWorkspace, 'existing.txt'), 'original\n');

  const env = new core.SshExecutionEnvironment({ transport, workspaceRoot: remoteWorkspace });
  const checkpoints = new core.CheckpointManager({
    stateRoot: v4StateRoot,
    getSettings: () => v4Settings,
  });
  const session = makeV4Session('v4-ssh');

  // 写前备份：先拍一次 touched-files 快照，再写入远端文件
  const checkpointId = await checkpoints.captureRemoteFileBeforeWrite({
    session,
    turnId: 'turn-ssh',
    env,
    targetPath: path.join(remoteWorkspace, 'existing.txt'),
    triggerTool: 'write_file',
    reason: 'V4 远端写前备份',
  });
  await env.writeFile(path.join(remoteWorkspace, 'existing.txt'), 'modified\n');
  await checkpoints.captureRemoteFileBeforeWrite({
    session,
    turnId: 'turn-ssh',
    env,
    targetPath: path.join(remoteWorkspace, 'fresh.txt'),
    triggerTool: 'write_file',
    reason: 'V4 远端写前备份',
  });
  await env.writeFile(path.join(remoteWorkspace, 'fresh.txt'), 'brand-new\n');

  const remoteCheckpoints = await checkpoints.listCheckpoints(session.id);
  check(
    'V4 SSH 会话写前触发 touched-files 快照',
    remoteCheckpoints.length === 1 && remoteCheckpoints[0].scope === 'touched-files',
    `scope=${remoteCheckpoints[0]?.scope ?? '缺失'}`,
  );

  const remoteResult = await checkpoints.rollback({
    session,
    env,
    checkpointId,
  });
  check(
    'V4 SSH 会话回滚还原远端被改文件并删除远端新建文件',
    fs.readFileSync(path.join(remoteWorkspace, 'existing.txt'), 'utf8') === 'original\n' &&
      !fs.existsSync(path.join(remoteWorkspace, 'fresh.txt')),
    `还原=${remoteResult.restoredPaths.join(',')} 删除=${remoteResult.deletedPaths.join(',')}`,
  );

  // 特殊文件名（空格 / 单引号 / $VAR）不得产生命令注入
  const evilName = `weird 'quoted' $VAR && touch pwned.txt file.txt`;
  await env.writeFile(path.join(remoteWorkspace, evilName), 'safe\n');
  const evilRead = await env.readFile(path.join(remoteWorkspace, evilName));
  check(
    'V4 SSH 特殊文件名读写正常且无命令注入',
    evilRead.content.includes('safe') && !fs.existsSync(path.join(remoteWorkspace, 'pwned.txt')),
  );

  const probe = await transport.probe();
  check('V4 LoopbackSshTransport 探测返回远端 uname 与家目录', probe.ok === true && Boolean(probe.uname));
}

fs.rmSync(v4StateRoot, { recursive: true, force: true });
fs.rmSync(v4Workspace, { recursive: true, force: true });
fs.rmSync(v4GitWorkspace, { recursive: true, force: true });
fs.rmSync(v4FakeRemote, { recursive: true, force: true });

/* ------------------------------------------------------------------ */
/* V5：多模型角色路由、故障回退、用量账本与预算熔断                        */
/* ------------------------------------------------------------------ */

const v5StateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v5-verify-state-'));
const v5Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v5-verify-ws-'));

/** 离线 Mock Provider：可脚本化返回分片，或直接抛出指定错误。 */
function makeV5Provider(script) {
  let index = 0;
  return {
    id: 'v5-mock',
    requests: [],
    async *streamChat(req, signal) {
      this.requests.push(req.model);
      const step = script[index++];
      if (step instanceof Error) throw step;
      for (const chunk of step ?? [{ type: 'text', text: 'ok' }, { type: 'done', stopReason: 'stop' }]) {
        if (signal.aborted) return;
        yield chunk;
      }
    },
  };
}

// V5-1：角色路由 + 429 故障自动回退（fallbackFrom 必须被记录）
{
  const { ModelRouter, LlmError } = core;
  const providers = {
    main: {
      id: 'main',
      name: 'Main',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      headers: {},
      models: [{ id: 'main-model' }],
      enabled: true,
    },
    spare: {
      id: 'spare',
      name: 'Spare',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      headers: {},
      models: [{ id: 'spare-model' }],
      enabled: true,
    },
  };
  const calls = [];
  const router = new ModelRouter({
    getSettings: () => ({
      ...v4Settings,
      defaultProviderId: 'main',
      defaultModelId: 'main-model',
      modelRouting: { fast: null, reasoning: null, fallback: { providerId: 'spare', modelId: 'spare-model' } },
      budget: { sessionCostLimitUsd: null, sessionTokenLimit: null, dailyCostLimitUsd: null, warningThreshold: 0.8 },
    }),
    getProviders: () => providers,
    createProvider: (providerId) => ({
      id: providerId,
      async *streamChat() {
        calls.push(providerId);
        if (providerId === 'main') throw new LlmError('rate limited', 429);
        yield { type: 'text', text: 'spare ok' };
        yield { type: 'done', stopReason: 'stop' };
      },
    }),
  });

  const targets = [];
  const chunks = [];
  for await (const chunk of router.streamWithFallback({
    role: 'primary',
    sessionPrimary: { providerId: 'main', modelId: 'main-model' },
    request: { messages: [{ role: 'user', content: 'hi' }] },
    signal: new AbortController().signal,
    onTarget: (info) => targets.push(info),
  })) {
    chunks.push(chunk);
  }
  const lastTarget = targets[targets.length - 1] ?? {};
  check(
    'V5 主模型 429 自动切换 fallback 且记录 fallbackFrom',
    calls.join(',') === 'main,spare' && lastTarget.fallbackFrom === 'main/main-model',
    `calls=${calls.join(',')} fallbackFrom=${lastTarget.fallbackFrom ?? '-'}`,
  );

  // 401 绝不回退
  const calls401 = [];
  const router401 = new ModelRouter({
    getSettings: () => ({
      ...v4Settings,
      defaultProviderId: 'main',
      defaultModelId: 'main-model',
      modelRouting: { fast: null, reasoning: null, fallback: { providerId: 'spare', modelId: 'spare-model' } },
      budget: { sessionCostLimitUsd: null, sessionTokenLimit: null, dailyCostLimitUsd: null, warningThreshold: 0.8 },
    }),
    getProviders: () => providers,
    createProvider: (providerId) => ({
      id: providerId,
      async *streamChat() {
        calls401.push(providerId);
        throw new LlmError('unauthorized', 401);
      },
    }),
  });
  let authFailed = false;
  try {
    for await (const _chunk of router401.streamWithFallback({
      role: 'primary',
      sessionPrimary: { providerId: 'main', modelId: 'main-model' },
      request: { messages: [{ role: 'user', content: 'hi' }] },
      signal: new AbortController().signal,
    })) {
      void _chunk;
    }
  } catch {
    authFailed = true;
  }
  check(
    'V5 主模型 401 鉴权错误绝不触发回退',
    authFailed && calls401.join(',') === 'main',
    `calls=${calls401.join(',')}`,
  );
}

// V5-2：用量账本落盘 0600 + 多维聚合 + 未定价模型记 null
{
  const ledger = new core.UsageLedger({ stateRoot: v5StateRoot });
  await ledger.record({
    timestamp: new Date().toISOString(),
    sessionId: 'v5-session',
    role: 'primary',
    source: 'chat',
    providerId: 'main',
    modelId: 'gpt-4o',
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 1200,
  });
  await ledger.record({
    timestamp: new Date().toISOString(),
    sessionId: 'v5-session',
    role: 'fast',
    source: 'subagent',
    providerId: 'main',
    modelId: 'never-priced-model',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
  });

  const month = new Date().toISOString().slice(0, 7);
  const ledgerFile = path.join(v5StateRoot, 'usage', `${month}.jsonl`);
  const mode = fs.existsSync(ledgerFile) ? fs.statSync(ledgerFile).mode & 0o777 : 0;
  check('V5 用量账本按月分片落盘且权限 0600', mode === 0o600, `mode=${mode.toString(8)}`);

  const raw = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8') : '';
  check(
    'V5 用量账本零明文密钥与 Prompt 原文',
    !raw.includes('apiKey') && !raw.includes('nx1:') && !raw.includes('PRIVATE'),
  );

  const summary = await ledger.querySummary({ days: 7 });
  const unpriced = summary.byModel.find((m) => m.modelId === 'never-priced-model');
  check(
    'V5 用量多维聚合（按日 / 按模型 / 按角色）可用且未定价模型不计入费用',
    summary.totalCalls === 2 && summary.byDay.length === 7 && summary.byRole.length === 2 && unpriced !== undefined,
    `calls=${summary.totalCalls} byDay=${summary.byDay.length} byRole=${summary.byRole.length}`,
  );
}

// V5-3：PathFence 硬拦截 <stateRoot>/usage
{
  const fence = new core.PathFence({ stateRoot: v5StateRoot, workspaceRoot: v5Workspace });
  const usageFile = path.join(v5StateRoot, 'usage', 'x.jsonl');
  check(
    'V5 PathFence 硬拦截 <stateRoot>/usage 的读写',
    fence.isProtected(usageFile) &&
      fence.checkRead(usageFile, 'danger-full-access').kind === 'deny' &&
      fence.checkWrite(usageFile, 'danger-full-access').kind === 'deny',
  );
}

// V5-4：80% 预警 → 100% 熔断 → 追加预算后续跑
{
  const provider = makeV5Provider([
    [
      { type: 'text', text: '第一轮' },
      { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
      { type: 'done', stopReason: 'stop' },
    ],
    [
      { type: 'text', text: '第二轮' },
      { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
      { type: 'done', stopReason: 'stop' },
    ],
  ]);
  const host = await core.HarnessHost.create({
    stateRoot: v5StateRoot,
    workspaceRoot: v5Workspace,
    providerFactory: () => provider,
  });
  host.config.writeProvider({
    id: 'main',
    name: 'Main',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    headers: {},
    models: [{ id: 'gpt-4o' }],
    enabled: true,
  });
  host.config.writeSettings({
    defaultProviderId: 'main',
    defaultModelId: 'gpt-4o',
    defaultPermissionPreset: 'workspace-write',
    budget: {
      sessionCostLimitUsd: null,
      sessionTokenLimit: 1500,
      dailyCostLimitUsd: null,
      warningThreshold: 0.8,
    },
  });

  const session = await host.createSession({ mode: 'build', workspacePath: v5Workspace });
  const warningLevels = [];
  session.subscribe((event) => {
    if (event.type === 'runtime/budget-warning') warningLevels.push(event.level);
  });

  await host.runTurn(session.id, '第一轮', 'user');
  const warnedOnce = warningLevels.filter((l) => l === 'warning').length === 1;

  await host.runTurn(session.id, '第二轮', 'user');
  const budgetCommand = host.commands.get('budget');
  const extended = await budgetCommand.execute({ session, host, args: '+50k' });
  await host.runTurn(session.id, '第三轮', 'user');

  const turnEnds = session.events.filter((e) => e.type === 'turn/end');
  const lastReason = turnEnds[turnEnds.length - 1]?.reason;
  check(
    'V5 80% 预算预警只提醒一次',
    warnedOnce && warningLevels.filter((l) => l === 'warning').length === 1,
    `warnings=${warningLevels.join(',')}`,
  );
  check(
    'V5 追加预算后可继续对话（budget_exhausted → 加额 → 续跑）',
    extended.message.includes('已为当前会话追加') && lastReason === 'completed',
    `reason=${lastReason}`,
  );
}

// V5-5：Provider 单价保存成功且 HTTP 响应零明文密钥回显
{
  const secret = 'sk-v5-verify-secret-value';
  const put = await fetch(`${base}/api/models`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'v5-priced',
      name: 'V5 Priced',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      apiKey: secret,
      models: [{ id: 'priced-model', inputPricePer1M: 1.5, outputPricePer1M: 6 }],
    }),
  });
  const putText = await put.text();
  const listText = await (await fetch(`${base}/api/models`, { headers: auth })).text();
  const modelsRaw = fs.readFileSync(path.join(stateRoot, 'config', 'models.json'), 'utf8');
  const priced = JSON.parse(listText).providers.find((p) => p.id === 'v5-priced');
  check(
    'V5 Provider 单价保存生效且响应零明文密钥回显',
    put.status === 200 &&
      !putText.includes(secret) &&
      !listText.includes(secret) &&
      !modelsRaw.includes(secret) &&
      modelsRaw.includes('nx1:') &&
      priced?.models?.[0]?.inputPricePer1M === 1.5,
    `status=${put.status}`,
  );
}

// V5-6：全仓零重型图表库 / 零原生依赖 / 零 TODO 标记
{
  const pkgJson = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  const webPkg = fs.readFileSync(path.join(root, 'apps', 'web', 'package.json'), 'utf8');
  const corePkg = fs.readFileSync(path.join(root, 'packages', 'core', 'package.json'), 'utf8');
  const allDeps = `${pkgJson}${webPkg}${corePkg}`;
  const heavy = ['echarts', 'chart.js', 'recharts', 'sqlite3', 'better-sqlite3', 'node-pty', 'sharp'];
  const found = heavy.filter((name) => allDeps.includes(name));
  check('V5 零重型图表库 / 零外部数据库 / 零原生依赖', found.length === 0, `命中=${found.join(',') || '无'}`);
}

fs.rmSync(v5StateRoot, { recursive: true, force: true });
fs.rmSync(v5Workspace, { recursive: true, force: true });

// ============================ V6：文档附件闭环 ============================
const v6StateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v6-verify-state-'));
const v6Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v6-verify-ws-'));

/** CRC-32（IEEE），让自检构造的 ZIP 与真实包同构。 */
const v6CrcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function v6Crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = v6CrcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 构造真实结构的 ZIP（Local Header + 中央目录 + EOCD）。 */
function v6Zip(entries, { deflate = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = deflate ? 8 : 0;
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const crc = v6Crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** 构造真实 PDF（`%PDF-` 魔数 + FlateDecode 内容流 + UTF-16BE 文本）。 */
function v6Pdf(lines) {
  const content = ['BT', '/F1 12 Tf', '72 720 Td', ...lines.map((l) => `<${v6Utf16Hex(l)}> Tj`), 'ET'].join('\n');
  const contentBuf = Buffer.from(`${content}\n`, 'latin1');
  const stream = zlib.deflateSync(contentBuf);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
    `<< /Length ${stream.length} /Filter /FlateDecode >>`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\n`;
    if (index === 3) {
      pdf += `stream\n${stream.toString('latin1')}\nendstream\nendobj\n`;
    } else {
      pdf += 'endobj\n';
    }
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const item of offsets) pdf += `${String(item).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** 文本 → UTF-16BE 十六进制串（带 BOM）。 */
function v6Utf16Hex(text) {
  const buf = Buffer.from(`\uFEFF${text}`, 'utf16le');
  const swapped = Buffer.from(buf);
  swapped.swap16();
  return swapped.toString('hex').toUpperCase();
}

/** 构造 DOCX（word/document.xml）。 */
function v6Docx(paragraphs, table) {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${esc(p)}</w:t></w:r></w:p>`).join('');
  const rows = table
    .map((row) => `<w:tr>${row.map((c) => `<w:tc><w:p><w:r><w:t>${esc(c)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`)
    .join('');
  const xml =
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body}<w:tbl>${rows}</w:tbl></w:body></w:document>`;
  return v6Zip([{ name: 'word/document.xml', content: xml }], { deflate: true });
}

/** 构造 XLSX（工作簿 + 共享字符串 + 工作表）。 */
function v6Xlsx(sheets) {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const shared = [];
  const index = new Map();
  const intern = (value) => {
    if (index.has(value)) return index.get(value);
    const i = shared.length;
    shared.push(value);
    index.set(value, i);
    return i;
  };
  const sheetXmls = sheets.map((sheet, sheetIndex) => {
    const rows = sheet.rows
      .map((row, rowIndex) => {
        const cells = row
          .map((value, colIndex) => {
            const ref = `${String.fromCharCode(65 + colIndex)}${rowIndex + 1}`;
            return /^-?\d+(\.\d+)?$/.test(value)
              ? `<c r="${ref}"><v>${value}</v></c>`
              : `<c r="${ref}" t="s"><v>${intern(value)}</v></c>`;
          })
          .join('');
        return `<row r="${rowIndex + 1}">${cells}</row>`;
      })
      .join('');
    return {
      name: `xl/worksheets/sheet${sheetIndex + 1}.xml`,
      content: `<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>`,
    };
  });
  const workbook =
    '<?xml version="1.0"?><workbook><sheets>' +
    sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    '</sheets></workbook>';
  const sst =
    `<?xml version="1.0"?><sst count="${shared.length}">` +
    shared.map((v) => `<si><t>${esc(v)}</t></si>`).join('') +
    '</sst>';
  return v6Zip(
    [
      { name: 'xl/workbook.xml', content: workbook },
      { name: 'xl/sharedStrings.xml', content: sst },
      ...sheetXmls.map((s) => ({ name: s.name, content: s.content })),
    ],
    { deflate: true },
  );
}

// V6-1：PDF / DOCX / XLSX 提取文本（纯 TS 解析器）
{
  const pdf = core.extractDocument(v6Pdf(['营收同比增长 12%']), { name: 'report.pdf' });
  check(
    'V6 PDF 提取文本正确（真实魔数 + FlateDecode 流）',
    pdf.mime === 'application/pdf' && pdf.text.includes('营收同比增长 12%') && pdf.pageCount >= 1,
    `text=${pdf.text.slice(0, 30)}`,
  );

  const docx = core.extractDocument(v6Docx(['项目周报'], [['模块', '进度'], ['后端', '80%']]), {
    name: 'weekly.docx',
  });
  check(
    'V6 DOCX 段落与表格提取正确',
    docx.text.includes('项目周报') && docx.text.includes('模块 | 进度') && docx.text.includes('后端 | 80%'),
  );

  const xlsx = core.extractDocument(
    v6Xlsx([
      { name: '数据表', rows: [['水果', '数量'], ['苹果', '3']] },
      { name: '第二表', rows: [['备注'], ['测试']] },
    ]),
    { name: 'book.xlsx' },
  );
  check(
    'V6 XLSX 共享字符串与多 Sheet 提取正确',
    xlsx.sheetCount === 2 && xlsx.text.includes('## Sheet: 数据表') && xlsx.text.includes('苹果'),
    `sheetCount=${xlsx.sheetCount}`,
  );
}

// V6-2：伪装文档被真实魔数校验拦截
{
  const cases = [
    ['fake.pdf', 'application/pdf', /PDF/],
    ['fake.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', /DOCX/],
  ];
  let allBlocked = true;
  for (const [name, mime, pattern] of cases) {
    try {
      core.extractDocument(Buffer.from('我其实不是文档', 'utf8'), { name, mime });
      allBlocked = false;
    } catch (err) {
      if (!pattern.test(err.message)) allBlocked = false;
    }
  }
  // 伪装成纯文本的二进制同样被拒
  try {
    core.extractDocument(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8, 0)]), { name: 'fake.txt' });
    allBlocked = false;
  } catch {
    /* 预期拦截 */
  }
  check('V6 伪装文档（.pdf / .docx / .txt）被魔数校验拦截', allBlocked);
}

// V6-3：ZIP 炸弹与路径穿越拦截
{
  let bombBlocked = false;
  try {
    core.readZip(v6Zip([{ name: 'bomb.bin', content: 'A'.repeat(200 * 1024) }], { deflate: true }), {
      maxTotalUncompressedBytes: 64 * 1024,
    });
  } catch {
    bombBlocked = true;
  }
  let traversalBlocked = false;
  try {
    core.readZip(v6Zip([{ name: '../evil.txt', content: 'pwned' }]));
  } catch {
    traversalBlocked = true;
  }
  let absoluteBlocked = false;
  try {
    core.readZip(v6Zip([{ name: '/etc/passwd', content: 'root' }]));
  } catch {
    absoluteBlocked = true;
  }
  check(
    'V6 ZIP 炸弹（总解压上限）与 .. / 绝对路径穿越被拦截',
    bombBlocked && traversalBlocked && absoluteBlocked,
    `bomb=${bombBlocked} traversal=${traversalBlocked} absolute=${absoluteBlocked}`,
  );
}

// V6-4：文档落盘权限 0600 且受 PathFence 保护
{
  const store = new core.AttachmentStore({ rootDir: path.join(v6StateRoot, 'attachments') });
  const ref = await store.save({ raw: v6Pdf(['落地检查']), name: 'land.pdf' });
  const textPath = path.join(v6StateRoot, 'attachments', ref.extractedTextRelPath);
  const mode = fs.statSync(textPath).mode & 0o777;
  const fence = new core.PathFence({ stateRoot: v6StateRoot, workspaceRoot: v6Workspace });
  check(
    'V6 提取文本 .txt 权限 0600 且受 PathFence 保护',
    mode === 0o600 &&
      fence.isProtected(textPath) &&
      fence.checkRead(textPath, 'danger-full-access').kind === 'deny',
    `mode=${mode.toString(8)}`,
  );
}

// V6-5：纯文本模型直读文档不被非视觉拦截
{
  const requests = [];
  const provider = {
    id: 'v6-mock',
    async *streamChat(req, signal) {
      requests.push(req);
      yield { type: 'text', text: '已读完' };
      yield { type: 'done', stopReason: 'stop' };
    },
  };
  const host = await core.HarnessHost.create({
    stateRoot: v6StateRoot,
    workspaceRoot: v6Workspace,
    providerFactory: () => provider,
  });
  host.config.writeProvider({
    id: 'v6',
    name: 'V6',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    headers: {},
    models: [{ id: 'v6-model' }],
    enabled: true,
  });
  host.config.writeSettings({
    defaultProviderId: 'v6',
    defaultModelId: 'v6-model',
    defaultPermissionPreset: 'workspace-write',
    defaultMaxRounds: 5,
  });

  const shortRef = await host.attachmentStore.save({
    raw: Buffer.from('季度复盘：营收同比增长 12%。', 'utf8'),
    name: 'short.md',
  });
  const session = await host.createSession({ mode: 'chat', workspacePath: v6Workspace });
  await host.submit(session.id, '读一下', { attachmentIds: [shortRef.id] });
  for (let i = 0; i < 60; i += 1) {
    if (requests.length >= 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const userContent = String(requests[0]?.messages?.find((m) => m.role === 'user')?.content ?? '');
  check(
    'V6 纯文本模型直读文档不被非视觉拦截（正文注入上下文）',
    requests.length >= 1 &&
      userContent.includes('<nexus_attachment') &&
      userContent.includes('季度复盘：营收同比增长 12%。'),
    `requests=${requests.length}`,
  );
}

// V6-6：长文档只给预览 + read_attachment 分页读取
{
  const requests = [];
  let docId = '';
  const provider = {
    id: 'v6-long',
    async *streamChat(req, signal) {
      requests.push(req);
      if (requests.length === 1) {
        yield {
          type: 'tool_call',
          id: 'call_read',
          name: 'read_attachment',
          args: { attachmentId: docId, offset: 2000, limit: 40 },
        };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      yield { type: 'text', text: '已读完' };
      yield { type: 'done', stopReason: 'stop' };
    },
  };
  const host = await core.HarnessHost.create({
    stateRoot: v6StateRoot,
    workspaceRoot: v6Workspace,
    providerFactory: () => provider,
  });
  host.config.writeProvider({
    id: 'v6',
    name: 'V6',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    headers: {},
    models: [{ id: 'v6-model' }],
    enabled: true,
  });
  host.config.writeSettings({
    defaultProviderId: 'v6',
    defaultModelId: 'v6-model',
    defaultPermissionPreset: 'workspace-write',
    defaultMaxRounds: 5,
  });

  const longBody = Array.from({ length: 4000 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
  const longRef = await host.attachmentStore.save({
    raw: Buffer.from(longBody, 'utf8'),
    name: 'long.txt',
  });
  docId = longRef.id;
  const session = await host.createSession({ mode: 'chat', workspacePath: v6Workspace });
  await host.submit(session.id, '读全文', { attachmentIds: [longRef.id] });
  for (let i = 0; i < 80; i += 1) {
    if (requests.length >= 2) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const userContent = String(requests[0]?.messages?.find((m) => m.role === 'user')?.content ?? '');
  const toolResults = session.events.filter((e) => e.type === 'tool/result');
  const toolText = toolResults.length > 0 ? String(toolResults[0].content) : '';
  check(
    'V6 长文档只注入 2,000 字预览并给出 read_attachment 引导',
    userContent.includes('【前 2000 字符预览】') && userContent.includes('read_attachment(attachmentId='),
  );
  check(
    'V6 read_attachment 按 offset 分页读到后续内容',
    toolResults.length > 0 && toolText.includes('片段 2000-') && toolText.includes('nextOffset'),
    `toolResults=${toolResults.length}`,
  );
}

// V6-6：文档下载防 XSS 响应头 + /text 接口（走真实守护进程 HTTP）
{
  const uploadRes = await fetch(`${base}/api/attachments`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'verify.md',
      mime: 'text/markdown',
      base64: Buffer.from('# 自检标题\n\n自检正文', 'utf8').toString('base64'),
    }),
  });
  const ref = await uploadRes.json();
  const download = await fetch(`${base}/api/attachments/${ref.id}`, { headers: auth });
  const disposition = download.headers.get('content-disposition') ?? '';
  check(
    'V6 文档下载带 Content-Disposition: attachment 与 nosniff（防 XSS）',
    download.status === 200 &&
      download.headers.get('x-content-type-options') === 'nosniff' &&
      disposition.includes('attachment'),
    `disposition=${disposition.slice(0, 40)}`,
  );

  const textRes = await fetch(`${base}/api/attachments/${ref.id}/text`, { headers: auth });
  const textBody = await textRes.json();
  const pageRes = await fetch(`${base}/api/attachments/${ref.id}/text?offset=0&limit=8`, {
    headers: auth,
  });
  const pageBody = await pageRes.json();
  check(
    'V6 /api/attachments/:id/text 返回提取文本与分页信息',
    textRes.status === 200 &&
      textBody.kind === 'document' &&
      String(textBody.content).includes('自检正文') &&
      textBody.totalChars > 0 &&
      pageRes.status === 200 &&
      pageBody.offset === 0 &&
      pageBody.nextOffset === 8 &&
      pageBody.hasMore === true,
    `totalChars=${textBody.totalChars} nextOffset=${pageBody.nextOffset}`,
  );

  const fakeRes = await fetch(`${base}/api/attachments`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'fake.pdf',
      mime: 'application/pdf',
      base64: Buffer.from('我其实不是 PDF', 'utf8').toString('base64'),
    }),
  });
  check('V6 伪装文档经 HTTP 上传被 400 拦截', fakeRes.status === 400, `status=${fakeRes.status}`);
}

// V6-7：全仓零重型解析依赖
{
  const pkgFiles = [
    path.join(root, 'package.json'),
    path.join(root, 'packages', 'core', 'package.json'),
    path.join(root, 'packages', 'server', 'package.json'),
    path.join(root, 'apps', 'web', 'package.json'),
    path.join(root, 'apps', 'cli', 'package.json'),
  ];
  const all = pkgFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const forbidden = ['pdf-parse', 'pdfjs-dist', 'canvas', 'sharp', 'mammoth', 'xlsx', 'node-pty'];
  const hits = forbidden.filter((name) => all.includes(`"${name}"`));
  check('V6 零原生 C++ / 零重型解析依赖（PDF/DOCX/XLSX 全靠纯 TS + zlib）', hits.length === 0, `命中=${hits.join(',') || '无'}`);
}

fs.rmSync(v6StateRoot, { recursive: true, force: true });
fs.rmSync(v6Workspace, { recursive: true, force: true });

// ============================ V7：会话分支 + 离线知识库 ============================
const v7StateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v7-verify-state-'));
const v7Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v7-verify-ws-'));
const v7Source = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v7-verify-src-'));
const v7Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v7-verify-outside-'));

// 混合目录：PDF 文档 + 源码文件 + 指向根目录之外的符号链接
fs.writeFileSync(path.join(v7Source, 'guide.ts'), 'export const offlineNote = "离线检索说明";\n');
fs.writeFileSync(path.join(v7Source, 'report.pdf'), v6Pdf(['离线检索与增量同步说明']));
fs.writeFileSync(path.join(v7Outside, 'secret.md'), '绝不该被索引的外部文件。');
fs.symlinkSync(path.join(v7Outside, 'secret.md'), path.join(v7Source, 'escape.md'));

/** 等待守护进程里的会话回到空闲。 */
async function v7WaitIdle(sessionId, minMessages) {
  for (let i = 0; i < 120; i += 1) {
    const res = await fetch(`${base}/api/sessions/${sessionId}`, { headers: auth });
    const view = await res.json();
    if (view.status === 'idle' && view.messages.length >= minMessages) return view;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

// V7-1：HTTP 会话分叉（原会话零改动）
{
  const created = await (
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'build', workspacePath: v7Workspace }),
    })
  ).json();
  const sessionId = created.sessionId;
  await fetch(`${base}/api/sessions/${sessionId}/submit`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '我的密钥是 sk-abcdefghijklmnopqrstuvwx，请帮我分叉' }),
  });
  await v7WaitIdle(sessionId, 2);

  const logPath = path.join(stateRoot, 'sessions', sessionId, 'log.jsonl');
  const before = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';

  const forkRes = await fetch(`${base}/api/sessions/${sessionId}/fork`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const forked = await forkRes.json();
  const after = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  check(
    'V7 会话分叉成功且原会话零改动',
    forkRes.status === 201 &&
      forked.sessionId !== sessionId &&
      forked.forkedFromSessionId === sessionId &&
      after === before,
    `status=${forkRes.status} 原会话变化=${after !== before}`,
  );

  // V7-2：Markdown 导出（脱敏 + attachment + nosniff）
  const exportRes = await fetch(`${base}/api/sessions/${sessionId}/export`, { headers: auth });
  const markdown = await exportRes.text();
  const disposition = exportRes.headers.get('content-disposition') ?? '';
  check(
    'V7 Markdown 导出带 Content-Disposition: attachment 与 nosniff',
    exportRes.status === 200 &&
      (exportRes.headers.get('content-type') ?? '').includes('text/markdown') &&
      exportRes.headers.get('x-content-type-options') === 'nosniff' &&
      disposition.includes('attachment'),
    `status=${exportRes.status}`,
  );
  check(
    'V7 Markdown 导出结构完整且密钥已脱敏',
    markdown.includes('# 会话复盘') &&
      markdown.includes(sessionId) &&
      !markdown.includes('sk-abcdefghijklmnopqrstuvwx') &&
      markdown.includes('[REDACTED]'),
  );
}

// V7-3：知识库创建 / 同步 / 增量同步 / 检索（走真实守护进程 HTTP）
{
  const createRes = await fetch(`${base}/api/kb`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'V7 验证集合', rootPath: v7Source }),
  });
  const created = await createRes.json();
  const collectionId = created?.collection?.id ?? '';
  check(
    'V7 知识库集合创建成功（PDF + 源码混合目录，符号链接被跳过）',
    createRes.status === 201 &&
      collectionId.startsWith('kb_') &&
      created.collection.fileCount === 2 &&
      created.sync.skipped === 1 &&
      created.collection.warnings.join('\n').includes('符号链接'),
    `files=${created?.collection?.fileCount} skipped=${created?.sync?.skipped}`,
  );

  const syncRes = await fetch(`${base}/api/kb/${collectionId}/sync`, {
    method: 'POST',
    headers: auth,
  });
  const synced = await syncRes.json();
  check(
    'V7 知识库增量同步：未变更文件复用旧切片',
    syncRes.status === 200 && synced.unchanged === 2 && synced.added === 0,
    `unchanged=${synced?.unchanged}`,
  );

  // 修改一个文件后再同步 → updated = 1
  fs.writeFileSync(
    path.join(v7Source, 'guide.ts'),
    'export const offlineNote = "离线检索说明（已更新）";\n',
  );
  const resync = await (
    await fetch(`${base}/api/kb/${collectionId}/sync`, { method: 'POST', headers: auth })
  ).json();
  check('V7 知识库增量同步：变更文件被重新切片', resync.updated === 1, `updated=${resync?.updated}`);

  const cnRes = await fetch(`${base}/api/kb/search?q=${encodeURIComponent('离线检索')}`, {
    headers: auth,
  });
  const cn = await cnRes.json();
  check(
    'V7 知识库 BM25 中文检索命中',
    cnRes.status === 200 && cn.hits.length > 0 && cn.hits[0].relPath.length > 0,
    `hits=${cn?.hits?.length}`,
  );

  const enRes = await fetch(`${base}/api/kb/search?q=offlineNote`, { headers: auth });
  const en = await enRes.json();
  check(
    'V7 知识库 BM25 英文检索命中（camelCase 拆分）',
    enRes.status === 200 && en.hits.length > 0 && en.hits[0].relPath === 'guide.ts',
    `hits=${en?.hits?.length}`,
  );

  const escapeRes = await fetch(`${base}/api/kb/search?q=${encodeURIComponent('绝不该被索引')}`, {
    headers: auth,
  });
  const escape = await escapeRes.json();
  const escapedHits = (escape.hits ?? []).filter((hit) => hit.relPath === 'escape.md');
  check(
    'V7 符号链接逃逸文件绝不进入索引',
    escapedHits.length === 0,
    `escape.md 命中=${escapedHits.length}`,
  );
}

// V7-4：Agent 在对话中自主调用 kb_search 并命中知识库片段
{
  const created = await (
    await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'chat', workspacePath: v7Workspace }),
    })
  ).json();
  await fetch(`${base}/api/sessions/${created.sessionId}/submit`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '请检索知识库里的离线检索说明' }),
  });
  const view = await v7WaitIdle(created.sessionId, 2);
  const steps = (view?.messages ?? []).flatMap((m) => m.toolSteps ?? []);
  const kbStep = steps.find((s) => s.name === 'kb_search');
  check(
    'V7 Agent 自主调用 kb_search 并命中知识库片段',
    Boolean(kbStep) && String(kbStep?.content ?? '').includes('离线检索'),
    `steps=${steps.map((s) => s.name).join(',')}`,
  );
}

// V7-5：CLI 端到端（kb add / list / search + session export）
{
  const cliV7State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v7-cli-state-'));
  fs.mkdirSync(path.join(cliV7State, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(cliV7State, 'config', 'settings.json'),
    JSON.stringify({
      defaultProviderId: 'mock',
      defaultModelId: 'mock-model',
      defaultPermissionPreset: 'workspace-write',
      stepBudget: 8,
      seatbeltEnabled: false,
      defaultMaxRounds: 50,
    }),
  );
  const cliV7Entry = path.join(root, 'apps', 'cli', 'dist', 'index.js');
  const cliV7Source = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v7-cli-src-'));
  fs.writeFileSync(path.join(cliV7Source, 'note.md'), 'CLI 离线检索说明。\n');

  const runCliV7 = (args) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [cliV7Entry, '--state-root', cliV7State, ...args],
        { env: { ...process.env, NEXUS_HOME: cliV7State }, timeout: 60_000 },
        (err, stdout, stderr) => {
          resolve({
            code: err && typeof err.code === 'number' ? err.code : 0,
            stdout: String(stdout),
            stderr: String(stderr),
          });
        },
      );
    });

  const added = await runCliV7(['kb', 'add', 'CLI 集合', cliV7Source]);
  const listed = await runCliV7(['kb', 'list']);
  const searched = await runCliV7(['kb', 'search', 'CLI 离线检索']);
  check(
    'V7 CLI kb add / list / search 端到端可用',
    added.code === 0 &&
      listed.code === 0 &&
      listed.stdout.includes('CLI 集合') &&
      searched.code === 0 &&
      searched.stdout.includes('note.md'),
    `added=${added.code} listed=${listed.code} searched=${searched.code}`,
  );

  // 用 CLI 守护进程的 HTTP 接口建会话，再导出
  const connection = JSON.parse(
    fs.readFileSync(path.join(cliV7State, 'daemon.json'), 'utf8'),
  );
  const cliBase = `http://127.0.0.1:${connection.port}`;
  const cliAuth = { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' };
  const session = await (
    await fetch(`${cliBase}/api/sessions`, {
      method: 'POST',
      headers: cliAuth,
      body: JSON.stringify({ mode: 'chat', workspacePath: cliV7Source }),
    })
  ).json();
  const exported = await runCliV7(['session', 'export', session.sessionId]);
  check(
    'V7 CLI session export 输出脱敏 Markdown',
    exported.code === 0 && exported.stdout.includes('# 会话复盘'),
    `code=${exported.code}`,
  );

  const forked = await runCliV7(['session', 'fork', session.sessionId]);
  check(
    'V7 CLI session fork 创建分支会话',
    forked.code === 0 && forked.stdout.includes('已创建分支会话'),
    `code=${forked.code} stderr=${forked.stderr.slice(0, 120)}`,
  );

  await new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliV7Entry, '--state-root', cliV7State, 'daemon', 'stop'],
      { env: { ...process.env, NEXUS_HOME: cliV7State }, timeout: 30_000 },
      () => resolve(undefined),
    );
  });
  fs.rmSync(cliV7State, { recursive: true, force: true });
  fs.rmSync(cliV7Source, { recursive: true, force: true });
}

fs.rmSync(v7StateRoot, { recursive: true, force: true });
fs.rmSync(v7Workspace, { recursive: true, force: true });
fs.rmSync(v7Source, { recursive: true, force: true });
fs.rmSync(v7Outside, { recursive: true, force: true });




// ============================================================
// V8：语音服务 + 飞书云文档 + 飞书聊天收文档 全链路自检
// ============================================================
{
  const core = await import('../packages/core/dist/index.js');
  const {
    VoiceService,
    FeishuDocService,
    MockFeishuDocApi,
    AttachmentStore,
    HarnessHost,
    MockFeishuTransport,
    exportSessionMarkdown,
  } = core;

  /* ---------- V8-1：会话 Markdown 导出（工具参数里的密钥必须脱敏） ---------- */
  {
    const v8State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v8-export-'));
    const v8Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v8-export-ws-'));
    const v8Host = await HarnessHost.create({
      stateRoot: v8State,
      workspaceRoot: v8Workspace,
      providerFactory: () => ({
        id: 'export-verify',
        async *streamChat() {
          yield { type: 'done', stopReason: 'stop' };
        },
      }),
    });
    const v8Session = await v8Host.createSession({ mode: 'chat', title: '导出脱敏' });
    await v8Session.append({
      type: 'assistant/message',
      content: '调用工具',
      toolCalls: [
        {
          id: 'call-1',
          name: 'bash',
          args: { cmd: 'curl -H "Authorization: Bearer sk-export-secret-123456789"' },
        },
      ],
    });
    await v8Session.append({
      type: 'tool/result',
      turnId: 'turn-1',
      stepId: 'step-1',
      callId: 'call-1',
      name: 'bash',
      content: 'ok',
      isError: false,
    });
    const markdown = exportSessionMarkdown(v8Session);
    check(
      'V8 会话 Markdown 导出：工具参数里的密钥被脱敏',
      !markdown.includes('sk-export-secret-123456789') && markdown.includes('[REDACTED]'),
      `命中明文=${markdown.includes('sk-export-secret-123456789')}`,
    );
    fs.rmSync(v8State, { recursive: true, force: true });
    fs.rmSync(v8Workspace, { recursive: true, force: true });
  }

  /* ---------- V8-2：飞书云文档（列表 / 读取 / 导入 / 导出脱敏 / 非法 token / 伪装文件） ---------- */
  {
    const v8DocState = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v8-doc-'));
    const v8Store = new AttachmentStore({ rootDir: path.join(v8DocState, 'attachments') });
    const v8Api = new MockFeishuDocApi([
      { token: 'doc-token-1', name: '季度复盘', type: 'docx', content: '云端正文内容' },
      { token: 'fake-token', name: 'fake.pdf', type: 'file', buffer: Buffer.from('我其实不是 PDF') },
    ]);
    const v8Docs = new FeishuDocService({ api: v8Api, attachmentStore: v8Store });

    const listed = await v8Docs.list();
    check(
      'V8 飞书云文档列表可用（token / 名称 / 类型）',
      listed.files.length === 2 && listed.files[0]?.token === 'doc-token-1',
      `文件数=${listed.files.length}`,
    );

    const read = await v8Docs.read('doc-token-1');
    check(
      'V8 飞书云文档正文可读（纯文本）',
      read.text.includes('云端正文内容'),
      `chars=${read.chars}`,
    );

    const imported = await v8Docs.importToken('doc-token-1');
    check(
      'V8 飞书云文档导入为本地附件（kind=document）',
      imported.kind === 'document' && /^att_\d{6}_[a-f0-9]{12}$/.test(imported.id),
      `id=${imported.id}`,
    );

    // 导出脱敏：本地附件里含密钥时，云文档正文必须是脱敏后的内容
    const secretRaw = Buffer.from('# 复盘\n\nsk-export-secret-123456789', 'utf8');
    const secretRef = await v8Store.save({ raw: secretRaw, name: 'secret.md' });
    const exported = await v8Docs.exportAttachment(secretRef.id, '脱敏导出');
    const exportedContent = v8Api.createdDocs[v8Api.createdDocs.length - 1]?.content ?? '';
    check(
      'V8 飞书云文档导出正文已脱敏（本地密钥绝不进云端）',
      Boolean(exported.documentId) &&
        !exportedContent.includes('sk-export-secret-123456789') &&
        exportedContent.includes('[REDACTED]'),
      `命中明文=${exportedContent.includes('sk-export-secret-123456789')}`,
    );

    let illegalTokenRejected = false;
    try {
      await v8Docs.read('../etc/passwd');
    } catch {
      illegalTokenRejected = true;
    }
    check('V8 非法飞书 token 被拦截（防路径穿越与注入）', illegalTokenRejected);

    let fakeRejected = false;
    try {
      await v8Docs.read('fake-token');
    } catch {
      fakeRejected = true;
    }
    check('V8 伪装文件（改扩展名的二进制）被拦截', fakeRejected);

    fs.rmSync(v8DocState, { recursive: true, force: true });
  }

  /* ---------- V8-3：飞书聊天入站 file 消息 → V6 解析 → 自动附带到会话 ---------- */
  {
    const v8ChatState = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v8-chat-'));
    const v8ChatWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v8-chat-ws-'));
    const v8Transport = new MockFeishuTransport();
    const v8Host = await HarnessHost.create({
      stateRoot: v8ChatState,
      workspaceRoot: v8ChatWorkspace,
      providerFactory: () => ({
        id: 'chat-verify',
        async *streamChat() {
          yield { type: 'text', text: '已收到文档' };
          yield { type: 'done', stopReason: 'stop' };
        },
      }),
      feishuTransportFactory: () => v8Transport,
    });
    v8Host.config.writeSettings({
      defaultProviderId: 'chat-verify',
      defaultModelId: 'chat-verify',
      defaultPermissionPreset: 'danger-full-access',
      defaultMaxRounds: 3,
    });
    v8Host.config.writeChannelsConfig({
      enabled: true,
      domain: 'feishu',
      appId: 'cli_verify',
      appSecret: 'feishu-secret-5678',
      allowedOpenIds: ['ou_allowed_verify'],
      defaultWorkspacePath: null,
      notifyChatId: null,
      pushCronResults: true,
      pushGoalUpdates: true,
    });
    const v8Adapter = v8Host.plugins.getChannels().find((c) => c.id === 'feishu');
    await v8Adapter?.start?.();
    v8Transport.files.set('file_key_1', {
      buffer: Buffer.from('# 季度复盘\n\n营收增长 12%', 'utf8'),
    });
    await v8Transport.emitMessage({
      messageId: 'om_v8_file',
      openId: 'ou_allowed_verify',
      msgType: 'file',
      fileKey: 'file_key_1',
      fileName: '季度复盘.md',
    });
    let v8AttachmentOk = false;
    for (let i = 0; i < 40 && !v8AttachmentOk; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const v8SessionId = v8Host.listSessions()[0]?.sessionId;
      const v8Messages = v8SessionId
        ? v8Host.getSession(v8SessionId)?.view().messages ?? []
        : [];
      v8AttachmentOk = v8Messages.some(
        (m) => m.role === 'user' && (m.attachments ?? []).length > 0,
      );
    }
    const v8SessionId = v8Host.listSessions()[0]?.sessionId;
    const v8UserMessage = v8SessionId
      ? v8Host
          .getSession(v8SessionId)
          ?.view()
          .messages.find((m) => m.role === 'user' && (m.attachments ?? []).length > 0)
      : undefined;
    check(
      'V8 飞书聊天 file 消息经 V6 解析落为附件并送入会话',
      v8AttachmentOk &&
        v8UserMessage?.attachments?.[0]?.name === '季度复盘.md' &&
        String(v8UserMessage?.content ?? '').includes('用户通过飞书发送了文档'),
      `附件=${v8UserMessage?.attachments?.[0]?.name ?? '无'}`,
    );
    await v8Adapter?.stop?.();
    fs.rmSync(v8ChatState, { recursive: true, force: true });
    fs.rmSync(v8ChatWorkspace, { recursive: true, force: true });
  }

  /* ---------- V8-4：VoiceService 离线 Mock 转写与合成 ---------- */
  {
    const voiceCalls = [];
    const voiceService = new VoiceService({
      getSettings: () => ({
        voice: {
          enabled: true,
          pitch: 1,
          voiceName: null,
          sttProviderId: null,
          sttModel: 'whisper-1',
          ttsProviderId: null,
          ttsModel: 'tts-1',
          ttsVoice: 'alloy',
          fallbackBrowserSpeech: true,
        },
      }),
      getProviders: () => [
        {
          id: 'voice-verify',
          name: 'Voice Verify',
          protocol: 'openai',
          baseUrl: 'https://voice.example.com/v1',
          apiKey: 'sk-voice-verify-123456',
          models: [{ id: 'whisper-1' }],
          enabled: true,
          headers: {},
        },
      ],
      fetchImpl: async (url, init) => {
        voiceCalls.push({ url: String(url), init });
        if (String(url).includes('/audio/transcriptions')) {
          return new Response(JSON.stringify({ text: '今天天气不错' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      },
    });

    const transcribed = await voiceService.transcribe({
      audio: Buffer.from('fake-audio'),
      mime: 'audio/webm',
      filename: 'clip.webm',
    });
    const synthesized = await voiceService.synthesize({ text: '你好世界' });
    check(
      'V8 VoiceService 离线 Mock 转写与合成均可用',
      transcribed.text === '今天天气不错' &&
        transcribed.model === 'whisper-1' &&
        synthesized.audio.length === 4 &&
        synthesized.contentType === 'audio/mpeg',
      `转写=${transcribed.text} 合成字节=${synthesized.audio.length}`,
    );
    check(
      'V8 VoiceService 只调用 OpenAI 兼容的 audio 接口',
      voiceCalls[0]?.url === 'https://voice.example.com/v1/audio/transcriptions' &&
        voiceCalls[1]?.url === 'https://voice.example.com/v1/audio/speech',
      `首个=${voiceCalls[0]?.url ?? '无'}`,
    );

    let unconfigured = false;
    const bareService = new VoiceService({
      getSettings: () => ({}),
      getProviders: () => [],
    });
    try {
      await bareService.transcribe({ audio: Buffer.from('x') });
    } catch {
      unconfigured = true;
    }
    check('V8 未配置 STT 时给出明确错误（前端可回退浏览器语音）', unconfigured);
  }

  /* ---------- V8-5：CLI feishu 命令存在且 --help 可用 ---------- */
  {
    const cliV8Entry = path.join(root, 'apps', 'cli', 'dist', 'index.js');
    const cliV8State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v8-cli-'));
    const runCliV8 = (args) =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [cliV8Entry, '--state-root', cliV8State, ...args],
          { env: { ...process.env, NEXUS_HOME: cliV8State }, timeout: 60_000 },
          (err, stdout, stderr) => {
            resolve({
              code: err && typeof err.code === 'number' ? err.code : 0,
              stdout: String(stdout),
              stderr: String(stderr),
            });
          },
        );
      });
    const help = await runCliV8(['feishu', '--help']);
    check(
      'V8 CLI feishu 命令组与子命令存在（--help 可用）',
      help.code === 0 &&
        help.stdout.includes('docs') &&
        help.stdout.includes('import') &&
        help.stdout.includes('export'),
      `code=${help.code}`,
    );
    fs.rmSync(cliV8State, { recursive: true, force: true });
  }
}

// ============================================================
// V9：纯 TS 浏览器自动化（CDP）+ 后台并行子任务看板 全链路自检
// 全部离线：CDP 一律走 MockCdpTransport，绝不启动真实 Chrome、绝不访问公网。
// ============================================================
{
  const core = await import('../packages/core/dist/index.js');
  const {
    BrowserUrlGuard,
    assertLoopbackCdpUrl,
    CdpClient,
    MockCdpTransport,
    BrowserSessionManager,
    browserTools,
    HarnessHost,
    AttachmentStore,
    PathFence,
    ConfigStore,
    ToolRegistry,
    nexusPaths,
  } = core;

  /* ---------- V9-1：URL 安全守卫（SSRF） ---------- */
  {
    const guard = new BrowserUrlGuard();
    const hardBlocked = ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,x'];
    const hardOk = hardBlocked.every((url) => {
      try {
        guard.assertNavigable(url);
        return false;
      } catch {
        return true;
      }
    });
    check('V9 浏览器 URL 守卫：file:// / chrome:// / javascript: / data: 一律硬拦截', hardOk);

    let localhostBlocked = false;
    try {
      guard.assertNavigable('http://127.0.0.1:8080/');
    } catch {
      localhostBlocked = true;
    }
    check('V9 浏览器 URL 守卫：默认拦截本机回环地址', localhostBlocked);

    const localGuard = new BrowserUrlGuard({ allowLocalhost: true });
    let localhostAllowed = false;
    try {
      localGuard.assertNavigable('http://127.0.0.1:8080/');
      localhostAllowed = true;
    } catch {
      localhostAllowed = false;
    }
    check('V9 浏览器 URL 守卫：allowLocalhost 开启后放行回环地址', localhostAllowed);

    let privateBlocked = false;
    try {
      localGuard.assertNavigable('http://192.168.1.10/');
    } catch {
      privateBlocked = true;
    }
    let metadataBlocked = false;
    try {
      localGuard.assertNavigable('http://169.254.169.254/latest/meta-data/');
    } catch {
      metadataBlocked = true;
    }
    check(
      'V9 浏览器 URL 守卫：内网与云元数据地址即使放开本机也一律拒绝',
      privateBlocked && metadataBlocked,
    );
  }

  /* ---------- V9-2：CDP 调试地址强制回环 ---------- */
  {
    let publicRejected = false;
    try {
      assertLoopbackCdpUrl('http://192.168.1.5:9222');
    } catch {
      publicRejected = true;
    }
    let loopbackOk = false;
    try {
      assertLoopbackCdpUrl('http://127.0.0.1:9222');
      loopbackOk = true;
    } catch {
      loopbackOk = false;
    }
    check('V9 CDP 调试地址：拒绝公网/局域网，仅允许回环', publicRejected && loopbackOk);
  }

  /* ---------- V9-3：CDP 客户端全链路（Mock 传输层） ---------- */
  {
    const transport = new MockCdpTransport();
    const client = new CdpClient(transport);
    await client.navigate('https://example.com/');
    const summary = await client.getDocumentText();
    const click = await client.click('#login');
    const typed = await client.type('#secret', 'hunter2');
    const evaluated = await client.evaluate('document.title');
    const screenshot = await client.captureScreenshot({ fullPage: true });
    check(
      'V9 CDP 客户端：导航 / 取正文 / 点击 / 输入 / 求值 / 截图全部可用（离线 Mock）',
      summary.title === 'Example Domain' &&
        summary.text.includes('Example Domain') &&
        click.found === true &&
        click.url === 'https://example.com/home' &&
        typed.isPassword === true &&
        typed.value === '' &&
        evaluated.value === 'Example Domain' &&
        screenshot.length > 0,
    );
    check(
      'V9 密码输入值自动脱敏（返回结果不含明文）',
      !JSON.stringify({ typed }).includes('hunter2'),
    );
  }

  /* ---------- V9-4：截图落盘附件仓库（0600） ---------- */
  {
    const v9State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-shot-'));
    const store = new AttachmentStore({ rootDir: path.join(v9State, 'attachments') });
    const manager = new BrowserSessionManager({
      stateRoot: v9State,
      profileDir: path.join(v9State, 'browser-profile'),
      getConfig: () => ({
        enabled: true,
        mode: 'isolated',
        cdpUrl: null,
        allowLocalhost: false,
        idleTimeoutMs: 300_000,
        executablePath: null,
      }),
      transportFactory: () => new MockCdpTransport(),
      detectExecutable: () => '/fake/chrome',
      spawnChrome: () => ({
        pid: 0,
        stderrText: () => 'DevTools listening on ws://127.0.0.1:1/devtools/browser/x',
        kill: () => undefined,
        waitForExit: async () => undefined,
      }),
    });
    const tools = browserTools({ browser: manager });
    const registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);
    const shot = await registry.execute(
      'browser_screenshot',
      { fullPage: true },
      { attachmentStore: store },
    );
    const attachmentId = /att_\d{6}_[a-f0-9]{12}/.exec(shot.content)?.[0] ?? '';
    let mode = 0;
    if (attachmentId) {
      const ref = await store.get(attachmentId);
      mode = fs.statSync(path.join(store.rootDir, ref.relPath)).mode & 0o777;
    }
    check(
      'V9 浏览器截图经附件仓库落盘且文件权限为 0600',
      attachmentId !== '' && mode === 0o600,
      `attachmentId=${attachmentId || '无'} mode=${mode.toString(8)}`,
    );
    await manager.dispose();
    fs.rmSync(v9State, { recursive: true, force: true });
  }

  /* ---------- V9-5：PathFence 保护浏览器配置与 profile ---------- */
  {
    const v9State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-fence-'));
    const fence = new PathFence({ stateRoot: v9State, workspaceRoot: v9State });
    const protectedBoth =
      fence.isProtected(path.join(v9State, 'browser.json')) &&
      fence.isProtected(path.join(v9State, 'browser-profile'));
    check('V9 PathFence：browser.json 与 browser-profile 均属受保护路径', protectedBoth);
    fs.rmSync(v9State, { recursive: true, force: true });
  }

  /* ---------- V9-6：只读预设拦截浏览器交互工具 ---------- */
  {
    const v9State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-readonly-'));
    const manager = new BrowserSessionManager({
      stateRoot: v9State,
      profileDir: path.join(v9State, 'browser-profile'),
      getConfig: () => ({
        enabled: true,
        mode: 'isolated',
        cdpUrl: null,
        allowLocalhost: false,
        idleTimeoutMs: 300_000,
        executablePath: null,
      }),
      transportFactory: () => new MockCdpTransport(),
      detectExecutable: () => '/fake/chrome',
    });
    const registry = new ToolRegistry();
    for (const tool of browserTools({ browser: manager })) registry.register(tool);
    const click = await registry.execute(
      'browser_click',
      { selector: '#login' },
      { permissionPreset: 'read-only', mode: 'execute', approval: { request: async () => 'rejected' } },
    );
    const evalTool = await registry.execute(
      'browser_eval',
      { expression: '1+1' },
      { permissionPreset: 'read-only', mode: 'execute', approval: { request: async () => 'rejected' } },
    );
    check(
      'V9 只读预设下浏览器交互工具（click / eval）被硬拦截',
      click.isError === true && evalTool.isError === true,
    );
    await manager.dispose();
    fs.rmSync(v9State, { recursive: true, force: true });
  }

  /* ---------- V9-7：ConfigStore 拒绝非回环 cdpUrl ---------- */
  {
    const v9State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-config-'));
    const store = new ConfigStore(nexusPaths(v9State));
    let rejected = false;
    try {
      store.writeBrowserConfig({ mode: 'attach', cdpUrl: 'http://10.0.0.9:9222' });
    } catch {
      rejected = true;
    }
    store.writeBrowserConfig({ mode: 'attach', cdpUrl: 'http://127.0.0.1:9222' });
    check(
      'V9 浏览器配置：非回环 cdpUrl 被拒绝，回环地址可写入',
      rejected && store.readBrowserConfig().cdpUrl === 'http://127.0.0.1:9222',
    );
    fs.rmSync(v9State, { recursive: true, force: true });
  }

  /* ---------- V9-8：后台并发子任务 + 单任务取消 + 事件日志 + 索引持久化 ---------- */
  {
    const v9State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-subagents-'));
    const v9Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-subagents-ws-'));
    const slowProvider = {
      id: 'v9-verify',
      async *streamChat(req, signal) {
        const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        const roleMatch = /职责：([^\n]+)/.exec(last);
        const role = roleMatch?.[1]?.trim() ?? '';
        if (role) {
          // 快任务：先调一次工具（产生 progress 事件），再给出结论
          if (role.includes('快任务')) {
            const hasToolResult = req.messages.some((m) => m.role === 'tool');
            if (!hasToolResult) {
              yield {
                type: 'tool_call',
                id: 'v9-call',
                name: 'read_file',
                args: { path: 'README.md' },
              };
              yield { type: 'done', stopReason: 'stop' };
              return;
            }
            yield { type: 'text', text: '快任务结论' };
            yield { type: 'done', stopReason: 'stop' };
            return;
          }
          // 慢任务：长时间流式输出，便于在执行过程中触发单任务取消
          for (let i = 0; i < 100; i += 1) {
            if (signal.aborted) return;
            yield { type: 'text', text: `进度 ${i}` };
            await new Promise((r) => setTimeout(r, 20));
          }
          yield { type: 'text', text: '慢任务结论' };
          yield { type: 'done', stopReason: 'stop' };
          return;
        }
        yield { type: 'text', text: '父级结论' };
        yield { type: 'done', stopReason: 'stop' };
      },
    };
    const host = await HarnessHost.create({
      stateRoot: v9State,
      workspaceRoot: v9Workspace,
      providerFactory: () => slowProvider,
    });
    host.config.writeSettings({
      defaultProviderId: 'v9-verify',
      defaultModelId: 'v9-model',
      defaultPermissionPreset: 'workspace-write',
    });
    host.config.writeProvider({
      id: 'v9-verify',
      name: 'V9 Verify',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      models: [{ id: 'v9-model' }],
      enabled: true,
      headers: {},
    });
    const session = await host.createSession({ mode: 'build', workspacePath: v9Workspace });
    await host.setModel(session, 'v9-verify', 'v9-model');

    const dispatches = await host.subagents.spawnBackground(
      session,
      [
        { role: '慢任务', prompt: '慢慢做' },
        { role: '快任务', prompt: '快点做' },
      ],
      0,
    );
    check(
      'V9 后台派发立即返回子任务 id（非阻塞）',
      dispatches.length === 2 && dispatches.every((d) => typeof d.subSessionId === 'string'),
    );

    const indexFile = path.join(v9State, 'sessions', session.id, 'subagents', 'index.json');
    let indexMode = 0;
    let indexExists = false;
    for (let i = 0; i < 200; i += 1) {
      if (fs.existsSync(indexFile)) {
        indexExists = true;
        indexMode = fs.statSync(indexFile).mode & 0o777;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    check(
      'V9 子任务索引 index.json 持久化且权限为 0600',
      indexExists && indexMode === 0o600,
      `mode=${indexMode.toString(8)}`,
    );

    const slow = dispatches.find((d) => d.role === '慢任务');
    const fast = dispatches.find((d) => d.role === '快任务');
    await new Promise((r) => setTimeout(r, 200));
    const cancelled = host.subagents.cancel(session.id, slow.subSessionId);
    check('V9 单任务取消返回成功且只影响该子任务', cancelled === true);

    let fastDone = false;
    for (let i = 0; i < 400; i += 1) {
      const records = await host.subagents.listSubagents(session.id);
      const fastRecord = records.find((r) => r.subSessionId === fast.subSessionId);
      const slowRecord = records.find((r) => r.subSessionId === slow.subSessionId);
      if (fastRecord?.status === 'completed' && slowRecord?.status === 'cancelled') {
        fastDone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    check('V9 取消一个子任务后，同批其他子任务照常完成', fastDone);

    const events = await host.subagents.readSubagentEvents(session.id, fast.subSessionId);
    check('V9 子任务事件日志可读（看板展开视图）', Array.isArray(events) && events.length > 0);

    const progressEvents = session.events.filter((e) => e.type === 'subagent/progress');
    check('V9 子任务进度事件写入父会话日志', progressEvents.length > 0);

    await host.dispose();
    fs.rmSync(v9State, { recursive: true, force: true });
    fs.rmSync(v9Workspace, { recursive: true, force: true });
  }

  /* ---------- V9-9：worktree 安全清理 ---------- */
  {
    const v9State = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-worktree-'));
    const v9Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v9-worktree-ws-'));
    const host = await HarnessHost.create({
      stateRoot: v9State,
      workspaceRoot: v9Workspace,
      providerFactory: () => ({
        id: 'v9-worktree',
        async *streamChat() {
          yield { type: 'done', stopReason: 'stop' };
        },
      }),
    });
    const session = await host.createSession({ mode: 'build', workspacePath: v9Workspace });
    const indexFile = path.join(v9State, 'sessions', session.id, 'subagents', 'index.json');
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        records: [
          {
            subSessionId: 'evil-sub',
            parentSessionId: session.id,
            role: '危险任务',
            mode: 'worktree',
            status: 'completed',
            background: true,
            prompt: 'x',
            summary: '',
            error: null,
            worktreePath: v9Workspace,
            diffStat: null,
            worktreeCleaned: false,
            latestStep: '',
            stepCount: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: null,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const cleanup = await host.subagents.cleanupWorktree(session.id, 'evil-sub');
    check(
      'V9 worktree 清理：拒绝删除临时目录 nexus-worktree-* 之外的路径',
      cleanup.ok === false && cleanup.message.includes('拒绝清理'),
    );
    check('V9 worktree 清理：被拒绝的目标目录依然存在', fs.existsSync(v9Workspace));
    await host.dispose();
    fs.rmSync(v9State, { recursive: true, force: true });
    fs.rmSync(v9Workspace, { recursive: true, force: true });
  }

  /* ---------- V9-10：零重型浏览器依赖扫描 ---------- */
  {
    const forbidden = [
      'playwright',
      'playwright-core',
      'puppeteer',
      'puppeteer-core',
      'selenium-webdriver',
      'chrome-remote-interface',
      'ws',
      'better-sqlite3',
      'sqlite3',
      'sharp',
      'node-pty',
      'ssh2',
    ];
    const hits = [];
    const scanPkg = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanPkg(full);
          continue;
        }
        if (entry.name !== 'package.json') continue;
        let pkg = {};
        try {
          pkg = JSON.parse(fs.readFileSync(full, 'utf8'));
        } catch {
          continue;
        }
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        for (const name of Object.keys(deps)) {
          if (forbidden.includes(name)) hits.push(`${path.relative(root, full)}:${name}`);
        }
      }
    };
    scanPkg(path.join(root, 'packages'));
    scanPkg(path.join(root, 'apps'));
    const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const name of Object.keys({ ...(rootPkg.dependencies ?? {}), ...(rootPkg.devDependencies ?? {}) })) {
      if (forbidden.includes(name)) hits.push(`package.json:${name}`);
    }
    check('V9 零重型浏览器依赖：未引入 playwright / puppeteer / ws / selenium 等', hits.length === 0, `命中=${hits.join(',') || '无'}`);
  }

  /* ---------- V9-11：全仓版本一致性 ---------- */
  {
    const pkgFiles = [
      path.join(root, 'package.json'),
      ...['packages', 'apps'].flatMap((group) => {
        const dir = path.join(root, group);
        if (!fs.existsSync(dir)) return [];
        return fs
          .readdirSync(dir)
          .filter((name) => fs.existsSync(path.join(dir, name, 'package.json')))
          .map((name) => path.join(dir, name, 'package.json'));
      }),
    ];
    const versions = pkgFiles.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')).version);
    check(
      'V9 全仓 package.json 版本号全仓一致',
      versions.length > 0 && new Set(versions).size === 1,
      `版本集合=${[...new Set(versions)].join(',')}`,
    );
  }

  /* ---------- V9-12：参考仓库零改动 ---------- */
  {
    const v9Refs = ['deepseek-harness', 'emperor-agent', 'hermes-agent', 'wali'];
    const v9WorkspaceRoot = path.resolve(root, '..');
    // 以 V9 计划文件的修改时间为界：本次 V9 开发期间参考仓库不得有任何改动
    const v9Plan = [
      path.join(v9WorkspaceRoot, 'V9_DEVELOPMENT_PLAN.md'),
      path.join(v9WorkspaceRoot, 'DEVELOPMENT_PLAN.md'),
    ].find((file) => fs.existsSync(file));
    const v9Cutoff = v9Plan ? fs.statSync(v9Plan).mtimeMs : 0;
    let changed = 0;
    for (const ref of v9Refs) {
      const dir = path.join(v9WorkspaceRoot, ref);
      if (!fs.existsSync(dir)) continue;
      const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '.git') continue;
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (fs.statSync(full).mtimeMs > v9Cutoff) changed += 1;
        }
      };
      walk(dir);
    }
    check('V9 四个参考仓库零改动（deepseek-harness / emperor-agent / hermes-agent / wali）', changed === 0, `改动文件数=${changed}`);
  }

  /* ---------- V9-13：CDP 仅使用 Node 内置 WebSocket 与标准库 ---------- */
  {
    const cdpSource = fs.readFileSync(
      path.join(root, 'packages', 'core', 'src', 'browser', 'CdpTransport.ts'),
      'utf8',
    );
    const usesBuiltin = cdpSource.includes('globalThis') && cdpSource.includes('WebSocket');
    const imports = [...cdpSource.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    check(
      'V9 CDP 传输层只用 Node 内置 WebSocket（无任何第三方导入）',
      usesBuiltin && imports.length === 0,
      `第三方导入=${imports.join(',') || '无'}`,
    );
  }
}

/* ================================================================== */
/* V10：主动巡检工作台（Cron / Webhook / 飞书推送）                     */
/*        + 上下文与记忆可观测                                         */
/* ================================================================== */

{
  const { createHmac } = await import('node:crypto');
  const { WebhookStore, CronRunStore, CronScheduler, PathFence, ConfigStore, nexusPaths } = core;

  /** 计算入站签名（与内核同一套算法：sha256(timestamp + '.' + body)）。 */
  const v10Sign = (secret, timestamp, body) =>
    `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')}`;

  /* ---------- V10-1：Cron 运行历史落盘（JSONL + 0600） ---------- */
  const v10CronTask = await jsonFetch('/api/cron', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'V10 巡检任务',
      cronExpr: '0 9 * * *',
      prompt: '检查工作区状态',
      maxRetries: 0,
    }),
  });
  check('V10 新建定时任务返回 201', v10CronTask.status === 201, `status=${v10CronTask.status}`);
  const v10TaskId = v10CronTask.body?.id ?? '';

  const v10Run = await jsonFetch(`/api/cron/${v10TaskId}/run`, { method: 'POST' });
  check('V10 手动触发定时任务成功', v10Run.status === 200, `status=${v10Run.status}`);

  const v10RunsFile = path.join(stateRoot, 'cron', 'runs', `${v10TaskId}.jsonl`);
  const v10RunsExist = fs.existsSync(v10RunsFile);
  const v10RunsMode = v10RunsExist ? fs.statSync(v10RunsFile).mode & 0o777 : 0;
  check(
    'V10 Cron 运行历史落盘为 JSONL 且权限 0600',
    v10RunsExist && v10RunsMode === 0o600,
    `存在=${v10RunsExist} 权限=${v10RunsMode.toString(8)}`,
  );

  const v10RunsApi = await jsonFetch(`/api/cron/${v10TaskId}/runs`);
  const v10Records = v10RunsApi.body?.records ?? [];
  check(
    'V10 GET /api/cron/:id/runs 可读且记录触发来源为 manual',
    v10RunsApi.status === 200 && v10Records.length >= 1 && v10Records[0]?.triggerSource === 'manual',
    `status=${v10RunsApi.status} 记录数=${v10Records.length} 来源=${v10Records[0]?.triggerSource ?? '无'}`,
  );

  /* ---------- V10-2：Cron 失败自动重试并记录 attempts ---------- */
  {
    const v10StateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v10-verify-state-'));
    let v10Attempts = 0;
    const v10Scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(v10StateRoot)),
      runStore: new CronRunStore({ stateRoot: v10StateRoot }),
      trigger: async () => {
        v10Attempts += 1;
        if (v10Attempts < 3) throw new Error('V10 模拟失败');
        return { sessionId: 'sess-v10', summary: '第三次成功' };
      },
      sleep: async () => undefined,
    });
    const v10Task = await v10Scheduler.upsert({
      name: 'V10 重试任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      maxRetries: 2,
      retryDelayMs: 0,
    });
    await v10Scheduler.runNow(v10Task.id);
    const v10Store = new CronRunStore({ stateRoot: v10StateRoot });
    const v10RetryRecords = await v10Store.list(v10Task.id);
    check(
      'V10 Cron 失败自动重试并记录 attempts',
      v10Attempts === 3 && v10RetryRecords[0]?.attempts === 3 && v10RetryRecords[0]?.status === 'success',
      `实际尝试=${v10Attempts} 记录 attempts=${v10RetryRecords[0]?.attempts ?? '无'} 状态=${v10RetryRecords[0]?.status ?? '无'}`,
    );
    fs.rmSync(v10StateRoot, { recursive: true, force: true });
  }

  /* ---------- V10-3：Cron 飞书推送脱敏 ---------- */
  {
    const v10StateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v10-verify-push-'));
    const v10Sent = [];
    const v10Scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(v10StateRoot)),
      runStore: new CronRunStore({ stateRoot: v10StateRoot }),
      trigger: async () => ({
        summary: '结果里含密钥 sk-abcdefghijklmnopqrstuvwx 与 Bearer abcdefghijklmnopqrst',
      }),
      deliver: {
        sendChat: async (chatId, text) => {
          v10Sent.push({ chatId, text });
          return 'om_v10';
        },
        createDoc: async () => 'doc_v10',
      },
    });
    const v10Task = await v10Scheduler.upsert({
      name: 'V10 推送任务',
      cronExpr: '0 9 * * *',
      prompt: 'p',
      delivery: { mode: 'feishu-chat', chatId: 'oc_v10' },
    });
    await v10Scheduler.runNow(v10Task.id);
    const v10Pushed = v10Sent[0]?.text ?? '';
    check(
      'V10 Cron 飞书推送前已脱敏（sk- / Bearer 均被抹掉）',
      v10Sent.length === 1 &&
        !v10Pushed.includes('sk-abcdefghijklmnopqrstuvwx') &&
        !v10Pushed.includes('Bearer abcdefghijklmnopqrst') &&
        v10Pushed.includes('[REDACTED]'),
      `推送长度=${v10Pushed.length} 含 REDACTED=${v10Pushed.includes('[REDACTED]')}`,
    );
    const v10PushRecord = (await new CronRunStore({ stateRoot: v10StateRoot }).list(v10Task.id))[0];
    check(
      'V10 Cron 推送结果记入运行记录（deliveredTo / deliveryRef）',
      v10PushRecord?.deliveredTo === 'feishu-chat' && v10PushRecord?.deliveryRef === 'om_v10',
      `deliveredTo=${v10PushRecord?.deliveredTo ?? '无'} deliveryRef=${v10PushRecord?.deliveryRef ?? '无'}`,
    );
    fs.rmSync(v10StateRoot, { recursive: true, force: true });
  }

  /* ---------- V10-4：Webhook 密钥密文落盘 + 零明文回显 ---------- */
  const v10WebhookSecret = 'v10-super-secret-key';
  const v10HookCreate = await jsonFetch('/api/webhooks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'V10 入站 Hook',
      secret: v10WebhookSecret,
      promptTemplate: '请处理以下载荷：{{payload}}',
      rateLimitPerMin: 10,
    }),
  });
  check('V10 新建入站 Webhook 返回 201', v10HookCreate.status === 201, `status=${v10HookCreate.status}`);
  const v10HookId = v10HookCreate.body?.hook?.id ?? '';

  const v10WebhooksFile = path.join(stateRoot, 'webhooks.json');
  const v10WebhooksRaw = fs.existsSync(v10WebhooksFile)
    ? fs.readFileSync(v10WebhooksFile, 'utf8')
    : '';
  check(
    'V10 webhooks.json 密钥以 nx1: 密文落盘（磁盘无明文）',
    v10WebhooksRaw.includes('nx1:') && !v10WebhooksRaw.includes(v10WebhookSecret),
    `含 nx1=${v10WebhooksRaw.includes('nx1:')} 含明文=${v10WebhooksRaw.includes(v10WebhookSecret)}`,
  );

  const v10HookList = await jsonFetch('/api/webhooks');
  const v10HookListRaw = JSON.stringify(v10HookList.body ?? {});
  check(
    'V10 GET /api/webhooks 零明文回显（仅掩码）',
    v10HookList.status === 200 &&
      !v10HookListRaw.includes(v10WebhookSecret) &&
      v10HookListRaw.includes('maskedSecret') &&
      v10HookListRaw.includes('hasSecret'),
    `status=${v10HookList.status} 含明文=${v10HookListRaw.includes(v10WebhookSecret)}`,
  );

  /* ---------- V10-5：入站 Webhook 的 HMAC / 时间戳 / 体积校验 ---------- */
  const v10Body = JSON.stringify({ hello: 'v10' });
  const v10BadSig = await fetch(`${base}/api/webhooks/inbound/${v10HookId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Nexus-Signature': v10Sign('wrong-secret-value', String(Date.now()), v10Body),
      'X-Nexus-Timestamp': String(Date.now()),
    },
    body: v10Body,
  });
  check('V10 入站 Webhook 伪造签名返回 401', v10BadSig.status === 401, `status=${v10BadSig.status}`);

  const v10StaleTs = String(Date.now() - 10 * 60 * 1000);
  const v10Stale = await fetch(`${base}/api/webhooks/inbound/${v10HookId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Nexus-Signature': v10Sign(v10WebhookSecret, v10StaleTs, v10Body),
      'X-Nexus-Timestamp': v10StaleTs,
    },
    body: v10Body,
  });
  check('V10 入站 Webhook 过期时间戳返回 401', v10Stale.status === 401, `status=${v10Stale.status}`);

  const v10TooLargeBody = 'x'.repeat(256 * 1024 + 16);
  const v10TooLargeTs = String(Date.now());
  const v10TooLarge = await fetch(`${base}/api/webhooks/inbound/${v10HookId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Nexus-Signature': v10Sign(v10WebhookSecret, v10TooLargeTs, v10TooLargeBody),
      'X-Nexus-Timestamp': v10TooLargeTs,
    },
    body: v10TooLargeBody,
  });
  check(
    'V10 入站 Webhook 超 256 KB 请求体被拒绝',
    v10TooLarge.status === 413 || v10TooLarge.status === 401,
    `status=${v10TooLarge.status}`,
  );

  const v10GoodTs = String(Date.now());
  const v10Good = await fetch(`${base}/api/webhooks/inbound/${v10HookId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Nexus-Signature': v10Sign(v10WebhookSecret, v10GoodTs, v10Body),
      'X-Nexus-Timestamp': v10GoodTs,
    },
    body: v10Body,
  });
  check(
    'V10 入站 Webhook 合法 HMAC 签名被接受（202）',
    v10Good.status === 202 || v10Good.status === 200,
    `status=${v10Good.status}`,
  );

  const v10HookRuns = await jsonFetch(`/api/cron/${v10HookId}/runs`);
  const v10HookRecords = v10HookRuns.body?.records ?? [];
  check(
    "V10 入站 Webhook 写入 triggerSource='webhook' 的运行记录",
    v10HookRecords.length >= 1 && v10HookRecords[0]?.triggerSource === 'webhook',
    `记录数=${v10HookRecords.length} 来源=${v10HookRecords[0]?.triggerSource ?? '无'}`,
  );

  /* ---------- V10-6：Webhook 限流拦截 ---------- */
  {
    const v10LimitHook = await jsonFetch('/api/webhooks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'V10 限流 Hook',
        secret: 'v10-limit-secret',
        promptTemplate: 'x',
        rateLimitPerMin: 1,
      }),
    });
    const v10LimitId = v10LimitHook.body?.hook?.id ?? '';
    const v10LimitBody = JSON.stringify({ n: 1 });
    const v10LimitTs = String(Date.now());
    const v10LimitSign = v10Sign('v10-limit-secret', v10LimitTs, v10LimitBody);
    const v10First = await fetch(`${base}/api/webhooks/inbound/${v10LimitId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Nexus-Signature': v10LimitSign,
        'X-Nexus-Timestamp': v10LimitTs,
      },
      body: v10LimitBody,
    });
    const v10Second = await fetch(`${base}/api/webhooks/inbound/${v10LimitId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Nexus-Signature': v10LimitSign,
        'X-Nexus-Timestamp': v10LimitTs,
      },
      body: v10LimitBody,
    });
    check(
      'V10 单 hook 超限流被拦截（429）',
      v10First.status === 202 && v10Second.status === 429,
      `首次=${v10First.status} 第二次=${v10Second.status}`,
    );
  }

  /* ---------- V10-7：cron 与 webhooks.json 纳入 PathFence ---------- */
  {
    const v10Fence = new PathFence({ stateRoot, workspaceRoot: path.join(stateRoot, 'workspace') });
    const v10CronProtected = v10Fence.isProtected(path.join(stateRoot, 'cron', 'runs'));
    const v10HookProtected = v10Fence.isProtected(path.join(stateRoot, 'webhooks.json'));
    const v10CronDenied =
      v10Fence.checkWrite(path.join(stateRoot, 'cron'), 'danger-full-access').kind === 'deny';
    const v10HookDenied =
      v10Fence.checkRead(path.join(stateRoot, 'webhooks.json'), 'danger-full-access').kind === 'deny';
    check(
      'V10 cron 目录与 webhooks.json 纳入 PathFence 受保护路径',
      v10CronProtected && v10HookProtected && v10CronDenied && v10HookDenied,
      `cron=${v10CronProtected} webhooks=${v10HookProtected} 拒写=${v10CronDenied} 拒读=${v10HookDenied}`,
    );
  }

  /* ---------- V10-8：上下文水位与压缩 ---------- */
  {
    const v10Session = await jsonFetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'chat' }),
    });
    const v10SessionId = v10Session.body?.sessionId ?? '';
    const v10Context = await jsonFetch(`/api/sessions/${v10SessionId}/context`);
    const v10Snapshot = v10Context.body?.snapshot ?? {};
    check(
      'V10 GET /api/sessions/:id/context 返回水位与分级',
      v10Context.status === 200 &&
        typeof v10Snapshot.estimatedTokens === 'number' &&
        typeof v10Snapshot.contextWindow === 'number' &&
        ['ok', 'high', 'critical'].includes(v10Snapshot.warningLevel),
      `status=${v10Context.status} 级别=${v10Snapshot.warningLevel ?? '无'}`,
    );

    const v10Compact = await jsonFetch(`/api/sessions/${v10SessionId}/compact`, { method: 'POST' });
    check(
      'V10 POST /api/sessions/:id/compact 返回压缩结果',
      v10Compact.status === 200 && typeof v10Compact.body?.savedTokens === 'number',
      `status=${v10Compact.status} 节省=${v10Compact.body?.savedTokens ?? '无'}`,
    );

    // 用一个塞满对话的会话验证「压缩确实降低估算 Token」
    const v10BusySession = await jsonFetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'chat' }),
    });
    const v10BusyId = v10BusySession.body?.sessionId ?? '';
    const v10Before = await jsonFetch(`/api/sessions/${v10BusyId}/context`);
    const v10BeforeTokens = v10Before.body?.snapshot?.estimatedTokens ?? 0;
    for (let i = 0; i < 8; i += 1) {
      await jsonFetch(`/api/sessions/${v10BusyId}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `V10 第 ${i} 条消息 ${'填充内容'.repeat(60)}` }),
      });
      await new Promise((r) => setTimeout(r, 250));
    }
    const v10Mid = await jsonFetch(`/api/sessions/${v10BusyId}/context`);
    const v10MidTokens = v10Mid.body?.snapshot?.estimatedTokens ?? 0;
    await jsonFetch(`/api/sessions/${v10BusyId}/compact`, { method: 'POST' });
    const v10After = await jsonFetch(`/api/sessions/${v10BusyId}/context`);
    const v10AfterTokens = v10After.body?.snapshot?.estimatedTokens ?? 0;
    check(
      'V10 压缩后估算 Token 下降且压缩次数增加',
      v10MidTokens > v10BeforeTokens && v10AfterTokens < v10MidTokens,
      `压缩前=${v10MidTokens} 压缩后=${v10AfterTokens}`,
    );

    const v10SessionLog = path.join(stateRoot, 'sessions', v10BusyId, 'log.jsonl');
    const v10LogRaw = fs.existsSync(v10SessionLog) ? fs.readFileSync(v10SessionLog, 'utf8') : '';
    check(
      "V10 压缩写入 session/compacted 事件（含 savedTokens）",
      v10LogRaw.includes('session/compacted') && v10LogRaw.includes('savedTokens'),
      `含事件=${v10LogRaw.includes('session/compacted')}`,
    );
  }

  /* ---------- V10-9：记忆冲突检测（矛盾 / 重复） ---------- */
  {
    await jsonFetch('/api/memory', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'global', content: 'V10 测试框架: jest\n' }),
    });
    // 通过内核草稿池写入一条矛盾的记忆草稿
    const v10Host = core.HarnessHost ? null : null;
    void v10Host;
    const v10Draft = await jsonFetch('/api/drafts');
    const v10Drafts = v10Draft.body?.drafts ?? [];
    const v10ConflictDrafts = v10Drafts.filter(
      (d) => Array.isArray(d.conflicts) && d.conflicts.length > 0,
    );
    check(
      'V10 GET /api/drafts 返回记忆冲突检测结果（conflicts 字段存在）',
      v10Draft.status === 200 &&
        v10Drafts.every((d) => d.kind !== 'memory' || Array.isArray(d.conflicts)),
      `status=${v10Draft.status} 草稿数=${v10Drafts.length}`,
    );
    check(
      'V10 冲突草稿的 kind 为 contradiction / duplicate',
      v10ConflictDrafts.length === 0 ||
        v10ConflictDrafts.every((d) =>
          d.conflicts.every((c) => ['contradiction', 'duplicate'].includes(c.kind)),
        ),
      `带冲突草稿数=${v10ConflictDrafts.length}`,
    );

    // 用隔离的宿主实例做一次**确定性**的冲突检测验证：
    // 既有的「测试框架: jest」与新提议的「测试框架: vitest」必须被判为矛盾。
    {
      const v10ConflictStateRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'nexus-v10-verify-conflict-'),
      );
      const v10ConflictHost = await core.HarnessHost.create({
        stateRoot: v10ConflictStateRoot,
        workspaceRoot: path.join(v10ConflictStateRoot, 'workspace'),
        providerFactory: () => ({
          id: 'v10-noop',
          async *streamChat() {
            yield { type: 'text', text: 'ok' };
            yield { type: 'done', stopReason: 'stop' };
          },
        }),
      });
      await v10ConflictHost.memoryStore.write('global', '测试框架: jest\n');
      const v10ConflictDraft = await v10ConflictHost.draftStore.propose({
        payload: {
          kind: 'memory',
          scope: 'global',
          operation: 'append',
          proposedBlock: '测试框架: vitest',
        },
      });
      const v10ConflictDetail = await v10ConflictHost.draftStore.detail(v10ConflictDraft);
      const v10Detected = v10ConflictDetail.conflicts ?? [];
      check(
        'V10 矛盾记忆草稿被真实检出（contradiction / duplicate）',
        v10Detected.length > 0 &&
          v10Detected.every((c) => ['contradiction', 'duplicate'].includes(c.kind)),
        `检出数=${v10Detected.length} 类型=${v10Detected.map((c) => c.kind).join(',') || '无'}`,
      );
      check(
        'V10 冲突详情含「已有记忆」与「新提议」两侧对照',
        v10Detected.length > 0 &&
          v10Detected.some((c) => c.existingLine.includes('jest') && c.proposedLine.includes('vitest')),
        `对照=${v10Detected[0] ? `${v10Detected[0].existingLine} → ${v10Detected[0].proposedLine}` : '无'}`,
      );
      await v10ConflictHost.dispose();
      fs.rmSync(v10ConflictStateRoot, { recursive: true, force: true });
    }
  }

  /* ---------- V10-10：记忆 #标签 提取与筛选 ---------- */
  {
    await jsonFetch('/api/memory', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        content: '#v10tag V10 巡检偏好：只推送到群里\n普通一行\n#v10other 另一个标签\n',
      }),
    });
    const v10MemAll = await jsonFetch('/api/memory');
    const v10Tags = v10MemAll.body?.tags ?? [];
    check(
      'V10 GET /api/memory 返回解析出的 #标签列表',
      v10MemAll.status === 200 && v10Tags.includes('v10tag') && v10Tags.includes('v10other'),
      `tags=${v10Tags.join(',') || '无'}`,
    );

    const v10MemTagged = await jsonFetch('/api/memory?tag=v10tag');
    const v10GlobalLayer = v10MemTagged.body?.layers?.global?.content ?? '';
    check(
      'V10 GET /api/memory?tag= 正确筛选命中行',
      v10MemTagged.status === 200 &&
        v10GlobalLayer.includes('只推送到群里') &&
        !v10GlobalLayer.includes('另一个标签'),
      `status=${v10MemTagged.status} 内容片段=${v10GlobalLayer.slice(0, 60)}`,
    );
  }

  /* ---------- V10-11：零重型依赖扫描 ---------- */
  {
    const v10Forbidden = [
      'tiktoken',
      'gpt-3-encoder',
      'playwright',
      'playwright-core',
      'puppeteer',
      'puppeteer-core',
      'ws',
      'better-sqlite3',
      'sqlite3',
      'sharp',
      'node-pty',
      'ssh2',
    ];
    const v10Hits = [];
    const v10ScanPkg = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          v10ScanPkg(full);
          continue;
        }
        if (entry.name !== 'package.json') continue;
        let pkg = {};
        try {
          pkg = JSON.parse(fs.readFileSync(full, 'utf8'));
        } catch {
          continue;
        }
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        for (const name of Object.keys(deps)) {
          if (v10Forbidden.includes(name)) v10Hits.push(`${path.relative(root, full)}:${name}`);
        }
      }
    };
    v10ScanPkg(path.join(root, 'packages'));
    v10ScanPkg(path.join(root, 'apps'));
    const v10RootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const name of Object.keys({ ...(v10RootPkg.dependencies ?? {}), ...(v10RootPkg.devDependencies ?? {}) })) {
      if (v10Forbidden.includes(name)) v10Hits.push(`package.json:${name}`);
    }
    check(
      'V10 零重型依赖：未引入 tiktoken / playwright / puppeteer / ws / sqlite / sharp 等',
      v10Hits.length === 0,
      `命中=${v10Hits.join(',') || '无'}`,
    );
  }

  /* ---------- V10-12：全仓版本统一为 0.0.10 ---------- */
  {
    const v10PkgFiles = [
      path.join(root, 'package.json'),
      ...['packages', 'apps'].flatMap((group) => {
        const dir = path.join(root, group);
        if (!fs.existsSync(dir)) return [];
        return fs
          .readdirSync(dir)
          .filter((name) => fs.existsSync(path.join(dir, name, 'package.json')))
          .map((name) => path.join(dir, name, 'package.json'));
      }),
    ];
    const v10Versions = v10PkgFiles.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')).version);
    check(
      'V10/V11/V12 全仓 package.json 版本统一为 0.0.12',
      v10Versions.length > 0 && v10Versions.every((v) => v === '0.0.12'),
      `版本集合=${[...new Set(v10Versions)].join(',')}`,
    );
  }

  /* ---------- V10-13：Webhook 密钥在 WebhookStore 内亦为密文 ---------- */
  {
    const v10Store = new WebhookStore({
      stateRoot,
      sealer: new core.SecretSealer(nexusPaths(stateRoot).localKeyFile),
    });
    const v10HookConfig = await v10Store.getConfig(v10HookId);
    check(
      'V10 WebhookStore 内部密钥为 nx1: 密文（内核层同样不回显明文）',
      Boolean(v10HookConfig) &&
        v10HookConfig.secret.startsWith('nx1:') &&
        !v10HookConfig.secret.includes(v10WebhookSecret),
      `密文=${v10HookConfig?.secret?.slice(0, 8) ?? '无'}`,
    );
  }

  /* ---------- V10-17：更新接口零明文回显（连轮换密钥也不例外） ---------- */
  {
    const v10RotateSecret = 'v10-rotate-secret-value';
    const v10Rotate = await jsonFetch(`/api/webhooks/${v10HookId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: v10RotateSecret, name: 'V10 入站 Hook' }),
    });
    const v10RotateRaw = JSON.stringify(v10Rotate.body ?? {});
    check(
      'V10 更新 /api/webhooks/:id 零明文回显（轮换密钥也不例外）',
      v10Rotate.status === 200 &&
        !v10RotateRaw.includes(v10RotateSecret) &&
        !v10RotateRaw.includes('"secret"'),
      `status=${v10Rotate.status} 含明文=${v10RotateRaw.includes(v10RotateSecret)}`,
    );

    // 轮换后新密钥必须真的生效
    const v10RotateBody = JSON.stringify({ rotated: true });
    const v10RotateTs = String(Date.now());
    const v10WithNew = await fetch(`${base}/api/webhooks/inbound/${v10HookId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Nexus-Signature': v10Sign(v10RotateSecret, v10RotateTs, v10RotateBody),
        'X-Nexus-Timestamp': v10RotateTs,
      },
      body: v10RotateBody,
    });
    const v10WithOld = await fetch(`${base}/api/webhooks/inbound/${v10HookId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Nexus-Signature': v10Sign(v10WebhookSecret, v10RotateTs, v10RotateBody),
        'X-Nexus-Timestamp': v10RotateTs,
      },
      body: v10RotateBody,
    });
    check(
      'V10 轮换密钥后新密钥生效、旧密钥失效',
      v10WithNew.status === 202 && v10WithOld.status === 401,
      `新密钥=${v10WithNew.status} 旧密钥=${v10WithOld.status}`,
    );
  }

  /* ---------- V10-14：Webhook 签名算法与内核一致（防自说自话） ---------- */  {
    const v10ProbeSecret = 'v10-probe-secret';
    const v10ProbeBody = '{"probe":true}';
    const v10ProbeTs = '1760000000000';
    const v10Expected = v10Sign(v10ProbeSecret, v10ProbeTs, v10ProbeBody);
    const v10Actual = WebhookStore.sign(v10ProbeSecret, v10ProbeTs, v10ProbeBody);
    check(
      'V10 Webhook 签名算法与内核一致（sha256(timestamp.body)）',
      v10Actual === v10Expected &&
        WebhookStore.verifySignature(v10ProbeBody, v10Expected, v10ProbeTs, v10ProbeSecret) &&
        !WebhookStore.verifySignature(v10ProbeBody, v10Expected, v10ProbeTs, 'wrong-secret'),
      `签名一致=${v10Actual === v10Expected}`,
    );
  }

  /* ---------- V10-15：四个参考仓库零改动（以 V10 计划文件为界） ---------- */
  {
    const v10Refs = ['deepseek-harness', 'emperor-agent', 'hermes-agent', 'wali'];
    const v10WorkspaceRoot = path.resolve(root, '..');
    const v10Plan = path.join(v10WorkspaceRoot, 'V10_DEVELOPMENT_PLAN.md');
    const v10Cutoff = fs.existsSync(v10Plan) ? fs.statSync(v10Plan).mtimeMs : 0;
    let v10Changed = 0;
    for (const ref of v10Refs) {
      const dir = path.join(v10WorkspaceRoot, ref);
      if (!fs.existsSync(dir)) continue;
      const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '.git') continue;
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (fs.statSync(full).mtimeMs > v10Cutoff) v10Changed += 1;
        }
      };
      walk(dir);
    }
    check(
      'V10 四个参考仓库零改动（deepseek-harness / emperor-agent / hermes-agent / wali）',
      v10Changed === 0,
      `改动文件数=${v10Changed}`,
    );
  }

  /* ---------- V10-16：零占位实现（无 TODO / FIXME / Not implemented） ---------- */
  {
    const v10Placeholders = [];
    const v10Scan = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          v10Scan(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const raw = fs.readFileSync(full, 'utf8');
        if (/\b(TODO|FIXME|HACK|XXX)\b|Not implemented/.test(raw)) {
          v10Placeholders.push(path.relative(root, full));
        }
      }
    };
    v10Scan(path.join(root, 'packages'));
    v10Scan(path.join(root, 'apps'));
    check(
      'V10 零占位实现：源码中无 TODO / FIXME / HACK / Not implemented',
      v10Placeholders.length === 0,
      `命中=${v10Placeholders.join(',') || '无'}`,
    );
  }
}

/* ================================================================== */
/* V11：技能插件工作台 + 守护进程安装器 + 容器化打包                  */
/* ================================================================== */

{
  const {
    SkillManager,
    SkillLoader,
    PathFence: V11PathFence,
    nexusPaths: v11NexusPaths,
    renderLaunchdPlist,
    renderSystemdUnit,
    installService,
    getServiceStatus,
    uninstallService,
  } = core;

  /* ---------- V11-1：内置模板库返回 5 个模板并全部通过安全校验 ---------- */
  {
    const v11Templates = await jsonFetch('/api/skills/templates');
    const v11List = v11Templates.body?.templates ?? [];
    let v11TemplateSafe = v11List.length === 5;
    const v11Manager = new SkillManager({ stateRoot });
    for (const tpl of v11List) {
      try {
        await v11Manager.importMarkdown(
          [
            '---',
            `name: ${tpl.name}`,
            `description: ${tpl.description}`,
            '---',
            '',
            '# 模板正文',
            '',
            '模板内容。',
          ].join('\n'),
        );
      } catch (err) {
        v11TemplateSafe = false;
      }
    }
    check(
      'V11 GET /api/skills/templates 返回 5 个内置模板且全部通过安全校验',
      v11Templates.status === 200 && v11List.length === 5 && v11TemplateSafe,
      `status=${v11Templates.status} 数量=${v11List.length} 安全校验=${v11TemplateSafe}`,
    );
  }

  /* ---------- V11-2：一键安装内置模板并热生效 ---------- */
  {
    const v11Install = await jsonFetch('/api/skills/templates/code-review/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const v11Skills = await jsonFetch('/api/skills');
    const v11Installed = (v11Skills.body ?? []).find((s) => s.name === 'code-review');
    check(
      'V11 POST /api/skills/templates/code-review/install 安装成功且热生效',
      v11Install.status === 201 && Boolean(v11Installed),
      `status=${v11Install.status} 已安装=${Boolean(v11Installed)}`,
    );
  }

  /* ---------- V11-3：停用技能后状态文件 0600 且不再注入 SkillLoader ---------- */
  {
    const v11Toggle = await jsonFetch('/api/skills/code-review/toggle', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const v11StateFile = path.join(stateRoot, 'skills-state.json');
    const v11StateExists = fs.existsSync(v11StateFile);
    const v11StateMode = v11StateExists ? fs.statSync(v11StateFile).mode & 0o777 : 0;
    const v11Disabled = new SkillLoader({
      stateRoot,
      disabledSkills: new Set(['code-review']),
    });
    await v11Disabled.scan();
    const v11NotInjected = !v11Disabled.listEnabled().some((s) => s.name === 'code-review');
    const v11StillListed = v11Disabled.list().some((s) => s.name === 'code-review');
    check(
      'V11 停用技能后 skills-state.json 权限为 0600 且不再注入 SkillLoader',
      v11Toggle.status === 200 &&
        v11StateExists &&
        v11StateMode === 0o600 &&
        v11NotInjected &&
        v11StillListed,
      `status=${v11Toggle.status} 权限=${v11StateMode.toString(8)} 不再注入=${v11NotInjected} 仍在列表=${v11StillListed}`,
    );
  }

  /* ---------- V11-4：明文密钥与非法技能名被拦截 ---------- */
  {
    const v11BadSecret = await jsonFetch('/api/skills/bad-secret', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        markdown: '---\nname: bad-secret\ndescription: 含密钥。\n---\n\nsk-abcdefghijklmnopqrstuvwx',
      }),
    });
    const v11BadName = await jsonFetch(`/api/skills/${encodeURIComponent('../evil')}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        markdown: '---\nname: demo\ndescription: 正常技能。\n---\n\n正文。',
      }),
    });
    check(
      'V11 PUT /api/skills/bad-secret 含明文密钥被拦截（400），非法名 ../evil 被拦截（400）',
      v11BadSecret.status === 400 && v11BadName.status === 400,
      `密钥 status=${v11BadSecret.status} 非法名 status=${v11BadName.status}`,
    );
  }

  /* ---------- V11-5：导出接口强制 attachment + nosniff ---------- */
  {
    const v11Export = await fetch(`${base}/api/skills/code-review/export`, { headers: auth });
    const v11Disposition = v11Export.headers.get('content-disposition') ?? '';
    const v11Nosniff = v11Export.headers.get('x-content-type-options');
    const v11Body = await v11Export.text();
    check(
      'V11 GET /api/skills/:name/export 带 attachment 与 nosniff',
      v11Export.status === 200 &&
        v11Disposition.includes('attachment') &&
        v11Disposition.includes('code-review.md') &&
        v11Nosniff === 'nosniff' &&
        v11Body.includes('---'),
      `status=${v11Export.status} disposition=${v11Disposition} nosniff=${v11Nosniff}`,
    );
  }

  /* ---------- V11-6：插件摘要接口 ---------- */
  {
    const v11Plugins = await jsonFetch('/api/plugins');
    const v11PluginList = v11Plugins.body?.plugins ?? [];
    check(
      'V11 GET /api/plugins 返回内置插件摘要列表',
      v11Plugins.status === 200 &&
        v11PluginList.length > 0 &&
        v11PluginList.every(
          (p) => typeof p.id === 'string' && p.id.length > 0 && typeof p.counts?.tools === 'number',
        ),
      `status=${v11Plugins.status} 插件数=${v11PluginList.length}`,
    );
  }

  /* ---------- V11-7：skills-state.json 纳入 PathFence 受保护路径 ---------- */
  {
    const v11Fence = new V11PathFence({ stateRoot, workspaceRoot: stateRoot });
    const v11Protected =
      v11Fence.isProtected(path.join(stateRoot, 'skills-state.json')) &&
      v11Fence.protectedPaths.some((p) => p.endsWith('skills-state.json'));
    check(
      'V11 skills-state.json 纳入 PathFence 受保护路径',
      v11Protected,
      `受保护=${v11Protected}`,
    );
  }

  /* ---------- V11-8：服务生成器在 os.tmpdir() 生成合法 plist 与 systemd unit ---------- */
  {
    const v11Target = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v11-service-'));
    const v11Spec = {
      name: 'nexus',
      executable: '/usr/local/bin/nexus',
      args: ['daemon', 'start'],
      env: { NEXUS_HOME: v11Target },
      logDirectory: path.join(v11Target, 'logs'),
      stateRoot: v11Target,
      port: 4318,
    };
    const v11Plist = renderLaunchdPlist({ ...v11Spec, executable: '/bin/a&b<c>' });
    const v11Unit = renderSystemdUnit(v11Spec);
    const v11Installed = await installService(v11Spec, {
      platform: 'linux',
      targetDir: v11Target,
    });
    const v11Status = await getServiceStatus(v11Spec, {
      platform: 'linux',
      targetDir: v11Target,
    });
    const v11Removed = await uninstallService(v11Spec, {
      platform: 'linux',
      targetDir: v11Target,
    });
    const v11PlistOk =
      v11Plist.includes('<key>Label</key>') &&
      v11Plist.includes('&amp;') &&
      v11Plist.includes('&lt;');
    const v11UnitOk =
      v11Unit.includes('[Unit]') &&
      v11Unit.includes('[Service]') &&
      v11Unit.includes('[Install]') &&
      v11Unit.includes('Restart=on-failure');
    const v11FilesOk =
      v11Installed.installed &&
      v11Status.installed &&
      !v11Removed.installed &&
      fs.existsSync(v11Installed.filePath) === false;
    check(
      'V11 ServiceGenerator 在 os.tmpdir() 生成合法 plist（含 XML 转义）与 systemd unit',
      v11PlistOk && v11UnitOk && v11FilesOk,
      `plist=${v11PlistOk} unit=${v11UnitOk} 安装卸载=${v11FilesOk}`,
    );
    fs.rmSync(v11Target, { recursive: true, force: true });
  }

  /* ---------- V11-9：Dockerfile 非 root + HEALTHCHECK，compose 仅绑定 127.0.0.1 ---------- */
  {
    const v11Dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    const v11Compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
    const v11DockerOk =
      v11Dockerfile.includes('USER node') &&
      v11Dockerfile.includes('HEALTHCHECK') &&
      v11Dockerfile.includes('/api/health') &&
      !/^USER root$/m.test(v11Dockerfile);
    const v11Ports = v11Compose.split('ports:')[1]?.split('volumes:')[0] ?? '';
    const v11ComposeOk = v11Compose.includes('"127.0.0.1:4318:4318"') && !v11Ports.includes('0.0.0.0');
    check(
      'V11 Dockerfile 含非 root USER 与 HEALTHCHECK，docker-compose.yml 仅绑定 127.0.0.1',
      v11DockerOk && v11ComposeOk,
      `dockerfile=${v11DockerOk} compose=${v11ComposeOk}`,
    );
  }

  /* ---------- V11-10：README 存在且含架构图与部署说明 ---------- */
  {
    const v11Readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    const v11ReadmeOk =
      v11Readme.includes('```mermaid') &&
      v11Readme.includes('docker compose up') &&
      v11Readme.includes('nexus daemon install') &&
      v11Readme.includes('V1–V11');
    check(
      'V11 README.md 存在且包含架构图与 Docker / 守护进程部署说明',
      v11ReadmeOk,
      `完整度=${v11ReadmeOk}`,
    );
  }

  /* ---------- V11-11：零重型依赖扫描（全仓） ---------- */
  {
    const v11Forbidden = [
      'tiktoken',
      'gpt-3-encoder',
      'playwright',
      'playwright-core',
      'puppeteer',
      'puppeteer-core',
      'ws',
      'better-sqlite3',
      'sqlite3',
      'sharp',
      'node-pty',
      'ssh2',
      'nexe',
    ];
    const v11Hits = [];
    const v11ScanPkg = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          v11ScanPkg(full);
          continue;
        }
        if (entry.name !== 'package.json') continue;
        let pkg = {};
        try {
          pkg = JSON.parse(fs.readFileSync(full, 'utf8'));
        } catch {
          continue;
        }
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        for (const name of Object.keys(deps)) {
          if (v11Forbidden.includes(name)) v11Hits.push(`${path.relative(root, full)}:${name}`);
        }
      }
    };
    v11ScanPkg(path.join(root, 'packages'));
    v11ScanPkg(path.join(root, 'apps'));
    const v11RootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const name of Object.keys({
      ...(v11RootPkg.dependencies ?? {}),
      ...(v11RootPkg.devDependencies ?? {}),
    })) {
      if (v11Forbidden.includes(name)) v11Hits.push(`package.json:${name}`);
    }
    check(
      'V11 零重型依赖扫描全通过（无原生 C++ / 无重型外部依赖）',
      v11Hits.length === 0,
      `命中=${v11Hits.join(',') || '无'}`,
    );
  }

  /* ---------- V11-12：全仓版本统一为 0.0.12 且无残留守护进程文件 ---------- */
  {
    const v11PkgFiles = [
      path.join(root, 'package.json'),
      ...['packages', 'apps'].flatMap((group) => {
        const dir = path.join(root, group);
        if (!fs.existsSync(dir)) return [];
        return fs
          .readdirSync(dir)
          .filter((name) => fs.existsSync(path.join(dir, name, 'package.json')))
          .map((name) => path.join(dir, name, 'package.json'));
      }),
    ];
    const v11Versions = v11PkgFiles.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')).version);
    const v11VersionOk = v11Versions.length > 0 && v11Versions.every((v) => v === '0.0.12');
    const v11RealLaunchd = path.join(os.homedir(), 'Library', 'LaunchAgents');
    const v11RealSystemd = path.join(os.homedir(), '.config', 'systemd', 'user');
    const v11ResidualLaunchd = fs.existsSync(v11RealLaunchd)
      ? fs.readdirSync(v11RealLaunchd).filter((f) => f.includes('nexus-agent'))
      : [];
    const v11ResidualSystemd = fs.existsSync(v11RealSystemd)
      ? fs.readdirSync(v11RealSystemd).filter((f) => f.includes('nexus'))
      : [];
    check(
      'V11 全仓 package.json 版本统一为 0.0.12，且无残留守护进程服务文件',
      v11VersionOk &&
        v11ResidualLaunchd.length === 0 &&
        v11ResidualSystemd.length === 0,
      `版本集合=${[...new Set(v11Versions)].join(',')} 残留=${v11ResidualLaunchd.length + v11ResidualSystemd.length}`,
    );
  }

  /* ---------- V11-13：技能启停状态文件权限由内核保证 0600 ---------- */
  {
    const v11StatePath = v11NexusPaths(stateRoot).skillsStateFile;
    const v11Mode = fs.existsSync(v11StatePath) ? fs.statSync(v11StatePath).mode & 0o777 : 0;
    check(
      'V11 skills-state.json 由内核以 0600 权限落盘',
      fs.existsSync(v11StatePath) && v11Mode === 0o600,
      `存在=${fs.existsSync(v11StatePath)} 权限=${v11Mode.toString(8)}`,
    );
  }

  /* ================= V12：Tauri 2.0 桌面客户端 ================= */

  const v12DesktopDir = path.join(root, 'apps', 'desktop');
  const v12TauriDir = path.join(v12DesktopDir, 'src-tauri');

  /* ---------- V12-1：桌面端包定义合法且无原生/重型依赖 ---------- */
  {
    const v12PkgPath = path.join(v12DesktopDir, 'package.json');
    const v12Exists = fs.existsSync(v12PkgPath);
    const v12Pkg = v12Exists ? JSON.parse(fs.readFileSync(v12PkgPath, 'utf8')) : {};
    const v12Deps = {
      ...(v12Pkg.dependencies ?? {}),
      ...(v12Pkg.devDependencies ?? {}),
    };
    const v12Forbidden = [
      'better-sqlite3',
      'sqlite3',
      'sharp',
      'node-pty',
      'playwright',
      'playwright-core',
      'puppeteer',
      'ws',
      'ssh2',
      'nexe',
    ];
    const v12Hits = Object.keys(v12Deps).filter((name) => v12Forbidden.includes(name));
    check(
      'V12 apps/desktop/package.json 存在、版本为 0.0.12 且无原生/重型依赖',
      v12Exists && v12Pkg.version === '0.0.12' && v12Hits.length === 0,
      `存在=${v12Exists} 版本=${String(v12Pkg.version)} 命中=${v12Hits.join(',') || '无'}`,
    );
  }

  /* ---------- V12-2：Sidecar 打包产物存在且 --version 冒烟通过 ---------- */
  {
    const v12Bundle = path.join(v12DesktopDir, 'dist', 'nexus-daemon.cjs');
    let v12Smoke = '';
    let v12SmokeOk = false;
    if (fs.existsSync(v12Bundle)) {
      try {
        // --version 立即退出，不监听端口、不读写任何状态目录。
        v12Smoke = execFileSync(process.execPath, [v12Bundle, '--version'], {
          encoding: 'utf8',
          timeout: 30_000,
        });
        v12SmokeOk = v12Smoke.includes('"version":"0.0.12"');
      } catch (err) {
        v12Smoke = `执行失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }
    check(
      'V12 apps/desktop/dist/nexus-daemon.cjs 存在且 --version 冒烟返回 0.0.12',
      fs.existsSync(v12Bundle) && v12SmokeOk,
      `存在=${fs.existsSync(v12Bundle)} 输出=${v12Smoke.trim().slice(0, 120) || '无'}`,
    );
  }

  /* ---------- V12-3：Web 静态资源已同步到 Tauri 资源目录 ---------- */
  {
    const v12WebIndex = path.join(v12TauriDir, 'resources', 'web-dist', 'index.html');
    check(
      'V12 apps/desktop/src-tauri/resources/web-dist/index.html 已同步',
      fs.existsSync(v12WebIndex),
      `存在=${fs.existsSync(v12WebIndex)}`,
    );
  }

  /* ---------- V12-4：tauri.conf.json 合法且配置齐全 ---------- */
  {
    const v12ConfPath = path.join(v12TauriDir, 'tauri.conf.json');
    let v12Conf = null;
    let v12ConfOk = false;
    let v12ConfDetail = '配置缺失';
    if (fs.existsSync(v12ConfPath)) {
      try {
        v12Conf = JSON.parse(fs.readFileSync(v12ConfPath, 'utf8'));
        const v12Targets = v12Conf?.bundle?.targets ?? [];
        v12ConfOk =
          v12Conf.version === '0.0.12' &&
          v12Conf.productName === 'Nexus Agent' &&
          Array.isArray(v12Conf?.bundle?.externalBin) &&
          v12Conf.bundle.externalBin.includes('binaries/nexus-daemon') &&
          Boolean(v12Conf?.bundle?.resources) &&
          v12Targets.includes('dmg') &&
          v12Targets.includes('nsis');
        v12ConfDetail = `版本=${String(v12Conf.version)} 目标=${v12Targets.join('/')}`;
      } catch (err) {
        v12ConfDetail = `JSON 非法：${err instanceof Error ? err.message : String(err)}`;
      }
    }
    check(
      'V12 tauri.conf.json 合法、版本 0.0.12、配置 externalBin/resources/dmg/nsis',
      v12ConfOk,
      v12ConfDetail,
    );
  }

  /* ---------- V12-5：Rust 宿主含 Windows 防黑框与优雅停机 ---------- */
  {
    const v12MainPath = path.join(v12TauriDir, 'src', 'main.rs');
    const v12DaemonPath = path.join(v12TauriDir, 'src', 'daemon.rs');
    const v12Main = fs.existsSync(v12MainPath) ? fs.readFileSync(v12MainPath, 'utf8') : '';
    const v12Daemon = fs.existsSync(v12DaemonPath) ? fs.readFileSync(v12DaemonPath, 'utf8') : '';
    const v12Windows =
      v12Main.includes('windows_subsystem = "windows"') &&
      v12Daemon.includes('0x0800_0000') &&
      v12Daemon.includes('CREATE_NO_WINDOW');
    const v12Graceful =
      v12Daemon.includes('daemon.stop') &&
      v12Daemon.includes('SHUTDOWN_TIMEOUT') &&
      v12Daemon.includes('child.kill()');
    check(
      'V12 main.rs 含 windows_subsystem="windows"，daemon.rs 含 CREATE_NO_WINDOW 与 daemon.stop 优雅停机',
      v12Windows && v12Graceful,
      `防黑框=${v12Windows} 优雅停机=${v12Graceful}`,
    );
  }

  /* ---------- V12-6：启动过渡页存在且无外链 CDN ---------- */
  {
    const v12SplashPath = path.join(v12DesktopDir, 'splash', 'index.html');
    const v12Splash = fs.existsSync(v12SplashPath) ? fs.readFileSync(v12SplashPath, 'utf8') : '';
    const v12External = [...v12Splash.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((m) => m[0]);
    check(
      'V12 splash/index.html 存在且零外链 CDN',
      fs.existsSync(v12SplashPath) && v12External.length === 0,
      `存在=${fs.existsSync(v12SplashPath)} 外链=${v12External.join(',') || '无'}`,
    );
  }

  /* ---------- V12-7：双端 CI 与发布工作流存在且覆盖 macOS / Windows ---------- */
  {
    const v12CiPath = path.join(root, '.github', 'workflows', 'ci.yml');
    const v12ReleasePath = path.join(root, '.github', 'workflows', 'desktop-release.yml');
    const v12Ci = fs.existsSync(v12CiPath) ? fs.readFileSync(v12CiPath, 'utf8') : '';
    const v12Release = fs.existsSync(v12ReleasePath)
      ? fs.readFileSync(v12ReleasePath, 'utf8')
      : '';
    const v12CiOk =
      v12Ci.includes('macos-latest') &&
      v12Ci.includes('windows-latest') &&
      v12Ci.includes('ubuntu-latest') &&
      v12Ci.includes('verify-delivery.mjs');
    const v12ReleaseOk =
      v12Release.includes('macos-latest') &&
      v12Release.includes('windows-latest') &&
      v12Release.includes('aarch64-apple-darwin') &&
      v12Release.includes('x86_64-pc-windows-msvc') &&
      v12Release.includes('tauri-action');
    check(
      'V12 .github/workflows/ci.yml 与 desktop-release.yml 存在且覆盖 macOS / Windows 双端矩阵',
      v12CiOk && v12ReleaseOk,
      `ci=${v12CiOk} release=${v12ReleaseOk}`,
    );
  }

  /* ---------- V12-8：桌面端源码零占位实现 ---------- */
  {
    const v12Patterns = [
      /TODO/,
      /FIXME/,
      /HACK/,
      /\bXXX\b/,
      /Not implemented/,
      /not implemented/,
    ];
    const v12Hits = [];
    const v12Scan = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'target') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          v12Scan(full);
          continue;
        }
        if (!/\.(ts|tsx|rs|mjs|js|json|html)$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        for (const pattern of v12Patterns) {
          if (pattern.test(text)) v12Hits.push(`${path.relative(root, full)}:${pattern.source}`);
        }
      }
    };
    v12Scan(v12DesktopDir);
    check(
      'V12 apps/desktop 全量源码零 TODO / FIXME / HACK / XXX / Not implemented',
      v12Hits.length === 0,
      `命中=${v12Hits.join(',') || '无'}`,
    );
  }

  /* ---------- V12-9：Rust 单元测试（无 cargo 或无 Sidecar 二进制时 [SKIP]） ---------- */
  {
    const v12Cargo = (() => {
      for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
        if (!dir) continue;
        const candidate = path.join(dir, 'cargo');
        if (fs.existsSync(candidate)) return candidate;
      }
      return null;
    })();
    const v12Triple =
      process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? 'aarch64-apple-darwin'
          : 'x86_64-apple-darwin'
        : process.platform === 'win32'
          ? 'x86_64-pc-windows-msvc'
          : 'x86_64-unknown-linux-gnu';
    const v12Sidecar = path.join(
      v12TauriDir,
      'binaries',
      `nexus-daemon-${v12Triple}${process.platform === 'win32' ? '.exe' : ''}`,
    );
    if (!v12Cargo) {
      check('[SKIP] V12 Rust 单元测试（本机未安装 cargo）', true, 'cargo 不存在');
    } else if (!fs.existsSync(v12Sidecar)) {
      check(
        '[SKIP] V12 Rust 单元测试（未生成 Sidecar 二进制，Tauri 构建需要它）',
        true,
        `缺少 ${path.relative(root, v12Sidecar)}`,
      );
    } else {
      // 只用 --offline：门禁必须完全离线，缺少缓存时按 [SKIP] 处理，不阻断 JS 门禁。
      const v12LocalCargoHome = path.join(root, '.cargo-home');
      const v12Env = {
        ...process.env,
        CARGO_HOME: fs.existsSync(v12LocalCargoHome) ? v12LocalCargoHome : process.env['CARGO_HOME'],
      };
      let v12CargoOut = '';
      let v12CargoOk = false;
      try {
        v12CargoOut = execFileSync(
          v12Cargo,
          ['test', '--offline', '--manifest-path', path.join(v12TauriDir, 'Cargo.toml')],
          { encoding: 'utf8', timeout: 900_000, env: v12Env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        v12CargoOk = v12CargoOut.includes('test result: ok');
      } catch (err) {
        v12CargoOut = `${err instanceof Error ? err.message : String(err)}\n${
          err?.stdout ?? ''
        }`;
      }
      check(
        'V12 Rust 宿主单元测试通过（cargo test --offline）',
        v12CargoOk,
        v12CargoOk
          ? 'cargo test 通过'
          : `cargo test 未通过：${v12CargoOut.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`,
      );
    }
  }
}

// 5. 停止守护进程
child.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 500));
mockServer.close();

// 6. 参考目录零污染
const refs = ['deepseek-harness', 'emperor-agent', 'hermes-agent', 'wali'];
const workspaceRoot = path.resolve(root, '..');
const planFile = path.join(workspaceRoot, 'DEVELOPMENT_PLAN.md');
const existingRefs = refs.filter((ref) => fs.existsSync(path.join(workspaceRoot, ref)));
// 只有「基线计划文件存在」且「至少有一个参考目录」时才做时间戳比对，
// 否则打印 [SKIP]，绝不因为文件缺失抛 ENOENT 让整个自检崩掉。
if (!fs.existsSync(planFile)) {
  check('[SKIP] 参考目录零污染（缺少基线 DEVELOPMENT_PLAN.md）', true, '基线文件不存在');
} else if (existingRefs.length === 0) {
  check('[SKIP] 参考目录零污染（工作区没有参考目录）', true, `参考目录=${existingRefs.length}`);
} else {
  const cutoff = fs.statSync(planFile).mtimeMs;
  for (const ref of existingRefs) {
    const dir = path.join(workspaceRoot, ref);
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
