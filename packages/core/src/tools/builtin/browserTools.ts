import { z } from 'zod';
import type { BrowserSessionManager } from '../../browser/BrowserSessionManager.js';
import { ToolDeniedError, type ToolContext, type ToolDefinition, type ToolResult } from '../types.js';

/**
 * V9：6 个浏览器自动化内置工具。
 *
 * - 只读类：`browser_navigate` / `browser_extract` / `browser_screenshot`；
 * - 交互类：`browser_click` / `browser_type` / `browser_eval`。
 *
 * 交互类受权限预设约束：`read-only` 直接拒绝，`workspace-write` 走一次性审批，
 * `danger-full-access` 自动放行。
 */

/** 导航返回的正文预览上限。 */
export const MAX_NAVIGATE_PREVIEW_CHARS = 4_000;
/** 提取正文的默认字符数上限。 */
export const DEFAULT_EXTRACT_CHARS = 8_000;
/** 提取正文的最大字符数上限。 */
export const MAX_EXTRACT_CHARS = 24_000;

export interface BrowserToolsDeps {
  /** 浏览器会话管理器（由宿主注入）。 */
  browser: BrowserSessionManager;
}

/**
 * 交互类工具的权限闸门。
 *
 * 这里是代码级硬拦截，不依赖模型自觉。
 */
async function requireInteractionPermission(
  ctx: ToolContext,
  toolName: string,
  title: string,
  target: string,
  params: Record<string, unknown>,
): Promise<void> {
  if (ctx.mode === 'plan') {
    throw new ToolDeniedError('当前处于 /plan 规划模式，禁止浏览器交互操作');
  }
  if (ctx.permissionPreset === 'danger-full-access') return;
  if (ctx.permissionPreset === 'read-only') {
    throw new ToolDeniedError(
      `操作被拒绝：当前权限预设为只读，${title} 需要写权限才能执行`,
    );
  }
  const decision = await ctx.approval.request({
    toolName,
    title,
    reason: '浏览器交互会改变页面状态，需要一次性批准',
    target,
    params,
  });
  if (decision !== 'allowed-once') {
    throw new ToolDeniedError(`操作被拒绝：${title} 未获得一次性批准`);
  }
}

/** 浏览器总开关校验。 */
function ensureEnabled(browser: BrowserSessionManager): void {
  if (!browser.getStatus().enabled) {
    throw new ToolDeniedError(
      '浏览器功能已在设置中关闭。可在设置面板开启「浏览器自动化」后重试。',
    );
  }
}

