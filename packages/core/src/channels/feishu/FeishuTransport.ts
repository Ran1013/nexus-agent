/**
 * 飞书传输层抽象。
 *
 * 把「与飞书 SDK 交互」的所有方法收敛到这一个接口里：
 * - 生产实现 `SdkFeishuTransport` 基于 `@larksuiteoapi/node-sdk`；
 * - 测试实现 `MockFeishuTransport` 完全离线，模拟发文本 / 发卡片 / 点卡片 /
 *   下载图片 / 状态变化。
 */

/** 飞书入站消息的规范化形态。 */
export interface FeishuInboundMessage {
  messageId: string;
  chatId: string;
  openId: string;
  senderType: 'user' | 'bot' | 'other';
  /** 消息类型：text / image / post / 其他。 */
  msgType: string;
  /** 纯文本内容（post 已把各段拼好）。 */
  text: string;
  /** 图片的 image_key 列表（image 类型 1 个，post 最多 4 个）。 */
  imageKeys: string[];
  /** V8：文件消息的 file_key（msg_type === 'file'）。 */
  fileKey?: string;
  /** V8：文件消息的文件名。 */
  fileName?: string;
  /** 原始事件（供卡片动作使用）。 */
  raw?: unknown;
}

/** 飞书卡片点击动作的规范化形态。 */
export interface FeishuCardAction {
  /** 卡片 value 中的 nexusAction。 */
  action: string;
  sessionId?: string;
  approvalId?: string;
  decision?: string;
  openId: string;
  chatId?: string;
  messageId?: string;
}

export interface FeishuTransportHandlers {
  onMessage: (message: FeishuInboundMessage) => Promise<void>;
  onCardAction: (action: FeishuCardAction) => Promise<void>;
  onStateChange: (state: 'connecting' | 'connected' | 'error', error?: string) => void;
}

export interface FeishuTarget {
  receiveIdType: 'chat_id' | 'open_id';
  receiveId: string;
}

export interface FeishuTransport {
  /** 建立长连接。 */
  connect(handlers: FeishuTransportHandlers): Promise<void>;
  /** 断开长连接。 */
  disconnect(): Promise<void>;
  /** 校验凭据并返回机器人信息。 */
  probeAuth(): Promise<{ ok: boolean; botName?: string; error?: string }>;
  /** 发送纯文本。 */
  sendText(target: FeishuTarget, text: string): Promise<{ messageId: string }>;
  /** 发送交互卡片。 */
  sendCard(target: FeishuTarget, cardJson: Record<string, unknown>): Promise<{ messageId: string }>;
  /** 更新已发送的卡片（状态闭合）。 */
  updateCard(messageId: string, cardJson: Record<string, unknown>): Promise<void>;
  /** 下载入站图片二进制。 */
  downloadMessageImage(messageId: string, imageKey: string): Promise<{ buffer: Buffer; mime?: string }>;
  /**
   * V8：下载入站消息资源（图片 / 文件）。
   *
   * `type` 决定飞书资源类型：'image' 走图片资源，'file' 走文件资源。
   */
  downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<{ buffer: Buffer; mime?: string }>;
}

/* --------------------------- Mock 传输层 --------------------------- */

/**
 * 离线 Mock 传输层。
 *
 * 记录所有出站消息与卡片，并允许测试主动注入入站消息 / 卡片点击，
 * 从而在无外网环境下完整验证白名单、幂等去重、双端审批等逻辑。
 */
export class MockFeishuTransport implements FeishuTransport {
  /** 已发送的文本消息。 */
  readonly sentTexts: { target: FeishuTarget; text: string; messageId: string }[] = [];
  /** 已发送的卡片。 */
  readonly sentCards: {
    target: FeishuTarget;
    card: Record<string, unknown>;
    messageId: string;
  }[] = [];
  /** 卡片更新记录。 */
  readonly cardUpdates: { messageId: string; card: Record<string, unknown> }[] = [];
  /** 下载过的图片。 */
  readonly downloaded: { messageId: string; imageKey: string }[] = [];
  /** 连接状态。 */
  connected = false;

  /** 预置的图片二进制（imageKey -> buffer）。 */
  readonly images = new Map<string, { buffer: Buffer; mime?: string }>();
  /** probeAuth 的返回值。 */
  probeResult: { ok: boolean; botName?: string; error?: string } = { ok: true, botName: 'Mock Bot' };

  private handlers?: FeishuTransportHandlers;
  private messageSeq = 0;
  private cardSeq = 0;

  async connect(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    this.connected = true;
    handlers.onStateChange('connected');
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.handlers = undefined;
  }

  async probeAuth(): Promise<{ ok: boolean; botName?: string; error?: string }> {
    return this.probeResult;
  }

  async sendText(target: FeishuTarget, text: string): Promise<{ messageId: string }> {
    this.messageSeq += 1;
    const messageId = `om_mock_${this.messageSeq}`;
    this.sentTexts.push({ target, text, messageId });
    return { messageId };
  }

  async sendCard(target: FeishuTarget, cardJson: Record<string, unknown>): Promise<{ messageId: string }> {
    this.cardSeq += 1;
    const messageId = `oc_mock_${this.cardSeq}`;
    this.sentCards.push({ target, card: cardJson, messageId });
    return { messageId };
  }

  async updateCard(messageId: string, cardJson: Record<string, unknown>): Promise<void> {
    this.cardUpdates.push({ messageId, card: cardJson });
  }

  async downloadMessageImage(
    messageId: string,
    imageKey: string,
  ): Promise<{ buffer: Buffer; mime?: string }> {
    this.downloaded.push({ messageId, imageKey });
    const found = this.images.get(imageKey);
    if (!found) throw new Error(`Mock 图片不存在：${imageKey}`);
    return found;
  }

  /** V8：Mock 文件资源仓库（file_key → 二进制）。 */
  readonly files = new Map<string, { buffer: Buffer; mime?: string }>();

  async downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<{ buffer: Buffer; mime?: string }> {
    this.downloaded.push({ messageId, imageKey: fileKey });
    if (type === 'image') {
      const found = this.images.get(fileKey);
      if (!found) throw new Error(`Mock 图片不存在：${fileKey}`);
      return found;
    }
    const file = this.files.get(fileKey);
    if (!file) throw new Error(`Mock 文件不存在：${fileKey}`);
    return file;
  }

  /* -------------------------- 测试辅助方法 -------------------------- */

  /** 模拟一条入站消息。 */
  async emitMessage(message: Partial<FeishuInboundMessage> & { messageId: string }): Promise<void> {
    if (!this.handlers) throw new Error('Mock 传输层尚未连接');
    await this.handlers.onMessage({
      chatId: 'oc_chat_1',
      openId: 'ou_user_1',
      senderType: 'user',
      msgType: 'text',
      text: '',
      imageKeys: [],
      ...message,
    });
  }

  /** 模拟一次卡片点击。 */
  async emitCardAction(action: Partial<FeishuCardAction> & { openId: string }): Promise<void> {
    if (!this.handlers) throw new Error('Mock 传输层尚未连接');
    await this.handlers.onCardAction({
      action: 'approval',
      ...action,
    });
  }

  /** 模拟连接状态变化。 */
  emitState(state: 'connecting' | 'connected' | 'error', error?: string): void {
    this.handlers?.onStateChange(state, error);
  }
}
