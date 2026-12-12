import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockFeishuDocApi } from '../src/channels/feishu/FeishuDocApi.js';
import { FeishuDocService } from '../src/channels/feishu/FeishuDocService.js';
import { AttachmentStore } from '../src/attachments/AttachmentStore.js';
import { buildPdf, buildXlsx } from './helpers/zipBuilder.js';

/**
 * V7/V8 M1：飞书文档服务内核（完全离线 Mock API）。
 *
 * 红线覆盖：列表 / 读云文档 / 下载并解析 PDF-XLSX / 导入落附件 / 导出建文档 /
 * 超限与伪装拦截 / 附件 0600 权限。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeService(files: ConstructorParameters<typeof MockFeishuDocApi>[0] = []) {
  const root = tempDir('nexus-v8-feishu-');
  const store = new AttachmentStore({ rootDir: path.join(root, 'attachments') });
  const api = new MockFeishuDocApi(files);
  const service = new FeishuDocService({ api, attachmentStore: store });
  return { root, store, api, service };
}

describe('V8 M1：飞书文档服务', () => {
  it('list：列出云空间文件（token / 名称 / 类型 / 大小 / 更新时间）', async () => {
    const { service } = makeService([
      { token: 'file-1', name: '季度复盘.docx', type: 'docx', content: '正文', updatedAt: '2026-01-01T00:00:00.000Z' },
      { token: 'file-2', name: '报表.xlsx', type: 'file', buffer: Buffer.from('x') },
    ]);
    const listed = await service.list();
    expect(listed.files.length).toBe(2);
    expect(listed.files[0]?.token).toBe('file-1');
    expect(listed.files[0]?.type).toBe('docx');
    expect(listed.files[1]?.size).toBe(1);
    expect(listed.hasMore).toBe(false);
  });

  it('read：云文档直接取纯文本', async () => {
    const { service } = makeService([
      { token: 'doc-1', name: '方案.docx', type: 'docx', content: '# 方案\n\n第一节内容' },
    ]);
    const content = await service.read('doc-1');
    expect(content.title).toBe('方案.docx');
    expect(content.text).toContain('第一节内容');
    expect(content.chars).toBe(content.text.length);
  });

  it('read：普通文件下载二进制后经 V6 解析器提取文本（PDF / XLSX）', async () => {
    const { service } = makeService([
      { token: 'pdf-1', name: 'report.pdf', type: 'file', buffer: buildPdf(['季度营收增长 12%'], { pageCount: 1 }) },
      { token: 'xlsx-1', name: 'data.xlsx', type: 'file', buffer: buildXlsx([{ name: '表', rows: [['城市', '销量'], ['上海', '99']] }]) },
    ]);
    const pdf = await service.read('pdf-1');
    expect(pdf.text).toContain('季度营收增长 12%');
    const xlsx = await service.read('xlsx-1');
    expect(xlsx.text).toContain('上海');
  });

  it('importToken：云文档落为本地附件（kind=document，文本 0600）', async () => {
    const { service, store } = makeService([
      { token: 'doc-1', name: '方案', type: 'docx', content: '第一段内容' },
    ]);
    const ref = await service.importToken('doc-1');
    expect(ref.kind).toBe('document');
    expect(ref.mime).toBe('text/markdown');
    expect(ref.textChars).toBeGreaterThan(0);
    const textPath = path.join(store.rootDir, ref.extractedTextRelPath as string);
    expect(fs.statSync(textPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(textPath, 'utf8')).toContain('第一段内容');
  });

  it('importToken：普通文件按真实魔数校验后落盘（伪装文件被拒）', async () => {
    const { service } = makeService([
      { token: 'pdf-1', name: 'report.pdf', type: 'file', buffer: buildPdf(['真实 PDF 正文'], { pageCount: 1 }) },
      { token: 'fake-pdf', name: 'fake.pdf', type: 'file', buffer: Buffer.from('我其实不是 PDF', 'utf8') },
    ]);
    const ref = await service.importToken('pdf-1');
    expect(ref.kind).toBe('document');
    await expect(service.importToken('fake-pdf')).rejects.toThrow(/PDF/);
  });

  it('importToken：超过 20 MB 的云文件被拒绝', async () => {
    const { service } = makeService([
      {
        token: 'big-file',
        name: 'big.pdf',
        type: 'file',
        buffer: Buffer.alloc(20 * 1024 * 1024 + 16, 0x61),
      },
    ]);
    await expect(service.importToken('big-file')).rejects.toThrow(/超过 20 MB 上限/);
  });

  it('exportAttachment：本地附件导出为飞书云文档', async () => {
    const { service, store, api } = makeService();
    const ref = await store.save({
      raw: Buffer.from('# 导出正文\n\n关键结论在这里。', 'utf8'),
      name: 'note.md',
    });
    const result = await service.exportAttachment(ref.id, '导出标题');
    expect(result.documentId).toBe('doc_1');
    const created = api.createdDocs[0];
    expect(created?.title).toBe('导出标题');
    expect(created?.content).toContain('关键结论在这里。');
  });

  it('exportAttachment：附件不存在时给出明确错误', async () => {
    const { service } = makeService();
    await expect(service.exportAttachment('att_202601_0123456789ab')).rejects.toThrow(/附件不存在/);
  });

  it('非法 token（越界 / 含特殊字符）一律拦截', async () => {
    const { service } = makeService([
      { token: 'doc-1', name: '方案', type: 'docx', content: '正文' },
    ]);
    for (const bad of ['../../etc/passwd', 'a b', 'x', 'tok/../evil']) {
      await expect(service.read(bad)).rejects.toThrow(/非法飞书文件 token/);
      await expect(service.importToken(bad)).rejects.toThrow(/非法飞书文件 token/);
    }
  });

  it('exportAttachment：导出到云端的正文必须脱敏', async () => {
    const { service, store, api } = makeService();
    const ref = await store.save({
      raw: Buffer.from('我的密钥 sk-abcdefghijklmnopqrstuvwx 与 nx1:aGVsbG8gd29ybGQ=', 'utf8'),
      name: 'secret.md',
    });
    await service.exportAttachment(ref.id, '导出标题');
    const created = api.createdDocs[0];
    expect(created?.content).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(created?.content).not.toContain('nx1:aGVsbG8gd29ybGQ=');
    expect(created?.content).toContain('[REDACTED]');
  });

  it('read：token 为空时直接报错', async () => {
    const { service } = makeService();
    await expect(service.read('  ')).rejects.toThrow(/缺少飞书文件 token/);
  });
});
