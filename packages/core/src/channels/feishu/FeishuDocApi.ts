import type { FeishuDocMeta } from '@nexus/protocol';
import { ValidationError } from '../../errors.js';

/**
 * V8：飞书云文档 / 云空间文件访问接口。
 *
 * 抽象出「与飞书开放平台交互」的全部方法，便于：
 * - 生产实现走既有 `@larksuiteoapi/node-sdk`（`SdkFeishuDocApi`）；
 * - 测试 / 自检走完全离线的 `MockFeishuDocApi`（零外网、零凭据）。
 */

export interface FeishuDocListParams {
  /** 目标文件夹 token（缺省 = 云空间根目录）。 */
  folderToken?: string;
  /** 分页游标。 */
  pageToken?: string;
  /** 单页条数（默认 50）。 */
  pageSize?: number;
}

export interface FeishuDocListResult {
  files: FeishuDocMeta[];
  hasMore: boolean;
  nextPageToken?: string;
}

export interface FeishuDocFilePayload {
  buffer: Buffer;
  name?: string;
  mime?: string;
}

export interface FeishuDocApi {
  /** 列出云空间文件。 */
  listFiles(params?: FeishuDocListParams): Promise<FeishuDocListResult>;
  /** 读取云文档（docx）纯文本。 */
  readDocText(documentId: string): Promise<{ title: string; content: string }>;
  /** 下载云空间文件二进制。 */
  downloadFile(fileToken: string): Promise<FeishuDocFilePayload>;
  /** 新建云文档并写入内容。 */
  createDoc(title: string, content: string): Promise<{ documentId: string; url?: string }>;
}

/* ------------------------------------------------------------------ */
/* 离线 Mock 实现                                                       */
/* ------------------------------------------------------------------ */

/** Mock 里的一个云端文件。 */
export interface MockFeishuFile {
  token: string;
  name: string;
  type: 'docx' | 'file';
  /** docx 的正文 / file 的二进制。 */
  content?: string;
  buffer?: Buffer;
  size?: number;
  updatedAt?: string;
  url?: string;
}

/**
 * 完全离线的 Mock 实现：所有数据都在内存里，零外网、零凭据。
 *
 * 供单测与 `verify-delivery.mjs` 自检使用。
 */
export class MockFeishuDocApi implements FeishuDocApi {
  /** 已注入的云端文件。 */
  readonly files: MockFeishuFile[] = [];
  /** 已创建的云文档（记录标题与内容）。 */
  readonly createdDocs: { title: string; content: string; documentId: string }[] = [];
  /** 被调用的方法轨迹（便于断言调用链路）。 */
  readonly calls: string[] = [];

  constructor(files: MockFeishuFile[] = []) {
    this.files.push(...files);
  }

  /** 注入一个云端文件。 */
  addFile(file: MockFeishuFile): void {
    this.files.push(file);
  }

  async listFiles(params: FeishuDocListParams = {}): Promise<FeishuDocListResult> {
    this.calls.push('listFiles');
    const pageSize = params.pageSize ?? 50;
    const start = params.pageToken ? Number(params.pageToken) : 0;
    const slice = this.files.slice(start, start + pageSize);
    const nextStart = start + slice.length;
    const hasMore = nextStart < this.files.length;
    return {
      files: slice.map((file) => ({
        token: file.token,
        name: file.name,
        type: file.type,
        size: file.size ?? file.buffer?.length ?? (file.content?.length ?? 0),
        updatedAt: file.updatedAt ?? '2026-01-01T00:00:00.000Z',
        ...(file.url ? { url: file.url } : {}),
      })),
      hasMore,
      ...(hasMore ? { nextPageToken: String(nextStart) } : {}),
    };
  }

  async readDocText(documentId: string): Promise<{ title: string; content: string }> {
    this.calls.push(`readDocText:${documentId}`);
    const file = this.files.find((item) => item.token === documentId);
    if (!file || file.type !== 'docx') {
      throw new Error(`云文档不存在：${documentId}`);
    }
    return { title: file.name, content: file.content ?? '' };
  }

  async downloadFile(fileToken: string): Promise<FeishuDocFilePayload> {
    this.calls.push(`downloadFile:${fileToken}`);
    const file = this.files.find((item) => item.token === fileToken);
    if (!file || !file.buffer) {
      throw new Error(`云文件不存在：${fileToken}`);
    }
    return { buffer: file.buffer, name: file.name };
  }

  async createDoc(title: string, content: string): Promise<{ documentId: string; url?: string }> {
    this.calls.push(`createDoc:${title}`);
    const documentId = `doc_${this.createdDocs.length + 1}`;
    this.createdDocs.push({ title, content, documentId });
    return { documentId, url: `https://example.feishu.cn/docs/${documentId}` };
  }
}

/**
 * 惰性代理：真正调用时才解析底层 API。
 *
 * 飞书凭据可能随时被写入 / 撤销，惰性解析保证「配置了就能用」，
 * 没配置时给出明确中文错误，而不是抛晦涩的底层异常。
 */
export function createLazyFeishuDocApi(
  resolver: () => Promise<FeishuDocApi | undefined> | FeishuDocApi | undefined,
): FeishuDocApi {
  const require = async (): Promise<FeishuDocApi> => {
    const api = await resolver();
    if (!api) {
      throw new ValidationError(
        '尚未配置飞书通道凭据（appId / appSecret），无法访问飞书云文档',
      );
    }
    return api;
  };
  return {
    listFiles: async (params) => (await require()).listFiles(params),
    readDocText: async (documentId) => (await require()).readDocText(documentId),
    downloadFile: async (fileToken) => (await require()).downloadFile(fileToken),
    createDoc: async (title, content) => (await require()).createDoc(title, content),
  };
}
