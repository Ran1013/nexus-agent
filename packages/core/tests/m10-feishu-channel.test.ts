import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { MockFeishuTransport } from '../src/channels/feishu/FeishuTransport.js';
import { ChannelManager } from '../src/channels/ChannelManager.js';
import { codeFence, buildApprovalCard, buildResolvedCard } from '../src/channels/feishu/feishuCards.js';
import { splitText } from '../src/channels/feishu/FeishuChannelAdapter.js';
import {
  parseMessageContent,
  parsePostContent,
  parseFeishuCardEvent,
  SdkFeishuTransport,
} from '../src/channels/feishu/SdkFeishuTransport.js';
import { RoutingLlmProvider, textChunk, toolChunk, doneChunk } from './helpers/FakeLlmProvider.js';
import type { LlmProvider } from '../src/llm/types.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const ALLOWED = 'ou_allowed_1';
const OUTSIDER = 'ou_outsider_1';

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

interface HostBundle {
  host: HarnessHost;
  transport: MockFeishuTransport;
  workspace: string;
  stateRoot: string;
}

/** 构造一个注入 Mock 飞书传输层的宿主（完全离线）。 */
async function makeHost(
  options: {
    allowed?: string[];
    provider?: LlmProvider;
    enabled?: boolean;
  } = {},
): Promise<HostBundle> {
  const stateRoot = tempDir('nexus-m3-state-');
  const workspace = tempDir('nexus-m3-ws-');
  const transport = new MockFeishuTransport();

  const provider: LlmProvider =
    options.provider ?? new RoutingLlmProvider(() => [textChunk('模型回复'), doneChunk()]);

  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
    feishuTransportFactory: () => transport,
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'danger-full-access',
    defaultMaxRounds: 5,
  });
  host.config.writeProvider({
    id: 'fake',
    name: 'Fake',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'fake-model', supportsVision: true }],
    enabled: true,
    headers: {},
  });
  host.config.writeChannelsConfig({
    enabled: options.enabled ?? true,
    domain: 'feishu',
    appId: 'cli_test',
    appSecret: 'secret-test',
    allowedOpenIds: options.allowed ?? [ALLOWED],
    defaultWorkspacePath: null,
    notifyChatId: null,
    pushCronResults: true,
    pushGoalUpdates: true,
  });
  return { host, transport, workspace, stateRoot };
}

function feishuAdapter(host: HarnessHost): {
  id: string;
  start?: () => Promise<void>;
  stop?: () => Promise<void>;
  reload?: () => Promise<void>;
  status?: () => { state: string; recentRejectedSenders?: unknown[] };
} {
  const adapter = host.plugins.getChannels().find((c) => c.id === 'feishu');
  if (!adapter) throw new Error('飞书通道未注册');
  return adapter;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** 重新读取会话视图（视图是快照，必须每次重新读取）。 */
function viewOf(host: HarnessHost, sessionId: string): ReturnType<HarnessHost['getSession']> {
  return host.getSession(sessionId);
}

/* --------------------------- 白名单鉴权 --------------------------- */

describe('V3 飞书白名单零信任鉴权', () => {
  it('白名单为空时拒绝一切访问，并记录被拒访问者', async () => {
    const { host, transport } = await makeHost({ allowed: [] });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_1', openId: ALLOWED, text: '你好' });

    // 未创建任何会话
    expect(host.listSessions()).toHaveLength(0);
    const adapter = feishuAdapter(host);
    const status = adapter.status?.();
    expect(status?.recentRejectedSenders?.length).toBe(1);
    // 礼貌回复一次（5 分钟内不再重复）
    expect(transport.sentTexts.some((t) => t.text.includes('未授权访问'))).toBe(true);
  });

  it('非白名单 open_id 被拦截，绝不创建会话或执行指令', async () => {
    const { host, transport } = await makeHost({ allowed: [ALLOWED] });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_2', openId: OUTSIDER, text: '执行命令' });

    expect(host.listSessions()).toHaveLength(0);
    const status = feishuAdapter(host).status?.();
    expect(status?.recentRejectedSenders?.length).toBe(1);
  });

  it('机器人自身消息被静默忽略（防死循环）', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();

    await transport.emitMessage({
      messageId: 'om_bot',
      openId: ALLOWED,
      senderType: 'bot',
      text: '机器人自说自话',
    });

    expect(host.listSessions()).toHaveLength(0);
  });
});

