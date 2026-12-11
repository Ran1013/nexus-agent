import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readZip, assertSafeZipEntryName } from '../src/attachments/ZipReader.js';
import { extractDocument } from '../src/attachments/DocumentExtractor.js';
import { AttachmentStore } from '../src/attachments/AttachmentStore.js';
import { buildZip, buildPdf, buildDocx, buildXlsx } from './helpers/zipBuilder.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * V6 M0：纯 TS 安全 ZIP 读取器。
 *
 * 红线覆盖：Stored / Deflate 解压、条目数上限、单条目与总解压上限（ZIP 炸弹）、
 * `..` 路径穿越与绝对路径拦截、非 ZIP 魔数拦截。
 */

describe('V6 M0：纯 TS 安全 ZIP 读取器', () => {
  it('Stored(0) 与 Deflate(8) 条目都能正确解压', () => {
    const zip = buildZip([
      { name: 'stored.txt', content: 'hello stored' },
      { name: 'deflated.txt', content: 'hello deflate '.repeat(50), deflate: true },
    ]);
    const archive = readZip(zip);
    expect(archive.names().sort()).toEqual(['deflated.txt', 'stored.txt']);
    expect(archive.has('stored.txt')).toBe(true);
    expect(archive.read('stored.txt').toString('utf8')).toBe('hello stored');
    expect(archive.read('deflated.txt').toString('utf8')).toBe('hello deflate '.repeat(50));
  });

  it('条目名包含 .. 路径段时直接拦截（防路径穿越）', () => {
    const zip = buildZip([{ name: '../evil.txt', content: 'pwned' }]);
    expect(() => readZip(zip)).toThrow(/路径穿越/);
  });

  it('条目名为绝对路径时直接拦截', () => {
    const zip = buildZip([{ name: '/etc/passwd', content: 'root' }]);
    expect(() => readZip(zip)).toThrow(/绝对路径/);
  });

  it('条目名包含反斜杠时直接拦截', () => {
    const zip = buildZip([{ name: '..\\evil.txt', content: 'pwned' }]);
    expect(() => readZip(zip)).toThrow(/反斜杠/);
  });

  it('条目数超过上限时直接拦截', () => {
    const zip = buildZip(
      Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, content: 'x' })),
    );
    expect(() => readZip(zip, { maxEntries: 5 })).toThrow(/条目数超过安全上限/);
    expect(() => readZip(zip)).not.toThrow();
  });

  it('总解压字节超过上限时立即中止（ZIP 炸弹）', () => {
    const zip = buildZip([
      { name: 'bomb.bin', content: 'A'.repeat(200 * 1024), deflate: true },
    ]);
    expect(() => readZip(zip, { maxTotalUncompressedBytes: 64 * 1024 })).toThrow(
      /解压总大小超过安全上限/,
    );
  });

  it('单个条目解压超过上限时立即中止', () => {
    const zip = buildZip([
      { name: 'big.bin', content: 'B'.repeat(200 * 1024), deflate: true },
    ]);
    expect(() => readZip(zip, { maxSingleFileBytes: 64 * 1024 })).toThrow(
      /单个条目解压超过安全上限/,
    );
  });

  it('非 ZIP 文件（魔数不符）直接拦截', () => {
    expect(() => readZip(Buffer.from('this is not a zip file at all'))).toThrow(
      /不是有效的 ZIP 包/,
    );
  });

  it('路径安全校验函数独立可用', () => {
    expect(() => assertSafeZipEntryName('word/document.xml')).not.toThrow();
    expect(() => assertSafeZipEntryName('../x')).toThrow(/路径穿越/);
    expect(() => assertSafeZipEntryName('')).toThrow(/条目名非法/);
  });
});

/* ------------------------------------------------------------------ */
/* V6 M1：纯 TS 文档提取器                                              */
/* ------------------------------------------------------------------ */

