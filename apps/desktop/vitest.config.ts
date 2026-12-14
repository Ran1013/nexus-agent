import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // 集成用例会真实拉起 Sidecar 子进程，串行执行避免端口与 CPU 互相抢占。
    fileParallelism: false,
  },
});
