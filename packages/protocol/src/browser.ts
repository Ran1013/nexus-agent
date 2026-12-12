import { z } from 'zod';

/**
 * V9：纯 TS 浏览器自动化（Chrome DevTools Protocol）协议契约。
 *
 * 铁律：CDP 驱动**只允许**使用 Node.js 22+ 内置 `WebSocket` 与标准库，
 * 严禁 playwright / puppeteer / ws / selenium / chrome-remote-interface 等外部依赖。
 */

/** 浏览器连接模式。 */
export const BrowserConnectionModeSchema = z.enum(['isolated', 'attach']);
export type BrowserConnectionMode = z.infer<typeof BrowserConnectionModeSchema>;

/** 浏览器配置（落盘于 `<stateRoot>/browser.json`，0600）。 */
export const BrowserConfigSchema = z.object({
  /** 总开关：关闭时 6 个浏览器工具一律不注册 / 不可调用。 */
  enabled: z.boolean().default(false),
  /**
   * 连接模式：
   * - `isolated`：拉起隔离的无头 Chrome 实例（不碰用户个人配置与 Cookie）；
   * - `attach`：附着用户手动开启调试端口的本机 Chrome。
   */
  mode: BrowserConnectionModeSchema.default('isolated'),
  /** attach 模式的 CDP 地址（仅允许回环地址）。 */
  cdpUrl: z.string().nullable().default(null),
  /** 是否允许导航到 localhost / 127.0.0.1 / ::1（默认关闭，SSRF 硬拦截）。 */
  allowLocalhost: z.boolean().default(false),
  /** 空闲回收超时（毫秒，默认 5 分钟）。 */
  idleTimeoutMs: z.number().int().positive().default(300_000),
  /** 自定义 Chrome / Chromium 可执行文件路径（留空则自动探测）。 */
  executablePath: z.string().nullable().default(null),
});
export type BrowserConfig = z.infer<typeof BrowserConfigSchema>;

/** 浏览器运行态（对外只读视图，绝不暴露内部路径之外的敏感信息）。 */
export const BrowserStatusSchema = z.object({
  /** 配置里的总开关。 */
  enabled: z.boolean(),
  mode: BrowserConnectionModeSchema,
  /** 当前是否有活跃的浏览器会话。 */
  running: z.boolean(),
  /** 实际生效的 CDP 地址。 */
  cdpUrl: z.string().nullable().default(null),
  /** 实际使用的浏览器可执行文件路径。 */
  executablePath: z.string().nullable().default(null),
  /** 当前打开的标签页数量。 */
  pageCount: z.number().int().nonnegative().default(0),
  /** 最近一次错误（已脱敏）。 */
  lastError: z.string().nullable().default(null),
  /** 本次浏览器会话启动时间。 */
  startedAt: z.string().nullable().default(null),
});
export type BrowserStatus = z.infer<typeof BrowserStatusSchema>;

/** 浏览器页面摘要（导航 / 提取结果的公共结构）。 */
export const BrowserPageSummarySchema = z.object({
  url: z.string(),
  title: z.string().default(''),
  /** 精简文本预览。 */
  text: z.string().default(''),
  /** 文本是否因长度上限被截断。 */
  truncated: z.boolean().default(false),
});
export type BrowserPageSummary = z.infer<typeof BrowserPageSummarySchema>;
