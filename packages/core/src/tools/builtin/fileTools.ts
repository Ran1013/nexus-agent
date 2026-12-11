import path from 'node:path';
import { ToolDeniedError, type ToolContext, type ToolDefinition, type ToolResult } from '../types.js';
import { captureBeforeWrite } from '../../checkpoints/checkpointHooks.js';
import { resolveEffectiveWorkspaceRoot } from '../../env/types.js';

const MAX_LINES = 800;
const MAX_BYTES = 48 * 1024;

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description:
    '读取文件内容（支持 startLine/endLine 分段读取，带行号输出；单次最多 800 行 / 48KB）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根目录或绝对路径' },
      startLine: { type: 'number', description: '起始行（从 1 开始）' },
      endLine: { type: 'number', description: '结束行（含）' },
    },
    required: ['path'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const target = String(args['path'] ?? '');
    if (!target) return { content: '缺少参数 path', isError: true };
    const abs = await ctx.env.resolvePath(target);
    const real = await ctx.fence.resolveReal(abs);
    await ctx.guards.allowRead(real);

    const res = await ctx.env.readFile(target, {
      startLine: args['startLine'] !== undefined ? Number(args['startLine']) : undefined,
      endLine: args['endLine'] !== undefined ? Number(args['endLine']) : undefined,
    });

    const lines = res.content.split('\n');
    const limited = lines.slice(0, MAX_LINES);
    let text = limited.map((line, i) => `${res.startLine + i}\t${line}`).join('\n');
    let truncated = lines.length > MAX_LINES || res.truncated;
    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
      text = Buffer.from(text, 'utf8').subarray(0, MAX_BYTES).toString('utf8');
      truncated = true;
    }
    const footer = truncated
      ? `\n\n[输出被截断：文件共 ${res.totalLines} 行，显示 ${limited.length} 行，startLine=${res.startLine}]`
      : '';
    return {
      content: `${text}${footer}`,
      metadata: { path: real, totalLines: res.totalLines, truncated },
    };
  },
};

export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description: '创建或覆写文件（自动创建父目录）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
  },
  readOnly: false,
  mutates: true,
  async execute(args, ctx): Promise<ToolResult> {
    const target = String(args['path'] ?? '');
    const content = String(args['content'] ?? '');
    if (!target) return { content: '缺少参数 path', isError: true };
    const abs = await ctx.env.resolvePath(target);
    const real = await ctx.fence.resolveReal(abs);
    await ctx.guards.allowWrite(real);
    // V4：真正落盘之前先拍快照（零侵入影子存储，业务工作区零污染）
    await captureBeforeWrite(ctx, 'write_file', real, target);
    await ctx.env.writeFile(target, content);
    return { content: `已写入 ${real}（${Buffer.byteLength(content, 'utf8')} 字节）` };
  },
};

export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  description:
    '精确字符串替换。传入 oldString/newString 单处替换，或 edits 数组进行多处原子替换。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      oldString: { type: 'string' },
      newString: { type: 'string' },
      edits: {
        type: 'array',
        description: '多处替换列表',
        items: {
          type: 'object',
          properties: {
            oldString: { type: 'string' },
            newString: { type: 'string' },
          },
          required: ['oldString', 'newString'],
        },
      },
    },
    required: ['path'],
  },
  readOnly: false,
  mutates: true,
  async execute(args, ctx): Promise<ToolResult> {
    const target = String(args['path'] ?? '');
    if (!target) return { content: '缺少参数 path', isError: true };
    const abs = await ctx.env.resolvePath(target);
    const real = await ctx.fence.resolveReal(abs);
    await ctx.guards.allowWrite(real);

    const edits: { oldString: string; newString: string }[] = Array.isArray(args['edits'])
      ? (args['edits'] as { oldString?: string; newString?: string }[])
          .filter((e) => typeof e.oldString === 'string')
          .map((e) => ({ oldString: e.oldString as string, newString: String(e.newString ?? '') }))
      : typeof args['oldString'] === 'string'
        ? [{ oldString: args['oldString'], newString: String(args['newString'] ?? '') }]
        : [];

    if (edits.length === 0) return { content: '缺少 oldString/newString 或 edits', isError: true };

    const stat = await ctx.env.stat(target);
    if (!stat?.isFile) return { content: `文件不存在：${real}`, isError: true };

    const read = await ctx.env.readFile(target);
    let content = read.content;
    const changes: string[] = [];

    for (const edit of edits) {
      const occurrences = countOccurrences(content, edit.oldString);
      if (occurrences === 0) {
        return {
          content: `未找到待替换内容（path=${real}）。请确认 oldString 与文件内容完全一致。`,
          isError: true,
        };
      }
      if (occurrences > 1) {
        return {
          content: `待替换内容在文件中出现 ${occurrences} 次，无法唯一定位。请提供更长的上下文。`,
          isError: true,
        };
      }
      // 必须用函数式替换：`$&` / `$$` / `$'` 等是 replace 的特殊替换模式，
      // 直接传字符串会被当成模式解释，导致替换内容被篡改。
      content = content.replace(edit.oldString, () => edit.newString);
      changes.push(`- ${preview(edit.oldString)}\n+ ${preview(edit.newString)}`);
    }

    // V4：真正落盘之前先拍快照
    await captureBeforeWrite(ctx, 'edit_file', real, target);
    await ctx.env.writeFile(target, content);
    return { content: `已修改 ${real}\n${changes.join('\n')}` };
  },
};

