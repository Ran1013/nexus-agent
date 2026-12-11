import zlib from 'node:zlib';

/**
 * 测试用 ZIP 构造器（纯 TypeScript + node:zlib，零第三方依赖）。
 *
 * 构造真实的 ZIP 结构：Local File Header + 数据 + Central Directory + EOCD，
 * 含正确 CRC-32，便于被 `ZipReader` 与真实 Office 包同等对待。
 */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

/** 计算 CRC-32（IEEE）。 */
export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  /** ZIP 内条目名（可故意写 `../evil.txt` 触发穿越拦截）。 */
  name: string;
  /** 条目内容。 */
  content: Buffer | string;
  /** true = Deflate(8)，false = Stored(0)。 */
  deflate?: boolean;
}

/** 构造 ZIP 字节。 */
export function buildZip(entries: ZipEntryInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const data = entry.deflate ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

/**
 * 构造最小可用 PDF（真实魔数 `%PDF-`，内容流用 FlateDecode 压缩）。
 *
 * @param lines 页面文本行（每行一个 `Tj` 文本块）。
 * @param opts.rawStream true 时写入未经压缩的内容流（用于验证非 Flate 流也能提取）。
 */
export function buildPdf(
  lines: string[],
  opts: { rawStream?: boolean; pageCount?: number } = {},
): Buffer {
  const pageCount = opts.pageCount ?? Math.max(1, lines.length);
  const contentLines = [
    'BT',
    '/F1 12 Tf',
    '72 720 Td',
    ...lines.map((line) => `(${escapePdfText(line)}) Tj`),
    'ET',
  ];
  const contentText = `${contentLines.join('\n')}\n`;
  const contentBuf = Buffer.from(contentText, 'latin1');
  const streamData = opts.rawStream ? contentBuf : zlib.deflateSync(contentBuf);

  const objects: string[] = [];
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i} 0 R`).join(' ');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  for (let i = 0; i < pageCount; i += 1) {
    objects.push(`<< /Type /Page /Parent 2 0 R /Contents ${3 + pageCount + i} 0 R >>`);
  }
  for (let i = 0; i < pageCount; i += 1) {
    const filter = opts.rawStream ? '' : ' /Filter /FlateDecode';
    objects.push(`<< /Length ${streamData.length}${filter} >>`);
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(pdf.length);
    const body = objects[i] as string;
    if (body.includes('/Length ') && body.includes('>>')) {
      const id = 3 + pageCount + i;
      pdf += `${id} 0 obj\n${body}\nstream\n`;
      pdf += streamData.toString('latin1');
      pdf += '\nendstream\nendobj\n';
    } else {
      pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    }
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const item of offsets) {
    pdf += `${String(item).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** PDF 文本字面量转义。 */
function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}
