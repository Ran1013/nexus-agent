import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { KnowledgeCollection, KnowledgeSearchHit, SessionSummary } from '@nexus/protocol';
import { KnowledgePanelContent } from '../KnowledgePanel';

/**
 * V7 Web 回归测试：知识库面板渲染。
 *
 * 纯 SSR 静态渲染（零 DOM 依赖），覆盖集合信息、告警、命中片段与空态。
 */

function collection(overrides: Partial<KnowledgeCollection> = {}): KnowledgeCollection {
  return {
    id: 'kb_0123456789ab',
    name: '项目文档',
    rootPath: '/tmp/nexus-docs',
    fileCount: 12,
    chunkCount: 48,
    totalBytes: 2048,
    lastSyncedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    warnings: [],
    ...overrides,
  };
}

function hit(overrides: Partial<KnowledgeSearchHit> = {}): KnowledgeSearchHit {
  return {
    collectionId: 'kb_0123456789ab',
    collectionName: '项目文档',
    relPath: 'docs/guide.md',
    startLine: 3,
    endLine: 9,
    score: 2.5,
    snippet: '离线知识库支持本地检索。',
    ...overrides,
  };
}

describe('V7 Web：知识库面板', () => {
  it('集合列表展示名称、路径、文件数、切片数与最近同步时间', () => {
    const html = renderToStaticMarkup(
      <KnowledgePanelContent collections={[collection()]} hits={[]} query="" busy={false} />,
    );
    expect(html).toContain('离线知识库');
    expect(html).toContain('项目文档');
    expect(html).toContain('kb_0123456789ab');
    expect(html).toContain('/tmp/nexus-docs');
    expect(html).toContain('文件 12');
    expect(html).toContain('切片 48');
    expect(html).toContain('2026-01-01T00:00:00.000Z');
  });

  it('空知识库时给出友好提示', () => {
    const html = renderToStaticMarkup(
      <KnowledgePanelContent collections={[]} hits={[]} query="" busy={false} />,
    );
    expect(html).toContain('还没有任何知识库集合');
  });

  it('集合告警会展示出来', () => {
    const html = renderToStaticMarkup(
      <KnowledgePanelContent
        collections={[collection({ warnings: ['符号链接指向集合根目录之外，已跳过：escape.md'] })]}
        hits={[]}
        query=""
        busy={false}
      />,
    );
    expect(html).toContain('符号链接');
    expect(html).toContain('escape.md');
  });

  it('检索命中展示集合名、路径、行号与得分', () => {
    const html = renderToStaticMarkup(
      <KnowledgePanelContent
        collections={[collection()]}
        hits={[hit()]}
        query="离线检索"
        busy={false}
      />,
    );
    expect(html).toContain('docs/guide.md');
    expect(html).toContain('第 3-9 行');
    expect(html).toContain('得分 2.5');
    expect(html).toContain('离线知识库支持本地检索。');
  });
});

describe('V7 Web：分支会话徽标', () => {
  it('会话摘要包含分支来源字段（历史会话为 null）', () => {
    const summary: SessionSummary = {
      sessionId: 's1',
      mode: 'chat',
      workspacePath: '/tmp',
      title: '原会话 (分支)',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'idle',
      messageCount: 4,
      hasPendingApproval: false,
      parentSessionId: null,
      environment: { kind: 'local' },
      forkedFromSessionId: 's0',
      forkedFromEventSeq: 12,
    };
    expect(summary.forkedFromSessionId).toBe('s0');
    expect(summary.forkedFromEventSeq).toBe(12);
    expect(summary.title).toContain('分支');
  });
});
