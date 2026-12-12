import { Client, Domain } from '@larksuiteoapi/node-sdk';
import type { FeishuChannelConfig } from '@nexus/protocol';
import { SdkFeishuDocApi, type FeishuSdkDocClient } from './SdkFeishuDocApi.js';
import type { FeishuDocApi } from './FeishuDocApi.js';

/**
 * V8：按飞书通道配置创建云文档访问实现。
 *
 * 铁律：复用既有 SDK 与通道凭据链路，**零新增第三方依赖**；
 * 凭据缺失时返回 undefined（由上层给出明确中文提示，绝不静默吞掉）。
 */
export function createFeishuDocApiFromConfig(
  config: FeishuChannelConfig,
): FeishuDocApi | undefined {
  if (!config.appId || !config.appSecret) return undefined;
  const client = new Client({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.domain === 'lark' ? Domain.Lark : Domain.Feishu,
    loggerLevel: 3,
  });
  return new SdkFeishuDocApi(client as unknown as FeishuSdkDocClient);
}
