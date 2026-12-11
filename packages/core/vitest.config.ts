import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    // 测试文件之间**串行**执行：并行时多个用例同时抢 CPU，
    // 会让带真实计时等待的用例（插件扩展点 / 复盘 / Cron）偶发超时。
    fileParallelism: false,
  },
});