describe('V6 M1：纯 TS 多格式文档提取器', () => {
  it('PDF：/FlateDecode 内容流里的文本被正确提取并统计页数', () => {
    const pdf = buildPdf(['Hello Nexus', 'Second line'], { pageCount: 2 });
    const extracted = extractDocument(pdf, { name: 'demo.pdf' });
    expect(extracted.mime).toBe('application/pdf');
    expect(extracted.text).toContain('Hello Nexus');
    expect(extracted.text).toContain('Second line');
    expect(extracted.pageCount).toBe(2);
    expect(extracted.warning).toBeUndefined();
  });

  it('PDF：未压缩内容流同样可提取（FlateDecode 缺失时容错回退）', () => {
    const pdf = buildPdf(['Plain stream text'], { rawStream: true });
    const extracted = extractDocument(pdf, { name: 'plain.pdf' });
    expect(extracted.text).toContain('Plain stream text');
  });

  it('PDF：纯扫描件（无可提取文本）不报错并给出友好告警', () => {
    const scanned = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<< >>\n%%EOF\n',
      'latin1',
    );
    const extracted = extractDocument(scanned, { name: 'scan.pdf' });
    expect(extracted.text).toBe('');
    expect(extracted.warning).toContain('未检测到可提取文本');
  });

  it('DOCX：段落与表格（单元格用 | 分隔）被正确提取并反转义实体', () => {
    const docx = buildDocx({
      paragraphs: ['第一段标题', '包含 & 与 < 的正文'],
      table: [
        ['名称', '数量'],
        ['苹果', '12'],
      ],
    });
    const extracted = extractDocument(docx, { name: 'demo.docx' });
    expect(extracted.mime).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(extracted.text).toContain('第一段标题');
    expect(extracted.text).toContain('包含 & 与 < 的正文');
    expect(extracted.text).toContain('名称 | 数量');
    expect(extracted.text).toContain('苹果 | 12');
  });

  it('XLSX：共享字符串与多工作表按 Sheet 分组输出', () => {
    const xlsx = buildXlsx([
      { name: '数据表', rows: [['水果', '数量'], ['苹果', '3']] },
      { name: '第二表', rows: [['备注'], ['测试']] },
    ]);
    const extracted = extractDocument(xlsx, { name: 'demo.xlsx' });
    expect(extracted.mime).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(extracted.sheetCount).toBe(2);
    expect(extracted.text).toContain('## Sheet: 数据表');
    expect(extracted.text).toContain('## Sheet: 第二表');
    expect(extracted.text).toContain('苹果');
    expect(extracted.text).toContain('测试');
  });

  it('JSON：校验合法性并格式化输出（附顶层键摘要）', () => {
    const extracted = extractDocument(Buffer.from('{"a":1,"b":[2,3]}', 'utf8'), {
      name: 'data.json',
    });
    expect(extracted.mime).toBe('application/json');
    expect(extracted.text).toContain('[JSON] 顶层类型: object');
    expect(extracted.text).toContain('"a": 1');
  });

  it('JSON：非法内容直接报错', () => {
    expect(() => extractDocument(Buffer.from('{not json', 'utf8'), { name: 'bad.json' })).toThrow(
      /无效的 JSON 文件/,
    );
  });

  it('CSV：保留表头并给出数据行数 / 列数摘要', () => {
    const extracted = extractDocument(Buffer.from('a,b\n1,2\n3,4\n', 'utf8'), {
      name: 'table.csv',
    });
    expect(extracted.mime).toBe('text/csv');
    expect(extracted.text).toContain('[CSV] 数据行: 2, 列数: 2');
    expect(extracted.text).toContain('a,b');
  });

  it('Markdown / TXT：原样保留文本内容', () => {
    const md = extractDocument(Buffer.from('# 标题\n\n正文内容\n', 'utf8'), { name: 'a.md' });
    expect(md.mime).toBe('text/markdown');
    expect(md.text).toContain('# 标题');
    const txt = extractDocument(Buffer.from('plain words', 'utf8'), { name: 'a.txt' });
    expect(txt.mime).toBe('text/plain');
    expect(txt.text).toBe('plain words');
  });

  it('魔数校验：伪装成 .pdf / .docx 的文本文件被拦截', () => {
    expect(() =>
      extractDocument(Buffer.from('我是一个 PDF 吗？', 'utf8'), { name: 'fake.pdf' }),
    ).toThrow(/不是有效的 PDF/);
    expect(() =>
      extractDocument(Buffer.from('我是一个 DOCX 吗？', 'utf8'), { name: 'fake.docx' }),
    ).toThrow(/不是有效的 DOCX/);
  });

  it('魔数校验：伪装成 .txt 的二进制文件被拦截', () => {
    const binary = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(16, 0)]);
    expect(() => extractDocument(binary, { name: 'fake.txt' })).toThrow(/二进制内容/);
  });

  it('魔数校验：DOCX 里其实是 XLSX 结构时报错（类型必须匹配）', () => {
    const xlsx = buildXlsx([{ name: '表', rows: [['a']] }]);
    expect(() => extractDocument(xlsx, { name: 'mismatch.docx' })).toThrow(/声明类型不符/);
  });

  it('结构校验：缺少 word/document.xml 的 ZIP 不是 DOCX', () => {
    const zip = buildZip([{ name: 'hello.txt', content: 'hi' }]);
    expect(() => extractDocument(zip, { name: 'x.docx' })).toThrow(/缺少 word\/document.xml/);
  });
});