/* --------------------------- 白名单对话 --------------------------- */

describe('V3 飞书白名单文本对话', () => {
  it('白名单用户发消息自动创建会话并进入内核', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_10', openId: ALLOWED, text: '你好' });
    await waitFor(() => host.listSessions().length === 1);

    const sessionId = host.listSessions()[0]!.sessionId;
    expect(sessionId).toBeTruthy();
    await waitFor(() =>
      viewOf(host, sessionId)!.view().messages.some(
        (m) => m.role === 'user' && m.content === '你好',
      ),
    );
  });

  it('同一 messageId 重复投递被幂等去重', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_dup', openId: ALLOWED, text: '重复' });
    await waitFor(() => host.listSessions().length === 1);
    await transport.emitMessage({ messageId: 'om_dup', openId: ALLOWED, text: '重复' });
    await new Promise((r) => setTimeout(r, 300));

    // 仍然只有一个会话、且只有一条用户消息
    expect(host.listSessions()).toHaveLength(1);
    const sessionId = host.listSessions()[0]!.sessionId;
    const userMessages = viewOf(host, sessionId)!.view().messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
  });
});

/* --------------------------- 图片入站 --------------------------- */

describe('V3 飞书图片入站', () => {
  it('飞书发图自动下载入库并作为附件提交', async () => {
    const { host, transport } = await makeHost();
    const raw = pngBytes(12, 9);
    transport.images.set('img_key_1', { buffer: raw, mime: 'image/png' });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({
      messageId: 'om_img',
      openId: ALLOWED,
      msgType: 'image',
      text: '',
      imageKeys: ['img_key_1'],
    });

    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() =>
      viewOf(host, sessionId)!.view().messages.some(
        (m) => m.role === 'user' && m.attachments.length === 1,
      ),
    );
    const userMessage = viewOf(host, sessionId)!
      .view()
      .messages.find((m) => m.role === 'user');
    expect(userMessage?.attachments[0]?.mime).toBe('image/png');
    expect(userMessage?.origin?.channel).toBe('feishu');
    expect(transport.downloaded[0]?.imageKey).toBe('img_key_1');
  });

  it('post 富文本：拼接文本并提取图片', () => {
    const parsed = parsePostContent({
      content: [
        {
          tag: 'div',
          content: [
            { tag: 'text', text: '第一段' },
            { tag: 'text', text: '第二段' },
            { tag: 'img', image_key: 'k1' },
          ],
        },
      ],
    });
    expect(parsed.text).toBe('第一段\n第二段');
    expect(parsed.imageKeys).toEqual(['k1']);
  });

  it('image 类型消息解析出 image_key', () => {
    const parsed = parseMessageContent('image', JSON.stringify({ image_key: 'k9' }));
    expect(parsed.imageKeys).toEqual(['k9']);
  });
});

/* --------------------------- 控制指令 --------------------------- */

