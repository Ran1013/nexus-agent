import zlib from 'node:zlib';
import {
  documentMimeFromExtension,
  isDocumentMime,
  type DocumentMime,
} from '@nexus/protocol';
import { ValidationError } from '../errors.js';
import { readZip, ZIP_MAGIC, type ZipArchive } from './ZipReader.js';

/**
 * V6：纯 TypeScript 多格式文档文本提取器。
 *
 * 铁律：
 * - **零第三方依赖**：PDF / DOCX / XLSX / CSV / Markdown / TXT / JSON 全部用
 *   纯 TS + Node 内置 `node:zlib` 实现，绝不引入原生 C++ 或重型解析包；
 * - **真实魔数校验**：绝不信任扩展名与请求头 `Content-Type`；
 * - **纯扫描件 PDF 不报错**：提取不到文本时给出友好告警，交由用户改走视觉模型。
 */

export interface ExtractedDocument {
  /** 最终判定的文档类型。 */
  mime: DocumentMime;
  /** 提取出的纯文本。 */
  text: string;
  /** PDF 估算页数。 */
  pageCount?: number;
  /** XLSX 工作表数量。 */
  sheetCount?: number;
  /** 提取告警（例如纯扫描件 PDF 无可提取文本）。 */
  warning?: string;
}

/** 纯扫描件 PDF 的告警文案。 */
export const SCANNED_PDF_WARNING =
  '未检测到可提取文本（可能是纯扫描图片型 PDF），建议截图后使用支持视觉的模型分析。';

/** 单个 PDF 流解压上限（20 MB，防解压炸弹）。 */
const MAX_PDF_STREAM_BYTES = 20 * 1024 * 1024;
/** XLSX 最多解析的工作表数量。 */
const MAX_XLSX_SHEETS = 20;
/** 单个工作表最多解析的行数。 */
const MAX_XLSX_ROWS = 2000;
/** JSON 超过该字节数时不再 pretty-print（保留原始紧凑格式）。 */
const MAX_JSON_PRETTY_BYTES = 512 * 1024;

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 提取文档纯文本。
 *
 * @param raw 原始字节。
 * @param options 文件名与声明 MIME（只作为**候选类型**线索，最终以魔数为准）。
 */
export function extractDocument(
  raw: Buffer,
  options: { name?: string; mime?: string } = {},
): ExtractedDocument {
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    throw new ValidationError('附件内容为空');
  }

  const isPdfMagic = raw.subarray(0, 1024).includes(Buffer.from('%PDF-', 'latin1'));
  const isZipMagic = raw.subarray(0, 4).equals(ZIP_MAGIC);
  const declared = declaredMime(options);

  if (declared === 'application/pdf') {
    if (!isPdfMagic) {
      throw new ValidationError('文件内容不是有效的 PDF（魔数校验失败）');
    }
    return extractPdf(raw);
  }

  if (
    declared === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    declared === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    if (!isZipMagic) {
      throw new ValidationError(
        declared.endsWith('wordprocessingml.document')
          ? '文件内容不是有效的 DOCX（ZIP 魔数校验失败）'
          : '文件内容不是有效的 XLSX（ZIP 魔数校验失败）',
      );
    }
    return extractOffice(raw, declared);
  }

  // 纯文本子类（CSV / Markdown / TXT / JSON）
  if (declared) {
    if (isPdfMagic || isZipMagic) {
      throw new ValidationError('文件内容与声明类型不符（声明为文本文件，实际是二进制文档）');
    }
    return extractPlainText(raw, declared);
  }

  // 未声明类型：按魔数兜底
  if (isPdfMagic) return extractPdf(raw);
  if (isZipMagic) return extractOffice(raw, detectOfficeKind(raw));
  return extractPlainText(raw, 'text/plain');
}

/** 判定候选文档类型：显式声明优先，其次扩展名。 */
function declaredMime(options: { name?: string; mime?: string }): DocumentMime | null {
  if (options.mime && isDocumentMime(options.mime)) {
    return options.mime.trim().toLowerCase() as DocumentMime;
  }
  return documentMimeFromExtension(options.name);
}

