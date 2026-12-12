import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PluginSummary, SkillSummary, SkillTemplate } from '@nexus/protocol';
import {
  SkillsWorkbenchContent,
  type SkillsWorkbenchContentProps,
} from '../SkillsWorkbenchPanel';
import {
  ONBOARDING_CAPABILITIES,
  OnboardingWizardContent,
  type OnboardingWizardContentProps,
} from '../OnboardingWizard';

/**
 * V11 Web 回归测试：技能插件工作台 + 首次启动引导向导。
 *
 * 纯 SSR 静态渲染（零 DOM 依赖），覆盖技能列表、启停开关、在线编辑、
 * 模板市场、插件状态展示与引导向导三步流转。
 */

function skill(overrides: Partial<SkillSummary> = {}): SkillSummary {
  return {
    name: 'demo-skill',
    description: '一个用于测试的示例技能。',
    source: 'user',
    path: '/state/skills/demo-skill/SKILL.md',
    enabled: true,
    ...overrides,
  };
}

function template(overrides: Partial<SkillTemplate> = {}): SkillTemplate {
  return {
    name: 'code-review',
    description: '代码审查清单与安全红线。',
    tags: ['code', 'review'],
    ...overrides,
  };
}

function plugin(overrides: Partial<PluginSummary> = {}): PluginSummary {
  return {
    id: 'memory-plugin',
    version: '1.0.0',
    counts: {
      tools: 2,
      commands: 1,
      channels: 0,
      environments: 0,
      beforeStepHooks: 1,
      afterTurnHooks: 0,
    },
    toolNames: ['memory_save', 'memory_read'],
    commandNames: ['/memory'],
    channelIds: [],
    environmentKinds: [],
    ...overrides,
  };
}

function workbenchProps(
  overrides: Partial<SkillsWorkbenchContentProps> = {},
): SkillsWorkbenchContentProps {
  return {
    skills: [skill()],
    templates: [template()],
    plugins: [plugin()],
    selectedName: '',
    draft: '',
    query: '',
    busy: false,
    message: null,
    error: null,
    onChangeQuery: () => undefined,
    onSelect: () => undefined,
    onChangeDraft: () => undefined,
    onToggle: () => undefined,
    onSave: () => undefined,
    onDelete: () => undefined,
    onExport: () => undefined,
    onInstallTemplate: () => undefined,
    onImport: () => undefined,
    onRefresh: () => undefined,
    ...overrides,
  };
}

function wizardProps(
  overrides: Partial<OnboardingWizardContentProps> = {},
): OnboardingWizardContentProps {
  return {
    step: 'provider',
    form: {
      name: '我的模型',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      models: 'gpt-4o-mini',
    },
    providers: [],
    workspacePath: '/Users/demo/projects',
    busy: false,
    message: null,
    error: null,
    onChangeForm: () => undefined,
    onChangeWorkspace: () => undefined,
    onSaveProvider: () => undefined,
    onTestProvider: () => undefined,
    onNext: () => undefined,
    onBack: () => undefined,
    onSkip: () => undefined,
    onFinish: () => undefined,
    ...overrides,
  };
}

