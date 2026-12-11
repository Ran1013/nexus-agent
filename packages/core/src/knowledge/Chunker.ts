import { KB_CHUNK_OVERLAP, KB_CHUNK_SIZE } from '@nexus/protocol';

/**
 * V7：纯 TS 文本切片器。
 *
 * 规则：按换行与段落优先切片，单片默认 1200 字符、相邻重叠 200 字符，
 * 并精确记录每片的 `startLine` / `endLine`（1 起），便于检索结果定位。
 */

export interface KnowledgeChunk {
  /** 切片正文。 */
  text: string;
  /** 起始行号（1 起）。 */
  startLine: number;
  /** 结束行号（1 起）。 */
  endLine: number;
}

export interface ChunkOptions {
  /** 单片字符上限（默认 1200）。 */
  size?: number;
  /** 相邻切片的重叠字符数（默认 200）。 */
  overlap?: number;
}

/** 把文本切成带行号的片段。 */
export function chunkText(text: string, options: ChunkOptions = {}): KnowledgeChunk[] {
  const size = options.size ?? KB_CHUNK_SIZE;
  const overlap = options.overlap ?? KB_CHUNK_OVERLAP;
  const lines = text.split('\n');
  const chunks: KnowledgeChunk[] = [];

  let buffer: string[] = [];
  let startLine = 1;
  let length = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (length + line.length + 1 > size && buffer.length > 0) {
      // 段落优先：尽量在最后一行空行处收口
      let endIndex = buffer.length - 1;
      while (endIndex > 0 && (buffer[endIndex] as string).trim() === '') endIndex -= 1;
      const chunkLines = buffer.slice(0, endIndex + 1);
      chunks.push({
        text: chunkLines.join('\n'),
        startLine,
        endLine: startLine + chunkLines.length - 1,
      });
      // 重叠：保留结尾若干行（约 overlap 字符）
      const overlapLines: string[] = [];
      let overlapLength = 0;
      for (let k = chunkLines.length - 1; k >= 0; k -= 1) {
        const candidate = chunkLines[k] as string;
        if (overlapLength + candidate.length + 1 > overlap && overlapLines.length > 0) break;
        overlapLines.unshift(candidate);
        overlapLength += candidate.length + 1;
      }
      buffer = overlapLines;
      startLine = startLine + chunkLines.length - overlapLines.length;
      length = overlapLines.reduce((sum, line) => sum + line.length + 1, 0);
    }
    buffer.push(line);
    length += line.length + 1;
  }

  if (buffer.length > 0) {
    chunks.push({
      text: buffer.join('\n'),
      startLine,
      endLine: startLine + buffer.length - 1,
    });
  }
  return chunks;
}
