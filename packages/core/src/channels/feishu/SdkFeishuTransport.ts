import { Client, Domain, EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import type {
  FeishuCardAction,
  FeishuInboundMessage,
  FeishuTarget,
  FeishuTransport,
  FeishuTransportHandlers,
} from './FeishuTransport.js';

/**
 * 基于飞书官方 SDK 的长连接传输层实现。
 *
 * 使用 `WSClient` 建立 WebSocket 长连接（无需公网 IP / 域名 / 内网穿透），
 * 通过 `EventDispatcher` 订阅 `im.message.receive_v1` 与 `card.action.trigger`。
 */

export interface SdkFeishuTransportOptions {
  appId: string;
  appSecret: string;
  /** feishu -> open.feishu.cn；lark -> open.larksuite.com */
  domain: 'feishu' | 'lark';
  /**
   * 注入的 SDK 客户端工厂（测试用）。
   * 生产环境留空即可，默认按 appId / appSecret 创建真实客户端。
   */
  clientFactory?: (options: {
    appId: string;
    appSecret: string;
    domain: Domain;
  }) => Client;
  /**
   * 注入的长连接客户端工厂（测试用）。
   * 生产环境留空即可，默认创建真实的 `WSClient`。
   */
  wsClientFactory?: (options: {
    appId: string;
    appSecret: string;
    domain: Domain;
  }) => Pick<WSClient, 'start' | 'close'>;
}

interface FeishuMessageEvent {
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
  };
  sender?: {
    sender_id?: { open_id?: string; user_id?: string; union_id?: string };
    sender_type?: string;
  };
}

interface FeishuCardEvent {
  action?: {
    value?: Record<string, unknown>;
    name?: string;
  };
  /** Card v2（长连接标准结构）：操作人。 */
  operator?: { open_id?: string; union_id?: string; user_id?: string };
  /** Card v2（长连接标准结构）：会话与消息上下文。 */
  context?: { open_chat_id?: string; open_message_id?: string };
  open_id?: string;
  open_message_id?: string;
  message_id?: string;
  chat_id?: string;
  open_chat_id?: string;
}

export class SdkFeishuTransport implements FeishuTransport {
  private readonly options: SdkFeishuTransportOptions;
  private client?: Client;
  private wsClient?: WSClient;
  private handlers?: FeishuTransportHandlers;

  constructor(options: SdkFeishuTransportOptions) {
    this.options = options;
  }

  private sdkDomain(): Domain {
    return this.options.domain === 'lark' ? Domain.Lark : Domain.Feishu;
  }

