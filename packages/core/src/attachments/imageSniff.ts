import type { ImageMime } from '@nexus/protocol';
import { ValidationError } from '../errors.js';

/**
 * 图片文件头魔数嗅探 + 纯 TS 宽高解析。
 *
 * 严禁只信扩展名或前端传来的 mime：所有入库图片都必须通过真实字节判定格式，
 * 以嗅探出的真实 MIME 为准落盘。
 */

export interface SniffedImage {
  mime: ImageMime;
  width?: number;
  height?: number;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

function isJpeg(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isGif(buf: Buffer): boolean {
  if (buf.length < 6) return false;
  const head = buf.subarray(0, 6).toString('latin1');
  return head === 'GIF87a' || head === 'GIF89a';
}

function isWebp(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  return (
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  );
}

/** 解析 PNG 宽高（IHDR chunk 偏移 16..24，大端 uint32）。 */
function readPngSize(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 24) return {};
  if (buf.subarray(12, 16).toString('latin1') !== 'IHDR') return {};
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * 解析 JPEG 宽高：扫描 SOF0..SOF3（排除 DHT/DAC/RSTn 等标记），
 * 段结构为 FF Cx <len:2> <precision:1> <height:2> <width:2>。
 */
function readJpegSize(buf: Buffer): { width?: number; height?: number } {
  let offset = 2;
  while (offset + 9 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1] ?? 0;
    // 填充字节
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // 独立标记（无长度字段）
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    const length = buf.readUInt16BE(offset + 2);
    const isSof = marker >= 0xc0 && marker <= 0xc3;
    if (isSof) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    if (length < 2) break;
    offset += 2 + length;
  }
  return {};
}

/** 解析 GIF 宽高（偏移 6..10，小端 uint16）。 */
function readGifSize(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 10) return {};
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

/** 解析 WebP 宽高：支持 VP8 / VP8L / VP8X 三种子格式。 */
function readWebpSize(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 30) return {};
  const chunk = buf.subarray(12, 16).toString('latin1');
  if (chunk === 'VP8 ') {
    // lossy: 帧头起始码 9d 01 2a，宽度/高度为 16bit 小端（各除以 2 缩放）
    if (buf.length < 30) return {};
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    // lossless: 1 字节签名 + 14bit 宽 -1 + 14bit 高 -1
    if (buf.length < 25) return {};
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    if (buf.length < 30) return {};
    const width = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16));
    const height = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16));
    return { width, height };
  }
  return {};
}

/**
 * 嗅探图片真实格式与尺寸。
 * 无法识别时抛 `ValidationError`（HTTP 400）。
 */
export function sniffImage(buffer: Buffer): SniffedImage {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ValidationError('图片内容为空');
  }
  if (isPng(buffer)) {
    return { mime: 'image/png', ...readPngSize(buffer) };
  }
  if (isJpeg(buffer)) {
    return { mime: 'image/jpeg', ...readJpegSize(buffer) };
  }
  if (isGif(buffer)) {
    return { mime: 'image/gif', ...readGifSize(buffer) };
  }
  if (isWebp(buffer)) {
    return { mime: 'image/webp', ...readWebpSize(buffer) };
  }
  throw new ValidationError(
    '不支持的图片格式或文件已损坏（仅支持 PNG / JPEG / WebP / GIF）',
  );
}

/** MIME 到扩展名的映射（落盘文件名用）。 */
export function extensionForMime(mime: ImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
  }
}
