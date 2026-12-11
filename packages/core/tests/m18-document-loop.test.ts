import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { FakeLlmProvider, textChunk, doneChunk, toolChunk } from './helpers/FakeLlmProvider.js';
import { buildPdf, buildDocx } from './helpers/zipBuilder.js';
import type { LlmStreamChunk, LlmStreamRequest } from '../src/llm/types.js';

/**
 * V6 M2：文档附件的模型闭环。
 *
 * 红线覆盖：纯文档消息在纯文本模型上 100% 放行（不被非视觉拦截）、
 * 图片 + 文档混传仍然拦截、短文档整段注入、长文档只给 2,000 字预览并引导
 * 模型用 `read_attachment` 分页 / 检索。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function pngBytes(width: number, height: number): Buffer {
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

/** 建立一个隔离的宿主（纯文本模型 + 可编排假模型）。 */
async function makeHost(options: { supportsVision?: boolean; script?: LlmStreamChunk[][] } = {}) {
  const stateRoot = tempDir('nexus-v6-loop-state-');
  const workspace = tempDir('nexus-v6-loop-ws-');
  const script: LlmStreamChunk[][] = options.script ?? [[textChunk('好的'), doneChunk()]];
  const provider = new FakeLlmProvider(script);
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
    models: [{ id: 'fake-model', supportsVision: options.supportsVision ?? false }],
    enabled: true,
    headers: {},
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'workspace-write',
    defaultMaxRounds: 5,
  });
  return { host, workspace, provider, script };
}

/** 取出最后一次请求里的 user 消息正文。 */
function lastUserContent(requests: LlmStreamRequest[]): string {
  const req = requests[requests.length - 1];
  if (!req) return '';
  const user = [...req.messages].reverse().find((m) => m.role === 'user');
  return user?.content ?? '';
}

