import path from 'node:path';
import {
  MAX_DOCUMENT_BYTES,
  type FeishuDocContent,
  type FeishuDocListResponse,
  type AttachmentRef,
} from '@nexus/protocol';
import { ValidationError } from '../../errors.js';
import { extractDocument } from '../../attachments/DocumentExtractor.js';
import { sanitizeExportText } from '../../session/SessionExporter.js';
import type { AttachmentStore } from '../../attachments/AttachmentStore.js';
import type { FeishuDocApi, FeishuDocListParams } from './FeishuDocApi.js';

/**
 * V8：飞书文档互通服务。
 *
 * 铁律：
 * - 拉取的云端文件**一律**经 V6 `extractDocument` 做魔数校验与纯 TS 解析，
 *   伪装文件（改扩展名的二进制）直接拒绝；
 * - 单文件体积上限 20 MB（与文档附件一致），超限拒绝并给出明确文案；
 * - 云端内容视为**不可信输入**，落盘后仍是纯文本，绝不执行其中任何指令。
 */

/** 飞书文档下载 / 导入的体积上限（20 MB）。 */
export const FEISHU_DOC_MAX_BYTES = MAX_DOCUMENT_BYTES;

/** 导出云文档时单次读取的文本窗口。 */
const EXPORT_PAGE_LIMIT = 20_000;

/** 飞书文件 token 白名单（严防路径穿越与注入）。 */
const FEISHU_TOKEN_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;

export interface FeishuDocServiceOptions {
  /** 云文档访问接口（生产走 SDK 实现，测试走离线 Mock）。 */
  api: FeishuDocApi;
  /** 本地附件仓库（导入的云端文档落在这里）。 */
  attachmentStore: AttachmentStore;
  /** 缓存目录（可选，记录导入来源）。 */
  cacheDir?: string;
  /** 体积上限（默认 20 MB）。 */
  maxBytes?: number;
}

export class FeishuDocService {
  private readonly api: FeishuDocApi;
  private readonly attachmentStore: AttachmentStore;
  private readonly cacheDir?: string;
  private readonly maxBytes: number;

  constructor(options: FeishuDocServiceOptions) {
    this.api = options.api;
    this.attachmentStore = options.attachmentStore;
    this.cacheDir = options.cacheDir;
    this.maxBytes = options.maxBytes ?? FEISHU_DOC_MAX_BYTES;
  }

  /** 列出云空间文件。 */
  async list(params: FeishuDocListParams = {}): Promise<FeishuDocListResponse> {
    const result = await this.api.listFiles(params);
    return {
      files: result.files,
      hasMore: result.hasMore,
      ...(result.nextPageToken ? { nextPageToken: result.nextPageToken } : {}),
    };
  }

  /**
   * 读取云文档正文。
   *
   * 云文档（docx）直接取纯文本；普通文件下载二进制后经 V6 解析器提取文本。
   */
  /** token 白名单校验（非法 token 直接拒绝）。 */
  private assertValidToken(token: string): string {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new ValidationError('缺少飞书文件 token');
    }
    if (!FEISHU_TOKEN_PATTERN.test(trimmed)) {
      throw new ValidationError(`非法飞书文件 token：${trimmed.slice(0, 40)}`);
    }
    return trimmed;
  }

  async read(token: string): Promise<FeishuDocContent> {
    const trimmed = this.assertValidToken(token);
    try {
      const doc = await this.api.readDocText(trimmed);
      const text = doc.content ?? '';
      return {
        token: trimmed,
        title: doc.title || trimmed,
        text,
        chars: text.length,
      };
    } catch {
      // 不是云文档：按普通文件下载并解析
      const file = await this.api.downloadFile(trimmed);
      this.assertSize(file.buffer.length, file.name ?? trimmed);
      const extracted = extractDocument(file.buffer, { name: file.name ?? trimmed });
      return {
        token: trimmed,
        title: file.name ?? trimmed,
        text: extracted.text,
        chars: extracted.text.length,
      };
    }
  }

  /**
   * 把云端文档 / 文件导入为本地附件（原件 + 提取文本双写 0600）。
   */
  async importToken(token: string, name?: string): Promise<AttachmentRef> {
    const trimmed = this.assertValidToken(token);
    try {
      const doc = await this.api.readDocText(trimmed);
      const title = name?.trim() || doc.title || trimmed;
      const text = doc.content ?? '';
      // 云文档正文按 Markdown 落盘（纯文本，可直接被 V6 解析器读回）
      const ref = await this.attachmentStore.save({
        raw: Buffer.from(text, 'utf8'),
        name: title.endsWith('.md') ? title : `${title}.md`,
        mime: 'text/markdown',
      });
      return ref;
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      const file = await this.api.downloadFile(trimmed);
      this.assertSize(file.buffer.length, file.name ?? trimmed);
      const displayName = name?.trim() || file.name || trimmed;
      const ref = await this.attachmentStore.save({
        raw: file.buffer,
        name: displayName,
      });
      return ref;
    }
  }

  /**
   * 把本地附件导出为飞书云文档（先取纯文本，再新建云文档写入）。
   */
  async exportAttachment(
    attachmentId: string,
    title?: string,
  ): Promise<{ documentId: string; url?: string }> {
    const ref = await this.attachmentStore.get(attachmentId);
    const text = await this.readFullText(attachmentId);
    // 导出到云端前一律脱敏：严禁把本地密钥同步到飞书
    const docTitle = title?.trim() || ref.name || 'Nexus 导出文档';
    return this.api.createDoc(docTitle, sanitizeExportText(text));
  }

  /**
   * 直接新建云文档并写入正文（正文先脱敏）。
   *
   * 用于 V10 定时任务 / Webhook 的主动推送：正文可能包含模型产出，
   * 推送到外部平台前必须去掉密钥、密文与私钥块。
   */
  async createDoc(title: string, content: string): Promise<{ documentId: string; url?: string }> {
    return this.api.createDoc(title, sanitizeExportText(content));
  }

  /** 读取附件的完整提取文本（分页拼接）。 */
  private async readFullText(attachmentId: string): Promise<string> {
    const parts: string[] = [];
    let offset = 0;
    for (let guard = 0; guard < 512; guard += 1) {
      const page = await this.attachmentStore.readExtractedText(attachmentId, {
        offset,
        limit: EXPORT_PAGE_LIMIT,
      });
      parts.push(page.content);
      if (!page.hasMore || page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    return parts.join('\n');
  }

  /** 体积上限校验。 */
  private assertSize(size: number, name: string): void {
    if (size > this.maxBytes) {
      throw new ValidationError(
        `飞书文件超过 ${Math.floor(this.maxBytes / 1024 / 1024)} MB 上限：${name}`,
      );
    }
  }

  /** 缓存目录（可选）。 */
  get cacheRoot(): string | undefined {
    return this.cacheDir ? path.resolve(this.cacheDir) : undefined;
  }
}
