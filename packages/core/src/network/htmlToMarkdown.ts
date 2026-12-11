/**
 * 纯 TS 的 HTML → Markdown 转换。
 *
 * 采用**词法预清洗**（正则扫描剥离噪音标签）而非完整 DOM 解析：
 * - 先剥离注释与 script / style / noscript / svg / iframe / canvas / template；
 * - 提取 `<title>`；
 * - 再把剩余 HTML 转换成保留标题层级、列表、代码块、表格的 Markdown；
 * - `<a href>` 的相对路径按最终 URL 解析为绝对链接；
 * - 解码常见 HTML 实体，压缩连续空行。
 */

/** 待转换 HTML 的体积上限（256 KB），防止超大 DOM 卡死事件循环。 */
export const MAX_HTML_BYTES = 256 * 1024;

/** 需要从正文中剥离的噪音标签。 */
const NOISE_TAGS = [
  'script',
  'style',
  'noscript',
  'svg',
  'iframe',
  'canvas',
  'template',
] as const;

export interface HtmlToMarkdownOptions {
  /** 最终 URL，用于把相对链接补成绝对链接。 */
  baseUrl?: string;
}

/** 提取 `<title>` 文本。 */
export function extractTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match ? decodeEntities(match[1] ?? '').trim() : '';
}

/** 词法预清洗：剥离注释与噪音标签，并限制体积。 */
export function sanitizeHtml(html: string): string {
  let out = html.length > MAX_HTML_BYTES ? html.slice(0, MAX_HTML_BYTES) : html;
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of NOISE_TAGS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), '');
    // 未闭合的自闭合形式
    out = out.replace(new RegExp(`<${tag}\\b[^>]*/?>`, 'gi'), '');
  }
  return out;
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&hellip;': '…',
  '&mdash;': '—',
  '&ndash;': '–',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&lsquo;': '‘',
  '&rsquo;': '’',
  '&copy;': '©',
  '&reg;': '®',
  '&trade;': '™',
};

/** 解码常见 HTML 实体（含数字实体）。 */
export function decodeEntities(text: string): string {
  let out = text.replace(/&(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (match) => {
    const named = ENTITIES[match.toLowerCase()];
    if (named) return named;
    const num = /^&#(\d+);$/.exec(match);
    if (num) return String.fromCodePoint(Number.parseInt(num[1] as string, 10));
    const hex = /^&#x([0-9a-fA-F]+);$/.exec(match);
    if (hex) return String.fromCodePoint(Number.parseInt(hex[1] as string, 16));
    return match;
  });
  return out;
}

/** 把相对链接补成绝对链接。 */
function absolutize(href: string, baseUrl: string | undefined): string {
  const trimmed = href.trim();
  if (!trimmed) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  if (trimmed.startsWith('#')) return trimmed;
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

/**
 * HTML → Markdown。
 *
 * 保留：标题层级、有序 / 无序列表、代码块、行内代码、表格、段落、链接。
 */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
  let text = sanitizeHtml(html);

  // 表格：先整块提取成 Markdown 表格，避免被后续行级处理打散
  const tables: string[] = [];
  text = text.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_all, inner: string) => {
    const rows: string[][] = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(inner)) !== null) {
      const cells: string[] = [];
      const cellRe = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowMatch[1] as string)) !== null) {
        cells.push(stripTags(cellMatch[2] as string).replace(/\s+/g, ' ').trim());
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length === 0) return '';
    const width = Math.max(...rows.map((r) => r.length));
    const lines: string[] = [];
    const header = rows[0] as string[];
    lines.push(`| ${[...header, ...Array(width - header.length).fill('')].join(' | ')} |`);
    lines.push(`| ${Array(width).fill('---').join(' | ')} |`);
    for (const row of rows.slice(1)) {
      lines.push(`| ${[...row, ...Array(width - row.length).fill('')].join(' | ')} |`);
    }
    tables.push(lines.join('\n'));
    return `\u0000TABLE${tables.length - 1}\u0000`;
  });

  // 代码块（pre > code）
  const codeBlocks: string[] = [];
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_all, inner: string) => {
    const code = stripTags(inner).replace(/\n+$/, '');
    codeBlocks.push(code);
    return `\u0000CODE${codeBlocks.length - 1}\u0000`;
  });

  // 标题
  text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_all, level: string, inner: string) => {
    const body = stripTags(inner).trim();
    if (!body) return '';
    return `\n${'#'.repeat(Number(level))} ${body}\n`;
  });

  // 列表
  text = text.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_all, inner: string) => {
    const body = inlineMarkdown(stripTags(inner).trim(), options.baseUrl);
    return `\n- ${body}`;
  });

  // 行内代码
  const inlineCodes: string[] = [];
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_all, inner: string) => {
    inlineCodes.push(stripTags(inner).trim());
    return `\u0000IC${inlineCodes.length - 1}\u0000`;
  });

  // 链接
  text = text.replace(/<a\b[^>]*href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_all, href: string, inner: string) => {
    const label = stripTags(inner).trim();
    const url = absolutize(decodeEntities(href), options.baseUrl);
    if (!label) return url;
    if (!url) return label;
    return `[${label}](${url})`;
  });

  // 段落与换行
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p>/gi, '\n\n');
  text = text.replace(/<\/div>/gi, '\n');
  text = text.replace(/<\/li>/gi, '\n');
  text = text.replace(/<[^>]+>/g, '');

  text = decodeEntities(text);

  // 还原占位符
  text = text.replace(/\u0000TABLE(\d+)\u0000/g, (_all, idx: string) => tables[Number(idx)] ?? '');
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_all, idx: string) => {
    const code = codeBlocks[Number(idx)] ?? '';
    return `\n\`\`\`\n${code}\n\`\`\`\n`;
  });
  text = text.replace(/\u0000IC(\d+)\u0000/g, (_all, idx: string) => {
    const code = inlineCodes[Number(idx)] ?? '';
    return `\`${code}\``;
  });

  // 清理多余空行
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

/** 去掉全部标签，保留文本内容。 */
function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

/** 行内 Markdown 修补（列表项内部）。 */
function inlineMarkdown(text: string, baseUrl: string | undefined): string {
  return decodeEntities(text).trim();
}