/** 依据 ZIP 内部结构判定是 DOCX 还是 XLSX。 */
function detectOfficeKind(raw: Buffer): DocumentMime {
  const archive = readZip(raw);
  if (archive.has('word/document.xml')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (archive.has('xl/workbook.xml')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  throw new ValidationError('无效的 Office 文档：既缺少 word/document.xml 也缺少 xl/workbook.xml');
}

/* ------------------------------------------------------------------ */
/* PDF                                                                  */
/* ------------------------------------------------------------------ */

function extractPdf(raw: Buffer): ExtractedDocument {
  const latin = raw.toString('latin1');
  const pageCount = countPdfPages(latin);
  const chunks = collectPdfStreams(raw, latin);
  const cmap = buildCMap(chunks);
  const pieces: string[] = [];
  for (const chunk of chunks) {
    const text = extractPdfText(chunk, cmap);
    if (text) pieces.push(text);
  }
  const text = cleanupText(pieces.join('\n'));
  if (!text) {
    return { mime: 'application/pdf', text: '', pageCount, warning: SCANNED_PDF_WARNING };
  }
  return { mime: 'application/pdf', text, pageCount };
}

/** 统计 `/Type /Page`（排除 `/Pages`），至少为 1。 */
function countPdfPages(latin: string): number {
  const matches = latin.match(/\/Type\s*\/Page(?![A-Za-z])/g);
  return Math.max(1, matches?.length ?? 1);
}

/**
 * 扫描并解压 PDF 内的所有 stream。
 *
 * `/FlateDecode` 的流用 `zlib.inflateSync` 解压（带 20 MB 上限，坏流容错跳过），
 * 其余流按原始字节处理。
 */
function collectPdfStreams(raw: Buffer, latin: string): string[] {
  const chunks: string[] = [];
  let searchFrom = 0;
  for (;;) {
    const index = latin.indexOf('stream', searchFrom);
    if (index === -1) break;
    if (latin.startsWith('endstream', index)) {
      searchFrom = index + 9;
      continue;
    }
    let dataStart = index + 6;
    if (latin[dataStart] === '\r') dataStart += 1;
    if (latin[dataStart] !== '\n') {
      searchFrom = index + 6;
      continue;
    }
    dataStart += 1;
    const endIndex = latin.indexOf('endstream', dataStart);
    if (endIndex === -1) {
      searchFrom = dataStart;
      continue;
    }
    const dictionary = latin.slice(Math.max(0, index - 400), index);
    const payload = raw.subarray(dataStart, endIndex);
    if (dictionary.includes('/FlateDecode')) {
      try {
        const inflated = zlib.inflateSync(payload, { maxOutputLength: MAX_PDF_STREAM_BYTES });
        chunks.push(inflated.toString('latin1'));
      } catch {
        // 单个流损坏时容错跳过，不影响其余页面
      }
    } else {
      chunks.push(payload.toString('latin1'));
    }
    searchFrom = endIndex + 9;
  }
  return chunks;
}

/** 解析 `ToUnicode` CMap 的 bfchar / bfrange 映射（code → 文本）。 */
function buildCMap(chunks: string[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const chunk of chunks) {
    const charBlocks = chunk.match(/beginbfchar([\s\S]*?)endbfchar/g) ?? [];
    for (const block of charBlocks) {
      const pairs = block.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g) ?? [];
      for (const pair of pairs) {
        const parts = pair.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/);
        if (!parts) continue;
        const code = Number.parseInt(parts[1] as string, 16);
        const target = parts[2] as string;
        if (!Number.isFinite(code)) continue;
        map.set(code, hexToUnicode(target));
      }
    }
    const rangeBlocks = chunk.match(/beginbfrange([\s\S]*?)endbfrange/g) ?? [];
    for (const block of rangeBlocks) {
      const triples = block.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g) ?? [];
      for (const triple of triples) {
        const parts = triple.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/);
        if (!parts) continue;
        const low = Number.parseInt(parts[1] as string, 16);
        const high = Number.parseInt(parts[2] as string, 16);
        const target = parts[3] as string;
        if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) continue;
        const base = target ? Number.parseInt(target, 16) : 0;
        for (let code = low; code <= high && code - low < 65536; code += 1) {
          map.set(code, String.fromCodePoint((base + (code - low)) & 0xffff));
        }
      }
    }
  }
  return map;
}

