import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  KB_DEFAULT_TOP_K,
  KB_MAX_FILES_PER_COLLECTION,
  KB_MAX_FILE_BYTES,
  KB_MAX_TOP_K,
  type KnowledgeCollection,
  type KnowledgeSearchHit,
  type KnowledgeSearchResponse,
  type KnowledgeSyncResult,
} from '@nexus/protocol';
import { NotFoundError, ValidationError } from '../errors.js';
import { extractDocument } from '../attachments/DocumentExtractor.js';
import { chunkText, type KnowledgeChunk } from './Chunker.js';
import { termFrequencies, tokenize, uniqueTokens } from './Tokenizer.js';

/**
 * V7：纯 TypeScript 离线本地知识库。
 *
 * 铁律：
 * - **零原生依赖 / 零外部数据库**：索引、检索、持久化全部是纯 TS + Node 标准库；
 * - **符号链接逃逸拦截**：每个扫描条目都过 `fsp.realpath`，必须位于集合根目录之内；
 * - **集合 ID 与索引文件名严防路径穿越**（`/^[a-z0-9_-]{4,64}$/`）；
 * - **原子写**：所有持久化文件一律「临时文件 + rename」。
 */

/** 可入库的文档格式（复用 V6 `extractDocument`）。 */
const DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.xlsx',
  '.csv',
  '.md',
  '.markdown',
  '.txt',
  '.json',
]);

/** 可入库的源码 / 配置格式（UTF-8 文本读取，拦截 `\0`）。 */
const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.sh',
  '.yaml',
  '.yml',
  '.toml',
  '.sql',
  '.css',
  '.html',
]);

/** 扫描时始终忽略的目录 / 文件。 */
const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  '.DS_Store',
]);

/** 集合 ID 合法格式（严防路径穿越）。 */
const COLLECTION_ID_PATTERN = /^[a-z0-9_-]{4,64}$/;

/** BM25 参数（Okapi BM25）。 */
const BM25_K1 = 1.5;
const BM25_B = 0.75;

/** 单个切片在索引中的记录。 */
interface IndexedFile {
  size: number;
  mtimeMs: number;
  sha256: string;
  chunks: KnowledgeChunk[];
}

/** 单个集合的倒排索引（落盘为 `<id>.index.json`）。 */
interface CollectionIndex {
  collectionId: string;
  files: Record<string, IndexedFile>;
  updatedAt: string;
}

export interface KnowledgeStoreOptions {
  /** 知识库根目录（`<stateRoot>/knowledge`）。 */
  rootDir: string;
}

export interface KnowledgeSearchOptions {
  /** 限定检索的集合 id（缺省 = 全部集合）。 */
  collectionIds?: string[];
  /** 返回片段数（1..20，默认 8）。 */
  topK?: number;
}

/** 扫描到的文件条目。 */
interface ScannedFile {
  relPath: string;
  absPath: string;
  size: number;
  mtimeMs: number;
}

export class KnowledgeStore {
  readonly rootDir: string;
  private readonly collectionsFile: string;

  constructor(options: KnowledgeStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.collectionsFile = path.join(this.rootDir, 'collections.json');
  }

  /* --------------------------- 集合管理 --------------------------- */

  /** 列出全部知识库集合。 */
  async list(): Promise<KnowledgeCollection[]> {
    return this.loadCollections();
  }

  /** 读取单个集合。 */
  async get(id: string): Promise<KnowledgeCollection | undefined> {
    this.assertCollectionId(id);
    return (await this.loadCollections()).find((item) => item.id === id);
  }

