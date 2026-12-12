/**
 * V9：CDP 传输层抽象。
 *
 * 铁律：**只用 Node.js 22+ 内置 WebSocket 与标准库**，
 * 严禁 playwright / puppeteer / ws / selenium / chrome-remote-interface 等外部依赖。
 *
 * 传输层可注入，测试一律使用 `MockCdpTransport`，
 * 全链路测试绝不启动真实 Chrome、绝不发起真实网络请求。
 */

/** CDP 事件（无 id 的推送消息）。 */
export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** CDP 响应（带 id 的应答消息）。 */
export interface CdpResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: string };
}

/** CDP 传输层接口。 */
export interface CdpTransport {
  /** 建立连接（WebSocket 握手）。 */
  connect(): Promise<void>;
  /** 发送一条 CDP 命令并等待应答。 */
  send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<CdpResponse>;
  /** 订阅事件（返回取消订阅函数）。 */
  onEvent(listener: (event: CdpEvent) => void): () => void;
  /** 关闭连接。 */
  close(): Promise<void>;
}

/** 内置 WebSocket 的最小类型（避免依赖 DOM lib）。 */
interface MinimalWebSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

type WebSocketConstructor = new (url: string) => MinimalWebSocket;

/** 取 Node 22+ 内置的全局 WebSocket 构造器。 */
function resolveWebSocketConstructor(): WebSocketConstructor {
  const ctor = (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!ctor) {
    throw new Error(
      '当前 Node 运行时缺少内置 WebSocket（需要 Node 22+），无法建立 CDP 连接',
    );
  }
  return ctor;
}

/**
 * 基于内置 WebSocket 的 CDP 传输层。
 *
 * 只做协议层的事：收发 JSON、id ↔ Promise 关联、事件分发。
 */
export class WebSocketCdpTransport implements CdpTransport {
  private readonly url: string;
  private socket: MinimalWebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: CdpResponse) => void; reject: (reason: Error) => void }
  >();
  private readonly listeners = new Set<(event: CdpEvent) => void>();

  constructor(url: string) {
    this.url = url;
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    const WebSocketImpl = resolveWebSocketConstructor();
    const socket = new WebSocketImpl(this.url);
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      const onOpen = (): void => {
        socket.removeEventListener('error', onError);
        resolve();
      };
      const onError = (): void => {
        socket.removeEventListener('open', onOpen);
        reject(new Error(`CDP WebSocket 连接失败：${this.url}`));
      };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
    });

    socket.addEventListener('message', (raw: unknown) => {
      this.handleMessage(raw);
    });
    socket.addEventListener('close', () => {
      this.failPending(new Error('CDP 连接已关闭'));
    });
    socket.addEventListener('error', () => {
      this.failPending(new Error('CDP 连接发生错误'));
    });
  }

  async send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<CdpResponse> {
    const socket = this.socket;
    if (!socket) {
      throw new Error('CDP 连接尚未建立');
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { id, method, params: params ?? {} };
    if (sessionId) payload['sessionId'] = sessionId;

    const promise = new Promise<CdpResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    socket.send(JSON.stringify(payload));
    return await promise;
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.failPending(new Error('CDP 连接已关闭'));
    this.listeners.clear();
    if (!socket) return;
    try {
      socket.close();
    } catch {
      /* 关闭失败不影响主流程 */
    }
  }

  private handleMessage(raw: unknown): void {
    const text =
      typeof raw === 'string'
        ? raw
        : raw instanceof Uint8Array
          ? Buffer.from(raw).toString('utf8')
          : String(raw);
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof message['id'] === 'number' ? message['id'] : null;
    if (id !== null) {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      const error = message['error'] as CdpResponse['error'];
      if (error) {
        waiter.reject(new Error(`CDP 命令失败：${error.message}`));
        return;
      }
      waiter.resolve({
        id,
        result: (message['result'] as Record<string, unknown>) ?? {},
      });
      return;
    }
    const method = typeof message['method'] === 'string' ? message['method'] : '';
    if (!method) return;
    const event: CdpEvent = {
      method,
      params: (message['params'] as Record<string, unknown>) ?? {},
      sessionId: typeof message['sessionId'] === 'string' ? message['sessionId'] : undefined,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* 单个监听器异常不影响其他监听器 */
      }
    }
  }

  private failPending(error: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(error);
    }
    this.pending.clear();
  }
}