/** 从 PDF 内容流中提取 `BT ... ET` 文本块里的可见文字。 */
function extractPdfText(content: string, cmap: Map<number, string>): string {
  const blocks = content.match(/BT[\s\S]*?ET/g);
  if (!blocks) return '';
  const out: string[] = [];
  for (const block of blocks) {
    const tokens =
      block.match(
        /\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]*>|\[|\]|TJ|Tj|T\*|'|"-?\d+|\d+/g,
      ) ?? [];
    let piece = '';
    let pendingSpace = false;
    for (const token of tokens) {
      if (token === '[' || token === ']') continue;
      if (token === 'TJ' || token === 'Tj' || token === "'" || token === 'T*') {
        out.push(piece);
        piece = '';
        pendingSpace = false;
        continue;
      }
      if (/^-?\d+$/.test(token)) {
        // TJ 数组里的负数是字距位移，绝对值过大表示插入空格
        if (Number(token) <= -120) pendingSpace = true;
        continue;
      }
      if (token.startsWith('(')) {
        if (pendingSpace) piece += ' ';
        pendingSpace = false;
        piece += decodePdfLiteral(token.slice(1, -1));
        continue;
      }
      if (token.startsWith('<')) {
        if (pendingSpace) piece += ' ';
        pendingSpace = false;
        piece += decodePdfHex(token.slice(1, -1), cmap);
      }
    }
    if (piece) out.push(piece);
  }
  return out.join('\n');
}

/** 解码 PDF 字符串字面量里的转义。 */
function decodePdfLiteral(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = text[i + 1];
    i += 1;
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '(':
        out += '(';
        break;
      case ')':
        out += ')';
        break;
      case '\\':
        out += '\\';
        break;
      case '\n':
        break;
      case undefined:
        break;
      default:
        if (next >= '0' && next <= '7') {
          let octal = next;
          while (octal.length < 3) {
            const peek = text[i + 1];
            if (peek === undefined || peek < '0' || peek > '7') break;
            i += 1;
            octal += peek;
          }
          out += String.fromCharCode(Number.parseInt(octal, 8));
        } else {
          out += next;
        }
    }
  }
  return out;
}

/** 解码 PDF 十六进制字符串（优先走 CMap，其次 UTF-16BE / 单字节）。 */
function decodePdfHex(hex: string, cmap: Map<number, string>): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  if (clean.length % 2 !== 0) return '';
  // UTF-16BE BOM
  if (/^feff/i.test(clean)) {
    try {
      const swapped = Buffer.from(Buffer.from(clean, 'hex').subarray(2));
      swapped.swap16();
      return swapped.toString('utf16le');
    } catch {
      return '';
    }
  }
  let out = '';
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = Number.parseInt(clean.slice(i, i + 2), 16);
    if (!Number.isFinite(code)) continue;
    const mapped = cmap.get(code);
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    if (code >= 32) out += String.fromCharCode(code);
  }
  return out;
}

/** CMap 目标值解码：单字节或 UTF-16BE。 */
function hexToUnicode(hex: string): string {
  if (!hex) return '';
  if (hex.length <= 2) {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCharCode(code) : '';
  }
  try {
    const swapped = Buffer.from(Buffer.from(hex, 'hex'));
    swapped.swap16();
    return swapped.toString('utf16le');
  } catch {
    return '';
  }
}

