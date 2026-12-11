/**
 * V7：纯 TypeScript 混合分词器。
 *
 * 规则（零第三方依赖，零外部词典）：
 * - 英文 / 数字：按分隔符与 `camelCase` / `snake_case` 边界切分并转小写；
 * - 连续汉字：切成 2-gram **同时保留单字**（避免单字查询漏召回）；
 * - 纯标点：直接丢弃。
 */

/** 汉字（含扩展 A 区）判定。 */
function isCjk(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

/** 标识符拆分：`camelCase` / `PascalCase` / `snake_case` 一律拆成小写词。 */
export function splitIdentifier(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0);
}

/**
 * 把文本切成检索词元。
 *
 * @param text 任意文本。
 * @returns 去重前的小写词元序列（保持出现顺序）。
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  // 英文词 / 数字 / 汉字串
  const words = text.match(/[A-Za-z][A-Za-z0-9]*|[0-9]+|[\u4e00-\u9fff\u3400-\u4dbf]+/g) ?? [];
  for (const word of words) {
    if (isCjk(word[0] as string)) {
      // 汉字串：单字 + 2-gram 双写
      for (const char of word) tokens.push(char);
      for (let i = 0; i + 1 < word.length; i += 1) tokens.push(word.slice(i, i + 2));
      continue;
    }
    // 整体小写词 + 拆分后的子词（`HelloWorld` -> `helloworld` + `hello` + `world`）
    tokens.push(word.toLowerCase());
    for (const part of splitIdentifier(word)) tokens.push(part.toLowerCase());
  }
  return tokens;
}

/**
 * 把词元序列去重（检索时按「是否出现」计 df，不必保留重复）。
 */
export function uniqueTokens(tokens: string[]): Set<string> {
  return new Set(tokens);
}

/** 词元频次表。 */
export function termFrequencies(tokens: string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1);
  return map;
}
