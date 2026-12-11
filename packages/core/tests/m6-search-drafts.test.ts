import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { SessionSearchIndex } from '../src/memory/SessionSearchIndex.js';
import { DraftStore } from '../src/drafts/DraftStore.js';
import { MemoryStore } from '../src/memory/MemoryStore.js';
import type { LlmProvider, LlmStreamRequest } from '../src/llm/types.js';
import { doneChunk, textChunk } from './helpers/FakeLlmProvider.js';

/** 记录所有模型请求的假模型（每次创建实例但共享同一个请求数组）。 */
class RecordingProvider implements LlmProvider {
  readonly id = 'recording';
  constructor(private readonly sink: LlmStreamRequest[]) {}
  async *streamChat(req: LlmStreamRequest): AsyncIterable<never> {
    this.sink.push(req);
    yield textChunk('好的') as never;
    yield doneChunk() as never;
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function makeHost(
  stateRoot: string,
  workspace: string,
  sink: LlmStreamRequest[],
): Promise<HarnessHost> {
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new RecordingProvider(sink),
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'workspace-write',
    defaultMaxRounds: 5,
  });
  host.config.writeProvider({
    id: 'fake',
    name: 'Fake',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'fake-model' }],
    enabled: true,
    headers: {},
  });
  return host;
}

/** 找到包含指定用户输入的那次模型请求。 */
function requestFor(sink: LlmStreamRequest[], marker: string): LlmStreamRequest | undefined {
  return sink.find((req) =>
    req.messages.some((m) => m.role === 'user' && m.content.includes(marker)),
  );
}

/** 取出一条会话日志（含 user/assistant 正文），用于跨会话检索测试。 */
function writeSessionLog(stateRoot: string, sessionId: string, lines: unknown[]): string {
  const dir = path.join(stateRoot, 'sessions', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'log.jsonl');
  const body = lines
    .map((line, i) =>
      JSON.stringify({
        seq: i,
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        id: `e${i}`,
        ...line,
      }),
    )
    .join('\n');
  fs.writeFileSync(file, `${body}\n`);
  return file;
}

