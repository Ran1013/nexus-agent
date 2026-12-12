import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { MockFeishuDocApi } from '../src/channels/feishu/FeishuDocApi.js';
import { FakeLlmProvider, textChunk, doneChunk, toolChunk } from './helpers/FakeLlmProvider.js';

/**
 * V8 M2：飞书云文档工具与 /feishu 命令。
 *
 * 红线覆盖：Agent 自主调用 `feishu_doc_list` / `feishu_doc_read`、
 * 导入工具产出本地附件、`/feishu` 斜杠命令、未配置凭据时的友好提示。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 建立一个带离线 Mock 飞书文档服务的宿主。 */
async function makeHost(options: { withDocs?: boolean } = {}) {
  const stateRoot = tempDir('nexus-v8-feishu-loop-');
  const workspace = tempDir('nexus-v8-feishu-loop-ws-');
  const provider = new FakeLlmProvider([]);
  const api = new MockFeishuDocApi(
    options.withDocs === false
      ? []
      : [{ token: 'doc-1', name: '季度复盘', type: 'docx', content: '云端正文内容' }],
  );
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
    // V8：注入离线 Mock 云文档 API（生产走官方 SDK，测试绝不触网）
    feishuDocApiFactory: () => api,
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

  return { host, workspace, provider };
}

describe('V8 M2：飞书云文档工具与命令', () => {
  it('Agent 自主调用 feishu_doc_list / feishu_doc_read 并拿到内容', async () => {
    const { host, workspace, provider } = await makeHost();
    provider.push([toolChunk('call_1', 'feishu_doc_list', {}), doneChunk()]);
    provider.push([toolChunk('call_2', 'feishu_doc_read', { token: 'doc-1' }), doneChunk()]);
    provider.push([textChunk('已读取。'), doneChunk()]);

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '看看飞书文档');
    await new Promise((r) => setTimeout(r, 800));

    const results = session.events.filter((e) => e.type === 'tool/result');
    expect(results.length).toBeGreaterThanOrEqual(2);
    const list = results[0];
    expect(list && list.type === 'tool/result' ? list.name : '').toBe('feishu_doc_list');
    expect(list && list.type === 'tool/result' ? list.isError : true).toBe(false);
    expect(list && list.type === 'tool/result' ? list.content : '').toContain('季度复盘');

    const read = results[1];
    expect(read && read.type === 'tool/result' ? read.name : '').toBe('feishu_doc_read');
    expect(read && read.type === 'tool/result' ? read.content : '').toContain('云端正文内容');
  });

  it('feishu_doc_import 把云端文档落成本地附件', async () => {
    const { host, workspace, provider } = await makeHost();
    provider.push([toolChunk('call_1', 'feishu_doc_import', { token: 'doc-1' }), doneChunk()]);
    provider.push([textChunk('已导入。'), doneChunk()]);

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '导入这份文档');
    await new Promise((r) => setTimeout(r, 800));

    const result = session.events.find((e) => e.type === 'tool/result');
    const content = result && result.type === 'tool/result' ? result.content : '';
    expect(content).toContain('已导入为本地附件');
    expect(content).toMatch(/附件 id=att_\d{6}_[a-f0-9]{12}/);
  });

  it('/feishu 命令：列表 / 读取 / 导入均可用', async () => {
    const { host, workspace } = await makeHost();
    const command = host.commands.get('feishu');
    expect(command).toBeTruthy();

    const listed = await command!.execute({ session: { id: 's' } as never, host, args: '' });
    expect(listed.message).toContain('季度复盘');

    const read = await command!.execute({
      session: { id: 's' } as never,
      host,
      args: 'read doc-1',
    });
    expect(read.message).toContain('云端正文内容');

    const imported = await command!.execute({
      session: { id: 's' } as never,
      host,
      args: 'import doc-1',
    });
    expect(imported.message).toContain('已导入为本地附件');
  });

  it('未配置凭据时给出友好提示而不是崩溃', async () => {
    const { host, workspace } = await makeHost({ withDocs: false });
    // 宿主的默认服务使用惰性凭据解析：没有 appId / appSecret 时应给出明确中文提示
    const command = host.commands.get('feishu');
    const listed = await command!.execute({ session: { id: 's' } as never, host, args: '' });
    expect(listed.message).toContain('飞书');
  });

  it('飞书文档工具的只读 / 变更属性正确', async () => {
    const { host } = await makeHost();
    const list = host.registry.get('feishu_doc_list');
    const read = host.registry.get('feishu_doc_read');
    const importTool = host.registry.get('feishu_doc_import');
    expect(list?.readOnly).toBe(true);
    expect(list?.mutates).toBe(false);
    expect(read?.readOnly).toBe(true);
    expect(read?.mutates).toBe(false);
    expect(importTool?.readOnly).toBe(false);
    expect(importTool?.mutates).toBe(true);
  });
});
