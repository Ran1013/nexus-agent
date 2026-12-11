import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_IMAGE_BYTES,
  type AttachmentRef,
  type ImageMime,
} from '@nexus/protocol';
import { NotFoundError, ValidationError } from '../errors.js';
import { extensionForMime, sniffImage } from './imageSniff.js';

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

/**
 * 多模态图片附件仓库。
 *
 * - 魔数嗅探真实格式（不信任扩展名 / 前端 mime）
 * - 按月份子目录 + 内容 SHA-256 前缀去重存储
 * - 元数据 sidecar（.json）与图片二进制（0600 权限）分离
 * - 读取前严格校验 id 正则，杜绝任何路径穿越
 */
export class AttachmentStore {
  readonly rootDir: string;

  constructor(options: AttachmentStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
  }

  /** 保存一张图片，返回可直接写入会话日志的轻量元数据。 */
  async save(input: {
    raw: Buffer;
    name?: string;
    mime?: string;
  }): Promise<AttachmentRef> {
    const raw = input.raw;
    if (!Buffer.isBuffer(raw) || raw.length === 0) {
      throw new ValidationError('图片内容为空');
    }
    if (raw.length > MAX_IMAGE_BYTES) {
      throw new ValidationError(
        `图片超过单张上限 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MB`,
      );
    }

    const sniffed = sniffImage(raw);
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
