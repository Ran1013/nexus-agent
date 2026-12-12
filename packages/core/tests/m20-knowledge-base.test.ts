import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KnowledgeStore } from '../src/knowledge/KnowledgeStore.js';
import { tokenize } from '../src/knowledge/Tokenizer.js';
import { chunkText } from '../src/knowledge/Chunker.js';
import { buildPdf, buildDocx, buildXlsx } from './helpers/zipBuilder.js';

/**
 * V7 M2：纯 TS 离线本地知识库。
 *
 * 红线覆盖：中英文 + camelCase 分词、BM25 排序、复用 V6 解析 PDF/DOCX/XLSX、
 * 增量同步新增/修改/删除计数、符号链接逃逸拦截、二进制 / 超大文件跳过、磁盘恢复。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 创建一个带若干文件的集合目录。 */
function makeCollectionDir(files: Record<string, string | Buffer>): string {
  const dir = tempDir('nexus-v7-kb-src-');
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

describe('V7 M2：知识库分词与切片', () => {
  it('中英文混合分词：英文小写化、camelCase 拆分、汉字保留单字与 2-gram', () => {
    const tokens = tokenize('HelloWorld foo_bar 知识库 BM25');
    expect(tokens).toContain('helloworld');
    expect(tokens).toContain('hello');
    expect(tokens).toContain('world');
    expect(tokens).toContain('foo');
    expect(tokens).toContain('bar');
    expect(tokens).toContain('bm25');
    expect(tokens).toContain('知');
    expect(tokens).toContain('知识');
    expect(tokens).toContain('识库');
  });

  it('纯标点被过滤', () => {
    expect(tokenize('!!! ??? ...').length).toBe(0);
  });

  it('切片按行号切分并保留重叠', () => {
    const text = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.startLine).toBe(1);
    const second = chunks[1];
    expect(second).toBeDefined();
    // 相邻切片行号必须重叠（overlap）
    expect(second!.startLine).toBeLessThanOrEqual((chunks[0]?.endLine ?? 0) + 1);
    expect(second!.endLine).toBeGreaterThan(second!.startLine);
  });
});

