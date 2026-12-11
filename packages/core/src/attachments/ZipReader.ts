import zlib from 'node:zlib';
import { ValidationError } from '../errors.js';

/**
 * V6：纯 TypeScript ZIP 读取器（零第三方依赖，仅用 Node 内置 `node:zlib`）。
 *
 * 铁律（安全底线一票否决项）：
 * - **绝不信任文件名**：绝对路径、`..` 路径段、反斜杠穿越一律拒绝；
 * - **ZIP 炸弹三道防线**：条目数上限、单条目解压上限、总解压字节上限；
 * - **只支持 Stored(0) 与 Deflate(8)**：其他压缩方式直接拒绝（不做投机解压）；
 * - **绝不越界读取**：所有偏移都做边界检查，坏包宁可报错也不返回半个文件。
 */

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;

/** ZIP 魔数：`PK\x03\x04`。 */
export const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export interface ZipReaderOptions {
  /** 最大条目数（默认 500）。 */
  maxEntries?: number;
  /** 总解压字节上限（默认 20 MB）。 */
  maxTotalUncompressedBytes?: number;
  /** 单条目解压字节上限（默认 10 MB）。 */
  maxSingleFileBytes?: number;
}

export interface ZipEntry {
  /** ZIP 内的条目名（已通过路径安全校验）。 */
  name: string;
  /** 压缩方式：0 = Stored，8 = Deflate。 */
  compressionMethod: number;
  /** 压缩后字节数。 */
  compressedSize: number;
  /** 解压后字节数（来自中央目录，可能被恶意伪造，仅作提示）。 */
  uncompressedSize: number;
  /** 本地文件头在文件中的偏移。 */
  localHeaderOffset: number;
}

export interface ZipArchive {
  /** 全部条目（按中央目录顺序）。 */
  entries: ZipEntry[];
  /** 条目名集合。 */
  names(): string[];
  /** 是否存在指定条目。 */
  has(name: string): boolean;
  /** 读取并解压指定条目。 */
  read(name: string): Buffer;
}

/** 默认安全阈值。 */
export const ZIP_DEFAULTS = {
  maxEntries: 500,
  maxTotalUncompressedBytes: 20 * 1024 * 1024,
  maxSingleFileBytes: 10 * 1024 * 1024,
} as const;

/**
 * 校验 ZIP 条目名的路径安全性。
 *
 * 拒绝：绝对路径（`/` 或 `\` 或盘符开头）、包含 `..` 路径段、包含反斜杠。
 */
export function assertSafeZipEntryName(name: string): void {
  if (!name) {
    throw new ValidationError('ZIP 条目名非法（为空）');
  }
  if (name.includes('\\')) {
    throw new ValidationError(`ZIP 条目名非法（包含反斜杠）：${name}`);
  }
  if (name.startsWith('/')) {
    throw new ValidationError(`ZIP 条目名非法（绝对路径）：${name}`);
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new ValidationError(`ZIP 条目名非法（绝对路径）：${name}`);
  }
  const segments = name.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new ValidationError(`ZIP 条目名非法（路径穿越）：${name}`);
  }
}

/** 从文件尾向前查找 EOCD（End of Central Directory）记录。 */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const minSize = 22;
  if (buffer.length < minSize) {
    throw new ValidationError('文件太小，不是有效的 ZIP 包');
  }
  // EOCD 最多带 65535 字节注释
  const searchStart = Math.max(0, buffer.length - (65535 + minSize));
  for (let offset = buffer.length - minSize; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
      return offset;
    }
  }
  throw new ValidationError('不是有效的 ZIP 包（缺少中央目录结束记录）');
}

/**
 * 读取 ZIP 包。
 *
 * @param raw ZIP 字节。
 * @param options 安全阈值（可调小以测试拦截路径）。
 */
