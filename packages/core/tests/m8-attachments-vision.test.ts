import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AttachmentStore } from '../src/attachments/AttachmentStore.js';
import { sniffImage } from '../src/attachments/imageSniff.js';
import { toAnthropicMessages } from '../src/llm/AnthropicProvider.js';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { PathFence } from '../src/sandbox/PathFence.js';
import { toOpenAiMessageForTest } from '../src/llm/OpenAiCompatibleProvider.js';
import { RoutingLlmProvider, textChunk, doneChunk } from './helpers/FakeLlmProvider.js';
import type { LlmStreamRequest } from '../src/llm/types.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/* ------------------------- 测试用图片构造 ------------------------- */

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

function gifBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(16);
  buf.write('GIF89a', 0, 'latin1');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function jpegBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.writeUInt8(0xff, 0);
  buf.writeUInt8(0xd8, 1);
  buf.writeUInt8(0xff, 2);
  buf.writeUInt8(0xc0, 3);
  buf.writeUInt16BE(17, 4);
  buf.writeUInt8(8, 6);
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

function webpBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(24, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8X', 12, 'latin1');
  buf.writeUInt8((width - 1) & 0xff, 24);
  buf.writeUInt8(((width - 1) >> 8) & 0xff, 25);
  buf.writeUInt8(((width - 1) >> 16) & 0xff, 26);
  buf.writeUInt8((height - 1) & 0xff, 27);
  buf.writeUInt8(((height - 1) >> 8) & 0xff, 28);
  buf.writeUInt8(((height - 1) >> 16) & 0xff, 29);
  return buf;
}

/* --------------------------- 魔数嗅探 --------------------------- */

describe('V3 图片魔数嗅探与尺寸解析', () => {
  it('PNG：识别真实格式并解析 IHDR 宽高', () => {
    const sniffed = sniffImage(pngBytes(120, 80));
    expect(sniffed.mime).toBe('image/png');
    expect(sniffed.width).toBe(120);
    expect(sniffed.height).toBe(80);
  });

  it('JPEG：识别真实格式并解析 SOF0 宽高', () => {
    const sniffed = sniffImage(jpegBytes(640, 480));
    expect(sniffed.mime).toBe('image/jpeg');
    expect(sniffed.width).toBe(640);
    expect(sniffed.height).toBe(480);
  });

  it('GIF：识别真实格式并解析逻辑屏宽高', () => {
    const sniffed = sniffImage(gifBytes(32, 16));
    expect(sniffed.mime).toBe('image/gif');
    expect(sniffed.width).toBe(32);
    expect(sniffed.height).toBe(16);
  });

  it('WebP：识别真实格式并解析 VP8X 宽高', () => {
    const sniffed = sniffImage(webpBytes(300, 200));
    expect(sniffed.mime).toBe('image/webp');
    expect(sniffed.width).toBe(300);
    expect(sniffed.height).toBe(200);
  });

  it('伪装成 .png 的非图片文件被魔数校验拦截', () => {
    const fake = Buffer.from('this is definitely not a png file', 'utf8');
    expect(() => sniffImage(fake)).toThrow(/不支持的图片格式或文件已损坏/);
  });
});

/* --------------------------- 附件仓库 --------------------------- */

