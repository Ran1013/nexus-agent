import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 全局状态根目录解析：优先 `NEXUS_HOME` 环境变量，其次 `~/.nexus-agent`。
 * 所有核心类都允许显式传入 stateRoot 以便测试隔离。
 *
 * 注意：空字符串等价于「未设置」（否则 `path.resolve('')` 会把当前工作目录
 * 当成状态根目录，桌面端在变量缺失时会把数据写进安装目录）。
 */
export function resolveStateRoot(explicit?: string): string {
  const fromEnv = process.env['NEXUS_HOME'];
  const raw =
    explicit && explicit.trim().length > 0
      ? explicit
      : fromEnv && fromEnv.trim().length > 0
        ? fromEnv
        : path.join(homedir(), '.nexus-agent');
  return path.resolve(raw);
}

export interface NexusPaths {
  stateRoot: string;
  daemonFile: string;
  /** 守护进程「文件级停止请求」标记文件（无需发信号权限即可优雅退出）。 */
  daemonStopFile: string;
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
  /** V2：三层长期记忆目录。 */
  memoryDir: string;
  /** V2：历史版本快照目录。 */
  memoryVersionsDir: string;
  userMemoryFile: string;
  globalMemoryFile: string;
  /** V2：项目私有记忆（按项目路径哈希隔离）。 */
  projectsDir: string;
  /** V2：草稿池。 */
  draftsDir: string;
  draftsFile: string;
  /** V3：联网工具配置（apiKey 以 nx1: 密文落盘）。 */
  webFile: string;
  /** V3：外部通道配置（appSecret 以 nx1: 密文落盘）。 */
  channelsFile: string;
  /** V3：多模态图片附件仓库（受 PathFence 保护）。 */
  attachmentsDir: string;
  /** V3：通道运行态目录（受 PathFence 保护）。 */
  channelsDataDir: string;
  /** V3：飞书会话绑定表。 */
  feishuBindingsFile: string;
  /** V4：SSH 主机档案（pastedKey 私钥以 nx1: 密文存储）。 */
  sshFile: string;
  /** V4：粘贴私钥物化目录（目录 0700，文件 <profileId>.pem 0600）。 */
  sshKeysDir: string;
  /** V4：零侵入影子快照库（纳入 PathFence 受保护绝对禁区）。 */
  checkpointsDir: string;
  /** V5：Token / 费用按月分片 JSONL 账本目录（纳入 PathFence 受保护绝对禁区）。 */
  usageDir: string;
  /** V7：纯 TS 本地知识库目录（集合清单 + 倒排索引）。 */
  knowledgeDir: string;
  /** V8：飞书文档互通缓存目录（导入的云端文档原件与提取文本）。 */
  feishuDocsDir: string;
  /** V9：浏览器配置文件（连接模式、开关、CDP 地址）。 */
  browserFile: string;
  /** V9：隔离浏览器实例的用户数据目录（受 PathFence 保护）。 */
  browserProfileDir: string;
  /** V10：Cron 运行历史目录（<stateRoot>/cron/runs，受 PathFence 保护）。 */
  cronRunsDir: string;
  /** V10：入站 Webhook 定义文件（密钥以 nx1: 密文落盘，受 PathFence 保护）。 */
  webhooksFile: string;
  /** V11：技能启停状态文件（0600 落盘，受 PathFence 保护）。 */
  skillsStateFile: string;
}

export function nexusPaths(stateRoot: string): NexusPaths {
  return {
    stateRoot,
    daemonFile: path.join(stateRoot, 'daemon.json'),
    daemonStopFile: path.join(stateRoot, 'daemon.stop'),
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
    memoryDir: path.join(stateRoot, 'memory'),
    memoryVersionsDir: path.join(stateRoot, 'memory', 'versions'),
    userMemoryFile: path.join(stateRoot, 'memory', 'USER.local.md'),
    globalMemoryFile: path.join(stateRoot, 'memory', 'MEMORY.local.md'),
    projectsDir: path.join(stateRoot, 'projects'),
    draftsDir: path.join(stateRoot, 'drafts'),
    draftsFile: path.join(stateRoot, 'drafts', 'drafts.json'),
    webFile: path.join(stateRoot, 'config', 'web.json'),
    channelsFile: path.join(stateRoot, 'config', 'channels.json'),
    attachmentsDir: path.join(stateRoot, 'attachments'),
    channelsDataDir: path.join(stateRoot, 'channels'),
    feishuBindingsFile: path.join(stateRoot, 'channels', 'feishu-bindings.json'),
    sshFile: path.join(stateRoot, 'config', 'ssh.json'),
    sshKeysDir: path.join(stateRoot, 'secrets', 'ssh-keys'),
    checkpointsDir: path.join(stateRoot, 'checkpoints'),
    usageDir: path.join(stateRoot, 'usage'),
    knowledgeDir: path.join(stateRoot, 'knowledge'),
    feishuDocsDir: path.join(stateRoot, 'channels', 'feishu-docs'),
    // V9：浏览器配置与隔离实例的用户数据目录（均受 PathFence 保护）
    browserFile: path.join(stateRoot, 'browser.json'),
    browserProfileDir: path.join(stateRoot, 'browser-profile'),
    // V10：Cron 运行历史与入站 Webhook 定义（均受 PathFence 保护）
    cronRunsDir: path.join(stateRoot, 'cron', 'runs'),
    webhooksFile: path.join(stateRoot, 'webhooks.json'),
    // V11：技能启停状态（0600）
    skillsStateFile: path.join(stateRoot, 'skills-state.json'),
  };
}

/** 项目私有记忆目录（绝不写入业务代码仓库目录）。 */
export function projectMemoryDir(stateRoot: string, projectHash: string): string {
  return path.join(stateRoot, 'projects', projectHash);
}

/** 项目私有记忆文件。 */
export function projectMemoryFile(stateRoot: string, projectHash: string): string {
  return path.join(projectMemoryDir(stateRoot, projectHash), 'AGENTS.local.md');
}

export function sessionDir(stateRoot: string, sessionId: string): string {
  return path.join(stateRoot, 'sessions', sessionId);
}

export function subagentDir(stateRoot: string, sessionId: string, subId: string): string {
  return path.join(stateRoot, 'sessions', sessionId, 'subagents', subId);
}