/** 清理提取出的文本（压缩空白、去掉空行）。 */
function cleanupText(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

/* ------------------------------------------------------------------ */
/* DOCX / XLSX                                                          */
/* ------------------------------------------------------------------ */

function extractOffice(raw: Buffer, kind: DocumentMime): ExtractedDocument {
  const archive = readZip(raw);
  if (kind.endsWith('wordprocessingml.document')) {
    if (archive.has('xl/workbook.xml')) {
      throw new ValidationError('文件内容与声明类型不符：声明为 DOCX，实际包含 XLSX 结构');
    }
    if (!archive.has('word/document.xml')) {
      throw new ValidationError('无效的 DOCX 文件：缺少 word/document.xml');
    }
    return extractDocx(archive);
  }
  if (archive.has('word/document.xml')) {
    throw new ValidationError('文件内容与声明类型不符：声明为 XLSX，实际包含 DOCX 结构');
  }
  if (!archive.has('xl/workbook.xml')) {
    throw new ValidationError('无效的 XLSX 文件：缺少 xl/workbook.xml');
  }
  return extractXlsx(archive);
}

/** 解析 DOCX：段落与表格（行内单元格用 ` | ` 分隔）。 */
function extractDocx(archive: ZipArchive): ExtractedDocument {
  const xml = archive.read('word/document.xml').toString('utf8');
  const tokens =
    xml.match(
      /<w:tbl\b[^>]*>|<\/w:tbl>|<w:tr\b[^>]*>|<\/w:tr>|<w:tc\b[^>]*>|<\/w:tc>|<w:p\b[^>]*>|<\/w:p>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:cr\s*\/>/g,
    ) ?? [];

  const lines: string[] = [];
  const rows: string[] = [];
  let rowCells: string[] = [];
  let tableDepth = 0;
  let inCell = false;
  let cellBuffer = '';
  let paragraph = '';

  const flushParagraph = (): void => {
    const trimmed = paragraph.trim();
    paragraph = '';
    if (inCell) {
      if (trimmed) cellBuffer += `${trimmed}\n`;
      return;
    }
    if (trimmed) lines.push(trimmed);
  };

  for (const token of tokens) {
    if (token.startsWith('<w:tbl')) {
      tableDepth += 1;
      continue;
    }
    if (token === '</w:tbl>') {
      tableDepth = Math.max(0, tableDepth - 1);
      if (tableDepth === 0 && rows.length > 0) {
        lines.push(...rows);
        rows.length = 0;
      }
      continue;
    }
    if (token.startsWith('<w:tr')) {
      rowCells = [];
      continue;
    }
    if (token === '</w:tr>') {
      rows.push(rowCells.join(' | '));
      rowCells = [];
      continue;
    }
    if (token.startsWith('<w:tc')) {
      inCell = true;
      cellBuffer = '';
      continue;
    }
    if (token === '</w:tc>') {
      rowCells.push(cellBuffer.trim().replace(/\n+/g, ' '));
      cellBuffer = '';
      inCell = false;
      continue;
    }
    if (token.startsWith('<w:p')) {
      paragraph = '';
      continue;
    }
    if (token === '</w:p>') {
      flushParagraph();
      continue;
    }
    if (token.startsWith('<w:t')) {
      const content = token.replace(/^<w:t\b[^>]*>/, '').replace(/<\/w:t>$/, '');
      paragraph += decodeXmlEntities(content);
      continue;
    }
    if (token === '<w:tab/>') {
      paragraph += '\t';
      continue;
    }
    if (token === '<w:br/>' || token === '<w:cr/>') {
      paragraph += '\n';
    }
  }
  flushParagraph();
  if (rows.length > 0) lines.push(...rows);

  return { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', text: lines.join('\n') };
}

/** 解析 XLSX：共享字符串 + 多工作表，输出按 Sheet 分组的 TSV 文本。 */
function extractXlsx(archive: ZipArchive): ExtractedDocument {
  const workbookXml = archive.read('xl/workbook.xml').toString('utf8');
  const sheetNames = [...workbookXml.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => m[1] as string);
  const shared = parseSharedStrings(archive);

  const sheetFiles = archive
    .names()
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)\.xml/)?.[1] ?? 0);
      return na - nb;
    })
    .slice(0, MAX_XLSX_SHEETS);

  const lines: string[] = [];
  for (let index = 0; index < sheetFiles.length; index += 1) {
    const name = sheetNames[index] ?? `Sheet${index + 1}`;
    const xml = archive.read(sheetFiles[index] as string).toString('utf8');
    lines.push(`## Sheet: ${name}`);
    for (const row of parseSheetRows(xml, shared).slice(0, MAX_XLSX_ROWS)) {
      lines.push(row.join('\t'));
    }
  }

  return {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    text: lines.join('\n'),
    sheetCount: Math.max(sheetNames.length, sheetFiles.length),
  };
}