describe('V6 M2：文档附件与模型闭环', () => {
  it('纯文本模型携带 PDF 文档：100% 正常请求，绝不被非视觉拦截', async () => {
    const { host, workspace, provider } = await makeHost();
    const pdf = buildPdf(['季度营收增长 12%'], { pageCount: 1 });
    const ref = await host.attachmentStore.save({ raw: pdf, name: 'report.pdf' });
    expect(ref.kind).toBe('document');

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '总结这份报告', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 500));

    // 绝不触发非视觉拦截
    expect(provider.requests.length).toBeGreaterThan(0);
    const assistant = session.events.find((e) => e.type === 'assistant/message');
    expect(assistant && assistant.type === 'assistant/message' ? assistant.content : '').not.toMatch(
      /未开启或不支持视觉识图/,
    );
    // 文档正文整段进入模型上下文
    const content = lastUserContent(provider.requests);
    expect(content).toContain('<nexus_attachment');
    expect(content).toContain('季度营收增长 12%');
    expect(content).toContain(`id="${ref.id}"`);
  });

  it('纯文本模型携带 DOCX 文档：段落与表格正文进入上下文', async () => {
    const { host, workspace, provider } = await makeHost();
    const docx = buildDocx({ paragraphs: ['项目周报'], table: [['模块', '进度']] });
    const ref = await host.attachmentStore.save({ raw: docx, name: 'weekly.docx' });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '读一下', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 500));

    const content = lastUserContent(provider.requests);
    expect(content).toContain('项目周报');
    expect(content).toContain('模块 | 进度');
  });

  it('图片 + 文档混传给纯文本模型：仍然走非视觉拦截（图片无法识图）', async () => {
    const { host, workspace, provider } = await makeHost();
    const pdf = buildPdf(['正文'], { pageCount: 1 });
    const docRef = await host.attachmentStore.save({ raw: pdf, name: 'a.pdf' });
    const imgRef = await host.attachmentStore.save({ raw: pngBytes(4, 4), name: 'a.png' });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '看看', { attachmentIds: [docRef.id, imgRef.id] });
    await new Promise((r) => setTimeout(r, 500));

    expect(provider.requests.length).toBe(0);
    const assistant = session.events.find((e) => e.type === 'assistant/message');
    expect(assistant && assistant.type === 'assistant/message' ? assistant.content : '').toMatch(
      /未开启或不支持视觉识图/,
    );
  });

  it('短文档：正文整段注入（不超过 12,000 字符）', async () => {
    const { host, workspace, provider } = await makeHost();
    const body = Array.from({ length: 20 }, (_, i) => `短文档第 ${i + 1} 行`).join('\n');
    const ref = await host.attachmentStore.save({ raw: Buffer.from(body, 'utf8'), name: 'short.txt' });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '读', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 500));

    const content = lastUserContent(provider.requests);
    expect(content).toContain('短文档第 20 行');
    expect(content).not.toContain('read_attachment(attachmentId');
    expect(content).toContain('chars=');
  });

  it('长文档：只注入 2,000 字预览并引导模型用 read_attachment 分页', async () => {
    const { host, workspace, provider } = await makeHost({
      script: [
        [textChunk('我先读开头'), doneChunk()],
      ],
    });
    const body = Array.from({ length: 4000 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
    const ref = await host.attachmentStore.save({ raw: Buffer.from(body, 'utf8'), name: 'long.txt' });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '读全文', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 500));

    const content = lastUserContent(provider.requests);
    expect(content).toContain('【前 2000 字符预览】');
    expect(content).toContain(`read_attachment(attachmentId="${ref.id}")`);
    // 预览之外的内容绝不整段塞进上下文
    expect(content).not.toContain('第 3999 行内容');
  });

  it('长文档：模型调用 read_attachment 可按 offset 分页读到后续内容', async () => {
    const body = Array.from({ length: 4000 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
    const { host, workspace, script } = await makeHost({
      script: [
        [toolChunk('call_1', 'read_attachment', { attachmentId: 'pending', offset: 2000, limit: 40 }), doneChunk()],
        [textChunk('读到了后续内容'), doneChunk()],
      ],
    });
    const ref = await host.attachmentStore.save({ raw: Buffer.from(body, 'utf8'), name: 'long.txt' });
    // 用真实附件 id 替换脚本里的占位符
    script[0]![0] = toolChunk('call_1', 'read_attachment', {
      attachmentId: ref.id,
      offset: 2000,
      limit: 40,
    });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '读全文', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 800));

    const toolResults = session.events.filter((e) => e.type === 'tool/result');
    expect(toolResults.length).toBeGreaterThan(0);
    const first = toolResults[0];
    expect(first && first.type === 'tool/result' ? first.name : '').toBe('read_attachment');
    expect(first && first.type === 'tool/result' ? first.isError : true).toBe(false);
    const resultContent = first && first.type === 'tool/result' ? first.content : '';
    expect(resultContent).toContain('片段 2000-');
    expect(resultContent).toContain('nextOffset');
  });

  it('长文档：模型调用 read_attachment 可用 query 检索关键词', async () => {
    const body = ['alpha', 'needle here', 'beta', 'another needle line'].join('\n');
    const { host, workspace, script } = await makeHost({
      script: [
        [toolChunk('call_1', 'read_attachment', { attachmentId: 'pending', query: 'needle' }), doneChunk()],
        [textChunk('找到了'), doneChunk()],
      ],
    });
    const ref = await host.attachmentStore.save({ raw: Buffer.from(body, 'utf8'), name: 'notes.txt' });
    script[0]![0] = toolChunk('call_1', 'read_attachment', {
      attachmentId: ref.id,
      query: 'needle',
    });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '找关键词', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 800));

    const toolResults = session.events.filter((e) => e.type === 'tool/result');
    const first = toolResults[0];
    const content = first && first.type === 'tool/result' ? first.content : '';
    expect(content).toContain('needle here');
    expect(content).toContain('another needle line');
    expect(content).toContain('L2');
    expect(content).toContain('L4');
  });
});
