import type { SlashCommandRegistry } from './types.js';

export function registerPlanCommands(registry: SlashCommandRegistry): void {
  registry.register({
    name: 'plan',
    description: '进入规划模式：先只读探索并提交方案，批准后再执行修改',
    usage: '/plan [任务描述] | /plan off',
    async execute({ session, host, args }) {
      if (args.trim() === 'off') {
        await host.setPlanPhase(session, 'off');
        return { message: '已退出 /plan 规划模式。', handled: true };
      }
      const task = args.trim() || '请先只读探索当前代码库，并给出完整的实现计划。';
      await host.setPlanPhase(session, 'active');
      // 不在这里直接跑模型：交由宿主先把用户消息落盘，再触发轮次，
      // 保证日志与界面里「用户消息在前、模型规划探索在后」。
      return {
        message: '已进入 /plan 规划模式：写操作已被网关拦截，完成探索后请提交方案。',
        handled: false,
        transformedPrompt: `请进入规划流程：${task}\n只允许只读探索，完成后必须调用 plan_submit 提交完整 Markdown 方案等待用户批准。`,
      };
    },
  });

  registry.register({
    name: 'skills',
    description: '列出已扫描到的技能（SKILL.md）',
    async execute({ host }) {
      const names = host.listSkillNames();
      if (names.length === 0) return { message: '当前没有发现任何 SKILL.md 技能。', handled: true };
      return { message: `可用技能：\n${names.map((n) => `- ${n}`).join('\n')}`, handled: true };
    },
  });
}