/** 解析 `xl/sharedStrings.xml` 的共享字符串表。 */
function parseSharedStrings(archive: ZipArchive): string[] {
  if (!archive.has('xl/sharedStrings.xml')) return [];
  const xml = archive.read('xl/sharedStrings.xml').toString('utf8');
  const out: string[] = [];
  for (const block of xml.match(/<si\b[\s\S]*?<\/si>/g) ?? []) {
    const pieces = [...block.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) =>
      decodeXmlEntities(m[1] ?? ''),
    );
    out.push(pieces.join(''));
  }
  return out;
}

/** 解析工作表 XML 的每一行（返回单元格文本数组）。 */
function parseSheetRows(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (const rowBlock of xml.match(/<row\b[\s\S]*?<\/row>/g) ?? []) {
    const cells: string[] = [];
    for (const cellBlock of rowBlock.match(/<c\b[\s\S]*?(?:\/>|<\/c>)/g) ?? []) {
      const typeMatch = cellBlock.match(/<c\b[^>]*\bt="([^"]*)"/);
      const type = typeMatch?.[1];
      const valueMatch = cellBlock.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
      const raw = valueMatch ? decodeXmlEntities(valueMatch[1] ?? '') : '';
      if (type === 's') {
        const index = Number.parseInt(raw, 10);
        cells.push(Number.isFinite(index) ? (shared[index] ?? '') : '');
      } else if (type === 'inlineStr') {
        const inline = [...cellBlock.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
          .map((m) => decodeXmlEntities(m[1] ?? ''))
          .join('');
        cells.push(inline);
      } else if (type === 'b') {
        cells.push(raw === '1' ? 'TRUE' : 'FALSE');
      } else {
        cells.push(raw);
      }
    }
    rows.push(cells);
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 纯文本：CSV / Markdown / TXT / JSON                                   */
/* ------------------------------------------------------------------ */

function extractPlainText(raw: Buffer, mime: DocumentMime): ExtractedDocument {
  if (raw.includes(0)) {
    throw new ValidationError('检测到二进制内容，拒绝作为文本文件解析');
  }
  let text = raw.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (mime === 'application/json') {
    return { mime, text: formatJson(text, raw.length) };
  }
  if (mime === 'text/csv') {
    return { mime, text: formatCsv(text) };
  }
  return { mime, text: text.trim() };
}

/** JSON：校验合法性并格式化输出（附顶层键 / 长度摘要）。 */
function formatJson(text: string, byteLength: number): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ValidationError(`无效的 JSON 文件：${(err as Error).message}`);
  }
  const summary = describeJson(parsed);
  const body = byteLength <= MAX_JSON_PRETTY_BYTES ? JSON.stringify(parsed, null, 2) : text.trim();
  return `${summary}\n${body}`;
}

/** JSON 顶层结构摘要。 */
function describeJson(parsed: unknown): string {
  if (Array.isArray(parsed)) {
    return `[JSON] 顶层类型: array, 元素数: ${parsed.length}`;
  }
  if (parsed !== null && typeof parsed === 'object') {
    const keys = Object.keys(parsed as Record<string, unknown>);
    const preview = keys.slice(0, 20).join(', ');
    return `[JSON] 顶层类型: object, 顶层键（${keys.length}）: ${preview || '（无）'}`;
  }
  return `[JSON] 顶层类型: ${typeof parsed}`;
}

/** CSV：保留原始内容并附带行数 / 列数摘要。 */
function formatCsv(text: string): string {
  const rows = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const columns = rows.length > 0 ? (rows[0] as string).split(',').length : 0;
  return `[CSV] 数据行: ${Math.max(0, rows.length - 1)}, 列数: ${columns}\n${text.trim()}`;
}

/* ------------------------------------------------------------------ */
/* XML 实体                                                             */
/* ------------------------------------------------------------------ */

/** XML 实体反转义（`&amp;` / `&lt;` / `&gt;` / `&quot;` / `&apos;` / `&#...;`）。 */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9A-Fa-f]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return match;
    }
  });
}
