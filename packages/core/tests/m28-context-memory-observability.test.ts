import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { ContextMeter, estimateTokens } from '../src/loop/ContextMeter.js';
import {
  MemoryConflictDetector,
  detectPolarity,
  jaccard,
  parseKeyValue,
  memoryTokenize,
} from '../src/memory/MemoryConflictDetector.js';
import { extractTags, filterByTag } from '../src/memory/MemoryStore.js';
import { RoutingLlmProvider, doneChunk, lastUserText, textChunk } from './helpers/FakeLlmProvider.js';

/**
 * V10 M2：上下文 Token 水位、压缩、记忆冲突检测与 `#标签` 筛选。
 *
 * 全部离线：模型走假 Provider，绝不访问公网。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeHost(
  stateRoot: string,
  workspace: string,
  provider: RoutingLlmProvider,
): Promise<HarnessHost> {
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'fake',
    name: 'Fake',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'fake-model', contextWindow: 1000 }],
    enabled: true,
    headers: {},
  });
  return host;
}

/* ------------------------------------------------------------------ */
/* Token 估算与水位分级                                                 */
/* ------------------------------------------------------------------ */

describe('V10 M2：上下文 Token 估算与水位分级', () => {
  it('中文与英文都能估算出正的 Token 数', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('你好世界')).toBeGreaterThan(0);
    expect(estimateTokens('hello world')).toBeGreaterThan(0);
  });

  it('中英文混合文本按两种规则分别计权', () => {
    // 中文按字符计权：每个汉字约 1 Token
    expect(estimateTokens('中'.repeat(10))).toBe(10);
    // 英文按词组计权：单词越多 Token 越多
    expect(estimateTokens('one two three')).toBeGreaterThan(
      estimateTokens('one two'),
    );
    // 同一段中文文本的 Token 数不少于同长度的纯英文
    expect(estimateTokens('这是一段纯中文文本内容')).toBeGreaterThanOrEqual(
      estimateTokens('abcdefghijklmnopqrst'),
    );
  });

  it('水位分级：ok / high / critical', async () => {
    const stateRoot = tempDir('nexus-m28-ctx-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    // 空会话：ok
    const empty = host.getContextSnapshot(session.id);
    expect(empty.warningLevel).toBe('ok');
    expect(empty.utilization).toBeLessThan(0.6);
    expect(empty.compactedCount).toBe(0);
    expect(empty.lastCompactedAt).toBeNull();
    expect(empty.contextWindow).toBe(1000);

    // 灌入大量文本：high / critical（窗口 1000）
    await session.append({
      type: 'user/message',
      content: '填'.repeat(700),
      source: 'user',
      attachments: [],
    });
    expect(host.getContextSnapshot(session.id).warningLevel).toBe('high');

    await session.append({
      type: 'user/message',
      content: '充'.repeat(700),
      source: 'user',
      attachments: [],
    });
    expect(host.getContextSnapshot(session.id).warningLevel).toBe('critical');
  });

  it('快照统计消息条数与压缩次数', async () => {
    const stateRoot = tempDir('nexus-m28-ctx-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await session.append({ type: 'user/message', content: '问题一', source: 'user', attachments: [] });
    await session.append({ type: 'assistant/message', content: '回答一', toolCalls: [] });
    const snapshot = host.getContextSnapshot(session.id);
    expect(snapshot.messageCount).toBe(2);
    expect(snapshot.compactedCount).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 上下文压缩                                                           */
/* ------------------------------------------------------------------ */

describe('V10 M2：会话上下文压缩', () => {
  it('压缩后 Token 下降，且写入 session/compacted 事件', async () => {
    const stateRoot = tempDir('nexus-m28-ctx-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    for (let i = 0; i < 10; i += 1) {
      await session.append({
        type: 'user/message',
        content: `第 ${i} 个很长的用户提问，需要被压缩掉 ${'填充'.repeat(60)}`,
        source: 'user',
        attachments: [],
      });
      await session.append({
        type: 'assistant/message',
        content: `第 ${i} 个很长的助手回答 ${'内容'.repeat(60)}`,
        toolCalls: [],
      });
    }

    const before = host.getContextSnapshot(session.id);
    const result = await host.compactSessionContext(session.id);
    const after = host.getContextSnapshot(session.id);

    expect(result.compacted).toBe(true);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.savedTokens).toBeGreaterThan(0);
    expect(after.estimatedTokens).toBeLessThan(before.estimatedTokens);
    expect(after.compactedCount).toBe(1);
    expect(after.lastCompactedAt).not.toBeNull();

    const compacted = session.events.filter((e) => e.type === 'session/compacted');
    expect(compacted).toHaveLength(1);
    const event = compacted[0]!;
    expect(event.type === 'session/compacted' && event.beforeTokens).toBeGreaterThan(
      event.type === 'session/compacted' ? event.afterTokens : 0,
    );
    expect(result.summaryPreview.length).toBeGreaterThan(0);
  });

  it('压缩后历史仍可追溯（事件日志不被删除）', async () => {
    const stateRoot = tempDir('nexus-m28-ctx-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await session.append({ type: 'user/message', content: '最早的提问', source: 'user', attachments: [] });
    for (let i = 0; i < 8; i += 1) {
      await session.append({ type: 'user/message', content: `后续提问 ${i}`, source: 'user', attachments: [] });
    }
    await host.compactSessionContext(session.id);

    // 历史事件仍在（摘要只是投影层的视图）
    const userMessages = session.events.filter((e) => e.type === 'user/message');
    expect(userMessages.length).toBe(9);
    const summary = session.events.find((e) => e.type === 'session/compacted');
    expect(summary && summary.type === 'session/compacted' ? summary.summary : '').toContain('已压缩');
  });

  it('没有可压缩历史时不写压缩事件（零节省）', async () => {
    const stateRoot = tempDir('nexus-m28-ctx-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    const result = await host.compactSessionContext(session.id);
    expect(result.compacted).toBe(false);
    expect(result.savedTokens).toBe(0);
    expect(session.events.filter((e) => e.type === 'session/compacted')).toHaveLength(0);
  });

  it('轮次结束后广播 runtime/context-usage 事件', async () => {
    const stateRoot = tempDir('nexus-m28-ctx-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider((req) => [
      textChunk(`回复：${lastUserText(req).slice(0, 20)}`),
      doneChunk(),
    ]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    const events: string[] = [];
    session.subscribe((event) => events.push(event.type));
    await host.submit(session.id, '你好');
    await new Promise((r) => setTimeout(r, 300));

    expect(events).toContain('runtime/context-usage');
  });

  it('ContextMeter 的消息投影把压缩点之前的消息折叠掉', () => {
    const events = [
      { type: 'user/message', content: '旧消息', attachments: [] },
      {
        type: 'session/compacted',
        beforeTokens: 100,
        afterTokens: 10,
        savedTokens: 90,
        summary: '摘要内容',
        summaryPreview: '摘要内容',
        replacedMessages: 1,
      },
      { type: 'user/message', content: '新消息', attachments: [] },
    ] as never[];
    const messages = ContextMeter.projectMessages(events);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.role).toBe('summary');
    expect(messages[1]!.content).toBe('新消息');
  });
});

/* ------------------------------------------------------------------ */
/* 记忆冲突检测                                                         */
/* ------------------------------------------------------------------ */

describe('V10 M2：记忆冲突检测', () => {
  const detector = new MemoryConflictDetector();

  it('键值冲突：同键名不同取值被判为 contradiction', () => {
    const conflicts = detector.detect('测试框架: jest', '测试框架: vitest');
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]!.kind).toBe('contradiction');
    expect(conflicts[0]!.reason).toContain('冲突');
  });

  it('极性冲突：「启用 X」vs「禁用 X」被判为 contradiction', () => {
    const conflicts = detector.detect('启用 prettier 检查代码', '禁用 prettier 检查代码');
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]!.kind).toBe('contradiction');
  });

  it('选型冲突：「使用 jest」vs「使用 vitest」被判为 contradiction', () => {
    const conflicts = detector.detect('本项目测试框架使用 jest', '本项目测试框架使用 vitest');
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]!.kind).toBe('contradiction');
  });

  it('重复记忆：词元高度相似被判为 duplicate', () => {
    const conflicts = detector.detect(
      '用户偏好使用 pnpm 作为包管理器',
      '用户偏好使用 pnpm 作为包管理器',
    );
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]!.kind).toBe('duplicate');
  });

  it('正常的新记忆零误报', () => {
    const existing = ['用户偏好使用 pnpm 作为包管理器', '部署脚本放在 scripts/deploy.sh'].join('\n');
    const conflicts = detector.detect(existing, '数据库密码每天轮换一次');
    expect(conflicts).toHaveLength(0);
  });

  it('既不矛盾也不重复的主题不误报', () => {
    const existing = ['前端构建工具使用 vite', '后端服务使用 go 编写'].join('\n');
    // 不同主题、不同工具：既不是矛盾也不是重复
    expect(detector.detect(existing, '缓存策略采用 redis 落地')).toHaveLength(0);
    // 同键同值不构成矛盾（但内容完全相同仍算重复）
    const same = detector.detect('测试框架: jest', '测试框架: jest');
    expect(same.every((c) => c.kind === 'duplicate')).toBe(true);
    expect(same.some((c) => c.kind === 'contradiction')).toBe(false);
  });

  it('空输入不产生冲突', () => {
    expect(detector.detect('', '任意内容')).toHaveLength(0);
    expect(detector.detect('任意内容', '  ')).toHaveLength(0);
  });

  it('辅助函数：键值解析、极性判定、Jaccard 与分词', () => {
    expect(parseKeyValue('框架: jest')).toEqual({ key: '框架', value: 'jest' });
    // 动词形式：键取动词前的主语，主语不同即视为不同主题
    expect(parseKeyValue('本项目使用 vitest')).toEqual({ key: '本项目', value: 'vitest' });
    expect(parseKeyValue('使用 vitest')).toEqual({ key: 'tool', value: 'vitest' });
    expect(detectPolarity('启用该功能')).toBe('positive');
    expect(detectPolarity('禁用该功能')).toBe('negative');
    expect(detectPolarity('不启用该功能')).toBe('negative');
    expect(jaccard(memoryTokenize('abc'), memoryTokenize('abc'))).toBe(1);
    expect(jaccard(memoryTokenize('abc'), memoryTokenize('xyz'))).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 草稿冲突附加与标签筛选                                               */
/* ------------------------------------------------------------------ */

describe('V10 M2：草稿冲突附加与 #标签 筛选', () => {
  it('记忆草稿详情自动附加 conflicts', async () => {
    const stateRoot = tempDir('nexus-m28-draft-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    await host.memoryStore.write('global', '测试框架: jest\n');
    const draft = await host.draftStore.propose({
      payload: {
        kind: 'memory',
        scope: 'global',
        operation: 'append',
        proposedBlock: '测试框架: vitest',
      },
    });
    const detail = await host.draftStore.detail(draft);
    expect(detail.conflicts).toBeDefined();
    expect(detail.conflicts!.length).toBeGreaterThan(0);
    expect(detail.conflicts![0]!.kind).toBe('contradiction');
  });

  it('无冲突的记忆草稿 conflicts 为空数组', async () => {
    const stateRoot = tempDir('nexus-m28-draft-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    const draft = await host.draftStore.propose({
      payload: {
        kind: 'memory',
        scope: 'user',
        operation: 'append',
        proposedBlock: '用户习惯在早上处理邮件',
      },
    });
    const detail = await host.draftStore.detail(draft);
    expect(detail.conflicts ?? []).toHaveLength(0);
  });

  it('解析记忆正文中的 #标签', () => {
    const tags = extractTags('#preference 用户喜欢简洁回答 #工作\n普通文本 #daily');
    expect(tags).toContain('preference');
    expect(tags).toContain('工作');
    expect(tags).toContain('daily');
    expect(tags).toHaveLength(3);
  });

  it('数字开头的 # 不是标签', () => {
    expect(extractTags('#1 第一条 #2 第二条')).toHaveLength(0);
  });

  it('按标签过滤记忆内容', () => {
    const content = '#preference 喜欢简洁\n普通行\n#工作 使用 pnpm';
    const filtered = filterByTag(content, 'preference');
    expect(filtered).toContain('喜欢简洁');
    expect(filtered).not.toContain('使用 pnpm');
    expect(filterByTag(content, '不存在')).toBe('');
  });

  it('三层记忆可枚举全部标签并按标签读取', async () => {
    const stateRoot = tempDir('nexus-m28-tags-');
    const workspace = tempDir('nexus-m28-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    await host.memoryStore.write('user', '#preference 回答要简洁\n');
    await host.memoryStore.write('global', '#工作 用 pnpm 管理依赖\n');

    const tags = await host.memoryStore.listTags();
    expect(tags).toContain('preference');
    expect(tags).toContain('工作');

    const result = await host.memoryStore.readByTag('preference');
    expect(result.tag).toBe('preference');
    const userDoc = result.layers.user;
    expect(userDoc.content).toContain('回答要简洁');
    expect(userDoc.content).not.toContain('pnpm');
    expect(result.layers.global.content).toBe('');
  });
});