describe('M2 跨会话检索、草稿池与记忆注入', () => {
  /* ---------------------------- 跨会话检索 ---------------------------- */

  it('跨会话关键词检索命中历史片段，并按命中词数排序', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    writeSessionLog(stateRoot, 's-1', [
      { type: 'session/created', mode: 'build', workspacePath: '/tmp/ws-a', title: '登录重构' },
      { type: 'user/message', content: '我们用的是 vitest，不是 jest', source: 'user' },
      { type: 'assistant/message', content: '好的，已切换到 vitest', toolCalls: [] },
    ]);
    writeSessionLog(stateRoot, 's-2', [
      { type: 'session/created', mode: 'build', workspacePath: '/tmp/ws-b', title: '其他会话' },
      { type: 'user/message', content: '部署脚本用 pnpm build', source: 'user' },
      { type: 'assistant/message', content: '无关内容', toolCalls: [] },
    ]);

    const index = new SessionSearchIndex({ stateRoot });
    const hits = await index.search('vitest');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.sessionId).toBe('s-1');
    expect(hits[0]?.snippet).toContain('vitest');
    expect(hits[0]?.matchedTerms).toContain('vitest');

    const multi = await index.search('vitest pnpm');
    // s-1 有两条消息命中 vitest，s-2 有一条命中 pnpm
    expect(multi.length).toBe(3);
    // 命中更多关键词的片段排在前面
    expect(multi[0]?.matchedTerms.length).toBeGreaterThanOrEqual(multi[1]!.matchedTerms.length);
    const fromS2 = multi.find((h) => h.sessionId === 's-2');
    expect(fromS2?.matchedTerms).toEqual(['pnpm']);
  });

  it('检索只索引主会话目录，跳过 subagents 子目录', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    writeSessionLog(stateRoot, 's-1', [
      { type: 'session/created', mode: 'build', workspacePath: '/tmp/ws-a', title: '主会话' },
      { type: 'user/message', content: '主线内容 keywordmain', source: 'user' },
    ]);
    const subDir = path.join(stateRoot, 'sessions', 's-1', 'subagents', 'sub-1');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'log.jsonl'),
      `${JSON.stringify({
        seq: 0,
        timestamp: new Date().toISOString(),
        id: 'e0',
        type: 'user/message',
        content: '子代理内容 keywordsub',
        source: 'user',
      })}\n`,
    );

    const index = new SessionSearchIndex({ stateRoot });
    const hits = await index.search('keywordsub');
    expect(hits).toHaveLength(0);
  });

  it('mtime 未变化时走缓存，变化后能检索到新内容', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const file = writeSessionLog(stateRoot, 's-1', [
      { type: 'session/created', mode: 'build', workspacePath: '/tmp/ws-a', title: '会话' },
      { type: 'user/message', content: '原始内容 alphaword', source: 'user' },
    ]);

    const index = new SessionSearchIndex({ stateRoot });
    expect((await index.search('alphaword')).length).toBe(1);

    // 追加一条新消息并显式推进 mtime（避免文件系统时间精度问题）
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        seq: 1,
        timestamp: new Date().toISOString(),
        id: 'e1',
        type: 'user/message',
        content: '新增内容 betaword',
        source: 'user',
      })}\n`,
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);

    expect((await index.search('betaword')).length).toBe(1);
    expect((await index.search('alphaword')).length).toBe(1);
  });

  /* ---------------------------- 记忆注入隔离 ---------------------------- */

  it('项目记忆只注入对应项目的 Build 会话，绝不泄露到别的项目或普通对话', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const wsA = tempDir('nexus-m6-a-');
    const wsB = tempDir('nexus-m6-b-');
    const sink: LlmStreamRequest[] = [];
    const host = await makeHost(stateRoot, wsA, sink);

    await host.memoryStore.write('user', '用户档案内容', { workspaceRoot: wsA });
    await host.memoryStore.write('global', '全局记忆内容', { workspaceRoot: wsA });
    await host.memoryStore.write('project', '项目A私有记忆', { workspaceRoot: wsA });

    const sessionA = await host.createSession({ mode: 'build', workspacePath: wsA });
    await host.submit(sessionA.id, '标记A');
    await waitFor(() => host.getSession(sessionA.id)!.events.some((e) => e.type === 'assistant/message'));

    const systemOfA =
      requestFor(sink, '标记A')?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(systemOfA).toContain('<nexus_memory>');
    expect(systemOfA).toContain('用户档案内容');
    expect(systemOfA).toContain('全局记忆内容');
    expect(systemOfA).toContain('项目A私有记忆');

    // 项目 B 的 Build 会话看不到项目 A 的记忆
    const sessionB = await host.createSession({ mode: 'build', workspacePath: wsB });
    await host.submit(sessionB.id, '标记B');
    await waitFor(() => host.getSession(sessionB.id)!.events.some((e) => e.type === 'assistant/message'));
    const systemOfB =
      requestFor(sink, '标记B')?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(systemOfB).not.toContain('项目A私有记忆');
    expect(systemOfB).toContain('全局记忆内容');

    // 普通 Chat 会话不注入任何项目记忆
    const chat = await host.createSession({ mode: 'chat', workspacePath: wsA });
    await host.submit(chat.id, '标记C');
    await waitFor(() => host.getSession(chat.id)!.events.some((e) => e.type === 'assistant/message'));
    const systemOfChat =
      requestFor(sink, '标记C')?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(systemOfChat).not.toContain('项目A私有记忆');
    expect(systemOfChat).toContain('全局记忆内容');
  });

  /* ------------------------------ 草稿闭环 ------------------------------ */

  it('草稿入库后不落盘，采纳后才写入记忆文件', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);

    const draft = await host.draftStore.propose({
      payload: { kind: 'memory', scope: 'global', operation: 'append', proposedBlock: '用户喜欢中文回答' },
      reason: '明确的长期偏好',
      sessionId: 's-1',
      workspaceRoot: workspace,
    });

    // 未采纳：磁盘上不得有任何记忆文件
    expect((await host.memoryStore.read('global')).content).toBe('');
    expect(fs.existsSync(path.join(stateRoot, 'memory', 'MEMORY.local.md'))).toBe(false);

    // 草稿池文件存在且权限收紧
    const draftsFile = path.join(stateRoot, 'drafts', 'drafts.json');
    expect(fs.existsSync(draftsFile)).toBe(true);
    expect(fs.statSync(draftsFile).mode & 0o777).toBe(0o600);

    const result = await host.draftStore.accept(draft.id);
    expect(result.path).toBe(path.join(stateRoot, 'memory', 'MEMORY.local.md'));
    expect((await host.memoryStore.read('global')).content).toContain('用户喜欢中文回答');
    expect((await host.draftStore.get(draft.id))?.status).toBe('accepted');
  });

  it('草稿采纳后，下一轮 Step 自动带上新记忆', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const sink: LlmStreamRequest[] = [];
    const host = await makeHost(stateRoot, workspace, sink);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    await host.submit(session.id, '第一轮');
    await waitFor(() => host.getSession(session.id)!.events.some((e) => e.type === 'assistant/message'));

    const draft = await host.draftStore.propose({
      payload: { kind: 'memory', scope: 'global', operation: 'append', proposedBlock: '新记忆XYZ' },
      sessionId: session.id,
      workspaceRoot: workspace,
    });
    await host.draftStore.accept(draft.id);

    await host.submit(session.id, '第二轮');
    await waitFor(
      () =>
        host.getSession(session.id)!.events.filter((e) => e.type === 'assistant/message').length >= 2,
    );

    const lastSystem =
      requestFor(sink, '第二轮')?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(lastSystem).toContain('新记忆XYZ');
  });

  it('草稿丢弃后磁盘零痕迹（记忆文件与技能目录都没有被创建）', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);

    const draft = await host.draftStore.propose({
      payload: {
        kind: 'skill',
        skillName: 'discarded-skill',
        targetScope: 'user',
        proposedMarkdown: '---\nname: discarded-skill\ndescription: 会被丢弃的技能\n---\n\n正文',
      },
      sessionId: 's-1',
      workspaceRoot: workspace,
    });

    await host.draftStore.discard(draft.id);
    expect((await host.draftStore.get(draft.id))?.status).toBe('discarded');
    expect(fs.existsSync(path.join(stateRoot, 'skills', 'discarded-skill'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.nexus'))).toBe(false);
    expect(fs.existsSync(path.join(stateRoot, 'memory', 'MEMORY.local.md'))).toBe(false);
  });

  it('Skill 草稿采纳后立即可被 /<skill-name> 调用', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);

    const draft = await host.draftStore.propose({
      payload: {
        kind: 'skill',
        skillName: 'demo-skill',
        targetScope: 'user',
        proposedMarkdown: '---\nname: demo-skill\ndescription: 演示技能\n---\n\n## 步骤\n1. 干活',
      },
      sessionId: 's-1',
      workspaceRoot: workspace,
    });
    expect(host.listSkillNames()).not.toContain('demo-skill');

    await host.draftStore.accept(draft.id);
    expect(host.listSkillNames()).toContain('demo-skill');
    expect(fs.existsSync(path.join(stateRoot, 'skills', 'demo-skill', 'SKILL.md'))).toBe(true);
  });

  it('Skill 草稿的 skillName 拒绝路径穿越', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const store = new DraftStore({
      stateRoot,
      memoryStore: new MemoryStore({ stateRoot }),
    });

    await expect(
      store.propose({
        payload: {
          kind: 'skill',
          skillName: '../escape',
          targetScope: 'user',
          proposedMarkdown: '---\nname: x\ndescription: y\n---\n\n正文',
        },
      }),
    ).rejects.toThrow(/技能名非法/);

    await expect(
      store.propose({
        payload: {
          kind: 'skill',
          skillName: 'ok-name',
          targetScope: 'user',
          proposedMarkdown: '没有 frontmatter 的正文',
        },
      }),
    ).rejects.toThrow(/Frontmatter|name|description/);
  });

  it('草稿 Diff 反映当前磁盘内容与目标内容的差异', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);
    await host.memoryStore.write('global', '已有记忆', { workspaceRoot: workspace });

    const draft = await host.draftStore.propose({
      payload: { kind: 'memory', scope: 'global', operation: 'append', proposedBlock: '新增记忆' },
      workspaceRoot: workspace,
    });
    const detail = await host.draftStore.detail(draft);
    expect(detail.diff.some((l) => l.type === 'add' && l.text.includes('新增记忆'))).toBe(true);
    expect(detail.diff.some((l) => l.type === 'context' && l.text.includes('已有记忆'))).toBe(true);
  });

  it('含密钥的草稿在入库时即被拒绝', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const store = new DraftStore({
      stateRoot,
      memoryStore: new MemoryStore({ stateRoot }),
    });
    await expect(
      store.propose({
        payload: {
          kind: 'memory',
          scope: 'global',
          operation: 'append',
          proposedBlock: 'sk-abcdefghijklmnopqrstuvwxyz012345',
        },
      }),
    ).rejects.toThrow(/安全校验/);
    expect(await store.list('all')).toHaveLength(0);
  });

  /* ------------------ P0-2 回归：append 草稿不得覆盖清空既有记忆 ------------------ */

  it('P0-2 追加型记忆草稿被用户微调后，既有记忆与新片段同时保留', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);

    // 1. 先写入一条既有偏好
    await host.memoryStore.write('user', '第一条既有偏好', { workspaceRoot: workspace });
    const memoryFile = host.memoryStore.fileFor('user', workspace);
    expect(memoryFile).toBeTruthy();

    // 2. 创建一条 operation='append' 的记忆草稿
    const draft = await host.draftStore.propose({
      payload: {
        kind: 'memory',
        scope: 'user',
        operation: 'append',
        proposedBlock: '第二条偏好（原始）',
      },
      workspaceRoot: workspace,
    });

    // 3. 用户在审阅卡上微调后采纳
    const result = await host.draftStore.accept(draft.id, { content: '微调后的第二条偏好' });

    // 4. 断言：既有记忆与微调后的新片段**同时**存在
    const finalContent = fs.readFileSync(result.path, 'utf8');
    expect(finalContent).toContain('第一条既有偏好');
    expect(finalContent).toContain('微调后的第二条偏好');
    expect(finalContent).not.toContain('第二条偏好（原始）');
  });

  it('P0-2 目标记忆文件原本为空时，append 落盘不会产生前导空行', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);

    const draft = await host.draftStore.propose({
      payload: {
        kind: 'memory',
        scope: 'user',
        operation: 'append',
        proposedBlock: '首条偏好',
      },
      workspaceRoot: workspace,
    });
    const result = await host.draftStore.accept(draft.id, { content: '微调后的首条偏好' });

    const finalContent = fs.readFileSync(result.path, 'utf8');
    expect(finalContent).toBe('微调后的首条偏好\n');
    expect(finalContent.startsWith('\n')).toBe(false);
    expect(finalContent.startsWith('\n\n')).toBe(false);
  });

  it('P0-2 replace 型记忆草稿仍保持整段覆盖语义', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const workspace = tempDir('nexus-m6-ws-');
    const host = await makeHost(stateRoot, workspace, []);

    await host.memoryStore.write('global', '将被替换的旧内容', { workspaceRoot: workspace });
    const draft = await host.draftStore.propose({
      payload: {
        kind: 'memory',
        scope: 'global',
        operation: 'replace',
        proposedBlock: '',
        proposedContent: '全新的完整内容',
      },
      workspaceRoot: workspace,
    });
    const result = await host.draftStore.accept(draft.id, { content: '全新的完整内容' });

    const finalContent = fs.readFileSync(result.path, 'utf8');
    expect(finalContent).toBe('全新的完整内容\n');
    expect(finalContent).not.toContain('将被替换的旧内容');
  });

  it('P1-2 并发 propose 不会丢写（写互斥链生效）', async () => {
    const stateRoot = tempDir('nexus-m6-state-');
    const store = new DraftStore({
      stateRoot,
      memoryStore: new MemoryStore({ stateRoot }),
    });

    const drafts = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.propose({
          payload: {
            kind: 'memory',
            scope: 'global',
            operation: 'append',
            proposedBlock: `并发草稿 ${i}`,
          },
        }),
      ),
    );

    expect(drafts).toHaveLength(8);
    expect(await store.list('all')).toHaveLength(8);
  });
});
