import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SecretSealer } from '../src/security/SecretSealer.js';
import { ConfigStore } from '../src/config/ConfigStore.js';
import { nexusPaths } from '../src/paths.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m0-'));
}

describe('SecretSealer', () => {
  it('加密后落盘为密文，解密还原原文', () => {
    const root = tmpRoot();
    const sealer = new SecretSealer(path.join(root, 'secrets', 'local.key'));
    const cipher = sealer.encrypt('sk-super-secret-value');
    expect(cipher.startsWith('nx1:')).toBe(true);
    expect(cipher).not.toContain('super-secret');
    expect(sealer.decrypt(cipher)).toBe('sk-super-secret-value');
  });

  it('local.key 权限为 0600 且为 32 字节', () => {
    const root = tmpRoot();
    const keyPath = path.join(root, 'secrets', 'local.key');
    const sealer = new SecretSealer(keyPath);
    sealer.encrypt('x');
    const stat = fs.statSync(keyPath);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(keyPath).length).toBe(32);
  });

  it('同一明文两次加密得到不同密文', () => {
    const root = tmpRoot();
    const sealer = new SecretSealer(path.join(root, 'secrets', 'local.key'));
    expect(sealer.encrypt('a')).not.toBe(sealer.encrypt('a'));
  });

  it('掩码只保留末 4 位', () => {
    expect(SecretSealer.mask('abcdefgh')).toBe('***efgh');
    expect(SecretSealer.mask('')).toBeNull();
  });
});

describe('ConfigStore', () => {
  it('providers 的 apiKey 落盘加密、读取还原', () => {
    const root = tmpRoot();
    const store = new ConfigStore(nexusPaths(root));
    store.writeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-abcdef123456',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      enabled: true,
      headers: {},
    });
    const raw = fs.readFileSync(path.join(root, 'config', 'models.json'), 'utf8');
    expect(raw).not.toContain('sk-abcdef123456');
    const back = store.readProviders();
    expect(back['deepseek']?.apiKey).toBe('sk-abcdef123456');
  });

  it('mcp 的 env/headers 加密落盘', () => {
    const root = tmpRoot();
    const store = new ConfigStore(nexusPaths(root));
    store.writeMcp({
      mcpServers: {
        demo: { name: 'demo', transport: 'stdio', command: 'node', args: [], env: { TOKEN: 'tok-123' }, headers: {} },
      },
    });
    const raw = fs.readFileSync(path.join(root, 'config', 'mcp.json'), 'utf8');
    expect(raw).not.toContain('tok-123');
    expect(store.readMcp().mcpServers['demo']?.env['TOKEN']).toBe('tok-123');
  });

  it('P0-1 连续写入多个提供商时所有 apiKey 都是密文，删除后其余仍为密文', () => {
    const root = tmpRoot();
    const store = new ConfigStore(nexusPaths(root));
    const modelsFile = path.join(root, 'config', 'models.json');

    store.writeProvider({
      id: 'provider-a',
      name: 'A',
      protocol: 'openai',
      baseUrl: 'https://a.example/v1',
      apiKey: 'sk-aaaa-1111',
      models: [{ id: 'a-chat' }],
      enabled: true,
      headers: {},
    });
    store.writeProvider({
      id: 'provider-b',
      name: 'B',
      protocol: 'openai',
      baseUrl: 'https://b.example/v1',
      apiKey: 'sk-bbbb-2222',
      models: [{ id: 'b-chat' }],
      enabled: true,
      headers: {},
    });

    const raw = fs.readFileSync(modelsFile, 'utf8');
    // 两个明文密钥都不得落盘
    expect(raw).not.toContain('sk-aaaa-1111');
    expect(raw).not.toContain('sk-bbbb-2222');
    const parsed = JSON.parse(raw) as {
      providers: Record<string, { apiKey?: string }>;
    };
    expect(parsed.providers['provider-a']?.apiKey?.startsWith('nx1:')).toBe(true);
    expect(parsed.providers['provider-b']?.apiKey?.startsWith('nx1:')).toBe(true);

    // 删除 B 之后，A 必须仍然是密文（不能被明文回写）
    store.removeProvider('provider-b');
    const after = fs.readFileSync(modelsFile, 'utf8');
    expect(after).not.toContain('sk-aaaa-1111');
    const parsedAfter = JSON.parse(after) as {
      providers: Record<string, { apiKey?: string }>;
    };
    expect(parsedAfter.providers['provider-a']?.apiKey?.startsWith('nx1:')).toBe(true);
    expect(parsedAfter.providers['provider-b']).toBeUndefined();

    // 读回仍是明文（说明密文可正常解密）
    const back = store.readProviders();
    expect(back['provider-a']?.apiKey).toBe('sk-aaaa-1111');
  });

  it('settings 与 cron 读写', () => {    const root = tmpRoot();
    const store = new ConfigStore(nexusPaths(root));
    expect(store.readSettings().defaultPermissionPreset).toBe('workspace-write');
    store.writeSettings({ defaultPermissionPreset: 'read-only' });
    expect(store.readSettings().defaultPermissionPreset).toBe('read-only');
    const task = {
      id: 'c1',
      name: '每日巡检',
      cronExpr: '0 9 * * *',
      prompt: '检查工作区',
      workspacePath: null,
      sessionId: null,
      permissionPreset: 'workspace-write' as const,
      enabled: true,
      createdAt: new Date().toISOString(),
      lastRunAt: null,
      lastStatus: null,
      lastDurationMs: null,
      lastMessage: null,
    };
    store.upsertCronTask(task);
    expect(store.readCronTasks()).toHaveLength(1);
    store.removeCronTask('c1');
    expect(store.readCronTasks()).toHaveLength(0);
  });
});
