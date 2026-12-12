import type { ToolDefinition, ToolResult } from '../types.js';

/**
 * V8：飞书云文档内置工具。
 *
 * - `feishu_doc_list`：列出云空间文件（只读）；
 * - `feishu_doc_read`：读取云文档正文（只读）；
 * - `feishu_doc_import`：把云端文档 / 文件落成本地附件（会写盘，非只读）。
 */

/** 列出云空间文件。 */
export const feishuDocListTool: ToolDefinition = {
  name: 'feishu_doc_list',
  description:
    '列出飞书云空间里的文档与文件（token / 名称 / 类型 / 大小 / 更新时间）。' +
    '拿到 token 后可用 feishu_doc_read 读取正文、或用 feishu_doc_import 导入为附件。',
  parameters: {
    type: 'object',
    properties: {
      folderToken: { type: 'string', description: '目标文件夹 token（缺省为云空间根目录）' },
      pageToken: { type: 'string', description: '分页游标（来自上一次返回的 nextPageToken）' },
      pageSize: { type: 'number', description: '单页条数（默认 50）' },
    },
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const service = ctx.feishuDocs;
    if (!service) {
      return { content: '飞书文档服务不可用（尚未配置飞书通道凭据）。', isError: true };
    }
    try {
      const result = await service.list({
        ...(typeof args['folderToken'] === 'string' && args['folderToken'].trim()
          ? { folderToken: args['folderToken'].trim() }
          : {}),
        ...(typeof args['pageToken'] === 'string' && args['pageToken'].trim()
          ? { pageToken: args['pageToken'].trim() }
          : {}),
        ...(typeof args['pageSize'] === 'number' ? { pageSize: args['pageSize'] } : {}),
      });
      if (result.files.length === 0) {
        return { content: '云空间里没有可访问的文件。', metadata: { count: 0 } };
      }
      const lines = result.files.map(
        (file) =>
          `- ${file.name} | token=${file.token} | 类型=${file.type} | 大小=${file.size} 字节 | 更新=${file.updatedAt || '未知'}`,
      );
      return {
        content: `飞书云空间文件（${result.files.length} 个）：\n${lines.join('\n')}${
          result.hasMore ? '\n（还有更多，可传 pageToken 继续拉取）' : ''
        }`,
        metadata: { count: result.files.length, hasMore: result.hasMore },
      };
    } catch (err) {
      return { content: `读取飞书云空间失败：${(err as Error).message}`, isError: true };
    }
  },
};

/** 读取云文档正文。 */
export const feishuDocReadTool: ToolDefinition = {
  name: 'feishu_doc_read',
  description:
    '读取飞书云文档（docx）或云空间文件的正文文本。' +
    'PDF / DOCX / XLSX 等文件会经内置纯 TS 解析器提取文本。',
  parameters: {
    type: 'object',
    properties: {
      token: { type: 'string', description: '文件 token（云文档为 document_id，普通文件为 file_token）' },
    },
    required: ['token'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const service = ctx.feishuDocs;
    if (!service) {
      return { content: '飞书文档服务不可用（尚未配置飞书通道凭据）。', isError: true };
    }
    const token = String(args['token'] ?? '').trim();
    if (!token) {
      return { content: '缺少参数 token。', isError: true };
    }
    try {
      const content = await service.read(token);
      const preview = content.text.length > 4000 ? `${content.text.slice(0, 4000)}\n…（已截断）` : content.text;
      return {
        content: `【${content.title}】（${content.chars} 字符）\n${preview}`,
        metadata: { token: content.token, chars: content.chars },
      };
    } catch (err) {
      return { content: `读取飞书文档失败：${(err as Error).message}`, isError: true };
    }
  },
};

/** 把云端文档导入为本地附件。 */
export const feishuDocImportTool: ToolDefinition = {
  name: 'feishu_doc_import',
  description:
    '把飞书云文档 / 云空间文件导入为本地附件（可直接参与本轮对话上下文）。' +
    '导入时按真实魔数校验内容，伪装文件会被拒绝。',
  parameters: {
    type: 'object',
    properties: {
      token: { type: 'string', description: '文件 token' },
      name: { type: 'string', description: '落地后的显示文件名（缺省用云端文件名）' },
    },
    required: ['token'],
  },
  readOnly: false,
  mutates: true,
  async execute(args, ctx): Promise<ToolResult> {
    const service = ctx.feishuDocs;
    if (!service) {
      return { content: '飞书文档服务不可用（尚未配置飞书通道凭据）。', isError: true };
    }
    const token = String(args['token'] ?? '').trim();
    if (!token) {
      return { content: '缺少参数 token。', isError: true };
    }
    const name = typeof args['name'] === 'string' ? args['name'].trim() : undefined;
    try {
      const ref = await service.importToken(token, name);
      return {
        content: `已导入为本地附件：${ref.name}（${ref.mime}，${ref.textChars ?? 0} 字符，附件 id=${ref.id}）`,
        metadata: { attachmentId: ref.id, name: ref.name, textChars: ref.textChars ?? 0 },
      };
    } catch (err) {
      return { content: `导入飞书文档失败：${(err as Error).message}`, isError: true };
    }
  },
};
