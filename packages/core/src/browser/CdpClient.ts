import type { CdpEvent, CdpResponse, CdpTransport } from './CdpTransport.js';

/**
 * V9：纯 TS CDP 客户端。
 *
 * 在传输层之上封装浏览器自动化所需的 6 个原子操作：
 * 导航、取正文、点击、输入、求值、截图。
 *
 * 传输层可注入 → 测试 100% 走 `MockCdpTransport`，绝不启动真实 Chrome。
 */

/** 页面正文摘要。 */
export interface CdpDocumentSummary {
  title: string;
  url: string;
  text: string;
  links: { text: string; href: string }[];
  forms: { action: string; fields: { name: string; type: string; tag: string }[] }[];
}

/** 点击结果。 */
export interface CdpClickResult {
  found: boolean;
  tag?: string;
  text?: string;
  url?: string;
  error?: string;
}

/** 输入结果（密码框的 value 一律脱敏）。 */
export interface CdpTypeResult {
  found: boolean;
  tag?: string;
  isPassword?: boolean;
  /** 仅非密码输入回显实际值。 */
  value?: string;
  error?: string;
}

/** 求值结果。 */
export interface CdpEvalResult {
  value: string;
  /** 结果是否因长度上限被截断。 */
  truncated: boolean;
  error?: string;
}

/** 单次求值超时上限（毫秒）。 */
export const MAX_EVAL_TIMEOUT_MS = 10_000;
/** 求值结果序列化截断上限（字节）。 */
export const MAX_EVAL_RESULT_BYTES = 16 * 1024;
/** 单次页面求值结果序列化上限（字节）。 */
export const MAX_EXTRACT_BYTES = 512 * 1024;

/** 传给页面脚本的操作载荷（同时也是 Mock 传输层的识别依据）。 */
export interface CdpEvalPayload {
  op: 'extract' | 'click' | 'type' | 'eval';
  selector?: string;
  text?: string;
  clear?: boolean;
  pressEnter?: boolean;
  expression?: string;
}

/** 页面侧执行的脚本模板（真实 Chrome 与 Mock 共用同一套语义）。 */
function buildEvalScript(payload: CdpEvalPayload): string {
  const json = JSON.stringify(payload);
  return `(() => {
  const __NEXUS_PAYLOAD__ = ${json};
  const __NEXUS_OP__ = __NEXUS_PAYLOAD__.op;
  try {
    if (__NEXUS_OP__ === 'extract') {
      let root = document;
      if (__NEXUS_PAYLOAD__.selector) {
        const scoped = document.querySelector(__NEXUS_PAYLOAD__.selector);
        if (!scoped) return { error: '未找到匹配元素：' + __NEXUS_PAYLOAD__.selector };
        root = scoped;
      }
      const links = Array.from(root.querySelectorAll('a')).slice(0, 50).map((a) => ({
        text: (a.innerText || '').trim().slice(0, 120),
        href: a.href || '',
      }));
      const forms = Array.from(root.querySelectorAll('form')).slice(0, 20).map((f) => ({
        action: f.action || '',
        fields: Array.from(f.elements).slice(0, 50).map((e) => ({
          name: e.name || '',
          type: e.type || '',
          tag: (e.tagName || '').toLowerCase(),
        })),
      }));
      return {
        title: document.title || '',
        url: location.href,
        text: root === document
          ? (document.body ? document.body.innerText || '' : '')
          : (root.innerText || ''),
        links,
        forms,
      };
    }
    if (__NEXUS_OP__ === 'click') {
      const el = document.querySelector(__NEXUS_PAYLOAD__.selector);
      if (!el) return { found: false, error: '未找到匹配元素：' + __NEXUS_PAYLOAD__.selector };
      el.scrollIntoView({ block: 'center' });
      el.click();
      return {
        found: true,
        tag: (el.tagName || '').toLowerCase(),
        text: (el.innerText || el.value || '').trim().slice(0, 200),
        url: location.href,
      };
    }
    if (__NEXUS_OP__ === 'type') {
      const el = document.querySelector(__NEXUS_PAYLOAD__.selector);
      if (!el) return { found: false, error: '未找到匹配元素：' + __NEXUS_PAYLOAD__.selector };
      const isPassword = (el.type || '').toLowerCase() === 'password';
      if (__NEXUS_PAYLOAD__.clear) {
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (__NEXUS_PAYLOAD__.text) {
        el.value = (el.value || '') + __NEXUS_PAYLOAD__.text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (__NEXUS_PAYLOAD__.pressEnter) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      }
      return {
        found: true,
        tag: (el.tagName || '').toLowerCase(),
        isPassword,
        value: isPassword ? '' : el.value || '',
      };
    }
    if (__NEXUS_OP__ === 'eval') {
      const fn = new Function('return (' + __NEXUS_PAYLOAD__.expression + ')');
      return { value: fn() };
    }
    return { error: '未知的浏览器操作：' + __NEXUS_OP__ };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
})()`;
}

/**
 * CDP 客户端：把 CDP 原始命令收敛成浏览器语义操作。
 */
export class CdpClient {
  private readonly transport: CdpTransport;
  private readonly listeners = new Set<(event: CdpEvent) => void>();

