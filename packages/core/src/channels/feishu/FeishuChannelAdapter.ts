import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DOCUMENT_BYTES,
  type ApprovalDecision,
  type FeishuChannelConfig,
  type MessageOrigin,
  type SessionView,
} from '@nexus/protocol';
import type { ChannelAdapter, ChannelStatusSnapshot } from '../../plugins/types.js';
import type { Session } from '../../host/Session.js';
import type { PendingApproval } from '../../approval/ApprovalService.js';
import type { AttachmentStore } from '../../attachments/AttachmentStore.js';
import type {
  FeishuCardAction,
  FeishuInboundMessage,
  FeishuTarget,
  FeishuTransport,
} from './FeishuTransport.js';
import {
  buildApprovalCard,
  buildResolvedCard,
  buildTextCard,
  previewTargetOf,
} from './feishuCards.js';

/**
 * 飞书通道适配器需要宿主提供的能力（窄接口，便于测试注入）。
 */
export interface FeishuChannelHost {
  submit(
    sessionId: string,
    content: string,
    options?: { attachmentIds?: string[]; origin?: MessageOrigin },
  ): Promise<void>;
  createSession(options: {
    mode: 'chat' | 'build';
    workspacePath?: string;
    title?: string;
  }): Promise<Session>;
  stopSession(sessionId: string): Promise<boolean>;
  decideApproval(
    sessionId: string,
    approvalId: string,
    decision: 'allowed-once' | 'rejected',
    note?: string,
    source?: 'local' | 'feishu' | 'system',
  ): Promise<boolean>;
  listSessions(): SessionView[];
  getSession(sessionId: string): Session | undefined;
  attachmentStore: AttachmentStore;
}

export interface FeishuChannelAdapterOptions {
  host: FeishuChannelHost;
  /**
   * 传输层工厂。每次 `start()` 时按当前配置创建，
   * 保证配置热更新（reload）后使用的是新凭据。
   */
  transportFactory: (config: FeishuChannelConfig) => FeishuTransport;
  /** 读取当前飞书配置（每次调用重新读取，保证配置热更新立即生效）。 */
  getConfig: () => FeishuChannelConfig;
  /** 绑定表文件路径。 */
  bindingsFile: string;
  /** 被拒绝访问者的礼貌回复节流窗口（毫秒）。 */
  rejectReplyIntervalMs?: number;
}

/** 飞书会话绑定表。 */
interface FeishuBindings {
  bindings: Record<string, { sessionId: string; updatedAt: string }>;
}

