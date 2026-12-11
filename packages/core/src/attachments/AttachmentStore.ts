import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  type AttachmentRef,
  type DocumentMime,
  type ImageMime,
} from '@nexus/protocol';
import { NotFoundError, ValidationError } from '../errors.js';
import { extensionForMime, sniffImage } from './imageSniff.js';
import { extractDocument } from './DocumentExtractor.js';

export interface AttachmentStoreOptions {
  /** 附件仓库根目录（`<stateRoot>/attachments`）。 */
  rootDir: string;
}

/** 附件 id 严格格式：`att_<YYYYMM>_<sha12>`。任何其他形态直接拒绝，防路径穿越。 */
const ATTACHMENT_ID_PATTERN = /^att_(\d{6})_([a-f0-9]{12})$/;

/** 校验附件 id 合法性；不匹配直接抛 ValidationError。 */
export function assertAttachmentId(id: string): { month: string; sha12: string } {
  const match = ATTACHMENT_ID_PATTERN.exec(id);
  if (!match) {
    throw new ValidationError(`非法附件 ID：${id}`);
  }
  return { month: match[1] as string, sha12: match[2] as string };
}

/** 文档 MIME → 落盘扩展名。 */
const DOCUMENT_EXTENSIONS: Record<DocumentMime, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'application/json': 'json',
};

/** 提取文本分页的默认窗口大小。 */
export const DEFAULT_TEXT_PAGE_LIMIT = 8000;
/** 单次分页允许的最大窗口（防止一次读爆内存）。 */
export const MAX_TEXT_PAGE_LIMIT = 20_000;
/** 关键词检索最多返回的命中条数。 */
export const MAX_TEXT_QUERY_MATCHES = 20;

/** 提取文本的读取结果。 */
export interface ExtractedTextResult {
  id: string;
  /** 当前片段内容（分页时为片段，检索时为命中行拼接）。 */
  content: string;
  /** 提取文本总字符数。 */
  totalChars: number;
  /** 本次分页的起始字符偏移。 */
  offset: number;
  /** 下一段起始偏移；已到末尾时为 null。 */
  nextOffset: number | null;
  /** 是否还有后续内容。 */
  hasMore: boolean;
  /** 关键词检索的命中明细。 */
  matches?: { line: number; text: string }[];
}

/**
 * 多模态附件仓库（V3 图片 + V6 文档）。
 *
 * - 魔数嗅探真实格式（不信任扩展名 / 前端 mime）
 * - 按月份子目录 + 内容 SHA-256 前缀去重存储
 * - 元数据 sidecar（.json）与二进制（0600 权限）分离
 * - V6：文档原件落 `<id>.<ext>`，提取文本落 `<id>.txt`（同为 0600）
 * - 读取前严格校验 id 正则，杜绝任何路径穿越
 */
export class AttachmentStore {
  readonly rootDir: string;

  constructor(options: AttachmentStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
  }

  /**
   * 保存一个附件（图片或文档），返回可直接写入会话日志的轻量元数据。
   *
   * 分流规则：先按真实魔数尝试图片嗅探；命中则走 V3 图片链路，
   * 否则按 V6 文档链路做魔数校验 + 文本提取。
   */
  async save(input: {
    raw: Buffer;
    name?: string;
    mime?: string;
  }): Promise<AttachmentRef> {
    const raw = input.raw;
    if (!Buffer.isBuffer(raw) || raw.length === 0) {
      throw new ValidationError('附件内容为空');
    }

    const sniffed = trySniffImage(raw);
    if (sniffed) {
      return this.saveImage(raw, input, sniffed);
    }
    // 扩展名声明是图片但魔数对不上：绝不放行（保持 V3 的硬拦截语义）
    if (/\.(png|jpe?g|webp|gif)$/i.test(input.name ?? '')) {
      throw new ValidationError(
        '不支持的图片格式或文件已损坏（仅支持 PNG / JPEG / WebP / GIF）',
      );
    }
    return this.saveDocument(raw, input);
  }