describe('V3 飞书远程控制指令', () => {
  it('/new 创建新会话并绑定', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_new', openId: ALLOWED, text: '/new chat 我的会话' });
    await waitFor(() => host.listSessions().length === 1);
    expect(transport.sentTexts.some((t) => t.text.includes('已新建'))).toBe(true);
  });

  it('/sessions 列出最近会话', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();
    await transport.emitMessage({ messageId: 'om_s1', openId: ALLOWED, text: '第一条' });
    await waitFor(() => host.listSessions().length === 1);

    await transport.emitMessage({ messageId: 'om_s2', openId: ALLOWED, text: '/sessions' });
    await waitFor(() => transport.sentTexts.some((t) => t.text.includes('最近会话')));
  });

  it('/use <前缀> 切换到已有本地会话，手机与电脑共享同一会话', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();

    // 先在本地创建一个会话
    const local = await host.createSession({ mode: 'chat', title: '本地会话' });

    await transport.emitMessage({
      messageId: 'om_use',
      openId: ALLOWED,
      text: `/use ${local.id.slice(0, 8)}`,
    });
    await waitFor(() => transport.sentTexts.some((t) => t.text.includes('已切换到会话')));

    // 之后飞书消息进入这个本地会话
    await transport.emitMessage({ messageId: 'om_use2', openId: ALLOWED, text: '接着聊' });
    await waitFor(() =>
      local.events.some((e) => e.type === 'user/message' && e.content === '接着聊'),
    );
    expect(host.listSessions()).toHaveLength(1);
  });

  it('/status 返回当前会话状态', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();
    await transport.emitMessage({ messageId: 'om_st', openId: ALLOWED, text: '先建会话' });
    await waitFor(() => host.listSessions().length === 1);

    await transport.emitMessage({ messageId: 'om_st2', openId: ALLOWED, text: '/status' });
    await waitFor(() => transport.sentTexts.some((t) => t.text.includes('权限预设')));
  });

  it('/stop 中止正在运行的轮次', async () => {
    let release: (() => void) | undefined;
    let entered = false;
    // 阻塞式 provider：模型一直不返回，用于验证 /stop 能中止运行中的轮次
    const blockingProvider: LlmProvider = {
      id: 'blocking',
      async *streamChat(_req, signal) {
        entered = true;
        await new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield textChunk('迟到的回复');
        yield doneChunk();
      },
    };
    const { host, transport } = await makeHost({ provider: blockingProvider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_run', openId: ALLOWED, text: '开始跑' });
    await waitFor(() => host.listSessions().length === 1);
    await waitFor(() => entered);

    await transport.emitMessage({ messageId: 'om_stop', openId: ALLOWED, text: '/stop' });
    await waitFor(() => transport.sentTexts.some((t) => t.text.includes('中止')));
    release?.();
  });
});

/* --------------------------- 双端同步审批 --------------------------- */

