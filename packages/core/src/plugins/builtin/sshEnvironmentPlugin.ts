import type { SshProfile } from '@nexus/protocol';
import { OpenSshTransport } from '../../env/ssh/OpenSshTransport.js';
import { SshExecutionEnvironment } from '../../env/ssh/SshExecutionEnvironment.js';
import type { SshTransport } from '../../env/ssh/SshTransport.js';
import type { EnvironmentFactory, NexusPlugin, PluginSetupApi } from '../types.js';

export interface SshEnvironmentPluginOptions {
  /** 按 id 读取 SSH 主机档案。 */
  getProfile: (profileId: string) => SshProfile | undefined;
  /** 解析 authMode === 'pastedKey' 时物化的私钥文件路径。 */
  resolveKeyPath: (profile: SshProfile) => string | undefined;
  /** SSH 传输层工厂（测试注入 LoopbackSshTransport）。 */
  createTransport?: (profile: SshProfile, keyPath: string | undefined) => SshTransport;
}

/**
 * 内置远程 SSH 执行环境插件。
 *
 * 通过 V1 预留的 `PluginSetupApi.registerEnvironment('ssh', ...)` 扩展口注册，
 * 正式兑现「执行环境 Seam」—— 工具层完全不需要知道 SSH 的存在。
 */
export class SshEnvironmentPlugin implements NexusPlugin {
  readonly id = 'nexus.ssh-environment';
  readonly version = '4.0.0';

  private readonly options: SshEnvironmentPluginOptions;

  constructor(options: SshEnvironmentPluginOptions) {
    this.options = options;
  }

  setup(api: PluginSetupApi): void {
    const factory: EnvironmentFactory = (workspaceRoot, context) => {
      const profileId = context?.profileId;
      if (!profileId) {
        throw new Error('SSH 执行环境工厂需要 profileId 上下文。');
      }
      const profile = this.options.getProfile(profileId);
      if (!profile) throw new Error(`SSH 主机档案不存在：${profileId}`);
      const keyPath = this.options.resolveKeyPath(profile);
      const transport = this.options.createTransport
        ? this.options.createTransport(profile, keyPath)
        : new OpenSshTransport({
            profileId: profile.id,
            host: profile.host,
            port: profile.port,
            username: profile.username,
            authMode: profile.authMode,
            keyPath,
            connectTimeoutSec: profile.connectTimeoutSec,
          });
      return new SshExecutionEnvironment({ transport, workspaceRoot });
    };
    api.registerEnvironment('ssh', factory);
  }
}