  async connect(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    handlers.onStateChange('connecting');

    const client =
      this.options.clientFactory?.({
        appId: this.options.appId,
        appSecret: this.options.appSecret,
        domain: this.sdkDomain(),
      }) ??
      new Client({
        appId: this.options.appId,
        appSecret: this.options.appSecret,
        domain: this.sdkDomain(),
        loggerLevel: 3,
      });
    this.client = client;

    const eventDispatcher = new EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleMessageEvent(data as FeishuMessageEvent);
      },
      'card.action.trigger': async (data: unknown) => {
        await this.handleCardEvent(data as FeishuCardEvent);
      },
    });

    const wsClient =
      this.options.wsClientFactory?.({
        appId: this.options.appId,
        appSecret: this.options.appSecret,
        domain: this.sdkDomain(),
      }) ??
      new WSClient({
        appId: this.options.appId,
        appSecret: this.options.appSecret,
        domain: this.sdkDomain(),
        loggerLevel: 3,
      });
    this.wsClient = wsClient as WSClient;

    try {
      await wsClient.start({ eventDispatcher });
      handlers.onStateChange('connected');
    } catch (err) {
      handlers.onStateChange('error', (err as Error).message);
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    try {
      this.wsClient?.close({ force: true });
    } catch {
      /* 关闭失败不影响内核 */
    }
    this.wsClient = undefined;
    this.client = undefined;
    this.handlers = undefined;
  }

  async probeAuth(): Promise<{ ok: boolean; botName?: string; error?: string }> {
    try {
      // 换取 tenant_access_token 即验证凭据有效性（无需额外权限）
      const tokenRes = await fetch(`${this.apiBase()}/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app_id: this.options.appId,
          app_secret: this.options.appSecret,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        tenant_access_token?: string;
      };
      if (!tokenRes.ok || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
        return { ok: false, error: tokenJson.msg ?? `凭据校验失败（HTTP ${tokenRes.status}）` };
      }

      // 再取机器人信息（失败不影响凭据有效性判定）
      const botRes = await fetch(`${this.apiBase()}/bot/v3/info`, {
        headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}` },
        signal: AbortSignal.timeout(15_000),
      });
      const botJson = (await botRes.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        bot?: { bot_name?: string; app_name?: string };
      };
      const botName = botJson.bot?.bot_name ?? botJson.bot?.app_name;
      return botName ? { ok: true, botName } : { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** 开放平台 API 根地址。 */
  private apiBase(): string {
    return this.options.domain === 'lark'
      ? 'https://open.larksuite.com/open-apis'
      : 'https://open.feishu.cn/open-apis';
  }

  async sendText(target: FeishuTarget, text: string): Promise<{ messageId: string }> {
    const client = this.requireClient();
    const response = await client.im.v1.message.create({
      params: { receive_id_type: target.receiveIdType },
      data: {
        receive_id: target.receiveId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
    const messageId = response?.data?.message_id ?? '';
    return { messageId };
  }

  async sendCard(
    target: FeishuTarget,
    cardJson: Record<string, unknown>,
  ): Promise<{ messageId: string }> {
    const client = this.requireClient();
    const response = await client.im.v1.message.create({
      params: { receive_id_type: target.receiveIdType },
      data: {
        receive_id: target.receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(cardJson),
      },
    });
    const messageId = response?.data?.message_id ?? '';
    return { messageId };
  }

  async updateCard(messageId: string, cardJson: Record<string, unknown>): Promise<void> {
    const client = this.requireClient();
    await client.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(cardJson) },
    });
  }

  /**
 * 下载**用户发出的消息内**的图片资源。
 *
 * 红线（P0-2）：`im.v1.image.get` 只适用于「机器人自己上传的图片」，
 * 获取用户发来的消息内图片必须调用 `im.v1.messageResource.get`，
 * 并同时带上 `message_id` 与 `file_key`。
 *
 * 返回的 MIME 由入库时的魔数嗅探（`AttachmentStore.save -> sniffImage`）为准，
 * 这里只给出粗略的默认值。
 */
async downloadMessageImage(
    messageId: string,
    imageKey: string,
  ): Promise<{ buffer: Buffer; mime?: string }> {
    const client = this.requireClient();
    const response = await client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: imageKey },
      params: { type: 'image' },
    });
    const stream = response.getReadableStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    return { buffer: Buffer.concat(chunks), mime: 'image/png' };
  }

  /** V8：下载入站消息资源（图片 / 文件）。 */
  async downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<{ buffer: Buffer; mime?: string }> {
    if (type === 'image') {
      return this.downloadMessageImage(messageId, fileKey);
    }
    const client = this.requireClient();
    const response = await client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type: 'file' },
    });
    const stream = response.getReadableStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    return { buffer: Buffer.concat(chunks), mime: undefined };
  }

  private requireClient(): Client {
    if (!this.client) throw new Error('飞书传输层尚未连接');
    return this.client;
  }

  /* --------------------------- 事件处理 --------------------------- */

  private async handleMessageEvent(data: FeishuMessageEvent): Promise<void> {
    const message = data.message;
    if (!message?.message_id) return;
    const openId = data.sender?.sender_id?.open_id ?? '';
    const senderType = (data.sender?.sender_type ?? 'user') as FeishuInboundMessage['senderType'];

    const parsed = parseMessageContent(message.message_type ?? 'text', message.content ?? '');

    await this.handlers?.onMessage({
      messageId: message.message_id,
      chatId: message.chat_id ?? '',
      openId,
      senderType,
      msgType: message.message_type ?? 'text',
      text: parsed.text,
      imageKeys: parsed.imageKeys,
      ...(parsed.fileKey ? { fileKey: parsed.fileKey } : {}),
      ...(parsed.fileName ? { fileName: parsed.fileName } : {}),
      raw: data,
    });
  }

  private async handleCardEvent(data: FeishuCardEvent): Promise<void> {
    await this.handlers?.onCardAction(parseFeishuCardEvent(data));
  }
}