describe('V3 高危操作双端同步审批', () => {
  it('飞书点卡片批准后唤醒被挂起的工具执行', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      if (last?.content.includes('跑危险命令')) {
        return [toolChunk('c1', 'bash', { cmd: 'rm -rf /tmp/xxx' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_ap1', openId: ALLOWED, text: '跑危险命令' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval !== null);

    // 飞书收到审批卡片
    await waitFor(() => transport.sentCards.length === 1);
    const card = transport.sentCards[0]?.card as Record<string, unknown>;
    const elements = card['elements'] as Record<string, unknown>[];
    const action = elements.find((e) => e['tag'] === 'action') as Record<string, unknown>;
    const buttons = action['actions'] as Record<string, unknown>[];
    const approve = buttons[0]?.['value'] as Record<string, unknown>;
    expect(approve['nexusAction']).toBe('approval');
    expect(approve['decision']).toBe('allowed-once');

    const approvalId = viewOf(host, sessionId)!.view().pendingApproval!.approvalId;
    // 模拟飞书点击卡片
    await transport.emitCardAction({
      action: 'approval',
      approvalId,
      sessionId,
      decision: 'allowed-once',
      openId: ALLOWED,
      chatId: 'oc_chat_1',
    });

    // 审批被裁决，工具继续执行
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval === null);
    await waitFor(() => transport.cardUpdates.length === 1);
    const resolved = transport.cardUpdates[0]?.card as Record<string, unknown>;
    const header = resolved['header'] as Record<string, unknown>;
    expect(String((header['title'] as Record<string, unknown>)['content'])).toContain('已批准');
  });

  it('本地端先批准后，飞书卡片同步闭合且飞书再点无效', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      if (last?.content.includes('跑危险命令2')) {
        return [toolChunk('c2', 'bash', { cmd: 'rm -rf /tmp/yyy' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_ap2', openId: ALLOWED, text: '跑危险命令2' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval !== null);
    await waitFor(() => transport.sentCards.length === 1);
    const approvalId = viewOf(host, sessionId)!.view().pendingApproval!.approvalId;

    // 本地端先批准
    const localOk = await host.decideApproval(sessionId, approvalId, 'allowed-once');
    expect(localOk).toBe(true);

    // 飞书卡片同步闭合
    await waitFor(() => transport.cardUpdates.length === 1);
    const resolved = transport.cardUpdates[0]?.card as Record<string, unknown>;
    const header = resolved['header'] as Record<string, unknown>;
    expect(String((header['title'] as Record<string, unknown>)['content'])).toContain('已批准');

    // 飞书再点一次无效（单胜者）
    const second = await host.decideApproval(sessionId, approvalId, 'rejected');
    expect(second).toBe(false);
  });

  it('非白名单用户在群里点审批卡被拒绝', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      if (last?.content.includes('跑危险命令3')) {
        return [toolChunk('c3', 'bash', { cmd: 'rm -rf /tmp/zzz' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_ap3', openId: ALLOWED, text: '跑危险命令3' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval !== null);
    const approvalId = viewOf(host, sessionId)!.view().pendingApproval!.approvalId;

    // 外人以白名单之外的 open_id 点卡片
    await transport.emitCardAction({
      action: 'approval',
      approvalId,
      sessionId,
      decision: 'allowed-once',
      openId: OUTSIDER,
      chatId: 'oc_chat_1',
    });

    // 审批仍在挂起
    expect(viewOf(host, sessionId)!.view().pendingApproval).not.toBeNull();
    expect(transport.sentTexts.some((t) => t.text.includes('未授权访问'))).toBe(true);
  });
});

/* --------------------------- 主动推送 --------------------------- */

describe('V3 飞书主动推送', () => {
  it('Cron 任务完成后主动推送摘要', async () => {
    const provider = new RoutingLlmProvider(() => [textChunk('定时任务已完成'), doneChunk()]);
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    // 绑定一个会话（Cron 会话），使推送有明确目标
    await transport.emitMessage({ messageId: 'om_cron', openId: ALLOWED, text: '建个会话' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;

    await host.cron.upsert({
      id: 'cron_push',
      name: '推送测试',
      cronExpr: '0 0 1 1 *',
      prompt: '执行任务',
      workspacePath: null,
      sessionId,
      permissionPreset: 'read-only',
      enabled: true,
    });
    await host.cron.runNow('cron_push');

    await waitFor(() =>
      transport.sentCards.some((c) => JSON.stringify(c.card).includes('定时任务已完成')),
    );
  });
});

/* --------------------------- 卡片与围栏 --------------------------- */

describe('V3 飞书卡片构造', () => {
  it('命令内含反引号时动态加长代码围栏，防提示逃逸', () => {
    const fenced = codeFence('echo ```rm -rf /```');
    const fenceLine = fenced.split('\n')[0] ?? '';
    expect(fenceLine.length).toBeGreaterThanOrEqual(4);
    expect(fenced).not.toContain('\n```\nrm -rf');
  });

  it('审批卡片必含待执行内容、拦截原因与超时说明三要素', () => {
    const card = buildApprovalCard({
      sessionTitle: '会话',
      approvalId: 'abc12345-rest',
      toolName: 'bash',
      reason: '高危命令',
      target: 'rm -rf /tmp/x',
    });
    const text = JSON.stringify(card);
    expect(text).toContain('rm -rf /tmp/x');
    expect(text).toContain('高危命令');
    expect(text).toContain('5 分钟');
    expect(text).toContain('/approve abc12345');
  });

  it('已裁决卡片不再包含任何按钮', () => {
    const card = buildResolvedCard({ decision: 'rejected', source: '飞书' });
    const text = JSON.stringify(card);
    expect(text).toContain('已拒绝');
    expect(text).not.toContain('"tag":"button"');
  });

  it('超长文本按换行边界安全分片', () => {
    const long = Array.from({ length: 500 }, (_, i) => `第 ${i} 行内容`).join('\n');
    const chunks = splitText(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(3500);
  });
});

/* --------------------------- ChannelManager --------------------------- */

describe('V3 ChannelManager', () => {
  it('start / stop 幂等且异常被隔离，绝不影响内核', async () => {
    const { host } = await makeHost();
    const manager = new ChannelManager({ plugins: host.plugins });
    await manager.start();
    await manager.start();
    const statuses = manager.listStatuses();
    expect(statuses.some((s) => s.id === 'feishu')).toBe(true);
    await manager.stop();
  });

  it('HarnessHost.create() 绝不默认建立外网连接', async () => {
    const { host, transport } = await makeHost();
    // 未显式 start 时，传输层必须仍是未连接状态
    expect(transport.connected).toBe(false);
    const status = feishuAdapter(host).status?.();
    expect(status?.state).toBe('disabled');
  });
});

/* ------------------- V3 一审 P0-2：飞书审批卡片端到端闭环 ------------------- */

describe('V3 一审 P0-2：飞书卡片回调闭环（sessionId + Card v2 字段）', () => {
  it('审批卡片的按钮 value 必带 sessionId（长连接回调不会回传会话上下文）', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      // 只在「还没有工具结果」时请求危险命令：审批放行后模型必须正常收尾，
      // 否则会再次请求同一条命令并产生新的待审批，掩盖审批的真实效果。
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResult && last?.content.includes('跑危险命令A')) {
        return [toolChunk('cA', 'bash', { cmd: 'rm -rf /tmp/aaa' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_a', openId: ALLOWED, text: '跑危险命令A' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval !== null);
    await waitFor(() => transport.sentCards.length === 1);

    const card = transport.sentCards[0]?.card as Record<string, unknown>;
    const elements = card['elements'] as Record<string, unknown>[];
    const action = elements.find((e) => e['tag'] === 'action') as Record<string, unknown>;
    const buttons = action['actions'] as Record<string, unknown>[];
    for (const button of buttons) {
      const value = button['value'] as Record<string, unknown>;
      expect(value['sessionId']).toBe(sessionId);
      expect(value['approvalId']).toBeTruthy();
    }
  });

  it('真实飞书 card.action.trigger（v2 结构）端到端放行审批并闭合卡片', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      // 只在「还没有工具结果」时请求危险命令：审批放行后模型必须正常收尾，
      // 否则会再次请求同一条命令并产生新的待审批，掩盖审批的真实效果。
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResult && last?.content.includes('跑危险命令B')) {
        return [toolChunk('cB', 'bash', { cmd: 'rm -rf /tmp/bbb' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_b', openId: ALLOWED, text: '跑危险命令B' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval !== null);
    await waitFor(() => transport.sentCards.length === 1);

    // 从真实发出的卡片 JSON 里取出按钮 value
    const card = transport.sentCards[0]?.card as Record<string, unknown>;
    const elements = card['elements'] as Record<string, unknown>[];
    const action = elements.find((e) => e['tag'] === 'action') as Record<string, unknown>;
    const buttons = action['actions'] as Record<string, unknown>[];
    const buttonValue = (buttons[0]?.['value'] ?? {}) as Record<string, unknown>;

    // 构造飞书 Card v2 长连接的真实事件结构并解析
    const parsed = parseFeishuCardEvent({
      operator: { open_id: ALLOWED },
      context: { open_chat_id: 'oc_1', open_message_id: 'om_card_1' },
      action: { value: buttonValue },
    });
    expect(parsed.openId).toBe(ALLOWED);
    expect(parsed.chatId).toBe('oc_1');
    expect(parsed.messageId).toBe('om_card_1');
    expect(parsed.sessionId).toBe(sessionId);
    expect(parsed.approvalId).toBeTruthy();
    expect(parsed.decision).toBe('allowed-once');

    // 用解析结果驱动真实的卡片回调处理
    await transport.emitCardAction(parsed);

    // 审批真实放行
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval === null);
    // 卡片状态更新为已批准
    await waitFor(() => transport.cardUpdates.length === 1);
    const resolved = transport.cardUpdates[0]?.card as Record<string, unknown>;
    const header = resolved['header'] as Record<string, unknown>;
    expect(String((header['title'] as Record<string, unknown>)['content'])).toContain('已批准');
  });

  it('卡片回调缺少 sessionId 时能用 approvalId 反查会话（兜底）', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      // 只在「还没有工具结果」时请求危险命令：审批放行后模型必须正常收尾，
      // 否则会再次请求同一条命令并产生新的待审批，掩盖审批的真实效果。
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResult && last?.content.includes('跑危险命令C')) {
        return [toolChunk('cC', 'bash', { cmd: 'rm -rf /tmp/ccc' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    await transport.emitMessage({ messageId: 'om_c', openId: ALLOWED, text: '跑危险命令C' });
    await waitFor(() => host.listSessions().length === 1);
    const sessionId = host.listSessions()[0]!.sessionId;
    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval !== null);
    const approvalId = viewOf(host, sessionId)!.view().pendingApproval!.approvalId;

    // 故意不带 sessionId
    await transport.emitCardAction({
      action: 'approval',
      approvalId,
      decision: 'allowed-once',
      openId: ALLOWED,
      chatId: 'oc_chat_1',
    });

    await waitFor(() => viewOf(host, sessionId)!.view().pendingApproval === null);
  });

  it('parseFeishuCardEvent 兼容旧版顶层字段结构', () => {
    const parsed = parseFeishuCardEvent({
      open_id: 'ou_old',
      chat_id: 'oc_old',
      open_message_id: 'om_old',
      action: { value: { nexusAction: 'approval', approvalId: 'a1', decision: 'rejected' } },
    });
    expect(parsed.openId).toBe('ou_old');
    expect(parsed.chatId).toBe('oc_old');
    expect(parsed.messageId).toBe('om_old');
    expect(parsed.action).toBe('approval');
    expect(parsed.approvalId).toBe('a1');
    expect(parsed.decision).toBe('rejected');
  });

  it('downloadMessageImage 调用 im.v1.messageResource.get（不是 image.get）', async () => {
    const calls: { image: unknown; messageResource: unknown } = { image: [], messageResource: [] };
    const fakeClient = {
      im: {
        v1: {
          image: {
            get: async (payload: unknown) => {
              calls.image = payload;
              throw new Error('不应调用 image.get');
            },
          },
          messageResource: {
            get: async (payload: unknown) => {
              calls.messageResource = payload;
              const buf = Buffer.from('PNGDATA');
              return {
                getReadableStream: () =>
                  (async function* () {
                    yield new Uint8Array(buf);
                  })(),
              };
            },
          },
        },
      },
    };

    const transport = new SdkFeishuTransport({
      appId: 'cli_test',
      appSecret: 'secret',
      domain: 'feishu',
      clientFactory: () => fakeClient as never,
    });
    // 直接注入 client（不走 connect，避免真实长连接）
    (transport as unknown as { client: unknown }).client = fakeClient;

    const result = await transport.downloadMessageImage('om_msg_1', 'img_v2');
    expect(result.buffer.toString('utf8')).toBe('PNGDATA');
    expect(calls.image).toEqual([]);
    expect(calls.messageResource).toEqual({
      path: { message_id: 'om_msg_1', file_key: 'img_v2' },
      params: { type: 'image' },
    });
  });
});

/* ------------------- V3 一审 P1-2：飞书路由与通知边界 ------------------- */

describe('V3 一审 P1-2：飞书多会话审批路由与通知边界', () => {
  it('oc_chat_2 的 /approve 只批准自己的会话，闭合卡片来源为 feishu', async () => {
    const provider = new RoutingLlmProvider((req) => {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      // 只在「还没有工具结果」时请求危险命令：审批放行后模型必须正常收尾，
      // 否则会再次请求同一条命令并产生新的待审批，掩盖 /approve 的真实效果。
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResult && String(last?.content ?? '').includes('危险命令')) {
        return [toolChunk('cX', 'bash', { cmd: 'rm -rf /tmp/xxx' }), doneChunk()];
      }
      return [textChunk('好的'), doneChunk()];
    });
    const { host, transport } = await makeHost({ provider });
    await feishuAdapter(host).start?.();

    // 两个不同的 chat 各自绑定一个会话
    await transport.emitMessage({ messageId: 'om_1', openId: ALLOWED, chatId: 'oc_chat_1', text: '第一个会话' });
    await waitFor(() => host.listSessions().length === 1);
    await transport.emitMessage({ messageId: 'om_2', openId: ALLOWED, chatId: 'oc_chat_2', text: '第二个会话' });
    await waitFor(() => host.listSessions().length === 2);

    const session1 = host.listSessions()[0]!.sessionId;
    const session2 = host.listSessions()[1]!.sessionId;

    // 让 oc_chat_2 的会话进入待审批
    await transport.emitMessage({
      messageId: 'om_3',
      openId: ALLOWED,
      chatId: 'oc_chat_2',
      text: '跑危险命令',
    });
    await waitFor(() => {
      const pending = viewOf(host, session2)?.view().pendingApproval;
      return Boolean(pending);
    });
    const approvalId = viewOf(host, session2)!.view().pendingApproval!.approvalId;
    const shortId = approvalId.slice(0, 8);

    // oc_chat_2 发出 /approve
    await transport.emitMessage({
      messageId: 'om_4',
      openId: ALLOWED,
      chatId: 'oc_chat_2',
      text: `/approve ${shortId}`,
    });
    await waitFor(() => viewOf(host, session2)!.view().pendingApproval === null);

    // 只有 session2 被裁决，session1 不受影响
    expect(viewOf(host, session2)!.view().pendingApproval).toBeNull();

    // 闭合卡片的来源必须是 feishu，而不是 local
    await waitFor(() => transport.cardUpdates.length >= 1);
    const resolvedText = JSON.stringify(transport.cardUpdates[0]?.card);
    expect(resolvedText).toContain('feishu');
    expect(resolvedText).not.toContain('（来源：local）');
  });

  it('/approve 不带前缀时用法提示不出现双斜杠', async () => {
    const { host, transport } = await makeHost();
    await feishuAdapter(host).start?.();
    await transport.emitMessage({ messageId: 'om_usage', openId: ALLOWED, text: '/approve' });
    await waitFor(() => transport.sentTexts.some((t) => t.text.includes('用法：')));
    const usage = transport.sentTexts.find((t) => t.text.includes('用法：'))!;
    expect(usage.text).toContain('用法：/approve <approvalId 前缀>');
    expect(usage.text).not.toContain('//approve');
  });

  it('未绑定飞书的纯本地会话：user 对话绝不误推送给白名单成员', async () => {
    const provider = new RoutingLlmProvider(() => [textChunk('本地回复内容'), doneChunk()]);
    const { host, transport } = await makeHost({ provider, allowed: ['ou_admin'] });
    await feishuAdapter(host).start?.();

    // 纯本地会话（未绑定任何飞书 chat）
    const local = await host.createSession({ mode: 'chat', title: '本地会话' });
    await host.submit(local.id, '本地提问');
    await waitFor(() =>
      local.events.some((e) => e.type === 'assistant/message'),
    );
    await new Promise((r) => setTimeout(r, 400));

    // 绝不能向 ou_admin 发任何消息
    const pushedToAdmin = transport.sentTexts.some(
      (t) => t.target.receiveIdType === 'open_id' && t.target.receiveId === 'ou_admin',
    );
    const pushedByCard = transport.sentCards.some(
      (c) => c.target.receiveIdType === 'open_id' && c.target.receiveId === 'ou_admin',
    );
    expect(pushedToAdmin).toBe(false);
    expect(pushedByCard).toBe(false);
    // 也不该有任何文本被发出去
    expect(transport.sentTexts).toHaveLength(0);
    expect(transport.sentCards).toHaveLength(0);
  });

  it('未绑定飞书的纯本地会话：cron 任务仍正常主动推送给白名单成员', async () => {
    const provider = new RoutingLlmProvider(() => [textChunk('定时任务已完成'), doneChunk()]);
    const { host, transport } = await makeHost({ provider, allowed: ['ou_admin'] });
    await feishuAdapter(host).start?.();

    const local = await host.createSession({ mode: 'chat', title: '本地会话' });
    await host.cron.upsert({
      id: 'cron_push_2',
      name: '推送测试2',
      cronExpr: '0 0 1 1 *',
      prompt: '执行任务',
      workspacePath: null,
      sessionId: local.id,
      permissionPreset: 'read-only',
      enabled: true,
    });
    await host.cron.runNow('cron_push_2');

    await waitFor(() =>
      transport.sentCards.some(
        (c) => c.target.receiveIdType === 'open_id' && c.target.receiveId === 'ou_admin',
      ),
    );
  });
});
