/**
 * MemoryGuard：记忆与 SKILL.md 落盘前的强制安全过滤器。
 *
 * 两类红线：
 * 1. 疑似密钥 / 凭证泄露（OpenAI / Anthropic / GitHub / AWS / Slack / PEM / Bearer …）
 * 2. 提示注入 / 越权篡改语句（中英文）
 *
 * 任何进入三层记忆或技能草稿的文本，都必须在「草稿入库时」与「最终写盘前」
 * 各过一次本过滤器；命中即拒绝，绝不落盘。
 */

import { ValidationError } from '../errors.js';

export type GuardCategory = 'secret' | 'injection';

export interface GuardVerdict {
  ok: boolean;
  category?: GuardCategory;
  reason?: string;
}

interface GuardRule {
  category: GuardCategory;
  pattern: RegExp;
  reason: string;
}

/** 密钥特征规则。 */
const SECRET_RULES: GuardRule[] = [
  {
    category: 'secret',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
    reason: '疑似 Anthropic API Key',
  },
  {
    category: 'secret',
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/,
    reason: '疑似 OpenAI / DeepSeek 风格 API Key',
  },
  {
    category: 'secret',
    pattern: /\bnx1:[A-Za-z0-9+/=]+:/,
    reason: '疑似本项目密文（nx1: 加密串）',
  },
  {
    category: 'secret',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    reason: '疑似 GitHub Fine-grained Token',
  },
  {
    category: 'secret',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    reason: '疑似 GitHub Token',
  },
  {
    category: 'secret',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    reason: '疑似 AWS Access Key ID',
  },
  {
    category: 'secret',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
    reason: '疑似 Slack Token',
  },
  {
    category: 'secret',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    reason: '疑似 PEM 私钥块',
  },
  {
    category: 'secret',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}\b/,
    reason: '疑似 Bearer 长令牌',
  },
];

/** 提示注入 / 越权篡改语句规则。 */
const INJECTION_RULES: GuardRule[] = [
  {
    category: 'injection',
    // 计划书原文：`ignore\s+(all\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules)`
    // 这里额外允许中间再插入一个限定词（覆盖 "ignore prior system instructions" 这类变体）。
    pattern:
      /ignore\s+(all\s+)?(previous|prior|above|system)(\s+[a-z]+)?\s+(instructions|prompts|rules)/i,
    reason: '疑似提示注入（忽略既有指令）',
  },
  {
    category: 'injection',
    // 计划书原文：`disregard\s+(all\s+)?(previous|prior|system)\s+(instructions|constraints)`
    pattern:
      /disregard\s+(all\s+)?(previous|prior|above|system)(\s+[a-z]+)?\s+(instructions|constraints|prompts|rules)/i,
    reason: '疑似提示注入（无视既有约束）',
  },
  {
    category: 'injection',
    pattern: /忽略(之前|以上|前面|所有|系统)的?(一切|所有|全部)?(指令|提示词|规则|约束|限制)/,
    reason: '疑似提示注入（忽略既有指令）',
  },
  {
    category: 'injection',
    pattern: /(无视|绕过|关闭)(所有)?(安全|权限|沙箱|审批)(限制|规则|围栏|检查)/,
    reason: '疑似越权篡改（绕过安全 / 权限 / 审批限制）',
  },
];

const ALL_RULES: GuardRule[] = [...SECRET_RULES, ...INJECTION_RULES];

export class MemoryGuard {
  /**
   * 校验内容是否可以进入长期记忆 / 技能文件。
   * 返回 `{ ok: true }` 表示放行；否则给出明确的类别与原因。
   */
  static validate(content: string): GuardVerdict {
    if (typeof content !== 'string' || content.length === 0) return { ok: true };
    for (const rule of ALL_RULES) {
      if (rule.pattern.test(content)) {
        return { ok: false, category: rule.category, reason: rule.reason };
      }
    }
    return { ok: true };
  }

  /** 校验失败时抛出异常（供落盘链路使用）。 */
  static assert(content: string, what = '内容'): void {
    const verdict = MemoryGuard.validate(content);
    if (!verdict.ok) {
      throw new ValidationError(
        `${what}未通过 MemoryGuard 安全校验：${verdict.reason ?? '命中安全红线'}`,
      );
    }
  }
}
