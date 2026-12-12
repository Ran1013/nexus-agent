import type { CdpEvent, CdpResponse, CdpTransport } from './CdpTransport.js';
import type { CdpEvalPayload } from './CdpClient.js';

/**
 * V9：Mock CDP 传输层（离线确定性测试替身）。
 *
 * 铁律：单测与交付自检 **一律** 使用本传输层，
 * 绝不启动真实 Chrome、绝不发起真实网络请求。
 */

/** Mock 页面里的元素模型。 */
export interface MockElement {
  tag: string;
  text?: string;
  type?: string;
  value?: string;
  /** 点击后跳转到的地址（模拟链接跳转）。 */
  href?: string;
}

/** 1x1 透明 PNG（真实 PNG 魔数，便于走通附件仓库的格式校验链路）。 */
export const MOCK_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Mock 页面模型。 */
export interface MockPageModel {
  url: string;
  title: string;
  text: string;
  links: { text: string; href: string }[];
  forms: { action: string; fields: { name: string; type: string; tag: string }[] }[];
  /** 选择器 → 元素。 */
  elements: Record<string, MockElement>;
}

/** 默认可用的 Mock 页面。 */
export function defaultMockPage(): MockPageModel {
  return {
    url: 'https://example.com/',
    title: 'Example Domain',
    text: 'Example Domain\n\nThis domain is for use in illustrative examples.',
    links: [{ text: 'More information...', href: 'https://www.iana.org/domains/example' }],
    forms: [{ action: 'https://example.com/login', fields: [{ name: 'q', type: 'text', tag: 'input' }] }],
    elements: {
      '#login': { tag: 'button', text: '登录', href: 'https://example.com/home' },
      '#name': { tag: 'input', type: 'text', value: '' },
      '#secret': { tag: 'input', type: 'password', value: '' },
      '#search': { tag: 'input', type: 'search', value: '' },
    },
  };
}

/** 从页面脚本中提取 `__NEXUS_PAYLOAD__` 载荷。 */
export function extractEvalPayload(expression: string): CdpEvalPayload | null {
  const marker = '__NEXUS_PAYLOAD__ = ';
  const start = expression.indexOf(marker);
  if (start < 0) return null;
  const from = start + marker.length;
  const braceStart = expression.indexOf('{', from);
  if (braceStart < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < expression.length; i += 1) {
    const ch = expression[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(expression.slice(braceStart, i + 1)) as CdpEvalPayload;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Mock CDP 传输层：用一个内存页面模型模拟浏览器行为。
 */
export class MockCdpTransport implements CdpTransport {
  page: MockPageModel;
  /** 已发送的命令（便于断言调用序列）。 */
  readonly sent: { method: string; params: Record<string, unknown> }[] = [];
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private connected = false;
  private closed = false;

  constructor(page: MockPageModel = defaultMockPage()) {
    this.page = page;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<CdpResponse> {
    if (this.closed) throw new Error('Mock CDP 连接已关闭');
    this.sent.push({ method, params });

    switch (method) {
      case 'Page.enable':
      case 'Page.disable':
      case 'Runtime.enable':
        return { id: 0, result: {} };
      case 'Page.navigate': {
        const url = String(params['url'] ?? '');
        this.page.url = url;
        this.emit({ method: 'Page.loadEventFired', params: { timestamp: Date.now() / 1000 } });
        return { id: 0, result: { frameId: 'frame-mock', loaderId: 'loader-mock' } };
      }
      case 'Runtime.evaluate': {
        const expression = String(params['expression'] ?? '');
        const payload = extractEvalPayload(expression);
        const value = this.evaluatePayload(payload);
        return { id: 0, result: { result: { value } } };
      }
      case 'Page.captureScreenshot':
        return {
          id: 0,
          result: { data: MOCK_PNG_BASE64 },
        };
      default:
        return { id: 0, result: {} };
    }
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
    this.listeners.clear();
  }

  /** 手动推送一个 CDP 事件（测试用）。 */
  emit(event: CdpEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  private evaluatePayload(payload: CdpEvalPayload | null): unknown {
    if (!payload) return { error: '无法识别的页面脚本' };
    if (payload.op === 'extract') {
      if (payload.selector && !this.page.elements[payload.selector]) {
        return { error: `未找到匹配元素：${payload.selector}` };
      }
      return {
        title: this.page.title,
        url: this.page.url,
        text: this.page.text,
        links: this.page.links,
        forms: this.page.forms,
      };
    }
    if (payload.op === 'click') {
      const element = this.page.elements[payload.selector ?? ''];
      if (!element) {
        return { found: false, error: `未找到匹配元素：${payload.selector ?? ''}` };
      }
      if (element.href) this.page.url = element.href;
      return {
        found: true,
        tag: element.tag,
        text: element.text ?? element.value ?? '',
        url: this.page.url,
      };
    }
    if (payload.op === 'type') {
      const element = this.page.elements[payload.selector ?? ''];
      if (!element) {
        return { found: false, error: `未找到匹配元素：${payload.selector ?? ''}` };
      }
      if (payload.clear) element.value = '';
      if (payload.text) element.value = `${element.value ?? ''}${payload.text}`;
      const isPassword = (element.type ?? '').toLowerCase() === 'password';
      return {
        found: true,
        tag: element.tag,
        isPassword,
        value: isPassword ? '' : element.value ?? '',
      };
    }
    if (payload.op === 'eval') {
      const expression = (payload.expression ?? '').trim();
      if (!expression) return { error: '表达式不能为空' };
      // Mock 只支持确定性的简单表达式，保证测试可预期。
      if (expression === '1+1') return { value: 2 };
      if (expression === 'document.title') return { value: this.page.title };
      if (expression.startsWith('throw ')) {
        return { error: '表达式执行失败' };
      }
      return { value: `mock:${expression}` };
    }
    return { error: '未知的浏览器操作' };
  }
}
