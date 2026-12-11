import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChangeRow } from '../WorkspaceChangesDrawer';

/**
 * V4 一审返修回归（P1-3）。
 *
 * 「当前变更」是**只读** Tab：它不传 onToggle，
 * 因此绝不能渲染一个点了没反应的复选框（用户会误以为可以勾选回滚）。
 */
const entry = {
  path: 'src/a.ts',
  status: 'modified' as const,
  additions: 1,
  deletions: 0,
  diffLines: [],
};

describe('V4 一审返修：WorkspaceChangesDrawer 只读 Tab 的复选框', () => {
  it('只读视图（不传 onToggle）不渲染复选框', () => {
    const html = renderToStaticMarkup(
      <ChangeRow entry={entry} selected={false} expanded={false} onExpand={() => undefined} />,
    );
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('src/a.ts');
  });

  it('回滚预览（传 onToggle）渲染可勾选复选框', () => {
    const html = renderToStaticMarkup(
      <ChangeRow
        entry={entry}
        selected={false}
        onToggle={() => undefined}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(html).toContain('type="checkbox"');
  });
});
