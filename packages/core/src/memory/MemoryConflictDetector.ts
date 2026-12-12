import type { MemoryConflict } from '@nexus/protocol';

/**
 * V10：记忆冲突检测（纯 TS 离线规则引擎，零依赖、零外网、确定性）。
 *
 * 检测两类问题：
 * 1. `contradiction` —— 同主题 / 同键名但取值冲突，或正反极性冲突
 *    （「启用 X」vs「禁用 X」、「使用 jest」vs「使用 vitest」）；
 * 2. `duplicate` —— 词元 Jaccard 相似度 >= 0.75 的重复记忆。
 *
 * 铁律：**宁可漏报不可误报**。无法确定是冲突的，一律不报。
 */

/** 重复判定阈值：Jaccard 相似度。 */
export const DUPLICATE_JACCARD_THRESHOLD = 0.75;

/** 极性词：正向 / 反向。 */
const POSITIVE_MARKERS = ['启用', '开启', '打开', '使用', '采用', '保留', '允许', 'enable', 'enabled', 'use', 'using', 'on', 'keep', 'allow'];
const NEGATIVE_MARKERS = ['禁用', '关闭', '停用', '停止', '不要', '禁止', '移除', '避免', '不用', 'disable', 'disabled', 'off', 'never', 'avoid', 'remove', 'stop'];

/** 否定前缀（覆盖「不启用」「不再使用」这类表达）。 */
const NEGATION_PREFIXES = ['不', '别', '勿', 'no', 'not', 'never', 'non-'];

/** 键值对分隔符。 */
const KEY_VALUE_SEPARATORS = [':', '：', '=', '＝', '->', '→'];

/**
 * 主题动词：其后紧跟的宾语是该行的「取值」，动词之前的部分是「主题」。
 *
 * 主题动词必须带上**主语**才能成为键：
 * 「前端构建工具使用 vite」与「后端服务使用 go」是**不同**主题，
 * 只有主语相同才算冲突（「本项目测试框架使用 jest」vs「本项目测试框架使用 vitest」）。
 */
const TOPIC_VERBS = [
  '改用', '使用', '采用', '选用', '切换到', '换到',
  '启用', '禁用', '开启', '关闭', '打开', '停用',
];

/** 主题关键词（用于「同主题」判定）。 */
const TOPIC_KEYWORDS = new Set([
  'jest', 'vitest', 'mocha', 'pytest', 'pnpm', 'npm', 'yarn',
  'typescript', 'javascript', 'python', 'rust', 'go',
  'database', 'db', 'redis', 'postgres', 'mysql', 'sqlite', 'mongodb',
  'eslint', 'prettier', 'webpack', 'vite', 'rollup',
  'node', 'deno', 'bun', 'docker', 'kubernetes', 'k8s',
  'react', 'vue', 'svelte', 'angular',
]);

export interface ConflictDetectorOptions {
  /** 重复判定阈值。 */
  duplicateThreshold?: number;
  /** 单条既有记忆的最大比对行数（防止超大文件拖慢检测）。 */
  maxExistingLines?: number;
}

/**
 * 从一行文本里解析出「主题键 → 取值」。
 *
 * 识别两类写法：
 * - `键：值` / `key = value`（显式键值对）；
 * - `主题 + 动词 + 宾语`（如「本项目测试框架使用 jest」），
 *   此时键取**动词之前的主语**——只有主语相同才算同一主题，
 *   否则「前端用 vite」「后端用 go」会被误判成冲突。
 */
export function parseKeyValue(line: string): { key: string; value: string } | null {
  const text = line.trim();
  if (!text) return null;

  for (const separator of KEY_VALUE_SEPARATORS) {
    const index = text.indexOf(separator);
    if (index <= 0) continue;
    const key = text.slice(0, index).trim();
    const value = text.slice(index + separator.length).trim();
    if (!key || !value) continue;
    return { key: normalizeKey(key), value: normalizeValue(value) };
  }

  // 主题 + 动词 + 宾语
  for (const verb of TOPIC_VERBS) {
    const index = text.indexOf(verb);
    if (index < 0) continue;
    const subject = text.slice(0, index).trim();
    const rest = text.slice(index + verb.length).trim();
    if (!rest) continue;
    const value = firstToken(rest);
    if (!value) continue;
    return { key: subject ? normalizeKey(subject) : 'tool', value: normalizeValue(value) };
  }

  return null;
}

