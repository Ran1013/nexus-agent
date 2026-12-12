import fs from 'node:fs';
import path from 'node:path';
import {
  BrowserConfigSchema,
  CronConfigFileSchema,
  CronTaskSchema,
  McpConfigFileSchema,
  ModelsConfigFileSchema,
  ProviderConfigSchema,
  SettingsSchema,
  FeishuChannelConfigSchema,
  WebToolsConfigSchema,
  SshProfileSchema,
  SshProfileViewSchema,
  type BrowserConfig,
  type CronTask,
  type FeishuChannelConfig,
  type McpConfigFile,
  type ModelsConfigFile,
  type ProviderConfig,
  type Settings,
  type SshProfile,
  type SshProfileView,
  type WebToolsConfig,
} from '@nexus/protocol';
import { z } from 'zod';
import { nexusPaths, type NexusPaths } from '../paths.js';
import { SecretSealer, isEncryptedSecret } from '../security/SecretSealer.js';
import { validateSshTarget } from '../env/ssh/validateSshTarget.js';
import { assertLoopbackCdpUrl } from '../browser/BrowserUrlGuard.js';
import { ValidationError } from '../errors.js';

/** SSH 档案配置文件结构。 */
const SshProfilesFileSchema = z.object({
  profiles: z.array(SshProfileSchema).default([]),
});