export const globSearchTool: ToolDefinition = {
  name: 'glob_search',
  description: '按通配符查找文件（默认跳过 .git、node_modules、dist）。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '例如 **/*.ts' },
      path: { type: 'string', description: '可选的搜索根目录' },
      maxResults: { type: 'number' },
    },
    required: ['pattern'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const pattern = String(args['pattern'] ?? '');
    if (!pattern) return { content: '缺少参数 pattern', isError: true };
    const cwd = args['path']
      ? await ctx.env.resolvePath(String(args['path']))
      : await ctx.env.resolvePath(ctx.workspaceRoot);
    const abs = await ctx.env.resolvePath(cwd);
    const real = await ctx.fence.resolveReal(abs);
    await ctx.guards.allowRead(real);
    const files = await ctx.env.glob(pattern, {
      cwd: real,
      maxResults: args['maxResults'] !== undefined ? Number(args['maxResults']) : 200,
    });
    if (files.length === 0) return { content: '没有匹配的文件' };
    return { content: files.join('\n'), metadata: { count: files.length } };
  },
};

export const grepSearchTool: ToolDefinition = {
  name: 'grep_search',
  description: '在文件中搜索正则或文本内容（优先使用本机 rg，无 rg 时自动降级）。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式' },
      path: { type: 'string', description: '可选的搜索根目录' },
      glob: { type: 'string', description: '可选的文件过滤，例如 **/*.ts' },
      caseSensitive: { type: 'boolean' },
      maxResults: { type: 'number' },
    },
    required: ['pattern'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const pattern = String(args['pattern'] ?? '');
    if (!pattern) return { content: '缺少参数 pattern', isError: true };
    const root = args['path']
      ? await ctx.env.resolvePath(String(args['path']))
      : await ctx.env.resolvePath(ctx.workspaceRoot);
    const abs = await ctx.env.resolvePath(root);
    const real = await ctx.fence.resolveReal(abs);
    await ctx.guards.allowRead(real);
    const matches = await ctx.env.grep({
      pattern,
      path: real,
      glob: args['glob'] !== undefined ? String(args['glob']) : undefined,
      caseSensitive: args['caseSensitive'] === true,
      maxResults: args['maxResults'] !== undefined ? Number(args['maxResults']) : 100,
    });
    if (matches.length === 0) return { content: '没有匹配结果' };
    // 相对路径必须相对**执行环境的**工作区根目录计算：
    // 远程会话的工作区根目录可能是 `~`，用本机 path.relative 会算出垃圾路径。
    const envRoot = await resolveEffectiveWorkspaceRoot(ctx.env);
    const text = matches
      .map((m) => {
        const rel =
          ctx.env.kind === 'local'
            ? path.relative(envRoot, m.file)
            : path.posix.relative(envRoot, m.file);
        return `${rel || m.file}:${m.line}: ${m.text}`;
      })
      .join('\n');
    return { content: text, metadata: { count: matches.length } };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function preview(text: string): string {
  const oneLine = text.replace(/\n/g, '\\n');
  return oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine;
}

export const fileTools: ToolDefinition[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  globSearchTool,
  grepSearchTool,
];

export { ToolDeniedError };
