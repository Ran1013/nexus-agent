import fs from 'node:fs';
import path from 'node:path';
import {
  CronConfigFileSchema,
  CronTaskSchema,
  McpConfigFileSchema,
  ModelsConfigFileSchema,
  ProviderConfigSchema,
  SettingsSchema,
  FeishuChannelConfigSchema,
  WebToolsConfigSchema,
  type CronTask,
  type FeishuChannelConfig,
  type McpConfigFile,
  type ModelsConfigFile,
  type ProviderConfig,
  type Settings,
  type WebToolsConfig,
} from '@nexus/protocol';
import { z } from 'zod';
import { nexusPaths, type NexusPaths } from '../paths.js';
import { SecretSealer, isEncryptedSecret } from '../security/SecretSealer.js';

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
}

export function createConfigStore(stateRoot: string): ConfigStore {
  return new ConfigStore(nexusPaths(stateRoot));
}

export const configSchemas = {
  settings: SettingsSchema,
  provider: ProviderConfigSchema,
  cronTask: CronTaskSchema,
  z,
};