/* ------------------------------------------------------------------ */
/* V6 M1：AttachmentStore 文档链路                                      */
/* ------------------------------------------------------------------ */

describe('V6 M1：AttachmentStore 文档链路', () => {
  it('文档落盘：原件与提取文本都是 0600，元数据带 kind 与文本统计', async () => {
    const root = tempDir('nexus-v6-doc-');
    const store = new AttachmentStore({ rootDir: root });
    const raw = buildPdf(['Doc attachment'], { pageCount: 1 });
    const ref = await store.save({ raw, name: 'demo.pdf', mime: 'application/pdf' });

    expect(ref.kind).toBe('document');
    expect(ref.mime).toBe('application/pdf');
    expect(ref.textChars).toBeGreaterThan(0);
    expect(ref.pageCount).toBe(1);
    expect(ref.extractedTextRelPath).toContain(`${ref.id}.txt`);

    const monthDir = path.join(root, path.dirname(ref.relPath));
    expect(fs.statSync(path.join(root, ref.relPath)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(root, ref.extractedTextRelPath as string)).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(monthDir, `${ref.id}.json`))).toBe(true);
  });

  it('文档超过 20 MB 上限时被拒绝', async () => {
    const root = tempDir('nexus-v6-doc-big-');
    const store = new AttachmentStore({ rootDir: root });
    const huge = Buffer.alloc(20 * 1024 * 1024 + 1);
    huge.write('%PDF-1.4', 0, 'latin1');
    await expect(store.save({ raw: huge, name: 'huge.pdf' })).rejects.toThrow(/文档超过单文件上限/);
  });

  it('readExtractedText：按字符分页并给出 nextOffset / hasMore', async () => {
    const root = tempDir('nexus-v6-doc-page-');
    const store = new AttachmentStore({ rootDir: root });
    const body = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
    const ref = await store.save({ raw: Buffer.from(body, 'utf8'), name: 'long.txt' });

    const first = await store.readExtractedText(ref.id, { offset: 0, limit: 20 });
    expect(first.content.length).toBe(20);
    expect(first.totalChars).toBe(body.length);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(20);

    const second = await store.readExtractedText(ref.id, { offset: 20, limit: 20 });
    expect(second.content).toBe(body.slice(20, 40));

    const tail = await store.readExtractedText(ref.id, { offset: body.length - 5, limit: 20 });
    expect(tail.hasMore).toBe(false);
    expect(tail.nextOffset).toBeNull();
  });

  it('readExtractedText：关键词检索返回命中行号与片段（大小写不敏感）', async () => {
    const root = tempDir('nexus-v6-doc-query-');
    const store = new AttachmentStore({ rootDir: root });
    const body = ['alpha line', 'BETA line', 'gamma line', 'beta again'].join('\n');
    const ref = await store.save({ raw: Buffer.from(body, 'utf8'), name: 'notes.txt' });

    const result = await store.readExtractedText(ref.id, { query: 'beta' });
    expect(result.matches?.length).toBe(2);
    expect(result.matches?.[0]?.line).toBe(2);
    expect(result.matches?.[1]?.line).toBe(4);
    expect(result.content).toContain('BETA line');
  });

  it('readExtractedText：非法附件 id 直接被拒（防路径穿越）', async () => {
    const root = tempDir('nexus-v6-doc-id-');
    const store = new AttachmentStore({ rootDir: root });
    await expect(store.readExtractedText('../../etc/passwd')).rejects.toThrow(/非法附件 ID/);
  });
});
