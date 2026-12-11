import type { FeishuChannelConfig } from '@nexus/protocol';
import type { NexusPlugin, PluginSetupApi } from '../types.js';
import type { FeishuChannelHost } from '../../channels/feishu/FeishuChannelAdapter.js';
import { FeishuChannelAdapter } from '../../channels/feishu/FeishuChannelAdapter.js';
import type { FeishuTransport } from '../../channels/feishu/FeishuTransport.js';
import { SdkFeishuTransport } from '../../channels/feishu/SdkFeishuTransport.js';
import type { ChannelStatusSnapshot } from '../types.js';

export interface FeishuChannelPluginOptions {
  host: FeishuChannelHost;
  /** 读取当前飞书配置。 */
  getConfig: () => FeishuChannelConfig;
  /** 绑定表文件路径。 */
  bindingsFile: string;
  /**
   * 传输层工厂。默认按配置创建 `SdkFeishuTransport`；
   * 测试与交付自检通过此参数注入 `MockFeishuTransport` 实现完全离线的验证。
   */
  transportFactory?: (config: FeishuChannelConfig) => FeishuTransport;
  /** 状态变化回调。 */
  onStatus?: (snapshot: ChannelStatusSnapshot) => void;
}

/**
 * FeishuChannelPlugin：把飞书长连接适配器注册到内核的通道扩展点。
 */
export class FeishuChannelPlugin implements NexusPlugin {
  readonly id = 'nexus.feishu';
  readonly version = '3.0.0';

  readonly adapter: FeishuChannelAdapter;

  constructor(options: FeishuChannelPluginOptions) {
    this.adapter = new FeishuChannelAdapter({
      host: options.host,
      transportFactory:
        options.transportFactory ??
        ((config) =>
          new SdkFeishuTransport({
            appId: config.appId,
            appSecret: config.appSecret ?? '',
            domain: config.domain,
          })),
      getConfig: options.getConfig,
      bindingsFile: options.bindingsFile,
    });
    this.adapter.onStatus = options.onStatus;
  }

  setup(api: PluginSetupApi): void {
    api.registerChannel(this.adapter);
  }
}
