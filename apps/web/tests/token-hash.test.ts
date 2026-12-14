import { describe, expect, it } from 'vitest';
import { consumeTokenFromLocation, extractTokenFromHash } from '../src/api';

/**
 * V12 Web 端令牌处理测试。
 *
 * 安全红线：桌面端通过 `#token=` 传参，令牌必须在读取后**立刻**从地址栏移除，
 * 否则它会进入浏览器历史记录、被截图、也会出现在用户的复制粘贴里。
 */
describe('V12 访问令牌处理', () => {
  it('从 hash 中提取令牌', () => {
    expect(extractTokenFromHash('#token=abc123')).toBe('abc123');
    expect(extractTokenFromHash('#foo=1&token=xyz')).toBe('xyz');
    expect(extractTokenFromHash('#token=')).toBeNull();
    expect(extractTokenFromHash('')).toBeNull();
  });

  it('读取后立刻把 hash 清掉（保留 path 与 query）', () => {
    const calls: string[] = [];
    const token = consumeTokenFromLocation({
      hash: '#token=secret-value',
      pathname: '/chat',
      search: '?a=1',
      replaceState: (_data, _unused, url) => {
        calls.push(url);
      },
    });
    expect(token).toBe('secret-value');
    expect(calls).toEqual(['/chat?a=1']);
  });

  it('没有令牌时返回 null 且不改动 URL', () => {
    const calls: string[] = [];
    const token = consumeTokenFromLocation({
      hash: '',
      pathname: '/',
      search: '',
      replaceState: (_data, _unused, url) => {
        calls.push(url);
      },
    });
    expect(token).toBeNull();
    expect(calls).toEqual([]);
  });

  it('令牌被 URL 编码时也能正确解码', () => {
    const token = consumeTokenFromLocation({
      hash: '#token=a%2Bb%3Dc',
      pathname: '/',
      search: '',
    });
    expect(token).toBe('a+b=c');
  });
});
