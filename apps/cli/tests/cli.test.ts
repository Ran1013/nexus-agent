import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

const cliPath = path.resolve(__dirname, '../dist/index.js');

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  options: { input?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        NEXUS_HOME: env['NEXUS_HOME'] ?? process.env['NEXUS_HOME'],
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });
    // 必须关闭 stdin：交互式命令会等 stdin EOF 才退出
    child.stdin.end(options.input ?? '');
  });
}

describe('CLI 入口', () => {
  it('构建产物存在', () => {
    expect(fs.existsSync(cliPath)).toBe(true);
  });

  it('--help 列出全部子命令', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    for (const command of ['run', 'web', 'daemon', 'model', 'mcp', 'skill', 'cron']) {
      expect(result.stdout).toContain(command);
    }
  });

  it('子命令各自提供 --help', async () => {
    for (const command of ['daemon', 'model', 'mcp', 'skill', 'cron']) {
      const result = await runCli([command, '--help']);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Usage');
    }
  });

  it('daemon status 在未运行时给出友好提示而不是崩溃', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-state-'));
    const result = await runCli(['daemon', 'status'], { NEXUS_HOME: stateRoot });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('守护进程');
  });

  it('P1-9 --state-root 生效：daemon status 读取的是指定的状态目录', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-sr-'));
    // 造一个「进程存活」的 daemon.json：若 --state-root 未生效，CLI 就会去读默认目录
    fs.writeFileSync(
      path.join(stateRoot, 'daemon.json'),
      JSON.stringify({
        pid: process.pid,
        port: 45999,
        token: 'fake-token',
        startedAt: new Date().toISOString(),
        version: '1.0.0',
      }),
    );

    const result = await runCli(['--state-root', stateRoot, 'daemon', 'status'], {
      NEXUS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-default-')),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('45999');
  });

  it('P1-9 nexus / --chat / --state-root 都能进入默认交互动作而不被 commander 吞掉', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-def-'));
    // stdin 立即结束：交互式会话会立刻退出（同时验证进程不会挂住）
    const result = await runCli(['--state-root', stateRoot], {}, { input: '' });
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('unknown command');
    // 必须真的进入了交互式会话（否则被 timeout 杀掉也会得到 code=0）
    expect(result.stdout).toContain('工作目录');
    // 清理：该状态目录下拉起的守护进程
    await runCli(['--state-root', stateRoot, 'daemon', 'stop']);
  });
});

describe('CLI V2：记忆 / 草稿 / 检索子命令', () => {
  it('--help 列出新增的 memory / drafts / search 子命令', async () => {
    const result = await runCli(['--help']);
    for (const command of ['memory', 'drafts', 'search']) {
      expect(result.stdout).toContain(command);
    }
    for (const command of ['memory', 'drafts', 'search']) {
      const sub = await runCli([command, '--help']);
      expect(sub.code).toBe(0);
      expect(sub.stdout).toContain('Usage');
    }
  });

  it('memory show / versions 与 search 可用（真实守护进程）', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v2-'));
    try {
      // 启动守护进程
      await runCli(['--state-root', stateRoot, 'daemon', 'start']);
      const info = JSON.parse(
        fs.readFileSync(path.join(stateRoot, 'daemon.json'), 'utf8'),
      ) as { port: number; token: string };
      const base = `http://127.0.0.1:${info.port}`;
      const auth = { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' };

      // 通过 API 写入一条全局记忆
      const put = await fetch(`${base}/api/memory`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'global', content: 'CLI 端到端记忆' }),
      });
      expect(put.status).toBe(200);

      const show = await runCli(['--state-root', stateRoot, 'memory', 'show']);
      expect(show.code).toBe(0);
      expect(show.stdout).toContain('全局记忆');
      expect(show.stdout).toContain('CLI 端到端记忆');

      const versions = await runCli(['--state-root', stateRoot, 'memory', 'versions', 'global']);
      expect(versions.code).toBe(0);
      expect(
        versions.stdout.includes('没有历史版本快照') || versions.stdout.includes('版本'),
      ).toBe(true);

      const drafts = await runCli(['--state-root', stateRoot, 'drafts', 'list']);
      expect(drafts.code).toBe(0);
      expect(drafts.stdout).toContain('没有草稿');

      const search = await runCli(['--state-root', stateRoot, 'search', '不存在的关键词xyz']);
      expect(search.code).toBe(0);
      expect(search.stdout).toContain('没有找到匹配的历史片段');
    } finally {
      await runCli(['--state-root', stateRoot, 'daemon', 'stop']);
    }
  });
});

/* --------------------------- V3：图片与通道子命令 --------------------------- */

function pngBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt8(0x89, 0);
  buf.writeUInt8(0x50, 1);
  buf.writeUInt8(0x4e, 2);
  buf.writeUInt8(0x47, 3);
  buf.writeUInt8(0x0d, 4);
  buf.writeUInt8(0x0a, 5);
  buf.writeUInt8(0x1a, 6);
  buf.writeUInt8(0x0a, 7);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe('CLI V3：图片与外部通道', () => {
  it('--help 列出 channel 子命令与 run --image 选项', async () => {
    const result = await runCli(['--help']);
    expect(result.stdout).toContain('channel');

    const runHelp = await runCli(['run', '--help']);
    expect(runHelp.stdout).toContain('--image');

    const channelHelp = await runCli(['channel', '--help']);
    expect(channelHelp.stdout).toContain('status');
    expect(channelHelp.stdout).toContain('feishu');
  });

  it('图片上传接口：合法 PNG 入库，伪装图片被拒绝', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-img-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-imgws-'));
    const imagePath = path.join(workspace, 'shot.png');
    fs.writeFileSync(imagePath, pngBytes(12, 6));
    const fakePath = path.join(workspace, 'fake.png');
    fs.writeFileSync(fakePath, 'this is not an image');

    // 复用 CLI 的上传逻辑（与 nexus run --image 完全同一条路径）
    const { uploadLocalImages } = await import('../dist/images.js');
    const uploaded: string[] = [];
    const client = {
      uploadAttachment: async (payload: { name: string; mime?: string; base64: string }) => {
        const buffer = Buffer.from(payload.base64, 'base64');
        // 与服务端一致的魔数校验
        const isPng =
          buffer.length >= 8 &&
          buffer[0] === 0x89 &&
          buffer[1] === 0x50 &&
          buffer[2] === 0x4e &&
          buffer[3] === 0x47;
        if (!isPng) throw new Error('不支持的图片格式');
        const id = `att_202601_${buffer.toString('hex').slice(0, 12)}`;
        uploaded.push(id);
        return { id, name: payload.name, mime: 'image/png', size: buffer.length, sha256: '', createdAt: '', relPath: '' };
      },
    } as never;

    const ids = await uploadLocalImages(client, [imagePath]);
    expect(ids).toHaveLength(1);
    expect(uploaded).toHaveLength(1);

    await expect(uploadLocalImages(client, [fakePath])).rejects.toThrow(/不支持的图片格式/);

    // 超过 4 张必须报错
    await expect(
      uploadLocalImages(client, [imagePath, imagePath, imagePath, imagePath, imagePath]),
    ).rejects.toThrow(/最多携带 4 张图片/);
  });

  it('nexus channel status 在守护进程未运行时不会崩溃', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-ch-'));
    try {
      const result = await runCli(['channel', 'status'], { NEXUS_HOME: stateRoot });
      expect(result.code).toBe(0);
    } finally {
      // `channel status` 会通过 ensureDaemon 拉起守护进程；
      // 测试结束后必须显式停掉，否则会残留守护进程占用端口。
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
    }
  });

  it('channel status 拉起的守护进程在测试结束后不再残留', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-chk-'));
    try {
      await runCli(['channel', 'status'], { NEXUS_HOME: stateRoot });

      // 守护进程确实被拉起过
      const infoFile = path.join(stateRoot, 'daemon.json');
      expect(fs.existsSync(infoFile)).toBe(true);
      const info = JSON.parse(fs.readFileSync(infoFile, 'utf8')) as { pid: number; port: number };

      // 显式停止
      const stopped = await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      expect(stopped.stdout).toContain('守护进程已停止');

      // 端口不再有响应（守护进程确实退出了）
      let alive = true;
      try {
        await fetch(`http://127.0.0.1:${info.port}/api/health`, {
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
    }
  });

  it('守护进程收到文件级停止请求后自行退出（不依赖发信号权限）', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-stopfile-'));
    try {
      const started = await runCli(['daemon', 'start'], { NEXUS_HOME: stateRoot });
      expect(started.code).toBe(0);

      const infoFile = path.join(stateRoot, 'daemon.json');
      expect(fs.existsSync(infoFile)).toBe(true);
      const info = JSON.parse(fs.readFileSync(infoFile, 'utf8')) as { port: number };

      // 只写停止标记，**不发任何信号**：守护进程必须能自行优雅退出
      fs.writeFileSync(path.join(stateRoot, 'daemon.stop'), String(Date.now()));

      let alive = true;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          await fetch(`http://127.0.0.1:${info.port}/api/health`, {
            signal: AbortSignal.timeout(1000),
          });
        } catch {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(alive).toBe(false);
      // 退出时必须清掉锁文件
      expect(fs.existsSync(infoFile)).toBe(false);
      // 停止标记本身也要被清理
      expect(fs.existsSync(path.join(stateRoot, 'daemon.stop'))).toBe(false);
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
    }
  });
});
