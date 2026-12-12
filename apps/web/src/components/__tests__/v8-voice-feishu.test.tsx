import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FeishuDocContent, FeishuDocMeta, MessageView } from '@nexus/protocol';
import { VoiceInputButton } from '../VoiceInputButton';
import { MessageItem } from '../MessageItem';
import { FeishuDocsPanelContent } from '../FeishuDocsPanel';

/**
 * V8 Web 回归测试：双引擎语音 + 飞书文档面板。
 *
 * 纯 SSR 静态渲染（零 DOM 依赖），覆盖语音输入按钮、语音微标、朗读按钮
 * 与飞书云文档面板（列表 / 预览 / 空态）。
 */

function message(overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: 'm1',
    role: 'user',
    content: '你好',
    toolSteps: [],
    source: 'user',
    attachments: [],
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function docFile(overrides: Partial<FeishuDocMeta> = {}): FeishuDocMeta {
  return {
    token: 'doc-token-1',
    name: '季度复盘',
    type: 'docx',
    size: 128,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as FeishuDocMeta;
}

function docContent(overrides: Partial<FeishuDocContent> = {}): FeishuDocContent {
  return {
    token: 'doc-token-1',
    title: '季度复盘',
    text: '云端正文内容',
    chars: 6,
    ...overrides,
  } as FeishuDocContent;
}

describe('V8 Web：语音输入按钮', () => {
  it('默认展示「语音」按钮并给出提示文案', () => {
    const html = renderToStaticMarkup(<VoiceInputButton onText={() => undefined} />);
    expect(html).toContain('语音');
    expect(html).toContain('aria-label="语音输入"');
    expect(html).toContain('data-state="idle"');
  });

  it('禁用时按钮不可用', () => {
    const html = renderToStaticMarkup(<VoiceInputButton onText={() => undefined} disabled />);
    expect(html).toContain('disabled');
  });
});

describe('V8 Web：消息语音标记与朗读', () => {
  it('语音输入的用户消息展示「语音」微标', () => {
    const html = renderToStaticMarkup(
      <MessageItem message={message({ role: 'user', content: '今天天气不错', inputMode: 'voice' })} />,
    );
    expect(html).toContain('语音');
    expect(html).toContain('这条消息由语音转写写入');
  });

  it('普通文本消息不展示「语音」微标', () => {
    const html = renderToStaticMarkup(
      <MessageItem message={message({ role: 'user', content: '手打的消息' })} />,
    );
    expect(html).not.toContain('这条消息由语音转写写入');
  });

  it('助手消息展示「朗读」按钮', () => {
    const html = renderToStaticMarkup(
      <MessageItem message={message({ role: 'assistant', content: '这是回复正文' })} />,
    );
    expect(html).toContain('朗读');
    expect(html).toContain('朗读这条回复');
  });

  it('没有正文的助手消息不展示朗读按钮', () => {
    const html = renderToStaticMarkup(
      <MessageItem message={message({ role: 'assistant', content: '' })} />,
    );
    expect(html).not.toContain('朗读这条回复');
  });
});

describe('V8 Web：飞书云文档面板', () => {
  it('列出云空间文件（名称 / token / 大小 / 更新时间）', () => {
    const html = renderToStaticMarkup(
      <FeishuDocsPanelContent
        files={[docFile()]}
        content={null}
        busy={false}
        error={null}
        importedAttachmentId={null}
      />,
    );
    expect(html).toContain('飞书云文档');
    expect(html).toContain('季度复盘');
    expect(html).toContain('doc-token-1');
    expect(html).toContain('128');
    expect(html).toContain('2026-01-01T00:00:00.000Z');
  });

  it('展示正文预览', () => {
    const html = renderToStaticMarkup(
      <FeishuDocsPanelContent
        files={[docFile()]}
        content={docContent()}
        busy={false}
        error={null}
        importedAttachmentId={null}
      />,
    );
    expect(html).toContain('云端正文内容');
  });

  it('空列表时给出友好提示', () => {
    const html = renderToStaticMarkup(
      <FeishuDocsPanelContent
        files={[]}
        content={null}
        busy={false}
        error={null}
        importedAttachmentId={null}
      />,
    );
    expect(html).toContain('没有可访问的云文档');
  });

  it('导入成功后展示本地附件 id', () => {
    const html = renderToStaticMarkup(
      <FeishuDocsPanelContent
        files={[docFile()]}
        content={null}
        busy={false}
        error={null}
        importedAttachmentId="att_202601_abcdef123456"
      />,
    );
    expect(html).toContain('已导入为本地附件');
    expect(html).toContain('att_202601_abcdef123456');
  });
});