/** 文本预览（按字符数截断）。 */
function preview(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}…`, truncated: true };
}

/** `browser_navigate`：打开页面并返回标题、最终地址与正文预览。 */
export function browserNavigateTool(deps: BrowserToolsDeps): ToolDefinition {
  return {
    name: 'browser_navigate',
    description:
      '在受控浏览器里打开一个 http/https 地址，返回页面标题、最终地址与正文预览。' +
      '内网地址与 file:// / chrome:// 等协议一律被拦截；每次导航与重定向后都会重新校验地址。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要打开的 http/https 地址' },
        maxChars: {
          type: 'number',
          description: `正文预览的最大字符数（默认 ${MAX_NAVIGATE_PREVIEW_CHARS}）`,
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    readOnly: true,
    mutates: false,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ensureEnabled(deps.browser);
      const parsed = z
        .object({
          url: z.string().min(1),
          maxChars: z.number().int().positive().optional(),
        })
        .safeParse(args);
      if (!parsed.success) {
        return { content: 'browser_navigate 参数非法：需要提供 url。', isError: true };
      }
      const guard = deps.browser.getUrlGuard();
      let target: URL;
      try {
        target = guard.assertNavigable(parsed.data.url);
      } catch (err) {
        return {
          content: `browser_navigate 被安全策略拦截：${(err as Error).message}`,
          isError: true,
        };
      }

      const client = await deps.browser.ensureClient();
      await client.navigate(target.toString());
      const summary = await client.getDocumentText();

      // 重定向后的最终地址必须再过一次安全校验
      let finalUrl = summary.url || target.toString();
      try {
        finalUrl = guard.assertNavigable(finalUrl).toString();
      } catch (err) {
        return {
          content: `browser_navigate 被安全策略拦截：${(err as Error).message}`,
          isError: true,
        };
      }

      const maxChars = Math.min(
        parsed.data.maxChars ?? MAX_NAVIGATE_PREVIEW_CHARS,
        MAX_NAVIGATE_PREVIEW_CHARS,
      );
      const body = preview(summary.text, maxChars);
      return {
        content: [
          `标题：${summary.title || '(无标题)'}`,
          `最终地址：${finalUrl}`,
          body.truncated ? '(正文已截断)' : '',
          '',
          body.text,
        ]
          .filter((line) => line !== '')
          .join('\n'),
        metadata: { url: finalUrl, title: summary.title, truncated: body.truncated },
      };
    },
  };
}

/** `browser_extract`：提取页面（或指定选择器范围内）的正文 / 链接 / 表单摘要。 */
export function browserExtractTool(deps: BrowserToolsDeps): ToolDefinition {
  return {
    name: 'browser_extract',
    description:
      '提取当前页面渲染后的正文、链接与表单摘要。可用 CSS 选择器限定范围（例如 "#main"），' +
      '超长正文按上限截断。',
    parameters: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description: '可选的 CSS 选择器，限定提取范围（留空则提取整个页面）',
        },
        maxChars: {
          type: 'number',
          description: `正文最大字符数（默认 ${DEFAULT_EXTRACT_CHARS}，上限 ${MAX_EXTRACT_CHARS}）`,
        },
      },
      additionalProperties: false,
    },
    readOnly: true,
    mutates: false,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ensureEnabled(deps.browser);
      const parsed = z
        .object({
          selector: z.string().min(1).optional(),
          maxChars: z.number().int().positive().optional(),
        })
        .safeParse(args);
      if (!parsed.success) {
        return { content: 'browser_extract 参数非法。', isError: true };
      }
      const client = await deps.browser.ensureClient();
      const summary = await client.getDocumentText(parsed.data.selector);
      const maxChars = Math.min(
        parsed.data.maxChars ?? DEFAULT_EXTRACT_CHARS,
        MAX_EXTRACT_CHARS,
      );
      const body = preview(summary.text, maxChars);
      const lines = [
        `标题：${summary.title || '(无标题)'}`,
        `地址：${summary.url}`,
        `链接数：${summary.links.length}`,
        `表单数：${summary.forms.length}`,
        body.truncated ? '(正文已截断)' : '',
        '',
        body.text,
      ].filter((line) => line !== '');

      if (summary.links.length > 0) {
        lines.push('', '链接：');
        for (const link of summary.links.slice(0, 30)) {
          lines.push(`- ${link.text || '(无文本)'} → ${link.href}`);
        }
      }
      if (summary.forms.length > 0) {
        lines.push('', '表单：');
        for (const form of summary.forms.slice(0, 10)) {
          const fields = form.fields.map((f) => `${f.tag}[${f.name || f.type}]`).join(', ');
          lines.push(`- ${form.action || '(无 action)'}：${fields}`);
        }
      }
      return {
        content: lines.join('\n'),
        metadata: {
          url: summary.url,
          title: summary.title,
          linkCount: summary.links.length,
          formCount: summary.forms.length,
          truncated: body.truncated,
        },
      };
    },
  };
}

/** `browser_screenshot`：截取视口或整页 PNG，落盘到附件仓库。 */
export function browserScreenshotTool(deps: BrowserToolsDeps): ToolDefinition {
  return {
    name: 'browser_screenshot',
    description:
      '截取当前浏览器页面的 PNG 截图并存入附件仓库，返回 attachmentId，可直接用于视觉模型与前端预览。',
    parameters: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: '是否截取整页（默认只截当前视口）' },
      },
      additionalProperties: false,
    },
    readOnly: true,
    mutates: false,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ensureEnabled(deps.browser);
      const parsed = z
        .object({ fullPage: z.boolean().optional() })
        .safeParse(args);
      if (!parsed.success) {
        return { content: 'browser_screenshot 参数非法。', isError: true };
      }
      const client = await deps.browser.ensureClient();
      const base64 = await client.captureScreenshot({
        fullPage: parsed.data.fullPage === true,
      });
      if (!base64) {
        return { content: 'browser_screenshot 未能获取截图数据。', isError: true };
      }
      const raw = Buffer.from(base64, 'base64');
      const store = ctx.attachmentStore;
      if (!store) {
        return { content: 'browser_screenshot 需要附件仓库支持，当前环境不可用。', isError: true };
      }
      const ref = await store.save({ raw, name: 'browser-screenshot.png', mime: 'image/png' });
      return {
        content: [
          `截图已保存：${ref.id}`,
          `附件 URL：/api/attachments/${ref.id}`,
          `大小：${raw.byteLength} 字节`,
        ].join('\n'),
        metadata: { attachmentId: ref.id, mime: ref.mime, bytes: raw.byteLength },
      };
    },
  };
}

/** `browser_click`：按 CSS 选择器点击元素。 */
export function browserClickTool(deps: BrowserToolsDeps): ToolDefinition {
  return {
    name: 'browser_click',
    description:
      '按 CSS 选择器点击页面元素，返回点击后的页面状态与地址变化。该操作会改变页面状态，' +
      '只读权限预设下会被拒绝，工作区写权限需要一次性批准。',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '目标元素的 CSS 选择器' },
      },
      required: ['selector'],
      additionalProperties: false,
    },
    readOnly: false,
    mutates: true,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ensureEnabled(deps.browser);
      const parsed = z
        .object({ selector: z.string().min(1) })
        .safeParse(args);
      if (!parsed.success) {
        return { content: 'browser_click 参数非法：需要提供 selector。', isError: true };
      }
      await requireInteractionPermission(ctx, 'browser_click', '浏览器点击', parsed.data.selector, {
        selector: parsed.data.selector,
      });
      const client = await deps.browser.ensureClient();
      const result = await client.click(parsed.data.selector);
      if (!result.found) {
        return {
          content: `browser_click 未命中元素：${result.error ?? parsed.data.selector}`,
          isError: true,
        };
      }
      const summary = await client.getDocumentText();
      return {
        content: [
          `已点击：${result.tag ?? '未知元素'}${result.text ? `（${result.text}）` : ''}`,
          `当前地址：${result.url ?? summary.url}`,
          `页面标题：${summary.title}`,
        ].join('\n'),
        metadata: { url: result.url ?? summary.url, title: summary.title },
      };
    },
  };
}

/** `browser_type`：按 CSS 选择器填入文本。 */
export function browserTypeTool(deps: BrowserToolsDeps): ToolDefinition {
  return {
    name: 'browser_type',
    description:
      '按 CSS 选择器向输入框填入文本，支持先清空（clear）与回车提交（pressEnter）。' +
      '密码框（type="password"）的输入值一律脱敏，不会出现在返回结果或日志里。',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '目标输入框的 CSS 选择器' },
        text: { type: 'string', description: '要填入的文本' },
        clear: { type: 'boolean', description: '填入前是否清空原有内容' },
        pressEnter: { type: 'boolean', description: '填入后是否按回车' },
      },
      required: ['selector', 'text'],
      additionalProperties: false,
    },
    readOnly: false,
    mutates: true,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ensureEnabled(deps.browser);
      const parsed = z
        .object({
          selector: z.string().min(1),
          text: z.string(),
          clear: z.boolean().optional(),
          pressEnter: z.boolean().optional(),
        })
        .safeParse(args);
      if (!parsed.success) {
        return { content: 'browser_type 参数非法：需要提供 selector 与 text。', isError: true };
      }
      const looksSensitive = /password|passwd|secret|token/i.test(parsed.data.selector);
      await requireInteractionPermission(ctx, 'browser_type', '浏览器输入', parsed.data.selector, {
        selector: parsed.data.selector,
        text: looksSensitive ? '***（敏感输入已脱敏）' : parsed.data.text,
      });
      const client = await deps.browser.ensureClient();
      const result = await client.type(parsed.data.selector, parsed.data.text, {
        clear: parsed.data.clear === true,
        pressEnter: parsed.data.pressEnter === true,
      });
      if (!result.found) {
        return {
          content: `browser_type 未命中元素：${result.error ?? parsed.data.selector}`,
          isError: true,
        };
      }
      if (result.isPassword) {
        return {
          content: `已向密码框 ${parsed.data.selector} 填入内容（值已脱敏）。`,
          metadata: { selector: parsed.data.selector, redacted: true },
        };
      }
      return {
        content: `已向 ${parsed.data.selector} 填入 ${result.value?.length ?? 0} 个字符。`,
        metadata: { selector: parsed.data.selector, length: result.value?.length ?? 0 },
      };
    },
  };
}

/** `browser_eval`：在页面上下文执行受限表达式。 */
export function browserEvalTool(deps: BrowserToolsDeps): ToolDefinition {
  return {
    name: 'browser_eval',
    description:
      '在当前页面上下文执行一个 JS 表达式并返回序列化结果（截断至 16 KB，超时 10 秒）。' +
      '该操作同样会改变页面状态，受权限预设约束。',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '要执行的 JS 表达式（不是语句块）' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
    readOnly: false,
    mutates: true,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ensureEnabled(deps.browser);
      const parsed = z
        .object({ expression: z.string().min(1) })
        .safeParse(args);
      if (!parsed.success) {
        return { content: 'browser_eval 参数非法：需要提供 expression。', isError: true };
      }
      await requireInteractionPermission(ctx, 'browser_eval', '浏览器脚本求值', 'page', {
        expression: parsed.data.expression,
      });
      const client = await deps.browser.ensureClient();
      const result = await client.evaluate(parsed.data.expression);
      if (result.error) {
        return { content: `browser_eval 执行失败：${result.error}`, isError: true };
      }
      return {
        content: result.truncated
          ? `${result.value}\n（结果已截断至 16 KB）`
          : result.value,
        metadata: { truncated: result.truncated },
      };
    },
  };
}

/** 一次性拿到 6 个浏览器工具。 */
export function browserTools(deps: BrowserToolsDeps): ToolDefinition[] {
  return [
    browserNavigateTool(deps),
    browserExtractTool(deps),
    browserScreenshotTool(deps),
    browserClickTool(deps),
    browserTypeTool(deps),
    browserEvalTool(deps),
  ];
}
