export interface DangerVerdict {
  dangerous: boolean;
  reason?: string;
  matched?: string;
}

interface Rule {
  pattern: RegExp;
  reason: string;
}

/**
 * 高危 Shell 命令识别器。命中即需要用户一次性批准（子 Agent 直接拒绝）。
 */
const RULES: Rule[] = [
  { pattern: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rf][a-zA-Z]*\b/i, reason: '递归/强制删除命令' },
  { pattern: /\bsudo\b/i, reason: '使用 sudo 提权' },
  { pattern: /\bgit\s+push\b[^|;&]*(--force|-f)\b/i, reason: '强制推送远端' },
  { pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f)/i, reason: '不可逆的 Git 操作' },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/i, reason: '下载并直接执行远程脚本' },
  { pattern: /\bchmod\s+(-R\s+)?777\b/i, reason: '全局放开权限位' },
  { pattern: /\bchown\s+-R\b/i, reason: '递归变更属主' },
  { pattern: /\bmkfs\b|\bdd\s+if=.*of=\/dev\//i, reason: '磁盘级破坏性操作' },
  { pattern: />\s*\/dev\/(sd|disk)/i, reason: '写入裸设备' },
  { pattern: /\bkill(all)?\s+-9\b/i, reason: '强制杀死进程' },
  { pattern: /\bdefaults\s+write\b|\bsystemsetup\b/i, reason: '修改系统配置' },
  { pattern: /\bnpm\s+publish\b|\bpnpm\s+publish\b/i, reason: '发布到公共仓库' },
  { pattern: /\bopen\s+-a\b/i, reason: '启动外部应用' },
];

export function classifyCommand(cmd: string): DangerVerdict {
  for (const rule of RULES) {
    if (rule.pattern.test(cmd)) {
      return { dangerous: true, reason: rule.reason, matched: rule.pattern.source };
    }
  }
  return { dangerous: false };
}

/**
 * 粗判命令是否只读（read-only 预设与 /plan 模式下用于决定是否需要审批）。
 *
 * 白名单本身只覆盖纯查询命令；此外还必须拦截一切「一条命令干两件事」的写法：
 * 多命令连接符、管道、重定向与命令替换（`;` `&&` `||` `|` `>` `>>` `<` `$(` 反引号）。
 * 否则 `echo x > a.ts`、`ls && rm a.ts`、`$(curl ...)` 都会绕过只读判定。
 */
const READ_ONLY_ALLOW_LIST = [
  /^\s*ls\b/,
  /^\s*(cat|head|tail|wc|grep|rg|find|fd)\b/,
  /^\s*file\b/,
  /^\s*stat\b/,
  /^\s*du\b/,
  /^\s*df\b/,
  /^\s*echo\b/,
  /^\s*pwd\b/,
  /^\s*which\b/,
  /^\s*git\s+(status|log|diff|show)\b/,
  /^\s*(node|npm|pnpm|npx)\s+(--version|-v|ls|list)\b/,
];

/** 命令连接符 / 管道 / 重定向 / 命令替换字符。 */
const COMMAND_SEPARATOR_RE = /[;&|><`$]/;

/** find / fd 的破坏性或可执行参数。 */
const FIND_DESTRUCTIVE_RE = /(^|\s)(--?)(delete|exec|execdir|ok)\b/;

/** find / fd 前缀（用于判定是否需要检查破坏性参数）。 */
const FIND_COMMAND_RE = /^\s*(find|fd)\b/;

export function isReadOnlyCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (trimmed.length === 0) return false;
  // 多行命令一律不视为只读
  if (/[\r\n]/.test(trimmed)) return false;
  // 连接符 / 管道 / 重定向 / 命令替换一律不视为只读
  if (COMMAND_SEPARATOR_RE.test(trimmed)) return false;
  // find / fd 的 -delete / -exec / -execdir / -ok 可以删除文件或执行任意命令
  if (FIND_COMMAND_RE.test(trimmed) && FIND_DESTRUCTIVE_RE.test(trimmed)) return false;
  return READ_ONLY_ALLOW_LIST.some((re) => re.test(trimmed));
}