/* --------------------------- 卡片事件解析 --------------------------- */

/**
 * 解析飞书 `card.action.trigger` 事件为规范化的卡片动作。
 *
 * 兼容两种结构（P0-2）：
 * - **Card v2 / 长连接标准结构**：操作人在 `data.operator.open_id`，
 *   会话与消息 id 在 `data.context.open_chat_id` / `data.context.open_message_id`；
 * - **旧版结构**：直接在顶层 `data.open_id` / `data.chat_id` / `data.open_message_id`。
 *
 * 按钮 `value` 里的 `sessionId` 是审批闭环的关键：飞书不会回传会话上下文，
 * 只能靠卡片按钮自己携带。
 */
export function parseFeishuCardEvent(data: FeishuCardEvent): FeishuCardAction {
  const value = data.action?.value ?? {};
  const action = String(value['nexusAction'] ?? data.action?.name ?? '');
  const sessionId = value['sessionId'] ? String(value['sessionId']) : undefined;
  const approvalId = value['approvalId'] ? String(value['approvalId']) : undefined;
  const decision = value['decision'] ? String(value['decision']) : undefined;
  const openId = data.operator?.open_id ?? data.open_id ?? '';
  const chatId = data.context?.open_chat_id ?? data.open_chat_id ?? data.chat_id;
  const messageId = data.context?.open_message_id ?? data.open_message_id ?? data.message_id;
  return { action, sessionId, approvalId, decision, openId, chatId, messageId };
}

/* --------------------------- 解析辅助 --------------------------- */

interface ParsedContent {
  text: string;
  imageKeys: string[];
  /** V8：文件消息的 file_key。 */
  fileKey?: string;
  /** V8：文件消息的文件名。 */
  fileName?: string;
}

/**
 * 解析飞书消息 content：
 * - text：`{"text":"..."}`
 * - image：`{"image_key":"..."}`
 * - post：富文本，取所有文本段落拼接 + 最多 4 个 img 节点的 image_key
 */
export function parseMessageContent(msgType: string, content: string): ParsedContent {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return { text: content, imageKeys: [] };
  }

  if (msgType === 'text') {
    return { text: String(json['text'] ?? ''), imageKeys: [] };
  }
  if (msgType === 'image') {
    const imageKey = String(json['image_key'] ?? '');
    return { text: '', imageKeys: imageKey ? [imageKey] : [] };
  }
  if (msgType === 'file') {
    const fileKey = String(json['file_key'] ?? '');
    const fileName = String(json['file_name'] ?? '');
    return {
      text: '',
      imageKeys: [],
      ...(fileKey ? { fileKey } : {}),
      ...(fileName ? { fileName } : {}),
    };
  }
  if (msgType === 'post') {
    return parsePostContent(json);
  }
  return { text: String(json['text'] ?? ''), imageKeys: [] };
}

/** 解析富文本（post）：拼接所有文本段落，收集最多 4 张图片。 */
export function parsePostContent(json: Record<string, unknown>): ParsedContent {
  const texts: string[] = [];
  const imageKeys: string[] = [];
  const content = json['content'] as unknown;

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record['tag'] === 'text' && typeof record['text'] === 'string') {
      texts.push(record['text']);
    }
    if (record['tag'] === 'img') {
      const imageKey = String(record['image_key'] ?? '');
      if (imageKey && imageKeys.length < 4) imageKeys.push(imageKey);
    }
    if (record['tag'] === 'a') {
      const imageKey = String(record['image_key'] ?? '');
      if (imageKey && imageKeys.length < 4) imageKeys.push(imageKey);
    }
    if (record['content'] !== undefined) walk(record['content']);
    if (record['elements'] !== undefined) walk(record['elements']);
  };

  walk(content);
  return { text: texts.join('\n').trim(), imageKeys };
}

/** 飞书 image_type 归一化为标准 MIME。 */
export function normaliseImageMime(imageType: string): string {
  const lower = imageType.toLowerCase();
  if (lower === 'jpeg' || lower === 'jpg') return 'image/jpeg';
  if (lower === 'png') return 'image/png';
  if (lower === 'gif') return 'image/gif';
  if (lower === 'webp') return 'image/webp';
  return 'image/png';
}
