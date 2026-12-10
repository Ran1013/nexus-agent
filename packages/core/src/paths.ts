import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 全局状态根目录解析：优先 `NEXUS_HOME` 环境变量，其次 `~/.nexus-agent`。
 * 所有核心类都允许显式传入 stateRoot 以便测试隔离。
 */
export function resolveStateRoot(explicit?: string): string {
  const raw = explicit ?? process.env['NEXUS_HOME'] ?? path.join(homedir(), '.nexus-agent');
  return path.resolve(raw);
}

export interface NexusPaths {
  stateRoot: string;
  daemonFile: string;
  secretsDir: string;
  localKeyFile: string;
  configDir: string;
  settingsFile: string;
  modelsFile: string;
  mcpFile: string;
  cronFile: string;
  skillsDir: string;
  workspaceDir: string;
  spillDir: string;
  sessionsDir: string;
  sessionsIndexFile: string;
}

export function nexusPaths(stateRoot: string): NexusPaths {
  return {
    stateRoot,
    daemonFile: path.join(stateRoot, 'daemon.json'),
    secretsDir: path.join(stateRoot, 'secrets'),
    localKeyFile: path.join(stateRoot, 'secrets', 'local.key'),
    configDir: path.join(stateRoot, 'config'),
    settingsFile: path.join(stateRoot, 'config', 'settings.json'),
    modelsFile: path.join(stateRoot, 'config', 'models.json'),
    mcpFile: path.join(stateRoot, 'config', 'mcp.json'),
    cronFile: path.join(stateRoot, 'config', 'cron.json'),
    skillsDir: path.join(stateRoot, 'skills'),
    workspaceDir: path.join(stateRoot, 'workspace'),
    spillDir: path.join(stateRoot, 'spill'),
    sessionsDir: path.join(stateRoot, 'sessions'),
    sessionsIndexFile: path.join(stateRoot, 'sessions', 'index.json'),
  };
}

export function sessionDir(stateRoot: string, sessionId: string): string {
  return path.join(stateRoot, 'sessions', sessionId);
}

export function subagentDir(stateRoot: string, sessionId: string, subId: string): string {
  return path.join(stateRoot, 'sessions', sessionId, 'subagents', subId);
}