  /** V3 图片落盘链路。 */
  private async saveImage(
    raw: Buffer,
    input: { name?: string; mime?: string },
    sniffed: { mime: ImageMime; width?: number; height?: number },
  ): Promise<AttachmentRef> {
    if (raw.length > MAX_IMAGE_BYTES) {
      throw new ValidationError(
        `图片超过单张上限 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MB`,
      );
    }
    const mime: ImageMime = sniffed.mime;
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const sha12 = sha256.slice(0, 12);
    const now = new Date();
    const monthNum = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const id = `att_${monthNum}_${sha12}`;
    const monthDirName = `${monthNum.slice(0, 4)}-${monthNum.slice(4, 6)}`;
    const monthDir = path.join(this.rootDir, monthDirName);
    const fileName = `${id}.${extensionForMime(mime)}`;
    const relPath = path.join(monthDirName, fileName);
    const absPath = path.join(this.rootDir, relPath);

    await fsp.mkdir(monthDir, { recursive: true });
    // 内容寻址：同样的字节只落一份盘
    await fsp.writeFile(absPath, raw, { mode: 0o600 });

    const ref: AttachmentRef = {
      id,
      name: input.name?.trim() || fileName,
      kind: 'image',
      mime,
      size: raw.length,
      sha256,
      width: sniffed.width,
      height: sniffed.height,
      createdAt: now.toISOString(),
      relPath,
    };

    await fsp.writeFile(
      path.join(monthDir, `${id}.json`),
      `${JSON.stringify(ref, null, 2)}\n`,
      { mode: 0o600 },
    );

    return ref;
  }

  /** V6 文档落盘链路：原件 + 提取文本双写（均 0600）。 */
  private async saveDocument(
    raw: Buffer,
    input: { name?: string; mime?: string },
  ): Promise<AttachmentRef> {
    if (raw.length > MAX_DOCUMENT_BYTES) {
      throw new ValidationError(
        `文档超过单文件上限 ${Math.floor(MAX_DOCUMENT_BYTES / 1024 / 1024)} MB`,
      );
    }
    // 魔数 / 内容结构校验失败时直接抛 ValidationError（HTTP 400）
    const extracted = extractDocument(raw, { name: input.name, mime: input.mime });

    const sha256 = createHash('sha256').update(raw).digest('hex');
    const sha12 = sha256.slice(0, 12);
    const now = new Date();
    const monthNum = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const id = `att_${monthNum}_${sha12}`;
    const monthDirName = `${monthNum.slice(0, 4)}-${monthNum.slice(4, 6)}`;
    const monthDir = path.join(this.rootDir, monthDirName);
    const fileName = `${id}.${DOCUMENT_EXTENSIONS[extracted.mime]}`;
    const relPath = path.join(monthDirName, fileName);
    const textFileName = `${id}.txt`;
    const extractedTextRelPath = path.join(monthDirName, textFileName);

    await fsp.mkdir(monthDir, { recursive: true });
    await fsp.writeFile(path.join(this.rootDir, relPath), raw, { mode: 0o600 });
    await fsp.writeFile(path.join(this.rootDir, extractedTextRelPath), extracted.text, {
      mode: 0o600,
    });

    const ref: AttachmentRef = {
      id,
      name: input.name?.trim() || fileName,
      kind: 'document',
      mime: extracted.mime,
      size: raw.length,
      sha256,
      textChars: extracted.text.length,
      extractedTextRelPath,
      createdAt: now.toISOString(),
      relPath,
      ...(extracted.pageCount !== undefined ? { pageCount: extracted.pageCount } : {}),
      ...(extracted.sheetCount !== undefined ? { sheetCount: extracted.sheetCount } : {}),
      ...(extracted.warning !== undefined ? { extractionWarning: extracted.warning } : {}),
    };

    await fsp.writeFile(
      path.join(monthDir, `${id}.json`),
      `${JSON.stringify(ref, null, 2)}\n`,
      { mode: 0o600 },
    );

    return ref;
  }

  /** 读取附件元数据；不存在抛 NotFoundError（HTTP 404）。 */
  async get(id: string): Promise<AttachmentRef> {
    const { month } = assertAttachmentId(id);
    const monthDir = path.join(this.rootDir, `${month.slice(0, 4)}-${month.slice(4, 6)}`);
    const metaPath = path.join(monthDir, `${id}.json`);
    let raw: string;
    try {
      raw = await fsp.readFile(metaPath, 'utf8');
    } catch {
      throw new NotFoundError(`附件不存在：${id}`);
    }
    try {
      return JSON.parse(raw) as AttachmentRef;
    } catch {
      throw new ValidationError(`附件元数据已损坏：${id}`);
    }
  }

