import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { FakeLlmProvider, textChunk, doneChunk, toolChunk } from './helpers/FakeLlmProvider.js';

/**
 * V7 M3：知识库工具与内核集成。
 *
 * 红线覆盖：Agent 自主调用 `kb_list` / `kb_search` 无需审批、
 * 空知识库友好提示、`/kb` 斜杠命令。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 建立一个带知识库集合的宿主。 */
async function makeHost(options: { withCollection?: boolean } = {}) {
  const stateRoot = tempDir('nexus-v7-kbloop-state-');
  const workspace = tempDir('nexus-v7-kbloop-ws-');
  const source = tempDir('nexus-v7-kbloop-src-');
  fs.writeFileSync(path.join(source, 'guide.md'), '本地知识库支持离线检索与增量同步。');
  const provider = new FakeLlmProvider([]);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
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
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'read-only',
    defaultMaxRounds: 5,
  });
  if (options.withCollection !== false) {
    await host.knowledgeStore.create({ name: '指南', rootPath: source });
  }
  return { host, workspace, provider, source };
}

describe('V7 M3：知识库工具与 /kb 命令', () => {
  it('Agent 自主调用 kb_list / kb_search：只读工具无需审批即返回结果', async () => {
    const { host, workspace, provider } = await makeHost();
    provider.push([
      toolChunk('call_1', 'kb_list', {}),
      doneChunk(),
    ]);
    provider.push([
      toolChunk('call_2', 'kb_search', { query: '离线检索' }),
      doneChunk(),
    ]);
    provider.push([textChunk('知识库已就绪。'), doneChunk()]);

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '看看知识库');
    await new Promise((r) => setTimeout(r, 800));

    const results = session.events.filter((e) => e.type === 'tool/result');
    expect(results.length).toBeGreaterThanOrEqual(2);
    const listResult = results[0];
    expect(listResult && listResult.type === 'tool/result' ? listResult.name : '').toBe('kb_list');
    expect(listResult && listResult.type === 'tool/result' ? listResult.isError : true).toBe(false);
    expect(listResult && listResult.type === 'tool/result' ? listResult.content : '').toContain(
      '指南',
    );

    const searchResult = results[1];
    expect(searchResult && searchResult.type === 'tool/result' ? searchResult.name : '').toBe(
      'kb_search',
    );
    const searchContent =
      searchResult && searchResult.type === 'tool/result' ? searchResult.content : '';
    expect(searchContent).toContain('离线检索');
    expect(searchContent).toContain('guide.md');
  });

  it('空知识库时 kb_list 给出友好提示而不是报错', async () => {
    const { host, workspace, provider } = await makeHost({ withCollection: false });
    provider.push([toolChunk('call_1', 'kb_list', {}), doneChunk()]);
    provider.push([textChunk('好的'), doneChunk()]);

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '列一下');
    await new Promise((r) => setTimeout(r, 600));

    const result = session.events.find((e) => e.type === 'tool/result');
    expect(result && result.type === 'tool/result' ? result.isError : true).toBe(false);
    expect(result && result.type === 'tool/result' ? result.content : '').toContain('还没有任何知识库');
  });

  it('/kb 命令：列表、检索与同步均可用', async () => {
    const { host, workspace } = await makeHost();
    const command = host.commands.get('kb');
    expect(command).toBeTruthy();

    const listed = await command!.execute({ session: { id: 's' } as never, host, args: '' });
    expect(listed.message).toContain('指南');

    const searched = await command!.execute({
      session: { id: 's' } as never,
      host,
      args: 'search 离线检索',
    });
    expect(searched.message).toContain('guide.md');

    const synced = await command!.execute({
      session: { id: 's' } as never,
      host,
      args: 'sync',
    });
    expect(synced.message).toContain('知识库同步完成');
  });

  it('知识库工具是只读工具（read-only 预设下也不需要审批）', async () => {
    const { host } = await makeHost();
    const registry = host.registry;
    const list = registry.get('kb_list');
    const search = registry.get('kb_search');
    expect(list?.readOnly).toBe(true);
    expect(list?.mutates).toBe(false);
    expect(search?.readOnly).toBe(true);
    expect(search?.mutates).toBe(false);
  });
});
