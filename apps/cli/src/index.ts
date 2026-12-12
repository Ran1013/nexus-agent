#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import chalk from 'chalk';
import { select, text, confirm } from '@clack/prompts';
import {
  resolveStateRoot,
  installService,
  uninstallService,
  getServiceStatus,
} from '@nexus/core';
import type { DaemonServicePlatform, DaemonServiceSpec } from '@nexus/protocol';
import { NexusClient } from './client.js';
import { ensureDaemon, stopDaemon, readConnection, defaultStateRoot } from './daemonClient.js';
import { runInteractive } from './tui.js';
import { uploadLocalImages } from './images.js';
import { uploadLocalFiles, MAX_ATTACHMENTS_PER_MESSAGE } from './files.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 全局状态目录（由 --state-root 覆盖，默认 ~/.nexus-agent）。 */
let stateRoot = resolveStateRoot();

async function connect(): Promise<NexusClient> {
  const connection = await ensureDaemon(stateRoot);
  return new NexusClient(connection);
}

function printProviders(
  providers: {
    id: string;
    name: string;
    protocol: string;
    baseUrl: string;
    models: { id: string }[];
    maskedApiKey: string | null;
    hasApiKey: boolean;
  }[],
): void {
  if (providers.length === 0) {
    console.log(chalk.yellow('尚未配置任何模型提供商。'));
    return;
  }
  for (const provider of providers) {
    console.log(
      chalk.bold(`${provider.name} (${provider.id})`) +
        ` 协议=${provider.protocol} 地址=${provider.baseUrl} 密钥=${provider.maskedApiKey ?? '未配置'}`,
    );
    for (const model of provider.models) console.log(chalk.dim(`  - ${model.id}`));
  }
}

/** 推断守护进程服务目标平台（默认按当前系统）。 */
export function resolveDaemonPlatform(option?: string): DaemonServicePlatform {
  if (option === 'darwin' || option === 'linux') return option;
  return process.platform === 'darwin' ? 'darwin' : 'linux';
}

/** commander 的 option 解析器：校验平台取值。 */
function inferPlatformOption(): (value: string) => DaemonServicePlatform {
  return (value: string) => {
    if (value !== 'darwin' && value !== 'linux') {
      throw new Error(`--platform 只支持 darwin | linux，收到：${value}`);
    }
    return value;
  };
}

/**
 * 构造守护进程服务描述。
 *
 * 可执行文件取当前 CLI 自身，参数为 `daemon-entry`（内核的独立进程入口）。
 */
