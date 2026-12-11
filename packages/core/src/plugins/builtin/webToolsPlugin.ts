import type { WebToolsConfig } from '@nexus/protocol';
import type { NexusPlugin, PluginSetupApi } from '../types.js';
import type { PublicHttpClient } from '../../network/PublicHttpClient.js';
import { webFetchTool, webSearchTool, type WebToolsDeps } from '../../tools/builtin/webTools.js';

export interface WebToolsPluginOptions {
  /** 读取当前联网配置（每次调用时重新读取，保证配置热更新立即生效）。 */
  getConfig: () => WebToolsConfig;
  /** 注入的 HTTP 客户端（测试用）。 */
  http?: PublicHttpClient;
}

/**
 * WebToolsPlugin：内置联网工具插件。
 *
 * 通过 `api.registerTool` 注册 `web_fetch` 与 `web_search`，
 * 严格遵守 V3 的插件化架构（不把网络逻辑塞进 AgentLoop）。
 */
export class WebToolsPlugin implements NexusPlugin {
  readonly id = 'nexus.web-tools';
  readonly version = '3.0.0';

  private readonly deps: WebToolsDeps;

  constructor(options: WebToolsPluginOptions) {
    this.deps = {
      getConfig: options.getConfig,
      http: options.http,
    };
  }

  setup(api: PluginSetupApi): void {
    api.registerTool(webFetchTool(this.deps));
    api.registerTool(webSearchTool(this.deps));
  }
}