export function readZip(raw: Buffer, options: ZipReaderOptions = {}): ZipArchive {
  const maxEntries = options.maxEntries ?? ZIP_DEFAULTS.maxEntries;
  const maxTotal = options.maxTotalUncompressedBytes ?? ZIP_DEFAULTS.maxTotalUncompressedBytes;
  const maxSingle = options.maxSingleFileBytes ?? ZIP_DEFAULTS.maxSingleFileBytes;

  if (!Buffer.isBuffer(raw) || raw.length < 4) {
    throw new ValidationError('文件太小，不是有效的 ZIP 包');
  }
  if (!raw.subarray(0, 4).equals(ZIP_MAGIC)) {
    throw new ValidationError('文件内容不是有效的 ZIP 包（魔数校验失败）');
  }

  const eocd = findEndOfCentralDirectory(raw);
  const totalEntries = raw.readUInt16LE(eocd + 10);
  const centralDirSize = raw.readUInt32LE(eocd + 12);
  const centralDirOffset = raw.readUInt32LE(eocd + 16);

  if (totalEntries > maxEntries) {
    throw new ValidationError('ZIP 条目数超过安全上限');
  }
  if (centralDirOffset + centralDirSize > raw.length) {
    throw new ValidationError('ZIP 中央目录越界（文件已损坏）');
  }

  const entries: ZipEntry[] = [];
  let cursor = centralDirOffset;
  let declaredUncompressed = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > raw.length) {
      throw new ValidationError('ZIP 中央目录越界（文件已损坏）');
    }
    if (raw.readUInt32LE(cursor) !== CENTRAL_DIRECTORY) {
      throw new ValidationError('ZIP 中央目录项签名非法（文件已损坏）');
    }
    const compressionMethod = raw.readUInt16LE(cursor + 10);
    const compressedSize = raw.readUInt32LE(cursor + 20);
    const uncompressedSize = raw.readUInt32LE(cursor + 24);
    const nameLength = raw.readUInt16LE(cursor + 28);
    const extraLength = raw.readUInt16LE(cursor + 30);
    const commentLength = raw.readUInt16LE(cursor + 32);
    const localHeaderOffset = raw.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    if (nameStart + nameLength > raw.length) {
      throw new ValidationError('ZIP 条目名越界（文件已损坏）');
    }
    const name = raw.subarray(nameStart, nameStart + nameLength).toString('utf8');
    assertSafeZipEntryName(name);
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new ValidationError(`ZIP 条目使用了不支持的压缩方式：${name}`);
    }
    // 纵深防御：中央目录声明的解压大小先过一遍闸门，
    // 经典 ZIP 炸弹（声明超大 / 压缩比离谱）在解压前就被拦下。
    if (uncompressedSize > maxSingle) {
      throw new ValidationError(`ZIP 单个条目解压超过安全上限：${name}`);
    }
    declaredUncompressed += uncompressedSize;
    if (declaredUncompressed > maxTotal) {
      throw new ValidationError('ZIP 解压总大小超过安全上限（疑似 ZIP 炸弹）');
    }
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nameStart + nameLength + extraLength + commentLength;
  }

  let totalUncompressed = 0;

  const read = (name: string): Buffer => {
    const entry = entries.find((item) => item.name === name);
    if (!entry) {
      throw new ValidationError(`ZIP 内不存在条目：${name}`);
    }
    const dataStart = entry.localHeaderOffset + 30;
    if (entry.localHeaderOffset + 30 > raw.length) {
      throw new ValidationError('ZIP 本地文件头越界（文件已损坏）');
    }
    if (raw.readUInt32LE(entry.localHeaderOffset) !== LOCAL_FILE_HEADER) {
      throw new ValidationError('ZIP 本地文件头签名非法（文件已损坏）');
    }
    const nameLength = raw.readUInt16LE(entry.localHeaderOffset + 26);
    const extraLength = raw.readUInt16LE(entry.localHeaderOffset + 28);
    const dataOffset = dataStart + nameLength + extraLength;
    const dataEnd = dataOffset + entry.compressedSize;
    if (dataEnd > raw.length) {
      throw new ValidationError('ZIP 条目数据越界（文件已损坏）');
    }
    const compressed = raw.subarray(dataOffset, dataEnd);

    let out: Buffer;
    if (entry.compressionMethod === 0) {
      out = Buffer.from(compressed);
    } else {
      try {
        out = zlib.inflateRawSync(compressed, { maxOutputLength: maxSingle });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException & { code?: string }).code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ValidationError(
            `ZIP 单个条目解压超过安全上限：${name}（上限 ${maxSingle} 字节）`,
          );
        }
        throw new ValidationError(`ZIP 条目解压失败：${name}`);
      }
    }

    if (out.length > maxSingle) {
      throw new ValidationError(`ZIP 单个条目解压超过安全上限：${name}`);
    }
    totalUncompressed += out.length;
    if (totalUncompressed > maxTotal) {
      throw new ValidationError('ZIP 解压总大小超过安全上限（疑似 ZIP 炸弹）');
    }
    return out;
  };

  return {
    entries,
    names: () => entries.map((entry) => entry.name),
    has: (name: string) => entries.some((entry) => entry.name === name),
    read,
  };
}