export function buildDaemonServiceSpec(
  platform: DaemonServicePlatform,
  name: string,
): DaemonServiceSpec {
  const entry = path.resolve(here, 'daemon-entry.js');
  const stateRoot = resolveStateRoot();
  return {
    name,
    executable: process.execPath,
    args: [entry],
    workingDirectory: path.dirname(entry),
    env: { NEXUS_HOME: stateRoot },
    logDirectory: path.join(stateRoot, 'logs'),
    stateRoot,
    port: 4318,
  };
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name('nexus')
    .description('Nexus Agent —— 本地可扩展 AI Agent 工具（CLI + 本地 Web 双入口）')
    .version('1.0.0')
    .option('--chat', '进入不绑定项目的纯普通对话')
    .option('--ssh <profileId>', '绑定指定的远程 SSH 主机档案启动会话')
    .option('--cwd <path>', '覆盖会话工作目录（配合 --ssh 使用时为远端路径）')
    .option('--state-root <path>', '覆盖状态目录（默认 ~/.nexus-agent）');

  // 所有子命令与默认动作都必须在执行前解析出正确的状态目录，
  // 否则 --state-root 会被静默忽略（退回到 ~/.nexus-agent）。
  program.hook('preAction', () => {
    stateRoot = resolveStateRoot(program.opts().stateRoot);
  });

  // 默认动作：`nexus` / `nexus --chat` / `nexus --state-root /tmp/x` 都进入交互式会话。
  // 不能用 `process.argv.length > 2` 判断，否则任何带参数的调用都会被 commander 吞掉。
  program.action(async () => {
    stateRoot = resolveStateRoot(program.opts().stateRoot);
    const connection = await ensureDaemon(stateRoot);
    const client = new NexusClient(connection);
    const chat = program.opts().chat === true;
    const sshProfileId = program.opts().ssh as string | undefined;
    const cwdOverride = program.opts().cwd as string | undefined;
    const created = await client.createSession({
      mode: chat ? 'chat' : 'build',
      workspacePath: sshProfileId
        ? cwdOverride
        : chat
          ? undefined
          : (cwdOverride ?? process.cwd()),
      title: sshProfileId
        ? `SSH ${sshProfileId}`
        : chat
          ? '普通对话'
          : path.basename(process.cwd()),
      environment: sshProfileId ? { kind: 'ssh', profileId: sshProfileId } : undefined,
    });
    const label = sshProfileId
      ? `[SSH ${sshProfileId}:${created.workspacePath}]`
      : chat
        ? '（普通对话）'
        : created.workspacePath;
    await runInteractive({
      client,
      session: created,
      workspacePath: label,
    });
  });

  program
    .command('run')
    .description('单次非交互执行')
    .argument('<prompt...>', '要执行的指令')
    .option('--ssh <profileId>', '在指定的远程 SSH 主机上执行')
    .option('--cwd <path>', '远端工作目录（配合 --ssh 使用）')
    .option(
      '-i, --image <path>',
      '附带一张本地图片（可重复指定，最多 4 张）',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option(
      '-f, --file <path>',
      '附带一个本地文档（PDF / DOCX / XLSX / CSV / MD / TXT / JSON，可重复指定）',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .action(
      async (
        promptParts: string[],
        options: { image?: string[]; file?: string[]; ssh?: string; cwd?: string },
      ) => {
        const client = await connect();
        const session = await client.createSession({
          mode: 'build',
          workspacePath: options.ssh ? options.cwd : (options.cwd ?? process.cwd()),
          title: options.ssh ? `SSH ${options.ssh}` : '单次执行',
          environment: options.ssh ? { kind: 'ssh', profileId: options.ssh } : undefined,
        });

        // V3 / V6：先上传本地图片与文档，拿到 attachmentIds 后连同文本一起提交
        const imageIds = await uploadLocalImages(client, options.image ?? []);
        const fileIds = await uploadLocalFiles(client, options.file ?? []);
        if (imageIds.length + fileIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
          throw new Error(
            `单条消息最多携带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件（当前 ${imageIds.length + fileIds.length} 个）`,
          );
        }
        const attachmentIds = [...imageIds, ...fileIds];

        const promptText = promptParts.join(' ');

        // V5：斜杠命令（如 /budget、/budget +50k）不会触发模型流式输出，
        // 必须单独走「提交 → 轮询会话视图 → 打印命令回复」的路径。
        if (promptText.trim().startsWith('/')) {
          await client.submit(session.sessionId, promptText, attachmentIds);
          const deadline = Date.now() + 30_000;
          for (;;) {
            const view = await client.getSession(session.sessionId);
            const last = view.messages[view.messages.length - 1];
            if (last && last.role === 'assistant' && last.content.length > 0) {
              console.log(last.content);
              break;
            }
            if (Date.now() > deadline) {
              console.log(chalk.yellow('命令执行超时，请稍后重试。'));
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          process.exit(0);
        }

        const controller = new AbortController();
        let failed = false;
        let sawActivity = false;

        const stream = (async (): Promise<void> => {
          for await (const event of client.events(session.sessionId, controller.signal)) {
            if (event['type'] === 'runtime/text-delta') {
              process.stdout.write(String(event['delta'] ?? ''));
            } else if (event['type'] === 'runtime/tool-progress' && event['phase'] === 'end') {
              const duration = event['durationMs'] !== undefined ? `${(Number(event['durationMs']) / 1000).toFixed(1)}s` : '';
              const failedTool = event['isError'] === true;
              console.log(
                chalk.dim(`\n⚙ ${String(event['name'])} (${duration}${failedTool ? ', 失败' : ''})`),
              );
              if (failedTool) failed = true;
            } else if (event['type'] === 'runtime/session-state') {
              const view = event['view'] as {
                status?: string;
                pendingApproval?: { approvalId: string; title: string } | null;
              };
              if (view.status === 'running') sawActivity = true;
              // 轮次结束（会话回到空闲）时结束本次执行
              if (sawActivity && view.status === 'idle') break;
              if (view.pendingApproval) {
                const decision = await select({
                  message: `需要批准：${view.pendingApproval.title}`,
                  options: [
                    { value: 'allowed-once', label: '仅本次允许' },
                    { value: 'rejected', label: '拒绝' },
                  ],
                });
                await client.decideApproval(
                  session.sessionId,
                  view.pendingApproval.approvalId,
                  decision as 'allowed-once' | 'rejected',
                );
              }
            }
          }
        })();

        await client.submit(session.sessionId, promptParts.join(' '), attachmentIds);
        await stream;
        console.log('');
        process.exit(failed ? 1 : 0);
      });

  program
    .command('web')
    .description('启动守护进程并在浏览器打开本地 Web 工作台')
    .action(async () => {
      const connection = await ensureDaemon(stateRoot);
      const url = `http://127.0.0.1:${connection.port}/#token=${connection.token}`;
      console.log(chalk.green(`Nexus Web 已就绪：${url}`));
      const { spawn } = await import('node:child_process');
      const opener =
        process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      spawn(opener, [url], { detached: true, stdio: 'ignore' }).unref();
    });

  const daemon = program.command('daemon').description('守护进程管理');
  daemon
    .command('start')
    .description('启动守护进程')
    .action(async () => {
      const connection = await ensureDaemon(stateRoot);
      console.log(chalk.green(`守护进程已运行：http://127.0.0.1:${connection.port}`));
    });
  daemon
    .command('stop')
    .description('停止守护进程')
    .action(async () => {
      const ok = await stopDaemon(stateRoot);
      console.log(ok ? chalk.green('守护进程已停止。') : chalk.yellow('守护进程未在运行。'));
    });
  daemon
    .command('status')
    .description('查看守护进程状态')
    .action(async () => {
      const connection = readConnection(stateRoot);
      if (!connection) {
        console.log(chalk.yellow('守护进程未在运行。'));
        return;
      }
      console.log(chalk.green(`守护进程运行中：http://127.0.0.1:${connection.port}（pid=${connection.pid}）`));
    });

  daemon
    .command('install')
    .description('生成并安装系统守护进程服务文件（launchd / systemd）')
    .option('--platform <platform>', 'darwin | linux（默认按当前系统推断）', inferPlatformOption())
    .option('--dry-run', '只预览将要写入的内容，不落盘')
    .option('--target-dir <dir>', '自定义服务文件安装目录（便于隔离测试）')
    .option('--name <name>', '服务名（默认 nexus）', 'nexus')
    .action(async (options: { platform?: string; dryRun?: boolean; targetDir?: string; name: string }) => {
      const platform = resolveDaemonPlatform(options.platform);
      const spec = buildDaemonServiceSpec(platform, options.name);
      const status = await installService(spec, {
        platform,
        dryRun: options.dryRun === true,
        targetDir: options.targetDir,
      });
      if (options.dryRun) {
        console.log(chalk.yellow(`[dry-run] 不会写入任何文件，目标路径：${status.filePath}`));
      } else {
        console.log(chalk.green(`已生成服务文件：${status.filePath}`));
      }
      console.log(status.content);
      console.log(
        chalk.dim(
          '提示：本命令只生成服务文件，不会自动加载服务；' +
            '请自行执行 launchctl load / systemctl --user daemon-reload。',
        ),
      );
    });
  daemon
    .command('uninstall')
    .description('删除系统守护进程服务文件')
    .option('--platform <platform>', 'darwin | linux（默认按当前系统推断）', inferPlatformOption())
    .option('--dry-run', '只预览，不落盘')
    .option('--target-dir <dir>', '自定义服务文件安装目录')
    .option('--name <name>', '服务名（默认 nexus）', 'nexus')
    .action(async (options: { platform?: string; dryRun?: boolean; targetDir?: string; name: string }) => {
      const platform = resolveDaemonPlatform(options.platform);
      const spec = buildDaemonServiceSpec(platform, options.name);
      const status = await uninstallService(spec, {
        platform,
        dryRun: options.dryRun === true,
        targetDir: options.targetDir,
      });
      console.log(
        options.dryRun
          ? chalk.yellow(`[dry-run] 不会删除任何文件，目标路径：${status.filePath}`)
          : chalk.green(`已删除服务文件：${status.filePath}`),
      );
    });
  daemon
    .command('service-status')
    .description('查看系统守护进程服务文件是否已安装')
    .option('--platform <platform>', 'darwin | linux（默认按当前系统推断）', inferPlatformOption())
    .option('--target-dir <dir>', '自定义服务文件安装目录')
    .option('--name <name>', '服务名（默认 nexus）', 'nexus')
    .action(async (options: { platform?: string; targetDir?: string; name: string }) => {
      const platform = resolveDaemonPlatform(options.platform);
      const spec = buildDaemonServiceSpec(platform, options.name);
      const status = await getServiceStatus(spec, {
        platform,
        targetDir: options.targetDir,
      });
      console.log(`平台：${status.platform}`);
      console.log(`路径：${status.filePath}`);
      console.log(
        status.installed
          ? chalk.green('状态：已安装')
          : chalk.yellow('状态：未安装'),
      );
    });

  const channel = program.command('channel').description('外部通道（飞书机器人）管理');
  channel
    .command('status')
    .description('查看飞书通道的开关、连接状态、白名单与绑定会话数')
    .action(async () => {
      const client = await connect();
      const overview = await client.getChannels();
      const feishu = overview.feishu;
      const status = (overview.statuses as {
        id: string;
        state: string;
        lastError?: string | null;
        boundSessions?: number;
      }[]).find((s) => s.id === 'feishu');
      console.log(chalk.bold('飞书远程通道'));
      console.log(`  开关：${feishu.enabled ? '已启用' : '未启用'}`);
      console.log(`  域名：${feishu.domain}`);
      console.log(`  App ID：${feishu.appId || '未配置'}`);
      console.log(`  App Secret：${feishu.maskedAppSecret ?? '未配置'}`);
      console.log(`  连接状态：${status?.state ?? 'unknown'}${status?.lastError ? `（${status.lastError}）` : ''}`);
      console.log(`  白名单人数：${feishu.allowedOpenIds.length}`);
      console.log(`  绑定会话数：${status?.boundSessions ?? 0}`);
      if (feishu.allowedOpenIds.length > 0) {
        console.log(chalk.dim(`  白名单：${feishu.allowedOpenIds.join(', ')}`));
      }
    });
  channel
    .command('feishu')
    .description('配置飞书通道（凭据 / 白名单 / 开关 / 连通性测试）')
    .option('--app-id <appId>', '飞书应用 App ID')
    .option('--app-secret <secret>', '飞书应用 App Secret')
    .option('--allow <openId...>', '白名单 open_id 列表')
    .option('--domain <domain>', '域名（feishu / lark）')
    .option('--notify-chat <chatId>', '主动推送目标 chat_id')
    .option('--enable', '启用通道')
    .option('--disable', '停用通道')
    .option('--test', '测试连接并输出结果')
    .action(
      async (options: {
        appId?: string;
        appSecret?: string;
        allow?: string[];
        domain?: string;
        notifyChat?: string;
        enable?: boolean;
        disable?: boolean;
        test?: boolean;
      }) => {
        const client = await connect();
        const current = (await client.getChannels()).feishu;
        const patch: Record<string, unknown> = {};
        if (options.appId !== undefined) patch['appId'] = options.appId;
        if (options.appSecret !== undefined) patch['appSecret'] = options.appSecret;
        if (options.allow !== undefined) patch['allowedOpenIds'] = options.allow;
        if (options.domain !== undefined) patch['domain'] = options.domain;
        if (options.notifyChat !== undefined) patch['notifyChatId'] = options.notifyChat;
        if (options.enable) patch['enabled'] = true;
        if (options.disable) patch['enabled'] = false;

        if (Object.keys(patch).length > 0) {
          await client.saveFeishuChannel(patch);
          console.log(chalk.green('飞书通道配置已保存。'));
        } else if (!options.test) {
          console.log(
            chalk.bold('飞书通道当前配置') +
              `\n  开关：${current.enabled ? '已启用' : '未启用'}` +
              `\n  域名：${current.domain}` +
              `\n  App ID：${current.appId || '未配置'}` +
              `\n  App Secret：${current.maskedAppSecret ?? '未配置'}` +
              `\n  白名单：${current.allowedOpenIds.join(', ') || '（空）'}`,
          );
        }

        if (options.test) {
          const result = await client.testFeishuChannel();
          if (result.ok) {
            console.log(chalk.green(`连接成功${result.botName ? `：${result.botName}` : ''}`));
          } else {
            console.log(chalk.red(`连接失败：${result.error ?? '未知错误'}`));
            process.exitCode = 1;
          }
        }
      },
    );

  const ssh = program.command('ssh').description('远程 SSH 主机档案管理');
  ssh
    .command('list')
    .description('列出已配置的 SSH 主机档案')
    .action(async () => {
      const client = await connect();
      const { profiles } = await client.listSshProfiles();
      if (profiles.length === 0) {
        console.log(chalk.yellow('尚未配置任何 SSH 主机档案。'));
        return;
      }
      for (const profile of profiles) {
        console.log(
          chalk.bold(`${profile.name} (${profile.id})`) +
            `  ${profile.username ? `${profile.username}@` : ''}${profile.host}:${profile.port}` +
            `  认证=${profile.authMode}` +
            `  默认目录=${profile.defaultWorkspacePath}` +
            `  私钥=${profile.hasPrivateKey ? (profile.maskedPrivateKey ?? '已配置') : '未配置'}`,
        );
      }
    });
  ssh
    .command('add')
    .description('新增或更新 SSH 主机档案')
    .argument('[id]', '主机档案 ID')
    .option('--name <name>', '显示名称')
    .option('--host <host>', '主机名或 IP（禁止以 - 开头）')
    .option('--port <port>', '端口（默认 22）')
    .option('--username <user>', '用户名')
    .option('--auth-mode <mode>', '认证方式：agent / keyFile / pastedKey')
    .option('--key-file <path>', '本机私钥路径（keyFile 模式）')
    .option('--private-key <pem>', '粘贴的 PEM 私钥（pastedKey 模式，加密存储）')
    .option('--workspace <path>', '默认远端工作目录（默认 ~）')
    .option('--timeout <sec>', '连接超时秒数（默认 15）')
    .action(async (id: string | undefined, options: {
      name?: string;
      host?: string;
      port?: string;
      username?: string;
      authMode?: string;
      keyFile?: string;
      privateKey?: string;
      workspace?: string;
      timeout?: string;
    }) => {
      const client = await connect();
      const profileId =
        id ?? String((await text({ message: '主机档案 ID（如 prod）' })) ?? '');
      if (!profileId) return;
      const name =
        options.name ?? String((await text({ message: '显示名称', defaultValue: profileId })) ?? profileId);
      const host =
        options.host ?? String((await text({ message: '主机名或 IP（禁止以 - 开头）' })) ?? '');
      if (!host) {
        console.log(chalk.red('缺少主机名。'));
        process.exitCode = 1;
        return;
      }
      const portRaw =
        options.port ?? String((await text({ message: '端口', defaultValue: '22' })) ?? '22');
      const username =
        options.username ?? String((await text({ message: '用户名（留空表示不用）' })) ?? '');
      const authMode =
        options.authMode ??
        String(
          (await select({
            message: '认证方式',
            options: [
              { value: 'agent', label: 'SSH Agent / ~/.ssh/config 别名' },
              { value: 'keyFile', label: '本机私钥文件路径' },
              { value: 'pastedKey', label: '粘贴 PEM 私钥（加密存储）' },
            ],
          })) ?? 'agent',
        );
      const keyFilePath =
        options.keyFile ??
        (authMode === 'keyFile'
          ? String((await text({ message: '本机私钥路径（如 ~/.ssh/id_ed25519）' })) ?? '')
          : undefined);
      const privateKey =
        options.privateKey ??
        (authMode === 'pastedKey'
          ? String((await text({ message: '粘贴 PEM 私钥内容' })) ?? '')
          : undefined);
      const defaultWorkspacePath =
        options.workspace ??
        String((await text({ message: '默认远端工作目录', defaultValue: '~' })) ?? '~');
      await client.saveSshProfile(profileId, {
        id: profileId,
        name,
        host,
        port: Number(portRaw) || 22,
        username: username || undefined,
        authMode: authMode as 'agent' | 'keyFile' | 'pastedKey',
        keyFilePath,
        privateKey,
        defaultWorkspacePath,
        connectTimeoutSec: Number(options.timeout ?? '15') || 15,
      });
      console.log(chalk.green(`已保存 SSH 主机档案 ${profileId}。`));
    });
  ssh
    .command('test')
    .description('测试 SSH 连接')
    .argument('<id>', '主机档案 ID')
    .action(async (id: string) => {
      const client = await connect();
      const result = await client.testSshProfile(id);
      if (result.ok) {
        console.log(chalk.green(`连接成功：${result.uname ?? ''} ${result.remoteHome ?? ''}`));
      } else {
        console.log(chalk.red(`连接失败：${result.error ?? '未知错误'}`));
        process.exitCode = 1;
      }
    });
  ssh
    .command('remove')
    .description('删除 SSH 主机档案')
    .argument('<id>', '主机档案 ID')
    .action(async (id: string) => {
      const client = await connect();
      await client.removeSshProfile(id);
      console.log(chalk.green(`已删除 SSH 主机档案 ${id}。`));
    });

  const checkpoints = program.command('checkpoints').description('零侵入工作区快照库管理');
  checkpoints
    .command('status')
    .description('查看快照库总体积、blob 数与各项目快照数')
    .action(async () => {
      const client = await connect();
      const status = await client.checkpointStatus();
      console.log(chalk.bold('影子快照库'));
      console.log(`  根目录：${status.rootDir}`);
      console.log(`  总体积：${(status.totalBytes / 1024 / 1024).toFixed(2)} MB`);
      console.log(`  blob 数：${status.blobCount}`);
      console.log(`  快照数：${status.checkpointCount}`);
      for (const project of status.projects) {
        console.log(
          chalk.dim(
            `  - ${project.workspacePath}  快照=${project.checkpointCount}  最近=${project.lastTouchedAt}${project.exists ? '' : '（目录已不存在）'}`,
          ),
        );
      }
    });
  checkpoints
    .command('prune')
    .description('清理超额快照与孤儿 blob')
    .action(async () => {
      const client = await connect();
      const status = await client.pruneCheckpoints();
      console.log(
        chalk.green(
          `清理完成：剩余快照 ${status.checkpointCount} 个，占用 ${(status.totalBytes / 1024 / 1024).toFixed(2)} MB。`,
        ),
      );
    });
  checkpoints
    .command('clear')
    .description('清空快照库')
    .action(async () => {
      const client = await connect();
      await client.clearCheckpoints();
      console.log(chalk.green('快照库已清空。'));
    });

  const usage = program.command('usage').description('Token 与费用用量统计');
  usage
    .option('--days <n>', '统计最近天数（1..365，默认 7）', '7')
    .description('查看最近 N 天的 Token 与费用消耗')
    .action(async (opts: { days?: string }) => {
      const client = await connect();
      const days = Number(opts.days ?? '7');
      const summary = await client.usageSummary(Number.isFinite(days) ? days : 7);
      console.log(chalk.bold(`最近 ${summary.days} 天用量`));
      console.log(`  调用次数：${summary.totalCalls}`);
      console.log(`  总 Token：${summary.totalTokens}`);
      console.log(
        `  估算费用：$${summary.totalCostUsd.toFixed(4)}${
          summary.unpricedCalls > 0 ? chalk.dim(`（${summary.unpricedCalls} 次未命中单价表，未计入）`) : ''
        }`,
      );
      console.log(
        chalk.dim(
          `  输入 ${summary.inputTokens} · 输出 ${summary.outputTokens} · 缓存命中 ${summary.cacheReadTokens}`,
        ),
      );
      if (summary.byModel.length > 0) {
        console.log(chalk.bold('\n按模型 Top 消耗'));
        for (const model of summary.byModel.slice(0, 10)) {
          console.log(
            `  ${model.providerId}/${model.modelId}  调用=${model.calls}  Token=${model.totalTokens}  费用=$${model.costUsd.toFixed(4)}`,
          );
        }
      }
      if (summary.byRole.length > 0) {
        console.log(chalk.bold('\n按角色消耗'));
        for (const role of summary.byRole) {
          console.log(
            `  ${role.role}  调用=${role.calls}  Token=${role.totalTokens}  费用=$${role.costUsd.toFixed(4)}`,
          );
        }
      }
      if (summary.byDay.length > 0) {
        console.log(chalk.bold('\n按日消耗'));
        for (const day of summary.byDay) {
          console.log(
            chalk.dim(
              `  ${day.date}  调用=${day.calls}  Token=${day.totalTokens}  费用=$${day.costUsd.toFixed(4)}`,
            ),
          );
        }
      }
    });

  /* --------------------------- V7 会话分支与导出 --------------------------- */

  const session = program.command('session').description('会话分支与导出');
  session
    .command('fork')
    .description('从指定会话分叉出新的分支会话')
    .argument('<id>', '源会话 id')
    .option('--at <index>', '按消息序号分叉（0 起，缺省为最新消息）')
    .option('--title <title>', '分支会话标题')
    .action(async (id: string, options: { at?: string; title?: string }) => {
      const client = await connect();
      const atRaw = options.at;
      const atMessageIndex = atRaw !== undefined ? Number(atRaw) : undefined;
      if (atMessageIndex !== undefined && !Number.isInteger(atMessageIndex)) {
        console.log(chalk.red('--at 必须是整数消息序号。'));
        process.exitCode = 1;
        return;
      }
      const forked = await client.forkSession(id, {
        ...(atMessageIndex !== undefined ? { atMessageIndex } : {}),
        ...(options.title ? { title: options.title } : {}),
      });
      console.log(chalk.green(`已创建分支会话：${forked.sessionId}`));
      console.log(chalk.dim(`  来源会话：${id}`));
      console.log(chalk.dim(`  截断点 seq：${forked.forkedFromEventSeq ?? '未知'}`));
    });
  session
    .command('export')
    .description('导出会话为脱敏 Markdown 复盘报告')
    .argument('<id>', '会话 id')
    .option('-o, --out <file>', '写入文件（缺省打印到标准输出）')
    .action(async (id: string, options: { out?: string }) => {
      const client = await connect();
      const markdown = await client.exportSessionMarkdown(id);
      if (options.out) {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(options.out, markdown, 'utf8');
        console.log(chalk.green(`已导出到 ${options.out}`));
        return;
      }
      process.stdout.write(markdown);
    });

  /* --------------------------- V8 飞书云文档 --------------------------- */

  const feishu = program.command('feishu').description('飞书云文档互通');
  feishu
    .command('docs')
    .description('列出飞书云空间文件')
    .option('--folder <token>', '目标文件夹 token')
    .action(async (options: { folder?: string }) => {
      const client = await connect();
      const listed = await client.listFeishuDocs(
        options.folder ? { folderToken: options.folder } : {},
      );
      if (listed.files.length === 0) {
        console.log(chalk.yellow('云空间里没有可访问的文件。'));
        return;
      }
      for (const file of listed.files) {
        console.log(
          chalk.bold(file.name) +
            ` | token=${file.token} | 类型=${file.type} | 大小=${file.size} 字节` +
            ` | 更新=${file.updatedAt || '未知'}`,
        );
      }
    });
  feishu
    .command('doc')
    .description('读取飞书云文档正文')
    .argument('<token>', '文件 token')
    .action(async (token: string) => {
      const client = await connect();
      const content = await client.readFeishuDoc(token);
      console.log(chalk.bold(`【${content.title}】（${content.chars} 字符）`));
      console.log(content.text);
    });
  feishu
    .command('import')
    .description('把飞书云文档导入为本地附件')
    .argument('<token>', '文件 token')
    .option('--name <name>', '落地后的文件名')
    .action(async (token: string, options: { name?: string }) => {
      const client = await connect();
      const ref = await client.importFeishuDoc(token, options.name);
      console.log(chalk.green(`已导入为本地附件：${ref.name}（附件 id=${ref.id}）`));
    });
  feishu
    .command('export')
    .description('把本地附件导出为飞书云文档')
    .argument('<attachmentId>', '本地附件 id')
    .option('--title <title>', '云端文档标题')
    .action(async (attachmentId: string, options: { title?: string }) => {
      const client = await connect();
      const result = await client.exportFeishuDoc(attachmentId, options.title);
      console.log(chalk.green(`已导出为飞书云文档：${result.documentId}`));
      if (result.url) console.log(chalk.dim(`  链接：${result.url}`));
    });

  /* --------------------------- V7 离线知识库 --------------------------- */

  const kb = program.command('kb').description('离线本地知识库管理');
  kb
    .command('list')
    .description('列出知识库集合')
    .action(async () => {
      const client = await connect();
      const { collections } = await client.listKnowledge();
      if (collections.length === 0) {
        console.log(chalk.yellow('还没有任何知识库集合。用法：nexus kb add <名称> <路径>'));
        return;
      }
      for (const collection of collections) {
        console.log(
          chalk.bold(`[${collection.id}] ${collection.name}`) +
            `\n  路径：${collection.rootPath}` +
            `\n  文件：${collection.fileCount}  切片：${collection.chunkCount}` +
            `\n  最近同步：${collection.lastSyncedAt ?? '从未'}`,
        );
        if (collection.warnings.length > 0) {
          console.log(chalk.yellow(`  告警：${collection.warnings.join('；')}`));
        }
      }
    });
  kb
    .command('add')
    .description('新建知识库集合并立即索引')
    .argument('<name>', '集合名称')
    .argument('<path>', '本地目录或文件路径')
    .action(async (name: string, target: string) => {
      const client = await connect();
      const created = await client.createKnowledge({ name, rootPath: target });
      console.log(chalk.green(`已创建知识库集合：${created.collection.id}`));
      if (created.sync) {
        console.log(
          chalk.dim(
            `  新增 ${created.sync.added} / 变更 ${created.sync.updated} / 跳过 ${created.sync.skipped} / 切片 ${created.sync.chunkCount}`,
          ),
        );
      }
    });
  kb
    .command('sync')
    .description('增量同步知识库集合')
    .argument('[id]', '集合 id（缺省同步全部）')
    .action(async (id?: string) => {
      const client = await connect();
      if (id) {
        const result = await client.syncKnowledge(id);
        console.log(
          chalk.green(
            `同步完成：新增 ${result.added} / 变更 ${result.updated} / 删除 ${result.removed} / 未变 ${result.unchanged}`,
          ),
        );
        return;
      }
      const { collections } = await client.listKnowledge();
      for (const collection of collections) {
        const result = await client.syncKnowledge(collection.id);
        console.log(
          chalk.dim(
            `[${collection.id}] 新增 ${result.added} / 变更 ${result.updated} / 删除 ${result.removed}`,
          ),
        );
      }
    });
  kb
    .command('search')
    .description('检索知识库（BM25）')
    .argument('<query...>', '检索关键词')
    .option('--collection <id>', '限定集合 id')
    .option('--top <k>', '返回片段数（1..20，默认 8）')
    .action(async (queryParts: string[], options: { collection?: string; top?: string }) => {
      const client = await connect();
      const query = queryParts.join(' ');
      const topRaw = options.top;
      const topK = topRaw !== undefined ? Number(topRaw) : undefined;
      const result = await client.searchKnowledge({
        query,
        ...(options.collection ? { collectionId: options.collection } : {}),
        ...(topK !== undefined && Number.isFinite(topK) ? { topK } : {}),
      });
      if (result.hits.length === 0) {
        console.log(chalk.yellow(`未检索到与「${query}」相关的内容。`));
        return;
      }
      for (const [index, hit] of result.hits.entries()) {
        console.log(
          chalk.bold(`${index + 1}. [${hit.collectionName}] ${hit.relPath}`) +
            `（第 ${hit.startLine}-${hit.endLine} 行，得分 ${hit.score}）`,
        );
        console.log(`   ${hit.snippet}`);
      }
    });
  kb
    .command('remove')
    .description('删除知识库集合')
    .argument('<id>', '集合 id')
    .action(async (id: string) => {
      const client = await connect();
      await client.deleteKnowledge(id);
      console.log(chalk.green(`已删除知识库集合：${id}`));
    });

  /* --------------------------- V9 浏览器与子任务 --------------------------- */

  const browser = program.command('browser').description('纯 TS 浏览器自动化（CDP）管理');
  browser
    .command('status')
    .description('查看浏览器配置与运行态')
    .action(async () => {
      const client = await connect();
      const { config, status } = await client.browserConfig();
      console.log(
        chalk.bold('浏览器配置：') +
          `\n  总开关：${config.enabled ? '已开启' : '已关闭'}` +
          `\n  连接模式：${config.mode}` +
          `\n  允许本机地址：${config.allowLocalhost ? '是' : '否'}` +
          `\n  CDP 地址：${config.cdpUrl ?? '（未配置）'}`,
      );
      console.log(
        chalk.bold('运行态：') +
          `\n  是否运行：${status.running ? '是' : '否'}` +
          `\n  实际 CDP：${status.cdpUrl ?? '（无）'}` +
          `\n  浏览器路径：${status.executablePath ?? '（未探测）'}` +
          `\n  最近错误：${status.lastError ?? '（无）'}`,
      );
    });
  browser
    .command('enable')
    .description('开启浏览器自动化')
    .option('--mode <mode>', '连接模式：isolated 或 attach')
    .option('--cdp-url <url>', 'attach 模式的回环调试地址')
    .option('--allow-localhost', '允许导航到 localhost / 127.0.0.1 / ::1')
    .action(
      async (options: { mode?: string; cdpUrl?: string; allowLocalhost?: boolean }) => {
        const client = await connect();
        const patch: Record<string, unknown> = { enabled: true };
        if (options.mode) patch['mode'] = options.mode;
        if (options.cdpUrl) patch['cdpUrl'] = options.cdpUrl;
        if (options.allowLocalhost) patch['allowLocalhost'] = true;
        const { config } = await client.updateBrowserConfig(patch);
        console.log(chalk.green(`浏览器自动化已开启（模式：${config.mode}）。`));
      },
    );
  browser
    .command('disable')
    .description('关闭浏览器自动化')
    .action(async () => {
      const client = await connect();
      await client.updateBrowserConfig({ enabled: false });
      console.log(chalk.green('浏览器自动化已关闭。'));
    });
  browser
    .command('stop')
    .description('停止当前浏览器会话')
    .action(async () => {
      const client = await connect();
      const result = await client.stopBrowser();
      console.log(chalk.green(result.status.running ? '浏览器会话仍在运行。' : '浏览器会话已停止。'));
    });
  browser
    .command('probe')
    .description('探测本机浏览器 / 调试端口是否可用')
    .action(async () => {
      const client = await connect();
      const probe = await client.probeBrowser();
      console.log(probe.ok ? chalk.green(`可用：${probe.detail}`) : chalk.yellow(`不可用：${probe.detail}`));
    });

  const subagents = program.command('subagents').description('后台并行子任务看板');
  subagents
    .command('list')
    .description('列出会话的子任务')
    .requiredOption('--session <id>', '会话 id')
    .action(async (options: { session: string }) => {
      const client = await connect();
      const { subagents: records } = await client.listSubagents(options.session);
      if (records.length === 0) {
        console.log(chalk.yellow('该会话还没有子任务记录。'));
        return;
      }
      for (const record of records) {
        console.log(
          chalk.bold(`[${record.status}] ${record.role}`) +
            `\n  子任务 id：${record.subSessionId}` +
            `\n  模式：${record.mode}${record.background ? '（后台）' : ''}` +
            `\n  最新步骤：${record.latestStep || '（无）'}` +
            `\n  摘要：${record.summary.slice(0, 200) || '（暂无）'}`,
        );
      }
    });
  subagents
    .command('logs')
    .description('查看子任务的事件日志')
    .requiredOption('--session <id>', '会话 id')
    .requiredOption('--sub <subSessionId>', '子任务 id')
    .action(async (options: { session: string; sub: string }) => {
      const client = await connect();
      const { events } = await client.subagentEvents(options.session, options.sub);
      if (events.length === 0) {
        console.log(chalk.yellow('该子任务还没有事件日志。'));
        return;
      }
      for (const event of events) {
        console.log(chalk.dim(`[${event.step}] ${event.timestamp}`) + ` ${event.message}`);
      }
    });
  subagents
    .command('cancel')
    .description('取消一个运行中的子任务')
    .requiredOption('--session <id>', '会话 id')
    .requiredOption('--sub <subSessionId>', '子任务 id')
    .action(async (options: { session: string; sub: string }) => {
      const client = await connect();
      const result = await client.cancelSubagent(options.session, options.sub);
      console.log(result.ok ? chalk.green('子任务已取消。') : chalk.yellow(result.message));
    });
  subagents
    .command('cleanup')
    .description('安全清理子任务的 worktree')
    .requiredOption('--session <id>', '会话 id')
    .requiredOption('--sub <subSessionId>', '子任务 id')
    .action(async (options: { session: string; sub: string }) => {
      const client = await connect();
      const result = await client.cleanupSubagentWorktree(options.session, options.sub);
      console.log(result.ok ? chalk.green(result.message) : chalk.yellow(result.message));
    });

  const model = program.command('model').description('模型提供商管理');
  model
    .command('list')
    .description('列出模型提供商')
    .action(async () => {
      const client = await connect();
      const { providers } = await client.listProviders();
      printProviders(providers);
    });
  model
    .command('add')
    .description('新增或更新模型提供商')
    .argument('[id]', '提供商 ID')
    .action(async (id?: string) => {
      const client = await connect();
      const providerId = id ?? String((await text({ message: '提供商 ID（如 deepseek）' })) ?? '');
      if (!providerId) return;
      const name = String((await text({ message: '显示名称', defaultValue: providerId })) ?? providerId);
      const protocol = await select({
        message: '协议类型',
        options: [
          { value: 'openai', label: 'OpenAI Chat Completions 兼容' },
          { value: 'anthropic', label: 'Anthropic Messages 兼容' },
        ],
      });
      const baseUrl = String(
        (await text({
          message: 'Base URL',
          defaultValue: protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.deepseek.com/v1',
        })) ?? '',
      );
      const apiKey = String((await text({ message: 'API Key（留空表示不修改）' })) ?? '');
      const modelId = String((await text({ message: '模型 ID', defaultValue: 'deepseek-chat' })) ?? '');
      await client.saveProvider({
        id: providerId,
        name,
        protocol,
        baseUrl,
        apiKey: apiKey || undefined,
        models: [{ id: modelId }],
      });
      console.log(chalk.green(`已保存提供商 ${providerId}。`));
    });
  model
    .command('use')
    .description('设置默认模型')
    .argument('<provider>', '提供商 ID')
    .argument('<model>', '模型 ID')
    .action(async (provider: string, model: string) => {
      const client = await connect();
      await client.saveSettings({ defaultProviderId: provider, defaultModelId: model });
      console.log(chalk.green(`默认模型已设为 ${provider}/${model}。`));
    });

  const mcp = program.command('mcp').description('MCP Server 管理');
  mcp
    .command('list')
    .description('列出 MCP Server')
    .action(async () => {
      const client = await connect();
      const { servers } = await client.listMcp();
      if (servers.length === 0) {
        console.log(chalk.yellow('尚未配置 MCP Server。'));
        return;
      }
      for (const server of servers) {
        console.log(chalk.bold(String(server['name'])) + ` 传输=${server['transport']} 启用=${server['enabled']}`);
      }
    });
  mcp
    .command('add')
    .description('新增或更新 MCP Server')
    .argument('[name]', 'Server 名称')
    .action(async (name?: string) => {
      const client = await connect();
      const serverName = name ?? String((await text({ message: 'Server 名称' })) ?? '');
      if (!serverName) return;
      const transport = await select({
        message: '传输方式',
        options: [
          { value: 'stdio', label: 'stdio（本地命令）' },
          { value: 'http', label: 'streamable-http' },
          { value: 'sse', label: 'sse' },
        ],
      });
      const payload: Record<string, unknown> = { name: serverName, transport, enabled: true };
      if (transport === 'stdio') {
        payload['command'] = String((await text({ message: '可执行命令' })) ?? '');
        payload['args'] = String((await text({ message: '参数（空格分隔）' })) ?? '')
          .split(' ')
          .filter(Boolean);
      } else {
        payload['url'] = String((await text({ message: '服务 URL' })) ?? '');
      }
      await client.saveMcp(payload);
      console.log(chalk.green(`已保存 MCP Server ${serverName}。`));
    });
  mcp
    .command('remove')
    .description('移除 MCP Server')
    .argument('<name>', 'Server 名称')
    .action(async (name: string) => {
      const client = await connect();
      const { servers } = await client.listMcp();
      const existing = servers.find((s) => s['name'] === name);
      if (!existing) {
        console.log(chalk.yellow(`未找到 MCP Server ${name}。`));
        return;
      }
      await client.saveMcp({ ...existing, enabled: false });
      console.log(chalk.green(`已停用 MCP Server ${name}。`));
    });

  const skill = program.command('skill').description('技能管理');
  skill
    .command('list')
    .description('列出已扫描到的 SKILL.md 技能')
    .action(async () => {
      const client = await connect();
      const skills = await client.listSkills();
      if (skills.length === 0) {
        console.log(chalk.yellow('尚未发现任何技能。'));
        return;
      }
      for (const s of skills) {
        console.log(chalk.bold(s.name) + chalk.dim(`  [${s.source}] ${s.description}`));
      }
    });

  /* --------------------------- V11 技能与插件工作台 --------------------------- */

  const skills = program.command('skills').description('技能插件工作台');
  skills
    .command('list')
    .description('列出全部技能（含来源与启停状态）')
    .action(async () => {
      const client = await connect();
      const list = await client.listSkills();
      if (list.length === 0) {
        console.log(chalk.yellow('尚未发现任何技能。'));
        return;
      }
      for (const s of list) {
        const state = s.enabled === false ? chalk.red(' [已停用]') : chalk.green(' [启用]');
        console.log(chalk.bold(s.name) + state + chalk.dim(`  [${s.source}] ${s.description}`));
      }
    });
  skills
    .command('show')
    .description('查看单个技能的完整 SKILL.md 正文')
    .argument('<name>', '技能名')
    .action(async (name: string) => {
      const client = await connect();
      const detail = await client.getSkill(name);
      console.log(chalk.dim(`来源：${detail.skill.source}  路径：${detail.skill.path}`));
      console.log(detail.markdown);
    });
  skills
    .command('enable')
    .description('启用技能（重新注入系统提示词）')
    .argument('<name>', '技能名')
    .action(async (name: string) => {
      const client = await connect();
      await client.toggleSkill(name, true);
      console.log(chalk.green(`已启用技能 ${name}。`));
    });
  skills
    .command('disable')
    .description('停用技能（不再注入系统提示词）')
    .argument('<name>', '技能名')
    .action(async (name: string) => {
      const client = await connect();
      await client.toggleSkill(name, false);
      console.log(chalk.green(`已停用技能 ${name}。`));
    });
  skills
    .command('install-template')
    .description('从内置模板库一键安装技能')
    .argument('<templateName>', '模板名（如 code-review）')
    .action(async (templateName: string) => {
      const client = await connect();
      const result = await client.installSkillTemplate(templateName);
      console.log(chalk.green(`已安装技能 ${result.skill.name}（${result.skill.path}）。`));
    });
  skills
    .command('delete')
    .description('删除技能（删除前自动备份旧版本）')
    .argument('<name>', '技能名')
    .action(async (name: string) => {
      const client = await connect();
      await client.deleteSkill(name);
      console.log(chalk.green(`已删除技能 ${name}。`));
    });

  const plugins = program.command('plugins').description('插件挂载状态');
  plugins
    .command('list')
    .description('列出已注册插件及其挂载的工具 / 命令 / 通道 / 钩子计数')
    .action(async () => {
      const client = await connect();
      const { plugins: list } = await client.listPlugins();
      if (list.length === 0) {
        console.log(chalk.yellow('尚未注册任何插件。'));
        return;
      }
      for (const p of list) {
        console.log(chalk.bold(`${p.id}`) + chalk.dim(`  v${p.version}`));
        console.log(
          chalk.dim(
            `  工具=${p.counts.tools} 命令=${p.counts.commands} 通道=${p.counts.channels} ` +
              `环境=${p.counts.environments} 步骤前钩子=${p.counts.beforeStepHooks} 轮次后钩子=${p.counts.afterTurnHooks}`,
          ),
        );
      }
    });

  const cron = program.command('cron').description('定时任务管理');
  cron
    .command('list')
    .description('列出定时任务')
    .action(async () => {
      const client = await connect();
      const { tasks } = await client.listCron();
      if (tasks.length === 0) {
        console.log(chalk.yellow('尚未创建定时任务。'));
        return;
      }
      for (const task of tasks) {
        console.log(
          chalk.bold(task.name) + chalk.dim(`  ${task.cronExpr} 启用=${task.enabled} 上次=${task.lastRunAt ?? '无'}`),
        );
      }
    });
  cron
    .command('add')
    .description('创建定时任务')
    .action(async () => {
      const client = await connect();
      const name = String((await text({ message: '任务名称' })) ?? '');
      const cronExpr = String((await text({ message: 'Cron 表达式（如 0 9 * * *）' })) ?? '');
      const prompt = String((await text({ message: '执行提示词' })) ?? '');
      const workspacePath = String((await text({ message: '工作目录（留空使用默认）' })) ?? '');
      await client.saveCron({
        name,
        cronExpr,
        prompt,
        workspacePath: workspacePath || null,
        permissionPreset: 'workspace-write',
        enabled: true,
      });
      console.log(chalk.green('定时任务已创建。'));
    });
  cron
    .command('remove')
    .description('删除定时任务')
    .argument('<id>', '任务 ID')
    .action(async (id: string) => {
      const client = await connect();
      const ok = await client.removeCron(id);
      console.log(ok ? chalk.green('任务已删除。') : chalk.yellow('任务不存在。'));
    });
  cron
    .command('run')
    .description('立即执行一次定时任务')
    .argument('<id>', '任务 ID')
    .action(async (id: string) => {
      const client = await connect();
      const ok = await client.runCron(id);
      console.log(ok ? chalk.green('已触发执行。') : chalk.yellow('任务不存在。'));
    });

  /**
   * V10：查看定时任务的历史运行记录（按时间倒序）。
   */
  cron
    .command('runs')
    .description('查看定时任务的历史运行记录')
    .argument('<taskId>', '任务 ID')
    .option('--limit <n>', '返回条数（默认 20）')
    .action(async (taskId: string, options: { limit?: string }) => {
      const client = await connect();
      const limit = Number(options.limit ?? 20);
      const page = await client.listCronRuns(taskId, Number.isFinite(limit) ? limit : 20);
      if (page.records.length === 0) {
        console.log(chalk.yellow('该任务暂无运行记录。'));
        return;
      }
      for (const record of page.records) {
        const statusColor =
          record.status === 'success' ? chalk.green : chalk.red;
        console.log(
          statusColor(record.status) +
            chalk.dim(
              `  ${record.startedAt}  来源=${record.triggerSource} 耗时=${record.durationMs}ms 尝试=${record.attempts} 推送=${record.deliveredTo}`,
            ),
        );
        if (record.error) console.log(chalk.red(`    错误：${record.error}`));
        else if (record.summary) console.log(chalk.dim(`    ${record.summary.slice(0, 120)}`));
      }
    });

  /* --------------------------- V10 入站 Webhook --------------------------- */

  const webhooks = program.command('webhooks').description('入站 Webhook 管理');
  webhooks
    .command('list')
    .description('列出入站 Webhook（仅显示掩码密钥）')
    .action(async () => {
      const client = await connect();
      const { webhooks: list } = await client.listWebhooks();
      if (list.length === 0) {
        console.log(chalk.yellow('尚未创建入站 Webhook。'));
        return;
      }
      for (const hook of list) {
        console.log(
          chalk.bold(hook.id) +
            chalk.dim(
              `  ${hook.name}  启用=${hook.enabled}  密钥=${hook.maskedSecret ?? '未设置'}  限流=${hook.rateLimitPerMin}/分钟`,
            ),
        );
        console.log(chalk.dim(`    模板：${hook.promptTemplate}`));
      }
    });

  webhooks
    .command('create')
    .description('新建入站 Webhook')
    .option('--name <name>', '名称')
    .option('--template <template>', '提示词模板（支持 {{payload}}）')
    .option('--secret <secret>', '签名密钥（缺省自动生成）')
    .action(async (options: { name?: string; template?: string; secret?: string }) => {
      const client = await connect();
      const name = options.name ?? String((await text({ message: 'Webhook 名称' })) ?? '');
      if (!name.trim()) {
        console.log(chalk.red('名称不能为空。'));
        return;
      }
      const template =
        options.template ?? String((await text({ message: '提示词模板（支持 {{payload}}）' })) ?? '');
      if (!template.trim()) {
        console.log(chalk.red('提示词模板不能为空。'));
        return;
      }
      const secret = options.secret ?? String((await text({ message: '签名密钥（留空自动生成）' })) ?? '');
      const created = await client.createWebhook({
        name: name.trim(),
        promptTemplate: template,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      });
      console.log(chalk.green('Webhook 已创建。'));
      console.log(chalk.bold('请立即复制下面的密钥（只显示这一次）：'));
      console.log(chalk.cyan(created.secret));
      console.log(chalk.dim(`入站地址：/api/webhooks/inbound/${created.hook.id}`));
    });

  webhooks
    .command('delete')
    .description('删除入站 Webhook')
    .argument('<id>', 'Webhook ID')
    .action(async (id: string) => {
      const client = await connect();
      const ok = await client.removeWebhook(id);
      console.log(ok ? chalk.green('Webhook 已删除。') : chalk.yellow('Webhook 不存在。'));
    });

  /* --------------------------- V10 上下文水位 --------------------------- */

  program
    .command('context')
    .description('查看会话上下文水位')
    .argument('<sessionId>', '会话 ID')
    .action(async (sessionId: string) => {
      const client = await connect();
      const { snapshot } = await client.sessionContext(sessionId);
      const percent = (snapshot.utilization * 100).toFixed(1);
      const color =
        snapshot.warningLevel === 'critical' ? chalk.red : snapshot.warningLevel === 'high' ? chalk.yellow : chalk.green;
      console.log(
        color(`水位：${snapshot.estimatedTokens} / ${snapshot.contextWindow} Token（${percent}%）`),
      );
      console.log(chalk.dim(`预警级别：${snapshot.warningLevel}`));
      console.log(chalk.dim(`消息条数：${snapshot.messageCount}  压缩次数：${snapshot.compactedCount}`));
      if (snapshot.lastCompactedAt) {
        console.log(chalk.dim(`上次压缩：${snapshot.lastCompactedAt}`));
      }
    });

  program
    .command('compact')
    .description('手动压缩会话上下文')
    .argument('<sessionId>', '会话 ID')
    .action(async (sessionId: string) => {
      const client = await connect();
      const result = await client.compactSession(sessionId);
      if (!result.compacted) {
        console.log(chalk.yellow('当前没有可压缩的历史对话。'));
        return;
      }
      console.log(
        chalk.green(
          `压缩完成：${result.beforeTokens} → ${result.afterTokens} Token（节省 ${result.savedTokens}）`,
        ),
      );
      console.log(chalk.dim(`摘要预览：${result.summaryPreview.slice(0, 200)}`));
    });

  const memory = program.command('memory').description('三层长期记忆管理');
  memory
    .command('show')
    .description('查看三层长期记忆')
    .option('--project <dir>', '指定项目目录（用于读取项目私有记忆）')
    .action(async (options: { project?: string }) => {
      const client = await connect();
      const overview = await client.listMemory(options.project);
      const scopeLabel = { user: '用户档案', global: '全局记忆', project: '项目记忆' } as const;
      for (const scope of ['user', 'global', 'project'] as const) {
        const doc = overview.layers[scope];
        console.log(
          chalk.bold(`${scopeLabel[scope]}`) +
            chalk.dim(`  ${doc.byteLength} 字节 / ${doc.limitBytes} 字节${doc.exceeded ? '（已超限，注入时会截断）' : ''}`),
        );
        console.log(doc.content.trim() || chalk.dim('（暂无内容）'));
        console.log('');
      }
    });
  memory
    .command('versions')
    .description('列出某层记忆的历史版本快照')
    .argument('<scope>', 'user | global | project')
    .option('--project <dir>', '指定项目目录')
    .action(async (scope: 'user' | 'global' | 'project', options: { project?: string }) => {
      const client = await connect();
      const { versions } = await client.listMemoryVersions(scope, options.project);
      if (versions.length === 0) {
        console.log(chalk.yellow('该层还没有历史版本快照。'));
        return;
      }
      for (const v of versions) {
        console.log(chalk.bold(v.versionId) + chalk.dim(`  ${v.createdAt}  ${v.byteLength} 字节`));
      }
    });
  memory
    .command('rollback')
    .description('回滚到指定历史版本')
    .argument('<scope>', 'user | global | project')
    .argument('<versionId>', '版本 ID')
    .option('--project <dir>', '指定项目目录')
    .action(async (scope: 'user' | 'global' | 'project', versionId: string, options: { project?: string }) => {
      const client = await connect();
      await client.rollbackMemory(scope, versionId, options.project);
      console.log(chalk.green(`已回滚 ${scope} 到版本 ${versionId}。`));
    });

  const drafts = program.command('drafts').description('记忆 / 技能草稿管理');
  drafts
    .command('list')
    .description('列出草稿')
    .option('--status <status>', 'pending | all', 'all')
    .action(async (options: { status: 'pending' | 'all' }) => {
      const client = await connect();
      const { drafts: list } = await client.listDrafts(options.status === 'pending' ? 'pending' : 'all');
      if (list.length === 0) {
        console.log(chalk.yellow('没有草稿。'));
        return;
      }
      for (const d of list) {
        console.log(
          chalk.bold(d.id.slice(0, 8)) +
            chalk.dim(`  [${d.kind === 'memory' ? d.scope : `skill:${d.skillName}`}] ${d.status}  ${d.title}`),
        );
      }
    });
  drafts
    .command('accept')
    .description('采纳草稿并落盘')
    .argument('<id>', '草稿 ID')
    .option('--scope <scope>', 'user | project（仅 Skill 草稿）')
    .action(async (id: string, options: { scope?: 'user' | 'project' }) => {
      const client = await connect();
      const result = await client.acceptDraft(id, {
        targetScope: options.scope === 'project' ? 'project' : options.scope === 'user' ? 'user' : undefined,
      });
      console.log(chalk.green(`已采纳草稿，落盘路径：${result.path}`));
    });
  drafts
    .command('discard')
    .description('丢弃草稿')
    .argument('<id>', '草稿 ID')
    .action(async (id: string) => {
      const client = await connect();
      await client.discardDraft(id);
      console.log(chalk.green('草稿已丢弃。'));
    });

  const search = program
    .command('search')
    .description('跨会话关键词检索')
    .argument('<query...>', '检索关键词')
    .option('--limit <n>', '返回条数', '10')
    .action(async (queryParts: string[], options: { limit: string }) => {
      const client = await connect();
      const { hits } = await client.searchSessions(queryParts.join(' '), Number(options.limit));
      if (hits.length === 0) {
        console.log(chalk.yellow('没有找到匹配的历史片段。'));
        return;
      }
      for (const hit of hits) {
        console.log(chalk.bold(hit.sessionId) + chalk.dim(`  ${hit.title}  ${hit.timestamp}`));
        console.log(chalk.dim(`  ${hit.snippet}`));
      }
    });

  program.addHelpText(
    'after',
    `
示例：
  nexus                          在当前目录启动交互式会话
  nexus --chat                   不绑定目录的普通对话
  nexus --state-root /tmp/nx     使用自定义状态目录
  nexus run "检查 TS 编译错误"    单次非交互执行
  nexus web                      打开本地 Web 工作台
  nexus daemon start|stop|status 守护进程管理
  nexus memory show|versions|rollback  三层长期记忆
  nexus drafts list|accept|discard      记忆 / 技能草稿审阅
  nexus search <关键词>                   跨会话关键词检索
`,
  );

  await program.parseAsync(process.argv);
}

void main().catch((err: unknown) => {
  console.error(chalk.red(`错误：${(err as Error).message}`));
  process.exit(1);
});
