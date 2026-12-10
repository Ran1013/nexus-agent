import { spawn } from 'node:child_process';

export interface SeatbeltProfileOptions {
  /**
   * 允许写入的目录列表；`'all'` 表示不限制写入范围（danger-full-access 或用户已放行提权）。
   */
  writableRoots: string[] | 'all';
  /** 受保护路径：读写一律拒绝（密钥目录、配置目录、daemon.json）。 */
  protectedPaths: string[];
  /** 高敏路径（~/.ssh 等）：永远拒绝写入；未放行读取时同时拒绝读取。 */
  sensitivePaths: string[];
  /** 是否允许读取高敏路径（danger-full-access 或用户一次性提权）。 */
  allowSensitiveRead: boolean;
}

function quotePath(value: string): string {
  return value.replace(/"/g, '\\"');
}

/**
 * 生成 macOS Seatbelt(sandbox-exec) profile。
 *
 * 规则顺序很关键：Seatbelt 中后出现的规则优先级更高，
 * 因此受保护 / 高敏路径的拒绝规则必须追加在 profile 最末尾。
 */
export function buildSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const lines: string[] = ['(version 1)', '(allow default)'];

  if (options.writableRoots !== 'all') {
    lines.push('(deny file-write*)');
    // 允许重定向到 /dev/null（`2>/dev/null` 这类常见写法必须可用）
    lines.push('(allow file-write* (literal "/dev/null"))');
    for (const root of options.writableRoots) {
      lines.push(`(allow file-write* (subpath "${quotePath(root)}"))`);
    }
  }

  // 受保护路径：读写全禁（同时覆盖目录与单个文件两种形态）
  for (const protectedPath of options.protectedPaths) {
    lines.push(`(deny file-read* file-write* (subpath "${quotePath(protectedPath)}"))`);
    lines.push(`(deny file-read* file-write* (literal "${quotePath(protectedPath)}"))`);
  }

  // 高敏路径：永远禁写；未提权时连读也禁
  for (const sensitivePath of options.sensitivePaths) {
    lines.push(`(deny file-write* (subpath "${quotePath(sensitivePath)}"))`);
    lines.push(`(deny file-write* (literal "${quotePath(sensitivePath)}"))`);
    if (!options.allowSensitiveRead) {
      lines.push(`(deny file-read* (subpath "${quotePath(sensitivePath)}"))`);
      lines.push(`(deny file-read* (literal "${quotePath(sensitivePath)}"))`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 将命令包装为 sandbox-exec 调用。 */
export function seatbeltWrap(cmd: string, profile: string): string {
  return `sandbox-exec -p ${shellQuote(profile)} /bin/bash -lc ${shellQuote(cmd)}`;
}

/** 探测当前系统是否可用 sandbox-exec（仅 macOS）。 */
export function isSeatbeltAvailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn('sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
      stdio: 'ignore',
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}