describe('V11 Web：技能插件工作台', () => {
  it('列出全部技能并显示来源徽章', () => {
    const html = renderToStaticMarkup(
      <SkillsWorkbenchContent
        {...workbenchProps({
          skills: [skill(), skill({ name: 'proj-skill', source: 'project' })],
        })}
      />,
    );
    expect(html).toContain('demo-skill');
    expect(html).toContain('proj-skill');
    expect(html).toContain('用户级');
    expect(html).toContain('项目级');
    expect(html).toContain('全部技能（2）');
  });

  it('停用的技能显示「已停用」徽章', () => {
    const html = renderToStaticMarkup(
      <SkillsWorkbenchContent
        {...workbenchProps({ skills: [skill({ enabled: false })] })}
      />,
    );
    expect(html).toContain('已停用');
  });

  it('提供搜索框与启停开关', () => {
    const html = renderToStaticMarkup(<SkillsWorkbenchContent {...workbenchProps()} />);
    expect(html).toContain('搜索技能');
    expect(html).toContain('role="switch"');
    expect(html).toContain('启停技能 demo-skill');
  });

  it('选中技能时展示 SKILL.md 编辑区与保存按钮', () => {
    const html = renderToStaticMarkup(
      <SkillsWorkbenchContent
        {...workbenchProps({
          selectedName: 'demo-skill',
          draft: '# 示例技能\n\n正文内容。',
        })}
      />,
    );
    expect(html).toContain('SKILL.md 正文');
    expect(html).toContain('保存');
    expect(html).toContain('正文内容。');
  });

  it('未选中技能时提示先选择技能', () => {
    const html = renderToStaticMarkup(<SkillsWorkbenchContent {...workbenchProps()} />);
    expect(html).toContain('在左侧选择一个技能');
  });

  it('模板市场展示内置模板与安装按钮', () => {
    const html = renderToStaticMarkup(
      <SkillsWorkbenchContent
        {...workbenchProps({
          templates: [template(), template({ name: 'bug-triage', description: '故障定位。' })],
        })}
      />,
    );
    expect(html).toContain('内置模板市场（2）');
    expect(html).toContain('code-review');
    expect(html).toContain('bug-triage');
    expect(html).toContain('安装');
  });

  it('提供导入技能区域', () => {
    const html = renderToStaticMarkup(<SkillsWorkbenchContent {...workbenchProps()} />);
    expect(html).toContain('导入技能');
    expect(html).toContain('导入技能内容');
  });

  it('插件区域展示名称、版本与扩展点计数', () => {
    const html = renderToStaticMarkup(<SkillsWorkbenchContent {...workbenchProps()} />);
    expect(html).toContain('已加载插件（1）');
    expect(html).toContain('memory-plugin');
    expect(html).toContain('v1.0.0');
    expect(html).toContain('工具 2');
    expect(html).toContain('命令 1');
    expect(html).toContain('memory_save');
  });

  it('校验错误信息被展示', () => {
    const html = renderToStaticMarkup(
      <SkillsWorkbenchContent {...workbenchProps({ error: '保存失败：含明文密钥' })} />,
    );
    expect(html).toContain('保存失败：含明文密钥');
  });

  it('没有技能时展示空状态', () => {
    const html = renderToStaticMarkup(
      <SkillsWorkbenchContent {...workbenchProps({ skills: [] })} />,
    );
    expect(html).toContain('还没有任何技能');
  });
});

describe('V11 Web：首次启动引导向导', () => {
  it('第一步展示模型提供方配置表单', () => {
    const html = renderToStaticMarkup(<OnboardingWizardContent {...wizardProps()} />);
    expect(html).toContain('配置你的第一个模型提供方');
    expect(html).toContain('提供方名称');
    expect(html).toContain('Base URL');
    expect(html).toContain('API Key');
    expect(html).toContain('模型 ID');
    expect(html).toContain('测试连通');
  });

  it('第一步展示步骤指示器', () => {
    const html = renderToStaticMarkup(<OnboardingWizardContent {...wizardProps()} />);
    expect(html).toContain('1 · 配置模型');
    expect(html).toContain('2 · 工作区与能力');
    expect(html).toContain('3 · 完成');
  });

  it('第二步展示工作目录与四项核心能力速览', () => {
    const html = renderToStaticMarkup(
      <OnboardingWizardContent {...wizardProps({ step: 'workspace' })} />,
    );
    expect(html).toContain('默认工作目录');
    expect(html).toContain('/Users/demo/projects');
    expect(html).toContain('飞书通道');
    expect(html).toContain('浏览器 CDP');
    expect(html).toContain('离线知识库');
    expect(html).toContain('定时任务');
    expect(ONBOARDING_CAPABILITIES).toHaveLength(4);
  });

  it('第三步展示完成态与完成按钮', () => {
    const html = renderToStaticMarkup(
      <OnboardingWizardContent {...wizardProps({ step: 'done' })} />,
    );
    expect(html).toContain('准备就绪');
    expect(html).toContain('完成并进入对话');
  });

  it('任何步骤都可以跳过引导', () => {
    for (const step of ['provider', 'workspace', 'done'] as const) {
      const html = renderToStaticMarkup(
        <OnboardingWizardContent {...wizardProps({ step })} />,
      );
      expect(html).toContain('跳过引导');
    }
  });

  it('已配置的提供方在第一步显示数量提示', () => {
    const html = renderToStaticMarkup(
      <OnboardingWizardContent
        {...wizardProps({
          providers: [
            {
              id: 'p1',
              name: '我的模型',
              protocol: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              models: [],
              enabled: true,
              hasApiKey: true,
              maskedApiKey: 'sk-***',
            },
          ],
        })}
      />,
    );
    expect(html).toContain('已配置 1 个提供方');
  });

  it('保存失败时展示错误信息', () => {
    const html = renderToStaticMarkup(
      <OnboardingWizardContent {...wizardProps({ error: '保存失败：网络错误' })} />,
    );
    expect(html).toContain('保存失败：网络错误');
  });
});