describe('V3 AttachmentStore', () => {
  it('保存图片后按 att_<YYYYMM>_<sha12> 落盘并可回读', async () => {
    const root = tempDir('nexus-att-');
    const store = new AttachmentStore({ rootDir: root });
    const raw = pngBytes(10, 20);
    const ref = await store.save({ raw, name: 'shot.png' });

    expect(ref.id).toMatch(/^att_\d{6}_[a-f0-9]{12}$/);
    expect(ref.mime).toBe('image/png');
    expect(ref.size).toBe(raw.length);
    expect(ref.width).toBe(10);
    expect(ref.height).toBe(20);
    expect(ref.relPath).toContain(path.basename(ref.id));

    // 元数据 sidecar 与二进制都在 attachments 目录下
    const files = fs.readdirSync(path.join(root, ref.relPath.replace(/\/[^/]+$/, '')));
    expect(files).toContain(`${ref.id}.json`);

    const loaded = await store.get(ref.id);
    expect(loaded.id).toBe(ref.id);
    const bytes = await store.readBytes(ref.id);
    expect(bytes.equals(raw)).toBe(true);
    const b64 = await store.readBase64(ref.id);
    expect(b64.base64).toBe(raw.toString('base64'));
  });

  it('内容相同的图片复用同一 id（去重）', async () => {
    const root = tempDir('nexus-att-');
    const store = new AttachmentStore({ rootDir: root });
    const raw = gifBytes(4, 4);
    const a = await store.save({ raw });
    const b = await store.save({ raw });
    expect(b.id).toBe(a.id);
  });

  it('超过 10 MB 的图片被拒绝', async () => {
    const root = tempDir('nexus-att-');
    const store = new AttachmentStore({ rootDir: root });
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1);
    pngBytes(1, 1).copy(huge, 0);
    await expect(store.save({ raw: huge })).rejects.toThrow(/图片超过单张上限/);
  });

  it('非法附件 id 直接被拒（防路径穿越）', async () => {
    const root = tempDir('nexus-att-');
    const store = new AttachmentStore({ rootDir: root });
    await expect(store.get('../../etc/passwd')).rejects.toThrow(/非法附件 ID/);
    await expect(store.get('att_202601_../etc')).rejects.toThrow(/非法附件 ID/);
    await expect(store.readBytes('not-an-id')).rejects.toThrow(/非法附件 ID/);
  });

  it('不存在但格式合法的 id 返回 404 语义', async () => {
    const root = tempDir('nexus-att-');
    const store = new AttachmentStore({ rootDir: root });
    await expect(store.get('att_202601_abcdef012345')).rejects.toThrow(/附件不存在/);
  });
});

/* ------------------------ 双协议视觉编码 ------------------------ */

describe('V3 双协议多模态消息编码', () => {
  it('OpenAI：带图 user 消息编码为 image_url 内容块数组', () => {
    const msg = toOpenAiMessageForTest({
      role: 'user',
      content: '这是什么',
      images: [{ mime: 'image/png', base64: 'AAAA' }],
    });
    expect(Array.isArray(msg['content'])).toBe(true);
    const parts = msg['content'] as Record<string, unknown>[];
    expect(parts[0]).toEqual({ type: 'text', text: '这是什么' });
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,AAAA' },
    });
  });

  it('OpenAI：无图 user 消息保持字符串 content（兼容纯文本端点）', () => {
    const msg = toOpenAiMessageForTest({ role: 'user', content: '纯文本' });
    expect(msg['content']).toBe('纯文本');
    const empty = toOpenAiMessageForTest({ role: 'user', content: 'x', images: [] });
    expect(empty['content']).toBe('x');
  });

  it('Anthropic：图片块与文本块同组，且 tool_result 排在最前', () => {
    const out = toAnthropicMessages([
      { role: 'user', content: '看图', images: [{ mime: 'image/jpeg', base64: 'BBBB' }] },
      { role: 'tool', toolCallId: 'call_1', content: 'tool 输出' },
    ]);
    expect(out).toHaveLength(1);
    const blocks = out[0]?.['content'] as Record<string, unknown>[];
    expect(blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1' });
    expect(blocks[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' },
    });
    expect(blocks[2]).toEqual({ type: 'text', text: '看图' });
  });

  it('Anthropic：纯文本消息编码为单个 text 块', () => {
    const out = toAnthropicMessages([{ role: 'user', content: '你好' }]);
    expect(out[0]?.['content']).toEqual([{ type: 'text', text: '你好' }]);
  });
});

/* ------------------- 非视觉模型拦截与历史降级 ------------------- */

async function makeHost(stateRoot: string, workspace: string, provider: RoutingLlmProvider) {
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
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
    models: [{ id: 'fake-model', supportsVision: false }],
    enabled: true,
    headers: {},
  });
  return host;
}

