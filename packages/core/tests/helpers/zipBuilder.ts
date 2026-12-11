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
    ...lines.map((line) => `<${utf16BeHex(line)}> Tj`),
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
      pdf += `${i + 1} 0 obj\n${body}\nstream\n`;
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

/** 文本 → UTF-16BE 十六进制串（带 FEFF BOM，PDF 标准写法）。 */
function utf16BeHex(text: string): string {
  const buffer = Buffer.from(`\uFEFF${text}`, 'utf16le');
  const swapped = Buffer.from(buffer);
  swapped.swap16();
  return swapped.toString('hex').toUpperCase();
}

/* ------------------------------------------------------------------ */
/* DOCX / XLSX 样本构造                                                 */
/* ------------------------------------------------------------------ */

export interface DocxSample {
  /** 普通段落文本。 */
  paragraphs?: string[];
  /** 表格行（每行若干单元格）。 */
  table?: string[][];
}

/** 构造最小 DOCX 包（`word/document.xml` + 内容类型声明）。 */
export function buildDocx(sample: DocxSample = {}): Buffer {
  const body: string[] = [];
  for (const paragraph of sample.paragraphs ?? []) {
    body.push(`<w:p><w:r><w:t xml:space="preserve">${escapeXml(paragraph)}</w:t></w:r></w:p>`);
  }
  if (sample.table && sample.table.length > 0) {
    const rows = sample.table
      .map(
        (row) =>
          `<w:tr>${row
            .map((cell) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`)
            .join('')}</w:tr>`,
      )
      .join('');
    body.push(`<w:tbl>${rows}</w:tbl>`);
  }
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body.join('')}</w:body></w:document>`;
  return buildZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0"?><Types/>' },
    { name: 'word/document.xml', content: documentXml, deflate: true },
  ]);
}

export interface XlsxSheetSample {
  /** 工作表名。 */
  name: string;
  /** 每行的单元格值（字符串）。 */
  rows: string[][];
}

/** 构造最小 XLSX 包（工作簿 + 共享字符串 + 工作表）。 */
export function buildXlsx(sheets: XlsxSheetSample[]): Buffer {
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const intern = (value: string): number => {
    const existing = sharedIndex.get(value);
    if (existing !== undefined) return existing;
    const index = shared.length;
    shared.push(value);
    sharedIndex.set(value, index);
    return index;
  };

  const sheetXmls = sheets.map((sheet, sheetIndex) => {
    const rows = sheet.rows
      .map((row, rowIndex) => {
        const cells = row
          .map((value, colIndex) => {
            const ref = `${columnName(colIndex)}${rowIndex + 1}`;
            const numeric = /^-?\d+(\.\d+)?$/.test(value);
            if (numeric) {
              return `<c r="${ref}"><v>${value}</v></c>`;
            }
            return `<c r="${ref}" t="s"><v>${intern(value)}</v></c>`;
          })
          .join('');
        return `<row r="${rowIndex + 1}">${cells}</row>`;
      })
      .join('');
    return {
      name: `xl/worksheets/sheet${sheetIndex + 1}.xml`,
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${rows}</sheetData></worksheet>`,
    };
  });

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets>' +
    sheets
      .map(
        (sheet, index) =>
          `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
      )
      .join('') +
    '</sheets></workbook>';

  const sharedXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}">` +
    shared.map((value) => `<si><t xml:space="preserve">${escapeXml(value)}</t></si>`).join('') +
    '</sst>';

  return buildZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0"?><Types/>' },
    { name: 'xl/workbook.xml', content: workbookXml, deflate: true },
    { name: 'xl/sharedStrings.xml', content: sharedXml, deflate: true },
    ...sheetXmls.map((sheet) => ({ name: sheet.name, content: sheet.content, deflate: true })),
  ]);
}

/** 列序号 → 列名（0 → A，26 → AA）。 */
function columnName(index: number): string {
  let name = '';
  let current = index;
  do {
    name = String.fromCharCode(65 + (current % 26)) + name;
    current = Math.floor(current / 26) - 1;
  } while (current >= 0);
  return name;
}

/** XML 文本转义。 */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
