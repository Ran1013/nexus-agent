import type { DiffLine } from '@nexus/protocol';

/**
 * 标准统一行级 Diff（新增行 / 删除行 / 上下文行）。
 *
 * 采用 LCS 动态规划，对记忆文件与 SKILL.md 这种体量（几 KB）完全够用，
 * 不引入任何外部依赖。
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.length > 0 ? oldText.split('\n') : [];
  const newLines = newText.length > 0 ? newText.split('\n') : [];

  const n = oldLines.length;
  const m = newLines.length;

  // lcs[i][j] = oldLines[i..] 与 newLines[j..] 的最长公共子序列长度
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const a = oldLines[i] ?? '';
      const b = newLines[j] ?? '';
      lcs[i]![j] = a === b ? (lcs[i + 1]![j + 1] ?? 0) + 1 : Math.max(lcs[i + 1]![j] ?? 0, lcs[i]![j + 1] ?? 0);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const a = oldLines[i] ?? '';
    const b = newLines[j] ?? '';
    if (a === b) {
      out.push({ type: 'context', text: a });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]![j] ?? 0) >= (lcs[i]![j + 1] ?? 0)) {
      out.push({ type: 'del', text: a });
      i += 1;
    } else {
      out.push({ type: 'add', text: b });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: oldLines[i] ?? '' });
    i += 1;
  }
  while (j < m) {
    out.push({ type: 'add', text: newLines[j] ?? '' });
    j += 1;
  }
  return out;
}

/** 统计 Diff 中的新增 / 删除行数（用于 UI 摘要）。 */
export function summarizeDiff(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === 'add') added += 1;
    if (line.type === 'del') removed += 1;
  }
  return { added, removed };
}
