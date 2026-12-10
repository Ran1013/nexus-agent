#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import chalk from 'chalk';
import { select, text, confirm } from '@clack/prompts';
import { resolveStateRoot } from '@nexus/core';
import { NexusClient } from './client.js';
import { ensureDaemon, stopDaemon, readConnection, defaultStateRoot } from './daemonClient.js';
import { runInteractive } from './tui.js';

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

async function main(): Promise<void> {
  const program = new Command();
  program
    .name('nexus')
    .description('Nexus Agent —— 本地可扩展 AI Agent 工具（CLI + 本地 Web 双入口）')
    .version('1.0.0')
    .option('--chat', '进入不绑定项目的纯普通对话')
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
    const created = await client.createSession({
      mode: chat ? 'chat' : 'build',
      workspacePath: chat ? undefined : process.cwd(),
      title: chat ? '普通对话' : path.basename(process.cwd()),
    });
    await runInteractive({
      client,
      session: created,
      workspacePath: chat ? '（普通对话）' : process.cwd(),
    });
  });

  program
    .command('run')
    .description('单次非交互执行')
    .argument('<prompt...>', '要执行的指令')
    .action(async (promptParts: string[]) => {
      const client = await connect();
      const session = await client.createSession({
        mode: 'build',
        workspacePath: process.cwd(),
        title: '单次执行',
      });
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

      await client.submit(session.sessionId, promptParts.join(' '));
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
`,
  );

  await program.parseAsync(process.argv);
}

void main().catch((err: unknown) => {
  console.error(chalk.red(`错误：${(err as Error).message}`));
  process.exit(1);
});