function readJsonIfExists(file: string): unknown {
  if (!fs.existsSync(file)) return undefined;
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${(err as Error).message}`);
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * 配置文件读写中心。敏感字段（apiKey、env、headers）以 AES-256-GCM 密文落盘。
 */
export class ConfigStore {
  readonly paths: NexusPaths;
  private readonly sealer: SecretSealer;

  constructor(paths: NexusPaths, sealer?: SecretSealer) {
    this.paths = paths;
    this.sealer = sealer ?? new SecretSealer(paths.localKeyFile);
  }

  /* ----------------------------- settings ----------------------------- */

  readSettings(): Settings {
    const raw = readJsonIfExists(this.paths.settingsFile);
    return SettingsSchema.parse(raw ?? {});
  }

  writeSettings(patch: Partial<Settings>): Settings {
    const next = SettingsSchema.parse({ ...this.readSettings(), ...patch });
    writeJsonAtomic(this.paths.settingsFile, next);
    return next;
  }

  /* ----------------------------- providers ---------------------------- */

  readProviders(): Record<string, ProviderConfig> {
    const raw = readJsonIfExists(this.paths.modelsFile);
    const parsed = ModelsConfigFileSchema.parse(raw ?? { providers: {} });
    const out: Record<string, ProviderConfig> = {};
    for (const [id, provider] of Object.entries(parsed.providers)) {
      out[id] = {
        ...provider,
        apiKey: provider.apiKey ? this.sealer.decrypt(provider.apiKey) : undefined,
      };
    }
    return out;
  }

  /** 读取磁盘上的原始提供商配置（不做解密，apiKey 仍是磁盘上的密文形态）。 */
  private readProvidersRaw(): Record<string, ProviderConfig> {
    const raw = readJsonIfExists(this.paths.modelsFile);
    const parsed = ModelsConfigFileSchema.parse(raw ?? { providers: {} });
    return { ...parsed.providers };
  }

  /**
   * 把 providers 中每一个尚未加密的 apiKey 加密。
   * 这是多提供商场景下防止「其他提供商的密钥被明文回写」的关键：
   * 写盘前必须遍历全部条目，而不是只处理当前正在编辑的那一个。
   */
  private encryptAllProviderKeys(
    providers: Record<string, ProviderConfig>,
  ): Record<string, ProviderConfig> {
    const out: Record<string, ProviderConfig> = {};
    for (const [id, provider] of Object.entries(providers)) {
      out[id] = {
        ...provider,
        apiKey:
          provider.apiKey && !isEncryptedSecret(provider.apiKey)
            ? this.sealer.encrypt(provider.apiKey)
            : provider.apiKey,
      };
    }
    return out;
  }

  writeProvider(provider: ProviderConfig): void {
    const parsed = ProviderConfigSchema.parse(provider);
    const providers = this.readProvidersRaw();
    providers[parsed.id] = {
      ...parsed,
      apiKey: parsed.apiKey ? this.sealer.encrypt(parsed.apiKey) : undefined,
    };
    writeJsonAtomic(this.paths.modelsFile, { providers: this.encryptAllProviderKeys(providers) });
  }

  removeProvider(id: string): void {
    const providers = this.readProvidersRaw();
    delete providers[id];
    writeJsonAtomic(this.paths.modelsFile, { providers: this.encryptAllProviderKeys(providers) });
  }

  /* -------------------------------- mcp ------------------------------- */

  readMcp(): McpConfigFile {
    const raw = readJsonIfExists(this.paths.mcpFile);
    const parsed = McpConfigFileSchema.parse(raw ?? { mcpServers: {} });
    const servers: McpConfigFile['mcpServers'] = {};
    for (const [name, server] of Object.entries(parsed.mcpServers)) {
      servers[name] = {
        ...server,
        env: Object.fromEntries(
          Object.entries(server.env).map(([k, v]) => [k, this.sealer.decrypt(v)]),
        ),
        headers: Object.fromEntries(
          Object.entries(server.headers).map(([k, v]) => [k, this.sealer.decrypt(v)]),
        ),
      };
    }
    return { mcpServers: servers };
  }

  writeMcp(config: McpConfigFile): void {
    const parsed = McpConfigFileSchema.parse(config);
    const servers: McpConfigFile['mcpServers'] = {};
    for (const [name, server] of Object.entries(parsed.mcpServers)) {
      servers[name] = {
        ...server,
        env: Object.fromEntries(
          Object.entries(server.env).map(([k, v]) => [k, this.sealer.encrypt(v)]),
        ),
        headers: Object.fromEntries(
          Object.entries(server.headers).map(([k, v]) => [k, this.sealer.encrypt(v)]),
        ),
      };
    }
    writeJsonAtomic(this.paths.mcpFile, { mcpServers: servers });
  }

  /* ------------------------------- web -------------------------------- */

  /** 读取联网工具配置（apiKey 已解密）。 */
  readWebConfig(): WebToolsConfig {
    const raw = readJsonIfExists(this.paths.webFile);
    const parsed = WebToolsConfigSchema.parse(raw ?? {});
    return {
      ...parsed,
      providers: {
        tavily: {
          apiKey: parsed.providers.tavily.apiKey
            ? this.sealer.decrypt(parsed.providers.tavily.apiKey)
            : undefined,
        },
        brave: {
          apiKey: parsed.providers.brave.apiKey
            ? this.sealer.decrypt(parsed.providers.brave.apiKey)
            : undefined,
        },
        bocha: {
          apiKey: parsed.providers.bocha.apiKey
            ? this.sealer.decrypt(parsed.providers.bocha.apiKey)
            : undefined,
        },
        duckduckgo: { endpoint: parsed.providers.duckduckgo.endpoint },
      },
    };
  }

  /** 写入联网工具配置（apiKey 全部加密落盘）。 */
  writeWebConfig(config: WebToolsConfig): WebToolsConfig {
    const parsed = WebToolsConfigSchema.parse(config);
    const sealed = (value: string | undefined): string | undefined =>
      value ? (isEncryptedSecret(value) ? value : this.sealer.encrypt(value)) : undefined;
    writeJsonAtomic(this.paths.webFile, {
      fetchEnabled: parsed.fetchEnabled,
      searchEnabled: parsed.searchEnabled,
      activeProvider: parsed.activeProvider,
      providers: {
        tavily: { apiKey: sealed(parsed.providers.tavily.apiKey) },
        brave: { apiKey: sealed(parsed.providers.brave.apiKey) },
        bocha: { apiKey: sealed(parsed.providers.bocha.apiKey) },
        duckduckgo: { endpoint: parsed.providers.duckduckgo.endpoint },
      },
    });
    return parsed;
  }

  /* ----------------------------- channels ----------------------------- */

  /** 读取飞书通道配置（appSecret 已解密）。 */
  readChannelsConfig(): FeishuChannelConfig {
    const raw = readJsonIfExists(this.paths.channelsFile);
    const parsed = FeishuChannelConfigSchema.parse(raw ?? {});
    return {
      ...parsed,
      appSecret: parsed.appSecret ? this.sealer.decrypt(parsed.appSecret) : undefined,
    };
  }

  /** 写入飞书通道配置（appSecret 加密落盘）。 */
  writeChannelsConfig(config: FeishuChannelConfig): FeishuChannelConfig {
    const parsed = FeishuChannelConfigSchema.parse(config);
    const appSecret = parsed.appSecret
      ? isEncryptedSecret(parsed.appSecret)
        ? parsed.appSecret
        : this.sealer.encrypt(parsed.appSecret)
      : undefined;
    writeJsonAtomic(this.paths.channelsFile, { ...parsed, appSecret });
    return parsed;
  }

  /* ------------------------------- cron ------------------------------- */

  readCronTasks(): CronTask[] {
    const raw = readJsonIfExists(this.paths.cronFile);
    const parsed = CronConfigFileSchema.parse(raw ?? { tasks: [] });
    return parsed.tasks;
  }

  writeCronTasks(tasks: CronTask[]): void {
    const parsed = CronConfigFileSchema.parse({ tasks });
    writeJsonAtomic(this.paths.cronFile, parsed);
  }

  upsertCronTask(task: CronTask): CronTask {
    const parsed = CronTaskSchema.parse(task);
    const tasks = this.readCronTasks();
    const idx = tasks.findIndex((t) => t.id === parsed.id);
    if (idx >= 0) tasks[idx] = parsed;
    else tasks.push(parsed);
    this.writeCronTasks(tasks);
    return parsed;
  }

  removeCronTask(id: string): boolean {
    const tasks = this.readCronTasks();
    const next = tasks.filter((t) => t.id !== id);
    this.writeCronTasks(next);
    return next.length !== tasks.length;
  }

  /* ----------------------------- browser ------------------------------ */

  /** 读取浏览器配置（`browser.json`）。 */
  readBrowserConfig(): BrowserConfig {
    const raw = readJsonIfExists(this.paths.browserFile);
    return BrowserConfigSchema.parse(raw ?? {});
  }

  /**
   * 写入浏览器配置。
   *
   * `cdpUrl` 只允许本机回环地址（附着模式严禁指向公网 / 局域网调试端口）。
   */
  writeBrowserConfig(patch: Partial<BrowserConfig>): BrowserConfig {
    const current = this.readBrowserConfig();
    const next = BrowserConfigSchema.parse({ ...current, ...patch });
    if (next.cdpUrl) {
      try {
        assertLoopbackCdpUrl(next.cdpUrl);
      } catch (err) {
        throw new ValidationError((err as Error).message);
      }
    }
    writeJsonAtomic(this.paths.browserFile, next);
    return next;
  }

  /* ------------------------------ ssh --------------------------------- */

  /** 读取全部 SSH 主机档案（privateKey 已解密，供内核内部使用）。 */
  readSshProfiles(): SshProfile[] {
    const raw = readJsonIfExists(this.paths.sshFile);
    const parsed = SshProfilesFileSchema.parse(raw ?? { profiles: [] });
    return parsed.profiles.map((profile) => ({
      ...profile,
      privateKey: profile.privateKey ? this.sealer.decrypt(profile.privateKey) : undefined,
    }));
  }

  /** 读取全部 SSH 主机档案的脱敏视图（绝不包含明文私钥）。 */
  readSshProfileViews(): SshProfileView[] {
    return this.readSshProfiles().map((profile) => toSshProfileView(profile));
  }

  /** 按 id 读取单个 SSH 主机档案（privateKey 已解密）。 */
  readSshProfile(id: string): SshProfile | undefined {
    return this.readSshProfiles().find((p) => p.id === id);
  }

  /**
   * 创建或更新一个 SSH 主机档案。
   *
   * - `validateSshTarget` 强制防注入校验（`-` 开头 / 空白 / 控制字符 / 单冒号密码串）；
   * - 私钥强制以 `nx1:` 密文落盘；
   * - `pastedKey` 模式会把解密后的 PEM 物化为 `<stateRoot>/secrets/ssh-keys/<id>.pem`（0600）；
   * - 前端回传掩码或空私钥时保留磁盘上的真实私钥。
   */
  upsertSshProfile(input: SshProfile): SshProfileView {
    const parsed = SshProfileSchema.parse(input);
    validateSshTarget({
      host: parsed.host,
      username: parsed.username,
      port: parsed.port,
    });

    const profiles = this.readSshProfiles();
    const existing = profiles.find((p) => p.id === parsed.id);
    let privateKey = parsed.privateKey;
    if (
      existing?.privateKey &&
      (privateKey === undefined ||
        privateKey === '' ||
        privateKey === '***' ||
        privateKey === SecretSealer.mask(existing.privateKey))
    ) {
      privateKey = existing.privateKey;
    }

    const stored: SshProfile = {
      ...parsed,
      privateKey: privateKey ? this.sealer.encrypt(privateKey) : undefined,
    };

    const next = profiles.filter((p) => p.id !== parsed.id);
    next.push({ ...parsed, privateKey });
    writeJsonAtomic(this.paths.sshFile, {
      profiles: next.map((p) => ({
        ...p,
        privateKey: p.privateKey ? this.sealer.encrypt(p.privateKey) : undefined,
      })),
    });

    // 物化 / 清理粘贴私钥文件
    this.materializePastedKey(stored.id, parsed.authMode, privateKey);
    return toSshProfileView({ ...parsed, privateKey });
  }

  /** 删除 SSH 主机档案，并同步清理物化的 .pem 文件。 */
  removeSshProfile(id: string): boolean {
    const profiles = this.readSshProfiles();
    const next = profiles.filter((p) => p.id !== id);
    if (next.length === profiles.length) {
      // 档案不存在时也要确保残留 .pem 被清掉
      this.removeMaterializedKey(id);
      return false;
    }
    writeJsonAtomic(this.paths.sshFile, {
      profiles: next.map((p) => ({
        ...p,
        privateKey: p.privateKey ? this.sealer.encrypt(p.privateKey) : undefined,
      })),
    });
    this.removeMaterializedKey(id);
    return true;
  }

  /** 粘贴私钥物化文件路径（目录 0700、文件 0600）。 */
  materializedKeyPath(profileId: string): string {
    return path.join(this.paths.sshKeysDir, `${profileId}.pem`);
  }

  /** 把解密后的 PEM 私钥写入 0600 文件；非 pastedKey 模式则清理旧文件。 */
  private materializePastedKey(
    profileId: string,
    authMode: SshProfile['authMode'],
    privateKey: string | undefined,
  ): void {
    if (authMode !== 'pastedKey' || !privateKey) {
      this.removeMaterializedKey(profileId);
      return;
    }
    fs.mkdirSync(this.paths.sshKeysDir, { recursive: true, mode: 0o700 });
    const target = this.materializedKeyPath(profileId);
    const content = privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`;
    fs.writeFileSync(target, content, { mode: 0o600 });
    // 目录与文件权限必须严格收紧（umask 之外再兜一次）
    try {
      fs.chmodSync(this.paths.sshKeysDir, 0o700);
    } catch {
      /* 目录权限收紧失败不阻塞主流程 */
    }
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      /* 文件权限收紧失败不阻塞主流程 */
    }
  }

  /** 删除物化的 .pem 私钥文件。 */
  private removeMaterializedKey(profileId: string): void {
    const target = this.materializedKeyPath(profileId);
    try {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    } catch {
      /* 清理失败不阻塞主流程 */
    }
  }
}

/** SSH 档案脱敏视图：绝不暴露明文私钥。 */
export function toSshProfileView(profile: SshProfile): SshProfileView {
  return {
    id: profile.id,
    name: profile.name,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authMode: profile.authMode,
    keyFilePath: profile.keyFilePath,
    defaultWorkspacePath: profile.defaultWorkspacePath,
    connectTimeoutSec: profile.connectTimeoutSec,
    hasPrivateKey: Boolean(profile.privateKey),
    maskedPrivateKey: SecretSealer.mask(profile.privateKey),
  };
}

export function createConfigStore(stateRoot: string): ConfigStore {
  return new ConfigStore(nexusPaths(stateRoot));
}

export const configSchemas = {
  settings: SettingsSchema,
  browser: BrowserConfigSchema,
  provider: ProviderConfigSchema,
  cronTask: CronTaskSchema,
  z,
};