/** 已处理消息 id 的 LRU 容量。 */
const MESSAGE_LRU_CAPACITY = 1000;
/** V8：飞书聊天直收文件的体积上限（20 MB，与文档附件一致）。 */
export const MAX_FEISHU_FILE_BYTES = MAX_DOCUMENT_BYTES;
/** 被拒访问者记录保留条数。 */
const REJECTED_SENDER_CAPACITY = 10;

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly id = 'feishu';

  private readonly options: FeishuChannelAdapterOptions;
  private transport?: FeishuTransport;
  private readonly processedMessages = new Set<string>();
  /** 消息 id -> 处理顺序（用于 LRU 淘汰）。 */
  private messageOrder: string[] = [];
  private readonly rejectedSenders: { senderId: string; name?: string; rejectedAt: string }[] = [];
  /** 最近一次对某个 open_id 的礼貌回复时间（5 分钟最多一次）。 */
  private readonly lastRejectReply = new Map<string, number>();
  /** approvalId -> { chatId, cardMessageId } */
  private readonly approvalCards = new Map<string, { chatId: string; cardMessageId: string }>();
  /** sessionId -> chatId */
  private readonly sessionChat = new Map<string, string>();
  /** chatId -> sessionId */
  private readonly chatSession = new Map<string, string>();

  private state: ChannelStatusSnapshot['state'] = 'disabled';
  private lastConnectedAt: string | null = null;
  private lastError: string | null = null;
  private started = false;

  constructor(options: FeishuChannelAdapterOptions) {
    this.options = options;
  }

  /* --------------------------- 生命周期 --------------------------- */

  async start(): Promise<void> {
    const config = this.options.getConfig();
    if (!config.enabled) {
      this.state = 'disabled';
      this.emitStatus();
      return;
    }
    if (this.started) return;

    this.state = 'connecting';
    this.emitStatus();
    try {
      this.transport = this.options.transportFactory(config);
      await this.transport.connect({
        onMessage: (message) => this.handleInboundMessage(message),
        onCardAction: (action) => this.handleCardAction(action),
        onStateChange: (state, error) => {
          if (state === 'connected') {
            this.state = 'connected';
            this.lastConnectedAt = new Date().toISOString();
            this.lastError = null;
          } else if (state === 'connecting') {
            this.state = 'connecting';
          } else {
            this.state = 'error';
            this.lastError = error ?? '连接失败';
          }
          this.emitStatus();
        },
      });
      await this.loadBindings();
      this.started = true;
      this.state = 'connected';
      this.lastConnectedAt = new Date().toISOString();
      this.emitStatus();
    } catch (err) {
      this.state = 'error';
      this.lastError = (err as Error).message;
      this.emitStatus();
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    try {
      await this.requireTransport().disconnect();
    } catch {
      /* 断开失败不影响内核 */
    }
    this.state = 'disabled';
    this.emitStatus();
  }

  async reload(): Promise<void> {
    await this.stop();
    await this.start();
  }

  status(): ChannelStatusSnapshot {
    const config = this.options.getConfig();
    return {
      id: this.id,
      enabled: config.enabled,
      state: config.enabled ? this.state : 'disabled',
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      boundSessions: this.chatSession.size,
      recentRejectedSenders: [...this.rejectedSenders],
    };
  }

  /**
   * 校验凭据有效性（「测试连接」按钮用）。
   * 未连接时也可用：按当前配置临时创建一个传输层做探测。
   */
  async probeAuth(): Promise<{ ok: boolean; botName?: string; error?: string }> {
    const config = this.options.getConfig();
    if (!config.appId || !config.appSecret) {
      return { ok: false, error: 'App ID 或 App Secret 未配置' };
    }
    try {
      const transport = this.transport ?? this.options.transportFactory(config);
      return await transport.probeAuth();
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /* --------------------------- 绑定表 --------------------------- */

  private async loadBindings(): Promise<void> {
    try {
      const raw = await fsp.readFile(this.options.bindingsFile, 'utf8');
      const parsed = JSON.parse(raw) as FeishuBindings;
      for (const [chatId, binding] of Object.entries(parsed.bindings ?? {})) {
        this.chatSession.set(chatId, binding.sessionId);
        this.sessionChat.set(binding.sessionId, chatId);
      }
    } catch {
      /* 绑定表不存在或损坏时按空表处理 */
    }
  }

  private async saveBindings(): Promise<void> {
    const bindings: FeishuBindings = { bindings: {} };
    for (const [chatId, sessionId] of this.chatSession) {
      bindings.bindings[chatId] = { sessionId, updatedAt: new Date().toISOString() };
    }
    await fsp.mkdir(path.dirname(this.options.bindingsFile), { recursive: true });
    const tmp = `${this.options.bindingsFile}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, `${JSON.stringify(bindings, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, this.options.bindingsFile);
  }

  /* --------------------------- 入站消息 --------------------------- */

  private async handleInboundMessage(message: FeishuInboundMessage): Promise<void> {
    // 幂等去重：同一 messageId 重复投递直接忽略
    if (this.processedMessages.has(message.messageId)) return;
    this.rememberMessage(message.messageId);

    // 机器人自身消息直接忽略，防止死循环
    if (message.senderType !== 'user') return;

    const config = this.options.getConfig();
    if (!this.isAllowed(config, message.openId)) {
      await this.rejectUnauthorized(config, message);
      return;
    }

    const text = message.text.trim();
    // 飞书专属控制指令在适配器层拦截处理
    if (text.startsWith('/')) {
      const handled = await this.handleControlCommand(message, text);
      if (handled) return;
    }

    // V8：飞书直接发来的文档：下载后走 V6 魔数校验与纯 TS 提取，再作为附件入库
    const attachmentIds: string[] = [];
    let fileHint = '';
    if (message.fileKey) {
      const fileName = message.fileName?.trim() || `${message.fileKey}`;
      try {
        const { buffer } = await this.requireTransport().downloadMessageResource(
          message.messageId,
          message.fileKey,
          'file',
        );
        if (buffer.length > MAX_FEISHU_FILE_BYTES) {
          await this.reply(
            message.chatId,
            `文件 ${fileName} 超过 ${Math.floor(MAX_FEISHU_FILE_BYTES / 1024 / 1024)} MB 上限，未能接收。`,
          );
        } else {
          const ref = await this.options.host.attachmentStore.save({
            raw: buffer,
            name: fileName,
          });
          attachmentIds.push(ref.id);
          fileHint = `用户通过飞书发送了文档：${fileName}`;
        }
      } catch (err) {
        await this.reply(message.chatId, `文件接收失败：${(err as Error).message}`);
      }
    }

    // 图片与富文本：下载入库后连同文本一起提交
    for (const imageKey of message.imageKeys.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
      try {
        const { buffer, mime } = await this.requireTransport().downloadMessageImage(
          message.messageId,
          imageKey,
        );
        const ref = await this.options.host.attachmentStore.save({
          raw: buffer,
          name: `${imageKey}.png`,
          mime,
        });
        attachmentIds.push(ref.id);
      } catch (err) {
        await this.reply(message.chatId, `图片下载失败：${(err as Error).message}`);
      }
    }

    const sessionId = await this.resolveSession(message.chatId);
    if (!sessionId) return;

    const finalText = text.trim().length > 0 ? text : fileHint;
    await this.options.host.submit(sessionId, finalText, {
      attachmentIds,
      origin: {
        channel: 'feishu',
        chatId: message.chatId,
        senderId: message.openId,
        messageId: message.messageId,
      },
    });
  }

  /** 白名单零信任校验。 */
  private isAllowed(config: FeishuChannelConfig, openId: string): boolean {
    if (config.allowedOpenIds.length === 0) return false;
    if (!openId) return false;
    return config.allowedOpenIds.includes(openId);
  }

  /** 记录被拒访问者，并以 5 分钟一次的频率礼貌回复。 */
  private async rejectUnauthorized(
    config: FeishuChannelConfig,
    message: FeishuInboundMessage,
  ): Promise<void> {
    const existing = this.rejectedSenders.find((s) => s.senderId === message.openId);
    if (!existing) {
      this.rejectedSenders.unshift({
        senderId: message.openId,
        rejectedAt: new Date().toISOString(),
      });
      while (this.rejectedSenders.length > REJECTED_SENDER_CAPACITY) {
        this.rejectedSenders.pop();
      }
      this.emitStatus();
    }

    const now = Date.now();
    const interval = this.options.rejectReplyIntervalMs ?? 5 * 60 * 1000;
    const last = this.lastRejectReply.get(message.openId) ?? 0;
    if (now - last < interval) return;
    this.lastRejectReply.set(message.openId, now);
    void config;
    await this.reply(
      message.chatId,
      `⛔ 未授权访问：你的飞书 open_id ("${message.openId}") 未在本地 Nexus Agent 白名单中。` +
        '请在电脑端 Web 工作台将其加入白名单后再试。',
    );
  }

  private rememberMessage(messageId: string): void {
    this.processedMessages.add(messageId);
    this.messageOrder.push(messageId);
    while (this.messageOrder.length > MESSAGE_LRU_CAPACITY) {
      const oldest = this.messageOrder.shift();
      if (oldest) this.processedMessages.delete(oldest);
    }
  }

  /* --------------------------- 控制指令 --------------------------- */

  /** 处理飞书专属控制指令；返回 true 表示已处理。 */
  private async handleControlCommand(
    message: FeishuInboundMessage,
    text: string,
  ): Promise<boolean> {
    const [command, ...rest] = text.split(/\s+/);
    const args = rest.join(' ').trim();
    const chatId = message.chatId;

    switch (command) {
      case '/new': {
        const mode = args.startsWith('build') ? 'build' : 'chat';
        const title = args.replace(/^(chat|build)\s*/, '').trim();
        const config = this.options.getConfig();
        const session = await this.options.host.createSession({
          mode,
          workspacePath: config.defaultWorkspacePath ?? undefined,
          title: title || undefined,
        });
        await this.bindSession(chatId, session.id);
        await this.reply(chatId, `已新建${mode === 'build' ? ' Build' : ' Chat'}会话：\n${session.id}`);
        return true;
      }
      case '/sessions': {
        const sessions = this.options.host.listSessions().slice(0, 10);
        const current = this.chatSession.get(chatId);
        const lines = sessions.map((s) => {
          const mark = s.sessionId === current ? ' 👈 当前' : '';
          return `- ${s.sessionId.slice(0, 8)} | ${s.title} | [${s.mode}] | ${s.status}${mark}`;
        });
        await this.reply(
          chatId,
          lines.length > 0 ? `最近会话：\n${lines.join('\n')}` : '当前还没有任何会话。',
        );
        return true;
      }
      case '/use': {
        if (!args) {
          await this.reply(chatId, '用法：/use <sessionId 或唯一前缀>');
          return true;
        }
        const sessions = this.options.host.listSessions();
        const matched = sessions.find(
          (s) => s.sessionId === args || s.sessionId.startsWith(args),
        );
        if (!matched) {
          await this.reply(chatId, `未找到匹配的会话：${args}`);
          return true;
        }
        await this.bindSession(chatId, matched.sessionId);
        await this.reply(chatId, `已切换到会话：${matched.sessionId}`);
        return true;
      }
      case '/status': {
        const sessionId = this.chatSession.get(chatId);
        if (!sessionId) {
          await this.reply(chatId, '当前聊天尚未绑定任何会话。发送任意消息即可自动创建。');
          return true;
        }
        const session = this.options.host.getSession(sessionId);
        if (!session) {
          await this.reply(chatId, `绑定的会话已不存在：${sessionId}`);
          return true;
        }
        const view = session.view();
        await this.reply(
          chatId,
          [
            `会话 ID：${view.sessionId}`,
            `标题：${view.title}`,
            `模式：${view.mode}`,
            `工作区：${view.workspacePath}`,
            `模型：${view.providerId ?? '未配置'}/${view.modelId ?? '未配置'}`,
            `权限预设：${view.permissionPreset}`,
            `/goal 状态：${view.goal.phase}`,
            `待处理审批：${view.pendingApproval ? view.pendingApproval.approvalId : '无'}`,
          ].join('\n'),
        );
        return true;
      }
      case '/stop': {
        const sessionId = this.chatSession.get(chatId);
        if (!sessionId) {
          await this.reply(chatId, '当前聊天尚未绑定任何会话。');
          return true;
        }
        const stopped = await this.options.host.stopSession(sessionId);
        await this.reply(chatId, stopped ? '已请求中止当前轮次。' : '当前没有正在运行的轮次。');
        return true;
      }
      case '/approve':
      case '/reject': {
        const prefix = args.split(/\s+/)[0] ?? '';
        if (!prefix) {
          await this.reply(chatId, `用法：${command} <approvalId 前缀>`);
          return true;
        }
        const decision: 'allowed-once' | 'rejected' =
          command === '/approve' ? 'allowed-once' : 'rejected';
        const ok = await this.decideApprovalByPrefix(chatId, prefix, decision);
        await this.reply(
          chatId,
          ok ? `已${decision === 'allowed-once' ? '批准' : '拒绝'}审批 ${prefix}。` : `未找到匹配的待审批请求：${prefix}`,
        );
        return true;
      }
      default:
        // 其他斜杠指令（如 /plan / /goal / /compact）透传给内核
        return false;
    }
  }

  /**
   * 按前缀匹配待审批请求（P1-2）。
   *
   * 路由顺序：
   * 1. 优先当前 chat 绑定的会话；
   * 2. 未命中时继续遍历其余持有待审批的会话（多会话场景下绝不误批别人的单）。
   */
  private async decideApprovalByPrefix(
    chatId: string,
    prefix: string,
    decision: 'allowed-once' | 'rejected',
  ): Promise<boolean> {
    const boundSessionId = this.chatSession.get(chatId);
    const candidateSessionIds: string[] = [];
    if (boundSessionId) candidateSessionIds.push(boundSessionId);
    for (const view of this.options.host.listSessions()) {
      if (view.sessionId === boundSessionId) continue;
      if (!view.pendingApproval) continue;
      candidateSessionIds.push(view.sessionId);
    }
    for (const sessionId of candidateSessionIds) {
      const session = this.options.host.getSession(sessionId);
      if (!session) continue;
      const pending = session.view().pendingApproval;
      if (!pending) continue;
      if (!pending.approvalId.startsWith(prefix)) continue;
      return this.options.host.decideApproval(
        sessionId,
        pending.approvalId,
        decision,
        '来自飞书',
        'feishu',
      );
    }
    return false;
  }

  /** 解析（或创建）当前 chat 绑定的会话。 */
  private async resolveSession(chatId: string): Promise<string | null> {
    const existing = this.chatSession.get(chatId);
    if (existing && this.options.host.getSession(existing)) return existing;

    const config = this.options.getConfig();
    const session = await this.options.host.createSession({
      mode: config.defaultWorkspacePath ? 'build' : 'chat',
      workspacePath: config.defaultWorkspacePath ?? undefined,
      title: '飞书会话',
    });
    await this.bindSession(chatId, session.id);
    return session.id;
  }

  /** 绑定 chatId -> sessionId 并持久化。 */
  async bindSession(chatId: string, sessionId: string): Promise<void> {
    const previous = this.chatSession.get(chatId);
    if (previous) this.sessionChat.delete(previous);
    this.chatSession.set(chatId, sessionId);
    this.sessionChat.set(sessionId, chatId);
    await this.saveBindings();
  }

  /* --------------------------- 卡片点击 --------------------------- */

  private async handleCardAction(action: FeishuCardAction): Promise<void> {
    const config = this.options.getConfig();
    if (!this.isAllowed(config, action.openId)) {
      this.recordRejected(action.openId);
      await this.reply(
        action.chatId ?? '',
        '⛔ 未授权访问：你的飞书 open_id 不在本地 Nexus Agent 白名单中，无法操作审批卡片。',
      );
      return;
    }
    if (action.action !== 'approval' || !action.approvalId) return;

    // 兜底（P0-2）：卡片回调里没带 sessionId 时，用 approvalId 反查待审批会话
    const sessionId = action.sessionId ?? this.findSessionIdByApproval(action.approvalId);
    if (!sessionId) return;

    const decision: 'allowed-once' | 'rejected' =
      action.decision === 'rejected' ? 'rejected' : 'allowed-once';
    const ok = await this.options.host.decideApproval(
      sessionId,
      action.approvalId,
      decision,
      '来自飞书',
      'feishu',
    );
    if (!ok) {
      await this.reply(action.chatId ?? '', '该审批已处理，无需重复操作。');
    }
  }

  /**
   * 通过 approvalId 反查当前持有该待审批的会话 id。
   *
   * 飞书卡片回调不携带会话上下文，只能靠 approvalId 全局反查。
   */
  private findSessionIdByApproval(approvalId: string): string | undefined {
    for (const view of this.options.host.listSessions()) {
      if (view.pendingApproval?.approvalId === approvalId) return view.sessionId;
    }
    return undefined;
  }

  private recordRejected(senderId: string): void {
    if (!senderId) return;
    if (this.rejectedSenders.some((s) => s.senderId === senderId)) return;
    this.rejectedSenders.unshift({ senderId, rejectedAt: new Date().toISOString() });
    while (this.rejectedSenders.length > REJECTED_SENDER_CAPACITY) {
      this.rejectedSenders.pop();
    }
    this.emitStatus();
  }

  /* --------------------------- 出站 --------------------------- */

  /** 向会话投递文本（自动分片）。 */
  async send(sessionId: string, text: string): Promise<void> {
    const chatId = this.sessionChat.get(sessionId);
    if (!chatId) return;
    await this.reply(chatId, text);
  }

  /**
   * 主动推送文本到指定群聊（V10 定时任务 / Webhook 推送用）。
   *
   * 返回首条消息的 message id（作为推送落地的凭据）；群聊为空时返回空串。
   */
  async sendToChat(chatId: string, text: string): Promise<string> {
    if (!chatId) return '';
    let firstMessageId = '';
    for (const chunk of splitText(text)) {
      try {
        const { messageId } = await this.requireTransport().sendText(
          { receiveIdType: 'chat_id', receiveId: chatId },
          chunk,
        );
        if (!firstMessageId) firstMessageId = messageId;
      } catch (err) {
        this.lastError = (err as Error).message;
        this.emitStatus();
      }
    }
    return firstMessageId;
  }

  /** 通道扩展点的主动推送入口（V10 定时任务 / Webhook 结果推送）。 */
  async pushToChat(chatId: string, text: string): Promise<string> {
    return this.sendToChat(chatId, text);
  }

  /** 发送文本到指定 chat（超长时按换行安全分片）。 */
  async reply(chatId: string, text: string): Promise<void> {
    if (!chatId) return;
    for (const chunk of splitText(text)) {
      try {
        await this.requireTransport().sendText(
          { receiveIdType: 'chat_id', receiveId: chatId },
          chunk,
        );
      } catch (err) {
        this.lastError = (err as Error).message;
        this.emitStatus();
      }
    }
  }

  /* --------------------------- 生命周期通知 --------------------------- */

  async onApprovalAsked(ctx: { session: Session; pending: PendingApproval }): Promise<void> {
    const config = this.options.getConfig();
    if (!config.enabled) return;
    const target = this.resolveNotificationTarget(ctx.session.id);
    if (!target) return;

    const card = buildApprovalCard({
      sessionTitle: ctx.session.title || ctx.session.id,
      sessionId: ctx.session.id,
      approvalId: ctx.pending.approvalId,
      toolName: ctx.pending.toolName,
      reason: ctx.pending.reason,
      target: previewTargetOf(ctx.pending),
    });
    try {
      const { messageId } = await this.requireTransport().sendCard(target, card);
      this.approvalCards.set(ctx.pending.approvalId, {
        chatId: target.receiveId,
        cardMessageId: messageId,
      });
    } catch (err) {
      this.lastError = (err as Error).message;
      this.emitStatus();
    }
  }
  async onApprovalDecided(ctx: {
    session: Session;
    approvalId: string;
    decision: ApprovalDecision;
    note?: string;
    source?: string;
  }): Promise<void> {
    const record = this.approvalCards.get(ctx.approvalId);
    if (!record) return;
    this.approvalCards.delete(ctx.approvalId);
    const card = buildResolvedCard({ decision: ctx.decision, source: ctx.source });
    try {
      await this.requireTransport().updateCard(record.cardMessageId, card);
    } catch {
      // 卡片更新失败时降级发送一条简短闭合状态文本
      await this.reply(record.chatId, resolvedText(ctx.decision, ctx.source));
    }
  }

  async onTurnCompleted(ctx: {
    session: Session;
    turnId: string;
    source: 'user' | 'goal' | 'cron' | 'plugin';
    reason: string;
    assistantText: string;
    originChannel?: string;
  }): Promise<void> {
    const config = this.options.getConfig();
    if (!config.enabled) return;
    if (ctx.source === 'cron' && !config.pushCronResults) return;
    if (ctx.source === 'goal' && !config.pushGoalUpdates) return;

    // 边界红线（P1-2）：`user` / `plugin` 的普通交互只推给**已绑定飞书的会话**。
    // 未绑定飞书的纯本地 Web / CLI 会话绝不回退推送到 notifyChatId 或白名单首位，
    // 否则本地聊天会持续刷屏手机飞书。
    if (ctx.source === 'user' || ctx.source === 'plugin') {
      const boundChatId = this.sessionChat.get(ctx.session.id);
      if (!boundChatId) return;
      const target: FeishuTarget = { receiveIdType: 'chat_id', receiveId: boundChatId };
      await this.sendTurnCard(target, ctx);
      return;
    }

    // cron / goal：保持既有的回退推送逻辑（绑定 chat → notifyChatId → 白名单首位）
    const target = this.resolveNotificationTarget(ctx.session.id);
    if (!target) return;
    await this.sendTurnCard(target, ctx);
  }

  /** 发送一条轮次结果卡片。 */
  private async sendTurnCard(
    target: FeishuTarget,
    ctx: { source: 'user' | 'goal' | 'cron' | 'plugin'; assistantText: string },
  ): Promise<void> {
    if (!ctx.assistantText.trim()) return;
    const title =
      ctx.source === 'cron' ? '⏰ 定时任务完成' : ctx.source === 'goal' ? '🔁 目标续跑完成' : '💬 回复';
    try {
      await this.requireTransport().sendCard(target, buildTextCard(title, ctx.assistantText));
    } catch (err) {
      this.lastError = (err as Error).message;
      this.emitStatus();
    }
  }

  /**
   * 决定把通知推送到哪里：
   * 优先会话绑定的 chat，其次配置的 notifyChatId，最后第一位白名单成员（按 open_id 私聊）。
   */
  private resolveNotificationTarget(sessionId: string): FeishuTarget | null {
    const bound = this.sessionChat.get(sessionId);
    if (bound) return { receiveIdType: 'chat_id', receiveId: bound };
    const config = this.options.getConfig();
    if (config.notifyChatId) {
      return { receiveIdType: 'chat_id', receiveId: config.notifyChatId };
    }
    const first = config.allowedOpenIds[0];
    if (first) return { receiveIdType: 'open_id', receiveId: first };
    return null;
  }

  /** 把主动推送发到 notifyChatId 或白名单第一位管理员。 */
  async pushToNotifyTarget(text: string): Promise<void> {
    const config = this.options.getConfig();
    const target: FeishuTarget | null = config.notifyChatId
      ? { receiveIdType: 'chat_id', receiveId: config.notifyChatId }
      : config.allowedOpenIds[0]
        ? { receiveIdType: 'open_id', receiveId: config.allowedOpenIds[0] }
        : null;
    if (!target) return;
    for (const chunk of splitText(text)) {
      try {
        await this.requireTransport().sendText(target, chunk);
      } catch (err) {
        this.lastError = (err as Error).message;
        this.emitStatus();
      }
    }
  }

  /* --------------------------- 内部辅助 --------------------------- */

  /** 取当前传输层；未连接时给出明确错误，绝不静默吞掉。 */
  private requireTransport(): FeishuTransport {
    if (!this.transport) throw new Error('飞书通道尚未连接');
    return this.transport;
  }

  private emitStatus(): void {
    this.onStatus?.(this.status());
  }

  /** 状态变化回调（由 ChannelManager / 宿主注入）。 */
  onStatus?: (snapshot: ChannelStatusSnapshot) => void;

  /** 供宿主读取当前绑定的 chat（测试与状态展示用）。 */
  get chatBindings(): Record<string, string> {
    return Object.fromEntries(this.chatSession);
  }

  /** 供宿主读取被拒访问者列表。 */
  get rejectedSenderList(): { senderId: string; name?: string; rejectedAt: string }[] {
    return [...this.rejectedSenders];
  }
}

/** 飞书单条文本长度上限（超过按换行边界安全分片）。 */
export const MAX_FEISHU_TEXT_LENGTH = 3500;

/** 按换行边界安全分片长文本。 */
export function splitText(text: string, limit = MAX_FEISHU_TEXT_LENGTH): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    if (current.length + line.length + 1 > limit && current.length > 0) {
      chunks.push(current);
      current = line;
      continue;
    }
    current = current.length === 0 ? line : `${current}\n${line}`;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** 裁决结果的简短文本（卡片更新失败时降级使用）。 */
export function resolvedText(decision: ApprovalDecision, source?: string): string {
  const label = source ? `（来源：${source}）` : '';
  switch (decision) {
    case 'allowed-once':
      return `✅ 审批已通过${label}`;
    case 'rejected':
      return `❌ 审批已拒绝${label}`;
    case 'unavailable':
      return '⌛ 审批超时未响应，已自动拒绝';
    default:
      return '🚫 审批已取消';
  }
}

/** 读取绑定表（测试辅助）。 */
export function readBindingsFile(file: string): FeishuBindings {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as FeishuBindings;
  } catch {
    return { bindings: {} };
  }
}