describe('V3 非视觉模型友好拦截与历史降级', () => {
  it('当前模型不支持视觉时：消息照常落盘，但不发 LLM 请求并给出引导', async () => {
    const stateRoot = tempDir('nexus-v3-ws-');
    const workspace = tempDir('nexus-v3-wp-');
    const provider = new RoutingLlmProvider(() => [textChunk('不该被调用'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    const ref = await host.attachmentStore.save({ raw: pngBytes(4, 4), name: 'a.png' });
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '看看这张图', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 400));

    // 用户消息与附件完整落盘（不丢输入）
    const userMsg = session.events.find((e) => e.type === 'user/message');
    expect(userMsg && userMsg.type === 'user/message' ? userMsg.attachments.length : 0).toBe(1);
    // 助手给出明确引导
    const assistant = session.events.find((e) => e.type === 'assistant/message');
    expect(assistant && assistant.type === 'assistant/message' ? assistant.content : '').toMatch(
      /未开启或不支持视觉识图/,
    );
    // 绝不向模型发出无效请求
    expect(provider.requests).toHaveLength(0);
    // 轮次正常闭合
    expect(session.events.some((e) => e.type === 'turn/end' && e.reason === 'completed')).toBe(true);
  });

  it('中途切回纯文本模型时，历史图片降级为文本占位且不报错', async () => {
    const stateRoot = tempDir('nexus-v3-ws2-');
    const workspace = tempDir('nexus-v3-wp2-');
    const provider = new RoutingLlmProvider(() => [textChunk('好的'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    // 先用支持视觉的模型发图
    host.config.writeProvider({
      id: 'fake',
      name: 'Fake',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      models: [{ id: 'fake-model', supportsVision: true }],
      enabled: true,
      headers: {},
    });
    const ref = await host.attachmentStore.save({ raw: pngBytes(4, 4), name: 'a.png' });
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '看看这张图', { attachmentIds: [ref.id] });
    await new Promise((r) => setTimeout(r, 400));

    const first = provider.requests[0] as LlmStreamRequest | undefined;
    const firstUser = first?.messages.find((m) => m.role === 'user');
    expect(firstUser?.images?.[0]?.base64).toBeTruthy();

    // 切换到纯文本模型，继续聊代码
    host.config.writeProvider({
      id: 'fake',
      name: 'Fake',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      models: [{ id: 'fake-model', supportsVision: false }],
      enabled: true,
      headers: {},
    });
    await host.submit(session.id, '继续写代码');
    await new Promise((r) => setTimeout(r, 400));

    const second = provider.requests[1] as LlmStreamRequest | undefined;
    const historyUser = second?.messages.find((m) => m.role === 'user');
    expect(historyUser?.content).toMatch(/\[历史图片附件: a\.png \(image\/png\), 当前纯文本模型已省略图像内容\]/);
    expect(historyUser?.images).toBeUndefined();
  });
});

/* --------------------------- PathFence --------------------------- */

describe('V3 PathFence 对附件与通道目录的硬拦截', () => {
  it('read_file / write_file / bash 均无法访问 attachments 与 channels', async () => {
    const stateRoot = tempDir('nexus-fence-');
    const workspace = tempDir('nexus-fence-wp-');
    const fence = new PathFence({ stateRoot, workspaceRoot: workspace });

    const attDir = path.join(stateRoot, 'attachments');
    const chDir = path.join(stateRoot, 'channels');
    expect(fence.checkRead(path.join(attDir, 'x.png'), 'danger-full-access').kind).toBe('deny');
    expect(fence.checkWrite(path.join(attDir, 'x.png'), 'danger-full-access').kind).toBe('deny');
    expect(fence.checkRead(path.join(chDir, 'feishu-bindings.json'), 'danger-full-access').kind).toBe(
      'deny',
    );
    expect(fence.checkWrite(path.join(chDir, 'feishu-bindings.json'), 'danger-full-access').kind).toBe(
      'deny',
    );

    // 软链接别名双前缀同样受保护
    const protectedPaths = fence.protectedPaths;
    expect(protectedPaths.some((p) => p.endsWith('attachments'))).toBe(true);
    expect(protectedPaths.some((p) => p.endsWith('channels'))).toBe(true);
  });
});