  /**
   * 创建知识库集合（可选立即同步）。
   *
   * @param input 名称、根路径与是否同步。
   */
  async create(input: {
    name: string;
    rootPath: string;
    sync?: boolean;
  }): Promise<{ collection: KnowledgeCollection; sync?: KnowledgeSyncResult }> {
    const name = input.name.trim();
    if (!name) throw new ValidationError('知识库名称不能为空');
    const rootPath = path.resolve(input.rootPath.trim());
    const stats = await fsp.stat(rootPath).catch(() => null);
    if (!stats) {
      throw new ValidationError(`知识库路径不存在：${rootPath}`);
    }
    const collections = await this.loadCollections();
    const id = `kb_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const collection: KnowledgeCollection = {
      id,
      name,
      rootPath,
      fileCount: 0,
      chunkCount: 0,
      totalBytes: 0,
      lastSyncedAt: null,
      createdAt: new Date().toISOString(),
      warnings: [],
    };
    collections.push(collection);
    await this.saveCollections(collections);

    if (input.sync === false) {
      return { collection };
    }
    const result = await this.sync(id);
    return { collection: (await this.get(id)) as KnowledgeCollection, sync: result };
  }

  /** 删除集合（含索引文件）。 */
  async remove(id: string): Promise<boolean> {
    this.assertCollectionId(id);
    const collections = await this.loadCollections();
    const next = collections.filter((item) => item.id !== id);
    if (next.length === collections.length) return false;
    await this.saveCollections(next);
    await fsp.rm(this.indexFile(id), { force: true });
    return true;
  }

  /* --------------------------- 增量同步 --------------------------- */

  /**
   * 增量同步：未变更文件复用旧切片，新增 / 变更重新切片，删除的移出索引。
   */
  async sync(id: string): Promise<KnowledgeSyncResult> {
    this.assertCollectionId(id);
    const collection = await this.get(id);
    if (!collection) {
      throw new NotFoundError(`知识库集合不存在：${id}`);
    }
    const index = await this.loadIndex(id);
    const previous = index.files;

    const { files, warnings, skipped: scanSkipped } = await this.scan(collection.rootPath);
    const nextFiles: Record<string, IndexedFile> = {};
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let skipped = scanSkipped;

    for (const file of files) {
      const old = previous[file.relPath];
      if (old && old.size === file.size && old.mtimeMs === file.mtimeMs) {
        nextFiles[file.relPath] = old;
        unchanged += 1;
        continue;
      }
      const text = await this.readFileText(file);
      if (text === null) {
        skipped += 1;
        continue;
      }
      const chunks = chunkText(text);
      nextFiles[file.relPath] = {
        size: file.size,
        mtimeMs: file.mtimeMs,
        sha256: createHash('sha256').update(text).digest('hex'),
        chunks,
      };
      if (old) updated += 1;
      else added += 1;
    }

    let removed = 0;
    for (const relPath of Object.keys(previous)) {
      if (!(relPath in nextFiles)) removed += 1;
    }

    const newIndex: CollectionIndex = {
      collectionId: id,
      files: nextFiles,
      updatedAt: new Date().toISOString(),
    };
    await this.saveIndex(id, newIndex);

    const fileList = Object.values(nextFiles);
    const chunkCount = fileList.reduce((sum, file) => sum + file.chunks.length, 0);
    const totalBytes = fileList.reduce((sum, file) => sum + file.size, 0);

    const collections = await this.loadCollections();
    const target = collections.find((item) => item.id === id);
    if (target) {
      target.fileCount = fileList.length;
      target.chunkCount = chunkCount;
      target.totalBytes = totalBytes;
      target.lastSyncedAt = new Date().toISOString();
      target.warnings = warnings;
      await this.saveCollections(collections);
    }

    return { collectionId: id, added, updated, removed, unchanged, skipped, fileCount: fileList.length, chunkCount, warnings };
  }

  /* --------------------------- 检索 --------------------------- */

  /**
   * BM25 检索（可跨集合联合检索）。
   */
  async search(
    query: string,
    options: KnowledgeSearchOptions = {},
  ): Promise<KnowledgeSearchResponse> {
    const startedAt = Date.now();
    const trimmed = query.trim();
    if (!trimmed) {
      return { query: '', hits: [], collectionIds: [], totalMs: 0 };
    }
    const collections = await this.loadCollections();
    const wanted = options.collectionIds && options.collectionIds.length > 0
      ? collections.filter((item) => options.collectionIds?.includes(item.id))
      : collections;

    const terms = [...uniqueTokens(tokenize(trimmed))];
    const topK = Math.min(
      KB_MAX_TOP_K,
      Math.max(1, Math.trunc(options.topK ?? KB_DEFAULT_TOP_K)),
    );

    interface Doc {
      collectionId: string;
      collectionName: string;
      relPath: string;
      chunk: KnowledgeChunk;
      tokens: string[];
    }
    const docs: Doc[] = [];
    for (const collection of wanted) {
      const index = await this.loadIndex(collection.id);
      for (const [relPath, file] of Object.entries(index.files)) {
        for (const chunk of file.chunks) {
          docs.push({
            collectionId: collection.id,
            collectionName: collection.name,
            relPath,
            chunk,
            tokens: tokenize(chunk.text),
          });
        }
      }
    }
    if (docs.length === 0 || terms.length === 0) {
      return {
        query: trimmed,
        hits: [],
        collectionIds: wanted.map((item) => item.id),
        totalMs: Date.now() - startedAt,
      };
    }

    // 文档频率与平均长度
    const documentFrequency = new Map<string, number>();
    for (const term of terms) {
      let count = 0;
      for (const doc of docs) {
        if (doc.tokens.includes(term)) count += 1;
      }
      documentFrequency.set(term, count);
    }
    const totalDocs = docs.length;
    const averageLength =
      docs.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(1, totalDocs);

    const scored: { doc: Doc; score: number }[] = [];
    for (const doc of docs) {
      const frequencies = termFrequencies(doc.tokens);
      let score = 0;
      for (const term of terms) {
        const tf = frequencies.get(term) ?? 0;
        if (tf === 0) continue;
        const df = documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
        const denominator =
          tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.tokens.length) / Math.max(1, averageLength));
        score += idf * ((tf * (BM25_K1 + 1)) / denominator);
      }
      if (score > 0) scored.push({ doc, score });
    }

    scored.sort((a, b) => b.score - a.score || a.doc.relPath.localeCompare(b.doc.relPath));
    const hits: KnowledgeSearchHit[] = scored.slice(0, topK).map(({ doc, score }) => ({
      collectionId: doc.collectionId,
      collectionName: doc.collectionName,
      relPath: doc.relPath,
      startLine: doc.chunk.startLine,
      endLine: doc.chunk.endLine,
      score: Math.round(score * 1e6) / 1e6,
      snippet: buildSnippet(doc.chunk.text, terms),
    }));

    return {
      query: trimmed,
      hits,
      collectionIds: wanted.map((item) => item.id),
      totalMs: Date.now() - startedAt,
    };
  }

  /* --------------------------- 内部实现 --------------------------- */

  /** 集合 ID 校验（严防路径穿越）。 */
  private assertCollectionId(id: string): void {
    if (!COLLECTION_ID_PATTERN.test(id)) {
      throw new ValidationError(`非法知识库集合 ID：${id}`);
    }
  }

  private indexFile(id: string): string {
    this.assertCollectionId(id);
    return path.join(this.rootDir, `${id}.index.json`);
  }

  private async loadCollections(): Promise<KnowledgeCollection[]> {
    try {
      const raw = await fsp.readFile(this.collectionsFile, 'utf8');
      const parsed = JSON.parse(raw) as { collections?: KnowledgeCollection[] };
      return Array.isArray(parsed.collections) ? parsed.collections : [];
    } catch {
      return [];
    }
  }

  private async saveCollections(collections: KnowledgeCollection[]): Promise<void> {
    await fsp.mkdir(this.rootDir, { recursive: true });
    await writeJsonAtomic(this.collectionsFile, { collections });
  }

  private async loadIndex(id: string): Promise<CollectionIndex> {
    try {
      const raw = await fsp.readFile(this.indexFile(id), 'utf8');
      const parsed = JSON.parse(raw) as Partial<CollectionIndex>;
      return {
        collectionId: parsed.collectionId ?? id,
        files: parsed.files ?? {},
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
    } catch {
      return { collectionId: id, files: {}, updatedAt: new Date().toISOString() };
    }
  }

  private async saveIndex(id: string, index: CollectionIndex): Promise<void> {
    await fsp.mkdir(this.rootDir, { recursive: true });
    await writeJsonAtomic(this.indexFile(id), index);
  }

  /**
   * 扫描集合根目录。
   *
   * 安全防线：每个条目都过 `fsp.realpath`，必须位于 `realpath(rootPath)` 之内，
   * 指向外部的符号链接一律跳过并记录告警。
   */
  private async scan(
    rootPath: string,
  ): Promise<{ files: ScannedFile[]; warnings: string[]; skipped: number }> {
    const warnings: string[] = [];
    const files: ScannedFile[] = [];
    let skipped = 0;
    const stats = await fsp.stat(rootPath).catch(() => null);
    if (!stats) {
      throw new ValidationError(`知识库路径不存在：${rootPath}`);
    }
    const realRoot = await fsp.realpath(rootPath);

    const visit = async (dir: string, prefix: string): Promise<void> => {
      if (files.length >= KB_MAX_FILES_PER_COLLECTION) {
        warnings.push(
          `文件数超过上限 ${KB_MAX_FILES_PER_COLLECTION}，剩余文件已跳过：${rootPath}`,
        );
        return;
      }
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        // 集合文件数硬上限：一旦击穿立即停止本轮扫描（只记一次告警）
        if (files.length >= KB_MAX_FILES_PER_COLLECTION) {
          warnings.push(
            `文件数超过上限 ${KB_MAX_FILES_PER_COLLECTION}，剩余文件已跳过：${rootPath}`,
          );
          break;
        }
        if (IGNORED_NAMES.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        let real: string;
        try {
          real = await fsp.realpath(abs);
        } catch {
          warnings.push(`软链接已失效，已跳过：${relPath}`);
          skipped += 1;
          continue;
        }
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
          warnings.push(`符号链接指向集合根目录之外，已跳过：${relPath}`);
          skipped += 1;
          continue;
        }
        const entryStats = await fsp.stat(real).catch(() => null);
        if (!entryStats) continue;
        if (entryStats.isDirectory()) {
          await visit(real, relPath);
          continue;
        }
        if (!entryStats.isFile()) continue;
        if (entryStats.size > KB_MAX_FILE_BYTES) {
          warnings.push(
            `文件超过 ${Math.floor(KB_MAX_FILE_BYTES / 1024 / 1024)} MB 上限，已跳过：${relPath}`,
          );
          skipped += 1;
          continue;
        }
        files.push({
          relPath,
          absPath: real,
          size: entryStats.size,
          mtimeMs: entryStats.mtimeMs,
        });
      }
    };

    if (stats.isDirectory()) {
      await visit(realRoot, '');
    } else {
      const real = await fsp.realpath(rootPath);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        warnings.push('符号链接指向集合根目录之外，已跳过');
      } else {
        const entryStats = await fsp.stat(real);
        // 单文件入口同样受 20 MB 上限约束
        if (entryStats.size > KB_MAX_FILE_BYTES) {
          warnings.push(
            `文件超过 ${Math.floor(KB_MAX_FILE_BYTES / 1024 / 1024)} MB 上限，已跳过：${path.basename(real)}`,
          );
          skipped += 1;
        } else {
          files.push({
            relPath: path.basename(real),
            absPath: real,
            size: entryStats.size,
            mtimeMs: entryStats.mtimeMs,
          });
        }
      }
    }

    return { files, warnings, skipped };
  }

  /** 读取文件正文（文档走 V6 解析器，源码按 UTF-8 读取并拦截二进制）。 */
  private async readFileText(file: ScannedFile): Promise<string | null> {
    const ext = path.extname(file.relPath).toLowerCase();
    if (DOCUMENT_EXTENSIONS.has(ext)) {
      try {
        const raw = await fsp.readFile(file.absPath);
        return extractDocument(raw, { name: path.basename(file.relPath) }).text;
      } catch {
        // 解析失败（伪装文件 / 损坏包）：跳过，不中断整次同步
        return null;
      }
    }
    if (SOURCE_EXTENSIONS.has(ext)) {
      const raw = await fsp.readFile(file.absPath);
      if (raw.includes(0)) return null;
      return raw.toString('utf8');
    }
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

/** 原子写 JSON（临时文件 + rename）。 */
async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
  await fsp.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(tmpPath, filePath);
}

/** 截取命中词附近的正文摘要（约 260~400 字符）。 */
export function buildSnippet(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  let index = -1;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found !== -1 && (index === -1 || found < index)) index = found;
  }
  if (index === -1) {
    return text.length > 320 ? `${text.slice(0, 320)}…` : text;
  }
  const start = Math.max(0, index - 160);
  const end = Math.min(text.length, index + 200);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}