/** 取文本中的首个词元（英文单词 / 数字 / 中文片段）。 */
function firstToken(text: string): string {
  const match = /^[A-Za-z0-9_.\-]+/.exec(text.trim());
  if (match && match[0]) return match[0];
  const cjk = /^[一-龥]+/.exec(text.trim());
  return cjk && cjk[0] ? cjk[0] : '';
}

/** 归一化键名（去掉标点与空白，小写）。 */
function normalizeKey(key: string): string {
  return key.replace(/[\s\-_]+/g, '').toLowerCase();
}

/** 归一化取值（去掉首尾标点与空白，小写）。 */
function normalizeValue(value: string): string {
  return value
    .replace(/^[\s"'“”‘’`*_、,，.。;；:：]+/, '')
    .replace(/[\s"'“”‘’`*_、,，.。;；:：]+$/, '')
    .toLowerCase();
}

/** 判断一行文本的极性（正向 / 反向 / 中性）。 */
export function detectPolarity(line: string): 'positive' | 'negative' | 'neutral' {
  const text = line.toLowerCase();
  let positive = false;
  let negative = false;

  for (const marker of POSITIVE_MARKERS) {
    if (text.includes(marker)) {
      // 「不使用」「不再启用」这类带否定前缀的表达不算正向。
      if (isNegated(text, marker)) negative = true;
      else positive = true;
    }
  }
  for (const marker of NEGATIVE_MARKERS) {
    if (text.includes(marker)) negative = true;
  }

  if (positive && negative) return 'neutral';
  if (negative) return 'negative';
  if (positive) return 'positive';
  return 'neutral';
}

/** 判断命中位置前是否带否定前缀。 */
function isNegated(text: string, marker: string): boolean {
  const index = text.indexOf(marker);
  if (index <= 0) return false;
  const prefix = text.slice(Math.max(0, index - 6), index);
  return NEGATION_PREFIXES.some((neg) => prefix.includes(neg));
}

/**
 * 词元切分：英文按单词，中文按 2-gram。
 *
 * 刻意**不**加入中文单字：单字会让「测试框架: jest」与「测试框架: vitest」
 * 的相似度虚高到 0.75 以上，把「取值冲突」误判成「重复」。
 */
export function memoryTokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  const segments = lower.match(/[a-z0-9_]+|[\u4e00-\u9fff]+/g) ?? [];

  for (const segment of segments) {
    if (/^[a-z0-9_]+$/.test(segment)) {
      if (segment.length > 1) tokens.add(segment);
      continue;
    }
    // 中文：2-gram（单字中文段额外保留单字）
    if (segment.length === 1) {
      tokens.add(segment);
      continue;
    }
    for (let i = 0; i + 2 <= segment.length; i += 1) {
      tokens.add(segment.slice(i, i + 2));
    }
  }
  return tokens;
}

/** Jaccard 相似度。 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * 记忆冲突检测器。
 *
 * 输入是「既有记忆全文」与「一条新提议」，输出冲突列表。
 */
export class MemoryConflictDetector {
  private readonly duplicateThreshold: number;
  private readonly maxExistingLines: number;

  constructor(options: ConflictDetectorOptions = {}) {
    this.duplicateThreshold = options.duplicateThreshold ?? DUPLICATE_JACCARD_THRESHOLD;
    this.maxExistingLines = options.maxExistingLines ?? 500;
  }

  /**
   * 检测新提议与既有记忆之间的冲突。
   *
   * @param existingContent 既有记忆全文（多行）
   * @param proposedLine    新提议的一行文本
   */
  detect(existingContent: string, proposedLine: string): MemoryConflict[] {
    const proposed = proposedLine.trim();
    if (!proposed) return [];

    const existingLines = existingContent
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'))
      .slice(0, this.maxExistingLines);

    if (existingLines.length === 0) return [];

    const conflicts: MemoryConflict[] = [];
    const proposedTokens = memoryTokenize(proposed);
    const proposedPolarity = detectPolarity(proposed);
    const proposedPair = parseKeyValue(proposed);

    for (const line of existingLines) {
      // 顺序刻意如此：**先判矛盾，再判重复**。
      // 「同键不同值」比「文本相似」更具体、更值得用户先看到；
      // 若先判重复，「使用 jest」vs「使用 vitest」会被相似度抢先命中而误报为重复。
      const contradiction = this.findContradiction(line, proposed, proposedPair, proposedPolarity);
      if (contradiction) {
        conflicts.push(contradiction);
        continue;
      }

      // 重复：词元 Jaccard >= 阈值（完全相同的内容必然命中）
      const similarity = jaccard(proposedTokens, memoryTokenize(line));
      if (similarity >= this.duplicateThreshold) {
        conflicts.push({
          kind: 'duplicate',
          existingLine: line,
          proposedLine: proposed,
          reason: `与既有记忆高度相似（相似度 ${similarity.toFixed(2)} ≥ ${this.duplicateThreshold}）`,
        });
      }
    }

    return conflicts;
  }

  /**
   * 判定两行之间是否存在矛盾。
   *
   * 三条规则：极性相反、同键不同值、同主题选型冲突。
   */
  private findContradiction(
    line: string,
    proposed: string,
    proposedPair: { key: string; value: string } | null,
    proposedPolarity: 'positive' | 'negative' | 'neutral',
  ): MemoryConflict | null {
    // 1) 极性冲突：同主题但一正一反
    const existingPolarity = detectPolarity(line);
    if (
      proposedPolarity !== 'neutral' &&
      existingPolarity !== 'neutral' &&
      proposedPolarity !== existingPolarity &&
      sameTopic(line, proposed)
    ) {
      return {
        kind: 'contradiction',
        existingLine: line,
        proposedLine: proposed,
        reason:
          existingPolarity === 'negative'
            ? '与既有记忆的极性相反（既有为禁用 / 关闭，新提议为启用 / 使用）'
            : '与既有记忆的极性相反（既有为启用 / 使用，新提议为禁用 / 关闭）',
      };
    }

    // 2) 键值冲突：同键名但取值不同
    const existingPair = parseKeyValue(line);
    if (existingPair && proposedPair && existingPair.key === proposedPair.key) {
      if (existingPair.value !== proposedPair.value) {
        return {
          kind: 'contradiction',
          existingLine: line,
          proposedLine: proposed,
          reason: `同键「${existingPair.key}」的取值冲突（既有：${existingPair.value}，新提议：${proposedPair.value}）`,
        };
      }
    }

    // 3) 同主题选型冲突：「使用 jest」vs「使用 vitest」
    const toolConflict = detectToolConflict(line, proposed);
    if (toolConflict) {
      return {
        kind: 'contradiction',
        existingLine: line,
        proposedLine: proposed,
        reason: toolConflict,
      };
    }

    return null;
  }
}

/**
 * 判定两行是否属于「同主题」。
 *
 * 依据：共享同一个主题关键词（jest / vitest / pnpm / docker 等），
 * 或共享同一个显式键名。
 */
function sameTopic(a: string, b: string): boolean {
  const aPair = parseKeyValue(a);
  const bPair = parseKeyValue(b);
  if (aPair && bPair && aPair.key === bPair.key) return true;

  const aKeywords = extractKeywords(a);
  const bKeywords = extractKeywords(b);
  for (const keyword of aKeywords) {
    if (bKeywords.has(keyword)) return true;
  }
  return false;
}

/** 抽取文本中的主题关键词。 */
function extractKeywords(text: string): Set<string> {
  const found = new Set<string>();
  const lower = text.toLowerCase();
  for (const keyword of TOPIC_KEYWORDS) {
    if (lower.includes(keyword)) found.add(keyword);
  }
  return found;
}

/**
 * 检测「同工具位不同取值」的冲突。
 *
 * 例：「项目测试框架使用 jest」vs「项目测试框架使用 vitest」。
 * 只有当两行都命中**同一个工具位**且取值不同时才判定为冲突。
 */
function detectToolConflict(existing: string, proposed: string): string | null {
  const toolPattern = /(?:改用|使用|采用|选用|切换到|换到)\s*([A-Za-z0-9_.\-]+)/gi;
  const existingMatch = toolPattern.exec(existing);
  const existingValue = existingMatch?.[1]?.toLowerCase();
  const proposedMatch = toolPattern.exec(proposed);
  const proposedValue = proposedMatch?.[1]?.toLowerCase();

  if (!existingValue || !proposedValue) return null;
  if (existingValue === proposedValue) return null;
  // 主题关键词必须一致（否则「前端用 jest、后端用 vitest」不算冲突）。
  const existingKeywords = extractKeywords(existing);
  const proposedKeywords = extractKeywords(proposed);
  const shared = [...existingKeywords].some((k) => proposedKeywords.has(k));
  if (!shared) return null;

  return `同一主题下选型冲突（既有：${existingValue}，新提议：${proposedValue}）`;
}
