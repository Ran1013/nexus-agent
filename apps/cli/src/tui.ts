import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import chalk from 'chalk';
import { select, text } from '@clack/prompts';
import type { SessionView } from '@nexus/protocol';
import type { NexusClient, RuntimeStreamEvent } from './client.js';
import { uploadLocalImages } from './images.js';

export interface TuiOptions {
  client: NexusClient;
  session: SessionView;
  workspacePath: string;
}

/**
 * 交互式终端会话：
 * - 顶部状态栏（工作目录 / 模型 / 权限预设 / plan·goal 徽标）
 * - 流式渲染思考与正文、工具调用单行摘要
 * - 内联审批 / Plan 审阅 / 提问交互
 * - Ctrl+C：运行中中断当前轮次，空闲时退出
 */
export async function runInteractive(options: TuiOptions): Promise<void> {
  const { client } = options;
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '' });
  // 当前会话（/new 之后会切换）
  let session: SessionView = options.session;
  // 运行状态必须跟从 SSE 的会话状态，不能在 submit() 返回后立刻清零：
  // submit 只是入队，真正的生成还要持续一段时间。
  let running = false;
  let stopped = false;
  let currentAssistant = '';
  const controller = new AbortController();

  // readline 的 close 事件可能在监听器挂上之前就触发（stdin 已经是 EOF），
  // 所以必须同步注册，并在关闭时断开 SSE，否则进程会挂住不退出。
  const closed = new Promise<void>((resolve) => {
    rl.on('close', () => {
      controller.abort();
      resolve();
    });
  });

  const printStatus = (view: SessionView): void => {
    const badges: string[] = [];
    // V5：本会话累计 Token 与估算费用
    const usage = view.usageSummary;
    if (usage) {
      const cost =
        usage.estimatedCostUsd === null ? '费用未定价' : `$${usage.estimatedCostUsd.toFixed(4)}`;
      badges.push(chalk.dim(`${formatTokens(usage.totalTokens)} tok · ${cost}`));
      if (usage.warningLevel === 'warning') {
        badges.push(chalk.yellow('⚠ 预算 80%'));
      } else if (usage.warningLevel === 'exceeded') {
        badges.push(chalk.red('⛔ 预算已用尽'));
      }
    }
    // V4：远程 SSH 会话在顶部状态栏醒目显示 [SSH ...] 徽标
    if (view.environment?.kind === 'ssh') {
      const profileId = view.environment.profileId;
      badges.push(chalk.cyan(`[SSH ${profileId}:${view.workspacePath}]`));
    }
    if (view.plan.phase !== 'off') badges.push(chalk.magenta(`plan:${view.plan.phase}`));
    if (view.goal.phase === 'active') {
      badges.push(chalk.yellow(`goal:${view.goal.roundsStarted}/${view.goal.maxRounds}`));
    }
    console.log(
      chalk.dim(
        `工作目录 ${options.workspacePath} · 模型 ${view.providerId ?? '-'}/${view.modelId ?? '-'} · 权限 ${view.permissionPreset}${
          badges.length > 0 ? ` · ${badges.join(' ')}` : ''
        }`,
      ),
    );
  };

  const prompt = (): void => {
    rl.setPrompt(`${chalk.green('›')} `);
    rl.prompt();
  };

  // 已打印过标记的用户消息 id（避免重复输出）
  const markedUserMessages = new Set<string>();

  /** 为来自飞书 / 带图片的用户消息打印终端标记。 */
  const printUserMarkers = (view: SessionView): void => {
    for (const message of view.messages) {
      if (message.role !== 'user') continue;
      if (markedUserMessages.has(message.id)) continue;
      const markers: string[] = [];
      if (message.origin?.channel === 'feishu') markers.push(chalk.blue('[飞书]'));
      for (const attachment of message.attachments ?? []) {
        markers.push(chalk.blue(`[图片: ${attachment.name}]`));
      }
      if (markers.length === 0) continue;
      markedUserMessages.add(message.id);
      console.log(markers.join(' '));
    }
  };

  const handleEvent = async (event: RuntimeStreamEvent): Promise<void> => {    if (event['type'] === 'runtime/text-delta') {
      const delta = String(event['delta'] ?? '');
      currentAssistant += delta;
      process.stdout.write(delta);
      return;
    }
    if (event['type'] === 'runtime/reasoning-delta') {
      process.stdout.write(chalk.dim(String(event['delta'] ?? '')));
      return;
    }
    if (event['type'] === 'runtime/tool-progress') {
      const phase = String(event['phase']);
      const name = String(event['name']);
      if (phase === 'start') {
        console.log(chalk.cyan(`\n⚙ ${name} …`));
      } else if (phase === 'end') {
        const duration = event['durationMs'] !== undefined ? `${(Number(event['durationMs']) / 1000).toFixed(1)}s` : '';
        const failed = event['isError'] === true ? chalk.red('失败') : chalk.green('完成');
        console.log(chalk.dim(`⚙ ${name} (${duration}, ${failed})`));
      }
      return;
    }
    if (event['type'] === 'runtime/drafts-updated') {
      const count = Number(event['pendingCount'] ?? 0);
      if (count > 0) {
        console.log(
          chalk.yellow(`\n💡 新增 ${count} 份待审阅的记忆/技能草稿，输入 /drafts 查看并确认`),
        );
      }
      return;
    }
    if (event['type'] === 'runtime/budget-warning') {
      const level = String(event['level'] ?? 'warning');
      const message = String(event['message'] ?? '');
      if (level === 'exceeded') {
        console.log(chalk.red(`\n⛔ ${message}`));
        console.log(chalk.dim('追加额度后即可继续：/budget +$0.50 或 /budget +50k'));
      } else {
        console.log(chalk.yellow(`\n⚠ ${message}`));
        console.log(chalk.dim('如需继续：/budget +$0.50 或 /budget +50k'));
      }
      return;
    }
    if (event['type'] === 'runtime/memory-warning') {
      console.log(chalk.yellow(`⚠ ${String(event['message'] ?? '')}`));
      return;
    }
    if (event['type'] === 'runtime/session-state') {
      const view = event['view'] as SessionView;
      // V3：标注跨端来源与图片附件
      printUserMarkers(view);
      // 跟从服务端状态：只有会话真的回到 idle / error 才算结束
      if (view.status === 'running' || view.status === 'waiting-approval') {
        running = true;
      } else if (view.status === 'idle' || view.status === 'error') {
        if (running) {
          running = false;
          if (currentAssistant.length > 0) console.log('');
          currentAssistant = '';
          prompt();
        }
      }
      if (view.pendingApproval) {
        const choice = await select({
          message: `需要批准：${view.pendingApproval.title}（${view.pendingApproval.reason}）`,
          options: [
            { value: 'allowed-once', label: '仅本次允许' },
            { value: 'rejected', label: '拒绝' },
          ],
        });
        await client.decideApproval(view.sessionId, view.pendingApproval.approvalId, choice as 'allowed-once' | 'rejected');
        return;
      }
      if (view.plan.phase === 'reviewing' && view.plan.markdownPlan) {
        console.log(chalk.magenta(`\n📋 待审阅方案：${view.plan.title ?? ''}`));
        console.log(chalk.dim(view.plan.markdownPlan.slice(0, 2000)));
        const choice = await select({
          message: '请选择处理方式',
          options: [
            { value: 'approve', label: '批准并开始执行' },
            { value: 'revise', label: '附上修改意见继续规划' },
          ],
        });
        if (choice === 'revise') {
          const feedback = await text({ message: '修改意见：' });
          await client.planDecision(view.sessionId, 'revise', String(feedback ?? ''));
        } else {
          await client.planDecision(view.sessionId, 'approve');
        }
        return;
      }
      if (view.pendingQuestion) {
        const answer = await text({ message: `${view.pendingQuestion.prompt}` });
        await client.answerQuestion(view.sessionId, view.pendingQuestion.questionId, String(answer ?? ''));
        return;
      }
    }
  };

  // SSE 订阅必须可重入：`/new` 之后要立刻切到新会话的事件流，
  // 否则新会话的流式输出永远不会到达终端（v1 二审遗留 P2）。
  const streamState: { abort: AbortController | null } = { abort: null };
  let streamTask: Promise<void> = Promise.resolve();

  const startStream = (targetSessionId: string): void => {
    streamState.abort?.abort();
    const ac = new AbortController();
    streamState.abort = ac;
    streamTask = (async (): Promise<void> => {
      try {
        for await (const event of client.events(targetSessionId, ac.signal)) {
          await handleEvent(event);
        }
      } catch {
        /* 订阅中断时静默结束 */
      }
    })();
  };

  startStream(session.sessionId);

  printStatus(session);
  prompt();
  /** `/drafts`：在终端逐条审阅待审草稿（彩色红绿 Diff + 采纳 / 丢弃）。 */
  const reviewDrafts = async (): Promise<void> => {
    try {
      const { drafts } = await client.listDrafts('pending');
      if (drafts.length === 0) {
        console.log(chalk.yellow('当前没有待审阅的记忆 / 技能草稿。'));
        prompt();
        return;
      }
      for (const draft of drafts) {
        console.log(chalk.bold(`\n[${draft.id.slice(0, 8)}] ${draft.title}`));
        if (draft.reason) console.log(chalk.dim(`理由：${draft.reason}`));
        console.log(chalk.dim(`目标路径：${draft.targetPath ?? '(采纳后确定)'}`));
        for (const line of draft.diff) {
          if (line.type === 'add') console.log(chalk.green(`+ ${line.text}`));
          else if (line.type === 'del') console.log(chalk.red(`- ${line.text}`));
          else console.log(chalk.dim(`  ${line.text}`));
        }
        const options = [
          { value: 'accept-default', label: '采纳并写入默认位置' },
          ...(draft.kind === 'skill'
            ? [{ value: 'accept-project', label: '采纳并写入当前项目 .nexus/skills' }]
            : []),
          { value: 'discard', label: '丢弃' },
          { value: 'later', label: '稍后处理' },
        ];
        const choice = await select({ message: '如何处理这份草稿？', options });
        if (choice === 'accept-default' || choice === 'accept-project') {
          const result = await client.acceptDraft(draft.id, {
            targetScope: choice === 'accept-project' ? 'project' : undefined,
          });
          console.log(chalk.green(`已采纳，落盘路径：${result.path}`));
        } else if (choice === 'discard') {
          await client.discardDraft(draft.id);
          console.log(chalk.green('草稿已丢弃。'));
        } else {
          console.log(chalk.dim('已跳过，稍后可用 /drafts 继续处理。'));
        }
      }
    } catch (err) {
      console.log(chalk.red(`草稿审阅失败：${(err as Error).message}`));
    }
    prompt();
  };

  rl.on('line', (line) => {
    const content = line.trim();
    if (content.length === 0) {
      prompt();
      return;
    }
    // /drafts 由 CLI 本地拦截：直接在终端完成审阅闭环
    if (content === '/drafts') {
      void reviewDrafts();
      return;
    }
    // /new 由 CLI 侧直接创建并切换会话，避免用户还停留在旧会话上
    if (content === '/new' || content.startsWith('/new ')) {
      const title = content.slice('/new'.length).trim();
      void client
        .createSession({
          mode: session.mode,
          workspacePath: session.workspacePath,
          title: title || undefined,
        })
        .then((next) => {
          session = next;
          // 立刻重连到新会话的 SSE 流（否则新会话没有流式输出）
          startStream(next.sessionId);
          console.log(chalk.green(`已切换到新会话：${next.sessionId}`));
          printStatus(next);
          prompt();
        })
        .catch((err: Error) => {
          console.log(chalk.red(`新建会话失败：${err.message}`));
          prompt();
        });
      return;
    }
    // V3：/image <本地图片路径> [提问文本] —— 上传图片并连同提问一并提交
    if (content.startsWith('/image ')) {
      const rest = content.slice('/image'.length).trim();
      const parts = rest.split(/\s+/);
      const imagePath = parts.shift() ?? '';
      const question = parts.join(' ');
      if (!imagePath) {
        console.log(chalk.yellow('用法：/image <本地图片路径> [提问文本]'));
        prompt();
        return;
      }
      running = true;
      currentAssistant = '';
      void (async () => {
        try {
          const ids = await uploadLocalImages(client, [imagePath]);
          await client.submit(session.sessionId, question, ids);
        } catch (err) {
          console.log(chalk.red(`图片上传失败：${(err as Error).message}`));
          running = false;
          prompt();
        }
      })();
      return;
    }
    running = true;
    currentAssistant = '';
    void client
      .submit(session.sessionId, content)
      .catch((err: Error) => {
        console.log(chalk.red(`提交失败：${err.message}`));
        running = false;
        prompt();
      });
  });

  rl.on('SIGINT', () => {
    if (running) {
      void client.stop(session.sessionId);
      console.log(chalk.yellow('\n已请求中止当前轮次。'));
      return;
    }
    stopped = true;
    controller.abort();
    rl.close();
  });

  await closed;
  streamState.abort?.abort();
  await streamTask;
  if (stopped) {
    console.log(chalk.dim('再见。'));
  }
}

/** 启动守护进程子进程（供 `nexus daemon start` 使用）。 */
export function spawnDaemonEntry(entryPath: string, stateRoot: string): void {
  const child = spawn(process.execPath, [entryPath], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, NEXUS_HOME: stateRoot },
  });
  child.unref();
}

/** Token 数紧凑显示（12.4k / 3.2M）。 */
function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}
