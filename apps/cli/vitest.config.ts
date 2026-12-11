import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-daemon-port.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // 测试文件之间**串行**执行：每个用例都会拉起真实 CLI 与守护进程，
    // 并行时进程数过多会互相拖慢，导致守护进程退出等用例超时。
    fileParallelism: false,
  },
});