  constructor(transport: CdpTransport) {
    this.transport = transport;
  }

  /** 订阅 CDP 事件。 */
  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    const off = this.transport.onEvent((event) => {
      for (const item of this.listeners) {
        try {
          item(event);
        } catch {
          /* 单个监听器异常不影响其他监听器 */
        }
      }
    });
    return () => {
      this.listeners.delete(listener);
      off();
    };
  }

  /** 发送一条 CDP 命令。 */
  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T> {
    const response: CdpResponse = await this.transport.send(method, params, sessionId);
    return (response.result ?? {}) as T;
  }

  /**
   * 导航到目标地址并等待加载完成。
   *
   * 每次导航与重定向后的最终地址都必须再过一次安全校验（由调用方负责）。
   */
  async navigate(url: string, options: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    await this.send('Page.enable');
    const loaded = this.waitForEvent('Page.loadEventFired', timeoutMs);
    await this.send('Page.navigate', { url });
    await loaded;
  }

  /** 提取页面渲染后的正文 / 链接 / 表单摘要（可限定 CSS 选择器范围）。 */
  async getDocumentText(selector?: string): Promise<CdpDocumentSummary> {
    const raw = await this.evaluatePayload({ op: 'extract', selector });
    return {
      title: typeof raw['title'] === 'string' ? (raw['title'] as string) : '',
      url: typeof raw['url'] === 'string' ? (raw['url'] as string) : '',
      text: typeof raw['text'] === 'string' ? (raw['text'] as string) : '',
      links: Array.isArray(raw['links'])
        ? (raw['links'] as { text: string; href: string }[])
        : [],
      forms: Array.isArray(raw['forms'])
        ? (raw['forms'] as { action: string; fields: { name: string; type: string; tag: string }[] }[])
        : [],
    };
  }

  /** 点击元素。 */
  async click(selector: string): Promise<CdpClickResult> {
    const raw = await this.evaluatePayload({ op: 'click', selector });
    return {
      found: raw['found'] === true,
      tag: typeof raw['tag'] === 'string' ? (raw['tag'] as string) : undefined,
      text: typeof raw['text'] === 'string' ? (raw['text'] as string) : undefined,
      url: typeof raw['url'] === 'string' ? (raw['url'] as string) : undefined,
      error: typeof raw['error'] === 'string' ? (raw['error'] as string) : undefined,
    };
  }

  /** 向输入框填入文本。 */
  async type(
    selector: string,
    text: string,
    options: { clear?: boolean; pressEnter?: boolean } = {},
  ): Promise<CdpTypeResult> {
    const raw = await this.evaluatePayload({
      op: 'type',
      selector,
      text,
      clear: options.clear === true,
      pressEnter: options.pressEnter === true,
    });
    return {
      found: raw['found'] === true,
      tag: typeof raw['tag'] === 'string' ? (raw['tag'] as string) : undefined,
      isPassword: raw['isPassword'] === true,
      value: typeof raw['value'] === 'string' ? (raw['value'] as string) : undefined,
      error: typeof raw['error'] === 'string' ? (raw['error'] as string) : undefined,
    };
  }

  /** 在页面上下文执行受限表达式。 */
  async evaluate(expression: string): Promise<CdpEvalResult> {
    const raw = await this.evaluatePayload({ op: 'eval', expression });
    if (typeof raw['error'] === 'string') {
      return { value: '', truncated: false, error: raw['error'] as string };
    }
    const value = raw['value'];
    const serialized =
      typeof value === 'string' ? value : safeStringify(value);
    return truncateEvalResult(serialized);
  }

  /** 截图（返回 PNG 的 base64）。 */
  async captureScreenshot(options: { fullPage?: boolean } = {}): Promise<string> {
    const result = await this.send<{ data?: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: options.fullPage === true,
      fromSurface: true,
    });
    return result.data ?? '';
  }

  /** 关闭底层连接。 */
  async close(): Promise<void> {
    await this.transport.close();
  }

  private async evaluatePayload(payload: CdpEvalPayload): Promise<Record<string, unknown>> {
    const result = await this.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      'Runtime.evaluate',
      {
        expression: buildEvalScript(payload),
        returnByValue: true,
        awaitPromise: true,
        timeout: MAX_EVAL_TIMEOUT_MS,
      },
    );
    if (result.exceptionDetails) {
      throw new Error('页面脚本执行异常');
    }
    const value = result.result?.value;
    if (value && typeof value === 'object') {
      return value as Record<string, unknown>;
    }
    return {};
  }

  private waitForEvent(method: string, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`等待 CDP 事件超时：${method}`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const off = this.onEvent((event) => {
        if (event.method !== method) return;
        clearTimeout(timer);
        off();
        resolve();
      });
    });
  }
}

/** 安全序列化（循环引用退化为字符串）。 */
function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** 求值结果截断到 16 KB。 */
export function truncateEvalResult(serialized: string): CdpEvalResult {
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= MAX_EVAL_RESULT_BYTES) {
    return { value: serialized, truncated: false };
  }
  const buffer = Buffer.from(serialized, 'utf8').subarray(0, MAX_EVAL_RESULT_BYTES);
  return { value: buffer.toString('utf8'), truncated: true };
}
