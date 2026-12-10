import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import chalk from 'chalk';
import { select, text } from '@clack/prompts';
import type { SessionView } from '@nexus/protocol';
import type { NexusClient, RuntimeStreamEvent } from './client.js';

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

  const handleEvent = async (event: RuntimeStreamEvent): Promise<void> => {
    if (event['type'] === 'runtime/text-delta') {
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
    if (event['type'] === 'runtime/session-state') {
      const view = event['view'] as SessionView;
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

  const stream = (async (): Promise<void> => {
    try {
      for await (const event of client.events(session.sessionId, controller.signal)) {
        await handleEvent(event);
      }
    } catch {
      /* 订阅中断时静默结束 */
    }
  })();

  printStatus(session);
  prompt();

  rl.on('line', (line) => {
    const content = line.trim();
    if (content.length === 0) {
      prompt();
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
  await stream;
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