describe('V7 M2：知识库索引与 BM25 检索', () => {
  it('创建集合并同步：文件数 / 切片数 / 字节数统计正确', async () => {
    const root = tempDir('nexus-v7-kb-store-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({
      'a.md': '# 标题\n\n这是关于知识库检索的文档。',
      'b.ts': 'export function searchKnowledge() {\n  return "bm25";\n}\n',
    });

    const created = await store.create({ name: '测试集合', rootPath: dir });
    expect(created.collection.id).toMatch(/^kb_[a-f0-9]{12}$/);
    expect(created.sync?.added).toBe(2);
    expect(created.sync?.fileCount).toBe(2);
    expect(created.collection.chunkCount).toBeGreaterThan(0);
    expect(created.collection.lastSyncedAt).toBeTruthy();

    const list = await store.list();
    expect(list.length).toBe(1);
    expect(list[0]?.name).toBe('测试集合');
  });

  it('BM25 检索：命中词得分更高且顺序正确', async () => {
    const root = tempDir('nexus-v7-kb-bm25-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({
      'bm25.md': 'BM25 是一种文本相关性排序算法，用于检索打分。',
      'other.md': '今天天气不错，适合出去散步和喝一杯咖啡。',
    });
    const { collection } = await store.create({ name: '排序', rootPath: dir });

    const result = await store.search('BM25 排序算法', { collectionIds: [collection.id] });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.relPath).toBe('bm25.md');
    expect(result.hits[0]?.score).toBeGreaterThan(0);
    expect(result.hits[0]?.snippet).toContain('BM25');
    expect(result.hits[0]?.startLine).toBeGreaterThan(0);
  });

  it('中文检索：2-gram 命中中文文档', async () => {
    const root = tempDir('nexus-v7-kb-cn-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({
      'cn.md': '本地知识库支持离线检索，完全不需要外部数据库。',
      'en.md': 'This document is about something completely different.',
    });
    const { collection } = await store.create({ name: '中文', rootPath: dir });
    const result = await store.search('离线检索', { collectionIds: [collection.id] });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.relPath).toBe('cn.md');
  });

  it('复用 V6 解析器：PDF / DOCX / XLSX 都能入库并被检索命中', async () => {
    const root = tempDir('nexus-v7-kb-docs-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({
      'report.pdf': buildPdf(['季度营收增长 12%'], { pageCount: 1 }),
      'plan.docx': buildDocx({ paragraphs: ['项目里程碑计划'], table: [['模块', '进度']] }),
      'data.xlsx': buildXlsx([{ name: '数据', rows: [['城市', '销量'], ['上海', '99']] }]),
    });
    const { collection } = await store.create({ name: '文档', rootPath: dir });
    expect(collection.fileCount).toBe(3);

    const pdfHit = await store.search('季度营收增长', { collectionIds: [collection.id] });
    expect(pdfHit.hits.length).toBeGreaterThan(0);
    expect(pdfHit.hits[0]?.relPath).toBe('report.pdf');

    const docxHit = await store.search('项目里程碑', { collectionIds: [collection.id] });
    expect(docxHit.hits.length).toBeGreaterThan(0);

    const xlsxHit = await store.search('上海', { collectionIds: [collection.id] });
    expect(xlsxHit.hits.length).toBeGreaterThan(0);
  });

  it('增量同步：新增 / 修改 / 删除计数正确，未变更文件复用旧切片', async () => {
    const root = tempDir('nexus-v7-kb-sync-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({
      'keep.md': '保持不变的文件内容。',
      'change.md': '第一版内容。',
      'gone.md': '稍后会被删除。',
    });
    const { collection } = await store.create({ name: '增量', rootPath: dir });
    expect(collection.fileCount).toBe(3);

    // 修改一个文件、新增一个文件、删除一个文件
    fs.writeFileSync(path.join(dir, 'change.md'), '第二版内容，改过了。');
    fs.writeFileSync(path.join(dir, 'new.md'), '全新加入的文件。');
    fs.rmSync(path.join(dir, 'gone.md'));

    const result = await store.sync(collection.id);
    expect(result.added).toBe(1);
    expect(result.updated).toBe(1);
    expect(result.removed).toBe(1);
    expect(result.unchanged).toBe(1);
    expect(result.fileCount).toBe(3);

    const hit = await store.search('第二版', { collectionIds: [collection.id] });
    expect(hit.hits.length).toBeGreaterThan(0);
    expect(hit.hits[0]?.relPath).toBe('change.md');
  });

  it('符号链接指向集合根目录之外时一律拦截并记录告警', async () => {
    const root = tempDir('nexus-v7-kb-link-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({ 'inside.md': '正常文件。' });
    const outside = tempDir('nexus-v7-kb-outside-');
    fs.writeFileSync(path.join(outside, 'secret.md'), '不该被索引的外部文件。');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(dir, 'escape.md'));

    const created = await store.create({ name: '越界', rootPath: dir });
    expect(created.sync?.skipped).toBe(1);
    expect(created.collection.warnings.join('\n')).toContain('符号链接');
    const hit = await store.search('不该被索引', { collectionIds: [created.collection.id] });
    expect(hit.hits.length).toBe(0);
  });

  it('二进制源码文件被跳过（不报错、不中断整次同步）', async () => {
    const root = tempDir('nexus-v7-kb-binary-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({
      'ok.ts': 'const a = 1;\n',
      'bad.ts': Buffer.concat([Buffer.from('const a = 1;\n'), Buffer.alloc(8, 0)]),
    });
    const created = await store.create({ name: '二进制', rootPath: dir });
    expect(created.sync?.fileCount).toBe(1);
    expect(created.sync?.skipped).toBe(1);
  });

  it('超过 20 MB 的文件被跳过并记录告警', async () => {
    const root = tempDir('nexus-v7-kb-big-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({ 'small.md': '小文件。' });
    const big = path.join(dir, 'big.md');
    const handle = fs.openSync(big, 'w');
    fs.writeSync(handle, Buffer.alloc(20 * 1024 * 1024 + 16, 0x61));
    fs.closeSync(handle);

    const created = await store.create({ name: '超大', rootPath: dir });
    expect(created.sync?.fileCount).toBe(1);
    expect(created.collection.warnings.join('\n')).toContain('MB 上限');
  });

  it('重新实例化后集合与索引从磁盘恢复', async () => {
    const root = tempDir('nexus-v7-kb-persist-');
    const dir = makeCollectionDir({ 'a.md': '持久化测试内容。' });
    const first = new KnowledgeStore({ rootDir: root });
    const created = await first.create({ name: '持久化', rootPath: dir });

    const second = new KnowledgeStore({ rootDir: root });
    const list = await second.list();
    expect(list.length).toBe(1);
    expect(list[0]?.id).toBe(created.collection.id);
    expect(list[0]?.fileCount).toBe(1);

    const hit = await second.search('持久化', { collectionIds: [created.collection.id] });
    expect(hit.hits.length).toBeGreaterThan(0);
  });

  it('单目录文件数超过 2000 上限时截断扫描并记录告警', async () => {
    const root = tempDir('nexus-v7-kb-limit-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = makeCollectionDir({ 'a.md': '首个文件。' });
    // 造 2100 个小文件（超出 2000 上限）
    for (let i = 0; i < 2100; i += 1) {
      fs.writeFileSync(path.join(dir, `f${i}.md`), `内容 ${i}`);
    }
    const created = await store.create({ name: '超限', rootPath: dir });
    expect(created.sync?.fileCount).toBeLessThanOrEqual(2000);
    expect(created.collection.warnings.join('\n')).toContain('文件数超过上限');
  });

  it('集合根路径指向单个超大文件时同样被拦截并记录告警', async () => {
    const root = tempDir('nexus-v7-kb-single-');
    const store = new KnowledgeStore({ rootDir: root });
    const dir = tempDir('nexus-v7-kb-single-src-');
    const big = path.join(dir, 'big.md');
    const handle = fs.openSync(big, 'w');
    fs.writeSync(handle, Buffer.alloc(20 * 1024 * 1024 + 16, 0x61));
    fs.closeSync(handle);

    const created = await store.create({ name: '单文件超限', rootPath: big });
    expect(created.sync?.fileCount).toBe(0);
    expect(created.sync?.skipped).toBe(1);
    expect(created.collection.warnings.join('\n')).toContain('MB 上限');
  });

  it('集合 ID 非法时直接拒绝（防路径穿越）', async () => {
    const root = tempDir('nexus-v7-kb-id-');
    const store = new KnowledgeStore({ rootDir: root });
    await expect(store.get('../../etc/passwd')).rejects.toThrow(/非法知识库集合 ID/);
    await expect(store.sync('../evil')).rejects.toThrow(/非法知识库集合 ID/);
    await expect(store.remove('..')).rejects.toThrow(/非法知识库集合 ID/);
  });

  it('知识库路径不存在时给出明确错误', async () => {
    const root = tempDir('nexus-v7-kb-missing-');
    const store = new KnowledgeStore({ rootDir: root });
    await expect(
      store.create({ name: '不存在', rootPath: path.join(root, 'no-such-dir') }),
    ).rejects.toThrow(/知识库路径不存在/);
  });
});