  /** 读取附件原始二进制。 */
  async readBytes(id: string): Promise<Buffer> {
    const ref = await this.get(id);
    // relPath 来自内核自己写入的 sidecar，但仍做一次越界校验以防元数据被篡改
    const abs = path.resolve(this.rootDir, ref.relPath);
    if (!abs.startsWith(this.rootDir + path.sep)) {
      throw new ValidationError(`附件路径非法：${id}`);
    }
    try {
      return await fsp.readFile(abs);
    } catch {
      throw new NotFoundError(`附件不存在：${id}`);
    }
  }

  /** 读取附件并编码为 Base64（送入模型的载荷）。 */
  async readBase64(id: string): Promise<{ mime: ImageMime; base64: string }> {
    const ref = await this.get(id);
    if (ref.kind !== 'image') {
      throw new ValidationError(`附件不是图片：${id}`);
    }
    const buffer = await this.readBytes(id);
    return { mime: ref.mime as ImageMime, base64: buffer.toString('base64') };
  }

  /**
   * V6：读取文档提取出的纯文本（分页或关键词检索）。
   *
   * @param options.offset 分页起始字符偏移（默认 0）。
   * @param options.limit 分页窗口大小（默认 8000，最大 20000）。
   * @param options.query 关键词（大小写不敏感），命中时返回最多 20 条明细。
   */
  async readExtractedText(
    id: string,
    options: { offset?: number; limit?: number; query?: string } = {},
  ): Promise<ExtractedTextResult> {
    const { month } = assertAttachmentId(id);
    const monthDir = path.join(this.rootDir, `${month.slice(0, 4)}-${month.slice(4, 6)}`);
    const textPath = path.join(monthDir, `${id}.txt`);
    // 再次做一次越界校验：即便 id 正则合法，也绝不越出附件仓库
    const resolved = path.resolve(textPath);
    if (!resolved.startsWith(this.rootDir + path.sep)) {
      throw new ValidationError(`附件路径非法：${id}`);
    }
    let text: string;
    try {
      text = await fsp.readFile(resolved, 'utf8');
    } catch {
      throw new NotFoundError(`附件提取文本不存在：${id}`);
    }

    const totalChars = text.length;
    const query = options.query?.trim();
    if (query) {
      const needle = query.toLowerCase();
      const matches: { line: number; text: string }[] = [];
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] as string;
        if (!line.toLowerCase().includes(needle)) continue;
        matches.push({ line: index + 1, text: line.slice(0, 500) });
        if (matches.length >= MAX_TEXT_QUERY_MATCHES) break;
      }
      return {
        id,
        content: matches.map((m) => `L${m.line}: ${m.text}`).join('\n'),
        totalChars,
        offset: 0,
        nextOffset: null,
        hasMore: false,
        matches,
      };
    }

    const rawOffset = options.offset ?? 0;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
    const rawLimit = options.limit ?? DEFAULT_TEXT_PAGE_LIMIT;
    const limit = Math.min(
      MAX_TEXT_PAGE_LIMIT,
      Number.isFinite(rawLimit) ? Math.max(1, Math.trunc(rawLimit)) : DEFAULT_TEXT_PAGE_LIMIT,
    );
    const content = text.slice(offset, offset + limit);
    const end = offset + content.length;
    const hasMore = end < totalChars;
    return {
      id,
      content,
      totalChars,
      offset,
      nextOffset: hasMore ? end : null,
      hasMore,
    };
  }

  /** 批量读取：保持顺序，跳过已失效的附件。 */
  async readAll(ids: string[]): Promise<AttachmentRef[]> {
    const out: AttachmentRef[] = [];
    for (const id of ids) {
      try {
        out.push(await this.get(id));
      } catch {
        /* 附件已丢失时静默跳过，不阻塞会话 */
      }
    }
    return out;
  }
}

/** 图片魔数嗅探（不抛错版本：非图片返回 null）。 */
function trySniffImage(raw: Buffer): { mime: ImageMime; width?: number; height?: number } | null {
  try {
    return sniffImage(raw);
  } catch {
    return null;
  }
}
