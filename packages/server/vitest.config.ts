import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    // 测试文件之间**串行**执行：每个文件都会拉起独立守护进程，
    // 并行时多个守护进程互相抢占 CPU，会让 SSE 审批类用例被饿死而超时。
    fileParallelism: false,
  },
});
