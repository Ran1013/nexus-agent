import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AttachmentRef } from '@nexus/protocol';
import { DocumentChip, documentLabel, formatBytes } from '../DocumentChip';
import { AttachmentPreviewModalContent } from '../AttachmentPreviewModal';

/**
 * V6 Web 回归测试：文档芯片与提取文本预览弹窗。
 *
 * 铁律：预览只渲染**纯文本**（绝不 innerHTML），零 XSS 风险。
 */

function docAttachment(overrides: Partial<AttachmentRef> = {}): AttachmentRef {
  return {
    id: 'att_202601_0123456789ab',
    name: '季度报告.pdf',
    kind: 'document',
    mime: 'application/pdf',
    size: 2048,
    sha256: 'abc',
    createdAt: '2026-01-01T00:00:00.000Z',
    relPath: '2026-01/att_202601_0123456789ab.pdf',
    textChars: 4096,
    pageCount: 12,
    ...overrides,
  };
}

describe('V6 Web：文档附件芯片与预览', () => {
  it('文档芯片展示格式徽标、文件名、大小与页数', () => {
    const html = renderToStaticMarkup(<DocumentChip attachment={docAttachment()} />);
    expect(html).toContain('PDF');
    expect(html).toContain('季度报告.pdf');
    expect(html).toContain('2.0 KB');
    expect(html).toContain('12 页');
    expect(html).toContain('4096 字符');
  });

  it('XLSX 芯片展示 Sheet 数，提取告警也会显示', () => {
    const html = renderToStaticMarkup(
      <DocumentChip
        attachment={docAttachment({
          name: '表.xlsx',
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sheetCount: 3,
          extractionWarning: '未检测到可提取文本',
        })}
      />,
    );
    expect(html).toContain('XLSX');
    expect(html).toContain('3 个 Sheet');
    expect(html).toContain('未检测到可提取文本');
  });

  it('预览弹窗展示提取文本与分页入口', () => {
    const html = renderToStaticMarkup(
      <AttachmentPreviewModalContent
        attachment={docAttachment()}
        view={{
          id: 'att_202601_0123456789ab',
          name: '季度报告.pdf',
          mime: 'application/pdf',
          kind: 'document',
          pageCount: 12,
          sheetCount: null,
          textChars: 4096,
          extractionWarning: null,
          content: '营收同比增长 12%',
          totalChars: 4096,
          offset: 0,
          nextOffset: 8000,
          hasMore: true,
          matches: [],
        }}
        loading={false}
        error={null}
        onClose={() => undefined}
        onLoadMore={() => undefined}
      />,
    );
    expect(html).toContain('营收同比增长 12%');
    expect(html).toContain('加载更多');
    expect(html).toContain('4096 字符');
    expect(html).toContain('12 页');
  });

  it('预览弹窗把提取文本当纯文本渲染（绝不作为 HTML 注入）', () => {
    const html = renderToStaticMarkup(
      <AttachmentPreviewModalContent
        attachment={docAttachment()}
        view={{
          id: 'att_202601_0123456789ab',
          name: 'x.md',
          mime: 'text/markdown',
          kind: 'document',
          pageCount: null,
          sheetCount: null,
          textChars: 20,
          extractionWarning: null,
          content: '<img src=x onerror="alert(1)">',
          totalChars: 20,
          offset: 0,
          nextOffset: null,
          hasMore: false,
          matches: [],
        }}
        loading={false}
        error={null}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('&lt;img src=x');
    expect(html).not.toContain('<img src=x onerror');
  });

  it('MIME → 短标签与体积格式化', () => {
    expect(documentLabel('application/pdf')).toBe('PDF');
    expect(documentLabel('text/csv')).toBe('CSV');
    expect(documentLabel('text/markdown')).toBe('MD');
    expect(documentLabel('application/json')).toBe('JSON');
    expect(documentLabel('text/plain')).toBe('TXT');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});
