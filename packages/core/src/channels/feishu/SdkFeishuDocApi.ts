import type { FeishuDocMeta } from '@nexus/protocol';
import type {
  FeishuDocApi,
  FeishuDocFilePayload,
  FeishuDocListParams,
  FeishuDocListResult,
} from './FeishuDocApi.js';

/**
 * V8：基于飞书开放平台 SDK 的云文档访问实现。
 *
 * 铁律：
 * - 复用既有 `@larksuiteoapi/node-sdk` 与通道凭据链路，**零新增第三方依赖**；
 * - SDK 类型面积极大，这里只声明用到的最小结构面（解耦 + 便于离线测试）。
 */

/** 用到的最小 SDK 客户端结构面。 */
export interface FeishuSdkDocClient {
  drive: {
    v1: {
      file: {
        list(payload?: unknown): Promise<unknown>;
        download(payload?: unknown): Promise<{
          getReadableStream(): AsyncIterable<Uint8Array | Buffer>;
          headers?: unknown;
        }>;
      };
    };
  };
  docx: {
    v1: {
      document: {
        rawContent(payload?: unknown): Promise<unknown>;
        create(payload?: unknown): Promise<unknown>;
        convert(payload?: unknown): Promise<unknown>;
      };
      documentBlockDescendant: {
        create(payload?: unknown): Promise<unknown>;
      };
    };
  };
}

/** 把 SDK 返回体里的 `code` 字段挑出来（飞书约定 0 表示成功）。 */
function assertSdkOk(response: unknown, action: string): void {
  const code = (response as { code?: number } | null)?.code;
  const msg = (response as { msg?: string } | null)?.msg;
  if (typeof code === 'number' && code !== 0) {
    throw new Error(`飞书 ${action} 失败（code=${code}${msg ? `, ${msg}` : ''}）`);
  }
}

export class SdkFeishuDocApi implements FeishuDocApi {
  constructor(private readonly client: FeishuSdkDocClient) {}

  async listFiles(params: FeishuDocListParams = {}): Promise<FeishuDocListResult> {
    const response = (await this.client.drive.v1.file.list({
      params: {
        page_size: params.pageSize ?? 50,
        ...(params.pageToken ? { page_token: params.pageToken } : {}),
        ...(params.folderToken ? { folder_token: params.folderToken } : {}),
      },
    })) as {
      code?: number;
      msg?: string;
      data?: {
        files?: {
          token: string;
          name: string;
          type?: string;
          url?: string;
          created_time?: string;
          modified_time?: string;
        }[];
        next_page_token?: string;
        has_more?: boolean;
      };
    };
    assertSdkOk(response, '列出云空间文件');
    const files: FeishuDocMeta[] = (response.data?.files ?? []).map((file) => ({
      token: file.token,
      name: file.name,
      type: file.type === 'docx' ? 'docx' : 'file',
      size: 0,
      updatedAt: file.modified_time ?? file.created_time ?? '',
      ...(file.url ? { url: file.url } : {}),
    }));
    return {
      files,
      hasMore: response.data?.has_more ?? false,
      ...(response.data?.next_page_token
        ? { nextPageToken: response.data.next_page_token }
        : {}),
    };
  }

  async readDocText(documentId: string): Promise<{ title: string; content: string }> {
    const response = (await this.client.docx.v1.document.rawContent({
      path: { document_id: documentId },
    })) as { code?: number; msg?: string; data?: { content?: string } };
    assertSdkOk(response, '读取云文档');
    return { title: '', content: response.data?.content ?? '' };
  }

  async downloadFile(fileToken: string): Promise<FeishuDocFilePayload> {
    const response = await this.client.drive.v1.file.download({
      path: { file_token: fileToken },
    });
    const stream = response.getReadableStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    return { buffer: Buffer.concat(chunks) };
  }

  async createDoc(title: string, content: string): Promise<{ documentId: string; url?: string }> {
    const created = (await this.client.docx.v1.document.create({
      data: { title },
    })) as {
      code?: number;
      msg?: string;
      data?: { document?: { document_id?: string; title?: string } };
    };
    assertSdkOk(created, '创建云文档');
    const documentId = created.data?.document?.document_id ?? '';
    if (!documentId) {
      throw new Error('飞书创建云文档失败：未返回 document_id');
    }

    // Markdown → 文档块 → 批量插入（飞书官方推荐流程）
    const converted = (await this.client.docx.v1.document.convert({
      data: { content_type: 'markdown', content: content || ' ' },
    })) as {
      code?: number;
      msg?: string;
      data?: { blocks?: { block_id?: string; children?: string[] }[] };
    };
    assertSdkOk(converted, '转换文档块');
    const blocks = converted.data?.blocks ?? [];
    const children = blocks
      .map((block) => block.block_id)
      .filter((id): id is string => Boolean(id));
    if (children.length > 0) {
      const inserted = (await this.client.docx.v1.documentBlockDescendant.create({
        path: { document_id: documentId, block_id: documentId },
        data: { children, index: 0 },
      })) as { code?: number; msg?: string };
      assertSdkOk(inserted, '写入文档块');
    }

    return {
      documentId,
      url: `https://feishu.cn/docx/${documentId}`,
    };
  }
}
