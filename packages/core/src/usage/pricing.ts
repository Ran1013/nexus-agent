import type { ModelDescriptor } from '@nexus/protocol';

/**
 * V5：模型参考价表与费用估算器。
 *
 * 铁律：
 * 1. 用户在「模型列表」里填写的自定义单价**优先级最高**；
 * 2. 其次命中内置参考价表（精确匹配 → 最长前缀匹配）；
 * 3. 都未命中时返回 `null`（**绝不**返回 0 伪装成免费，也绝不瞎猜编造）；
 * 4. 账本里只记录 Token 数与估算费用，绝不写入密钥、请求头或 Prompt 原文。
 */

/** 单价（USD / 100 万 Token）。 */
export interface ModelPricing {
  /** 输入 Token 单价。 */
  input: number;
  /** 输出 Token 单价。 */
  output: number;
  /** 缓存命中 Token 单价（未配置时按输入价的 10% 估算）。 */
  cacheRead?: number;
  /** 缓存写入 Token 单价（未配置时按输入价估算）。 */
  cacheWrite?: number;
}

/**
 * 内置主流模型参考价表（USD / 100 万 Token）。
 *
 * 说明：这是一份**参考价**，用户可在 Web「模型路由与单价」里逐项覆盖；
 * 键名同时支持精确模型 ID 与模型家族前缀（最长前缀优先匹配）。
 */
export const BUILTIN_MODEL_PRICING: Record<string, ModelPricing> = {
  /* Anthropic */
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-7-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  'claude-3-haiku': { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },

  /* OpenAI */
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025 },
  'gpt-4-turbo': { input: 10, output: 30 },
  'gpt-3.5-turbo': { input: 0.5, output: 1.5 },
  o3: { input: 2, output: 8, cacheRead: 0.5 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275 },
  o1: { input: 15, output: 60, cacheRead: 7.5 },
  'o1-mini': { input: 1.1, output: 4.4 },

  /* DeepSeek */
  'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14 },

  /* Google Gemini */
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.31 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025 },

  /* MiniMax */
  'MiniMax-M2': { input: 0.3, output: 1.2, cacheRead: 0.03 },
  'MiniMax-M1': { input: 0.4, output: 1.4, cacheRead: 0.04 },
  'minimax-text-01': { input: 0.4, output: 1.4, cacheRead: 0.04 },

  /* 国内其它主流模型 */
  'deepseek-v3': { input: 0.27, output: 1.1, cacheRead: 0.07 },
  'qwen-max': { input: 1.6, output: 6.4 },
  'qwen-plus': { input: 0.4, output: 1.2 },
  'qwen-turbo': { input: 0.1, output: 0.3 },
  'kimi-k2': { input: 0.6, output: 2.5, cacheRead: 0.15 },
  'moonshot-v1': { input: 0.6, output: 0.6, cacheRead: 0.15 },
  'glm-4.6': { input: 0.6, output: 2.2 },
  'glm-4.5': { input: 0.6, output: 2.2 },
};

/** 参与计费的 Token 明细（Provider 层已归一化，不重复计费）。 */
export interface UsageTokens {
  /** 非缓存输入 Token。 */
  inputTokens?: number;
  /** 输出 Token。 */
  outputTokens?: number;
  /** 缓存命中输入 Token。 */
  cacheReadTokens?: number;
  /** 缓存写入 Token。 */
  cacheWriteTokens?: number;
}

/**
 * 归一化模型 ID：去掉 `provider/` 前缀、去掉日期后缀与 `:latest` 之类标记。
 * 例：`anthropic/claude-sonnet-4-20250514` → `claude-sonnet-4-20250514`。
 */
export function normalizeModelId(modelId: string): string {
  let id = (modelId ?? '').trim().toLowerCase();
  const slash = id.indexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  return id;
}

/**
 * 从用户自定义的 `ModelDescriptor` 提取单价（全部字段齐备才算「自定义定价」）。
 */
export function pricingFromDescriptor(
  descriptor: ModelDescriptor | undefined,
): ModelPricing | null {
  if (!descriptor) return null;
  const { inputPricePer1M, outputPricePer1M } = descriptor;
  if (inputPricePer1M === undefined || outputPricePer1M === undefined) return null;
  const pricing: ModelPricing = { input: inputPricePer1M, output: outputPricePer1M };
  if (descriptor.cacheReadPricePer1M !== undefined) pricing.cacheRead = descriptor.cacheReadPricePer1M;
  if (descriptor.cacheWritePricePer1M !== undefined) pricing.cacheWrite = descriptor.cacheWritePricePer1M;
  return pricing;
}

/**
 * 解析一个模型的最终单价：自定义优先，其次内置价表，最后 null（未定价）。
 */
export function resolveModelPricing(
  modelId: string,
  descriptor?: ModelDescriptor,
): ModelPricing | null {
  const custom = pricingFromDescriptor(descriptor);
  if (custom) return custom;
  return lookupBuiltinPricing(modelId);
}

/**
 * 内置价表查找：先精确匹配，再按最长前缀匹配。
 */
export function lookupBuiltinPricing(modelId: string): ModelPricing | null {
  const id = normalizeModelId(modelId);
  if (!id) return null;
  const exact = BUILTIN_MODEL_PRICING[id];
  if (exact) return exact;
  let bestKey: string | undefined;
  for (const key of Object.keys(BUILTIN_MODEL_PRICING)) {
    if (!id.startsWith(key)) continue;
    if (bestKey === undefined || key.length > bestKey.length) bestKey = key;
  }
  return bestKey ? (BUILTIN_MODEL_PRICING[bestKey] ?? null) : null;
}

/**
 * 估算一次调用的美元费用（保留 6 位小数精度）。
 *
 * 计费公式（Provider 层已把缓存 Token 独立拆分，因此不存在重复计费）：
 * `cost = (input × inputPrice + output × outputPrice + cacheRead × cacheReadPrice + cacheWrite × cacheWritePrice) / 1_000_000`
 *
 * @returns 估算费用；模型未定价时返回 `null`（绝不返回 0 伪装成免费）。
 */
export function estimateUsageCost(
  modelId: string,
  usage: UsageTokens,
  descriptor?: ModelDescriptor,
): number | null {
  const pricing = resolveModelPricing(modelId, descriptor);
  if (!pricing) return null;
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;

  // 缓存命中价默认按输入价的 10%；缓存写入价默认按输入价。
  const cacheReadPrice = pricing.cacheRead ?? pricing.input * 0.1;
  const cacheWritePrice = pricing.cacheWrite ?? pricing.input;

  const total =
    inputTokens * pricing.input +
    outputTokens * pricing.output +
    cacheReadTokens * cacheReadPrice +
    cacheWriteTokens * cacheWritePrice;
  if (total <= 0) return 0;
  return roundUsd(total / 1_000_000);
}

/** 金额四舍五入到 6 位小数（消除浮点尾差）。 */
export function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
