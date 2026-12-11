import { describe, expect, it } from 'vitest';
import { readZip, assertSafeZipEntryName } from '../src/attachments/ZipReader.js';
import { buildZip } from './helpers/zipBuilder.js';

/**
 * V6 M0：纯 TS 安全 ZIP 读取器。
 *
 * 红线覆盖：Stored / Deflate 解压、条目数上限、单条目与总解压上限（ZIP 炸弹）、
 * `..` 路径穿越与绝对路径拦截、非 ZIP 魔数拦截。
 */

describe('V6 M0：纯 TS 安全 ZIP 读取器', () => {
  it('Stored(0) 与 Deflate(8) 条目都能正确解压', () => {
    const zip = buildZip([
      { name: 'stored.txt', content: 'hello stored' },
      { name: 'deflated.txt', content: 'hello deflate '.repeat(50), deflate: true },
    ]);
    const archive = readZip(zip);
    expect(archive.names().sort()).toEqual(['deflated.txt', 'stored.txt']);
    expect(archive.has('stored.txt')).toBe(true);
    expect(archive.read('stored.txt').toString('utf8')).toBe('hello stored');
    expect(archive.read('deflated.txt').toString('utf8')).toBe('hello deflate '.repeat(50));
  });

  it('条目名包含 .. 路径段时直接拦截（防路径穿越）', () => {
    const zip = buildZip([{ name: '../evil.txt', content: 'pwned' }]);
    expect(() => readZip(zip)).toThrow(/路径穿越/);
  });

  it('条目名为绝对路径时直接拦截', () => {
    const zip = buildZip([{ name: '/etc/passwd', content: 'root' }]);
    expect(() => readZip(zip)).toThrow(/绝对路径/);
  });

  it('条目名包含反斜杠时直接拦截', () => {
    const zip = buildZip([{ name: '..\\evil.txt', content: 'pwned' }]);
    expect(() => readZip(zip)).toThrow(/反斜杠/);
  });

  it('条目数超过上限时直接拦截', () => {
    const zip = buildZip(
      Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, content: 'x' })),
    );
    expect(() => readZip(zip, { maxEntries: 5 })).toThrow(/条目数超过安全上限/);
    expect(() => readZip(zip)).not.toThrow();
  });

  it('总解压字节超过上限时立即中止（ZIP 炸弹）', () => {
    const zip = buildZip([
      { name: 'bomb.bin', content: 'A'.repeat(200 * 1024), deflate: true },
    ]);
    expect(() => readZip(zip, { maxTotalUncompressedBytes: 64 * 1024 })).toThrow(
      /解压总大小超过安全上限/,
    );
  });

  it('单个条目解压超过上限时立即中止', () => {
    const zip = buildZip([
      { name: 'big.bin', content: 'B'.repeat(200 * 1024), deflate: true },
    ]);
    expect(() => readZip(zip, { maxSingleFileBytes: 64 * 1024 })).toThrow(
      /单个条目解压超过安全上限/,
    );
  });

  it('非 ZIP 文件（魔数不符）直接拦截', () => {
    expect(() => readZip(Buffer.from('this is not a zip file at all'))).toThrow(
      /不是有效的 ZIP 包/,
    );
  });

  it('路径安全校验函数独立可用', () => {
    expect(() => assertSafeZipEntryName('word/document.xml')).not.toThrow();
    expect(() => assertSafeZipEntryName('../x')).toThrow(/路径穿越/);
    expect(() => assertSafeZipEntryName('')).toThrow(/条目名非法/);
  });
});
