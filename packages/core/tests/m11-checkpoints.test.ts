import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Settings } from '@nexus/protocol';
import { CheckpointManager } from '../src/checkpoints/CheckpointManager.js';
import { WorkspaceDiffService } from '../src/checkpoints/WorkspaceDiffService.js';
import { LocalExecutionEnvironment } from '../src/env/LocalExecutionEnvironment.js';
import { PathFence } from '../src/sandbox/PathFence.js';
import { ApprovalService } from '../src/approval/ApprovalService.js';
import { QuestionService } from '../src/approval/QuestionService.js';
import { createToolGuards } from '../src/tools/guards.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { fileTools, bashTool } from '../src/tools/builtin/fileTools.js';
import { bashTool as bashToolDirect } from '../src/tools/builtin/bashTool.js';
import { type ToolContext } from '../src/tools/types.js';
import { deriveModelMessages } from '../src/session/SessionProjector.js';
import type { ExecutionEnvironment } from '../src/env/types.js';

/* ------------------------------------------------------------------ */
/* 测试脚手架                                                           */
/* ------------------------------------------------------------------ */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const DEFAULT_SETTINGS: Settings = {
  defaultProviderId: null,
  defaultModelId: null,
  defaultPermissionPreset: 'workspace-write',
  stepBudget: 24,
  seatbeltEnabled: true,
  defaultMaxRounds: 50,
  distillEnabled: true,
  distillMinToolCalls: 8,
  auxiliaryProviderId: null,
  auxiliaryModelId: null,
  checkpointsEnabled: true,
  checkpointMaxPerProject: 20,
  checkpointMaxFileSizeMb: 10,
  checkpointMaxTotalSizeMb: 500,
};

interface Harness {
  stateRoot: string;
  workspace: string;
  checkpoints: CheckpointManager;
  registry: ToolRegistry;
  fence: PathFence;
  approval: ApprovalService;
  events: Record<string, unknown>[];
  session: {
    id: string;
    append: (event: Record<string, unknown>) => Promise<unknown>;
  };
  makeContext: (opts?: {
    turnId?: string;
    preset?: 'read-only' | 'workspace-write' | 'danger-full-access';
    mode?: 'plan' | 'execute';
    env?: ExecutionEnvironment;
  }) => ToolContext;
}

/** 构造一个隔离的检查点测试台（stateRoot 全部落在 os.tmpdir()）。 */
function makeHarness(settingsOverrides: Partial<Settings> = {}): Harness {
  const stateRoot = tempDir('nexus-m11-state-');
  const workspace = tempDir('nexus-m11-ws-');
  const settings: Settings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
  const checkpoints = new CheckpointManager({
    stateRoot,
    getSettings: () => settings,
  });
  const fence = new PathFence({ stateRoot, workspaceRoot: workspace });
  const approval = new ApprovalService({ timeoutMs: 5000 });
  const registry = new ToolRegistry();
  for (const tool of [...fileTools, bashToolDirect]) registry.register(tool);

  const events: Record<string, unknown>[] = [];
  const session = {
    id: 'sess-m11',
    append: async (event: Record<string, unknown>) => {
      events.push(event);
      return event;
    },
  };

  const makeContext = (opts?: {
    turnId?: string;
    preset?: 'read-only' | 'workspace-write' | 'danger-full-access';
    mode?: 'plan' | 'execute';
    env?: ExecutionEnvironment;
  }): ToolContext => {
    const preset = opts?.preset ?? 'workspace-write';
    const mode = opts?.mode ?? 'execute';
    const env = opts?.env ?? new LocalExecutionEnvironment({ workspaceRoot: workspace });
    return {
      session: session as never,
      env,
      fence,
      guards: createToolGuards({ fence, approval, permissionPreset: preset, mode }),
      approval,
      questions: new QuestionService(),
      sessionId: session.id,
      workspaceRoot: workspace,
      stateRoot,
      spillDir: path.join(stateRoot, 'spill'),
      permissionPreset: preset,
      mode,
      depth: 0,
      signal: new AbortController().signal,
      checkpoints,
      turnId: opts?.turnId ?? 'turn-1',
    };
  };

  return { stateRoot, workspace, checkpoints, registry, fence, approval, events, session, makeContext };
}

/* ------------------------------------------------------------------ */
/* 用例                                                                 */
/* ------------------------------------------------------------------ */

describe('V4 零侵入工作区快照与一键回滚', () => {
  it('纯只读轮次不产生任何快照', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'hello');
    const ctx = h.makeContext({ turnId: 'turn-readonly' });
    await h.registry.execute('read_file', { path: 'a.txt' }, ctx);
    await h.registry.execute('glob_search', { pattern: '**/*.txt' }, ctx);
    await h.registry.execute('grep_search', { pattern: 'hello' }, ctx);
    await h.registry.execute('bash', { cmd: 'ls -la' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    expect(list).toHaveLength(0);
    expect(h.events.filter((e) => e['type'] === 'checkpoint/created')).toHaveLength(0);
  });

  it('同一轮多次写文件只产生 1 个快照', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'v1');
    const ctx = h.makeContext({ turnId: 'turn-multi' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'v2' }, ctx);
    await h.registry.execute('write_file', { path: 'b.txt', content: 'new' }, ctx);
    await h.registry.execute('edit_file', { path: 'a.txt', oldString: 'v2', newString: 'v3' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    expect(list).toHaveLength(1);
    expect(list[0]?.scope).toBe('workspace');
    expect(h.events.filter((e) => e['type'] === 'checkpoint/created')).toHaveLength(1);
  });

  it('无 .git 的普通目录：修改 / 删除 / 新建文件后整轮回滚 100% 还原并清理新建文件', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(h.workspace, 'edit.txt'), 'original');
    fs.writeFileSync(path.join(h.workspace, 'del.txt'), 'to-delete');

    const ctx = h.makeContext({ turnId: 'turn-rollback' });
    await h.registry.execute('write_file', { path: 'edit.txt', content: 'modified' }, ctx);
    await h.registry.execute('write_file', { path: 'fresh.txt', content: 'brand-new' }, ctx);
    await fsp.rm(path.join(h.workspace, 'del.txt'));

    expect(fs.readFileSync(path.join(h.workspace, 'edit.txt'), 'utf8')).toBe('modified');
    expect(fs.existsSync(path.join(h.workspace, 'fresh.txt'))).toBe(true);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const result = await h.checkpoints.rollback({
      session: h.session,
      env,
      checkpointId,
    });

    expect(result.restoredPaths).toContain('edit.txt');
    expect(result.deletedPaths).toContain('fresh.txt');
    expect(fs.readFileSync(path.join(h.workspace, 'edit.txt'), 'utf8')).toBe('original');
    expect(fs.readFileSync(path.join(h.workspace, 'del.txt'), 'utf8')).toBe('to-delete');
    expect(fs.existsSync(path.join(h.workspace, 'fresh.txt'))).toBe(false);
    // 未改动的文件不受影响
    expect(fs.readFileSync(path.join(h.workspace, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('有 .git 的仓库：拍快照与回滚完全不改变 .git commit / status / stash 历史', async () => {
    const h = makeHarness();
    const { execFileSync } = await import('node:child_process');
    const git = (args: string[]): string =>
      execFileSync('git', args, { cwd: h.workspace, encoding: 'utf8' }).trim();

    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Nexus Test']);
    fs.writeFileSync(path.join(h.workspace, 'tracked.txt'), 'committed\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);

    const beforeCommits = git(['log', '--oneline']);
    const beforeStatus = git(['status', '--porcelain']);
    const beforeStash = git(['stash', 'list']);
    const beforeBranches = git(['branch', '--list']);

    const ctx = h.makeContext({ turnId: 'turn-git' });
    await h.registry.execute('write_file', { path: 'tracked.txt', content: 'changed\n' }, ctx);
    await h.registry.execute('write_file', { path: 'untracked.txt', content: 'x\n' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    await h.checkpoints.rollback({ session: h.session, env, checkpointId });

    expect(git(['log', '--oneline'])).toBe(beforeCommits);
    expect(git(['stash', 'list'])).toBe(beforeStash);
    expect(git(['branch', '--list'])).toBe(beforeBranches);
    expect(git(['status', '--porcelain'])).toBe(beforeStatus);
    // 工作区内没有任何 .nexus-* 脏文件
    const dirents = fs.readdirSync(h.workspace);
    expect(dirents.filter((d) => d.startsWith('.nexus'))).toEqual([]);
    expect(fs.readFileSync(path.join(h.workspace, 'tracked.txt'), 'utf8')).toBe('committed\n');
  });

  it('单文件选择性回滚不影响其他已改文件', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'a-original');
    fs.writeFileSync(path.join(h.workspace, 'b.txt'), 'b-original');
    const ctx = h.makeContext({ turnId: 'turn-selective' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'a-changed' }, ctx);
    await h.registry.execute('write_file', { path: 'b.txt', content: 'b-changed' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    await h.checkpoints.rollback({ session: h.session, env, checkpointId, paths: ['a.txt'] });

    expect(fs.readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('a-original');
    expect(fs.readFileSync(path.join(h.workspace, 'b.txt'), 'utf8')).toBe('b-changed');
  });

  it('回滚自动生成 pre-rollback 快照，可二次撤销回滚', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'v1');
    const ctx = h.makeContext({ turnId: 'turn-pre' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'v2' }, ctx);

    const before = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = before[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const result = await h.checkpoints.rollback({ session: h.session, env, checkpointId });
    expect(fs.readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('v1');

    const after = await h.checkpoints.listCheckpoints(h.session.id);
    const backup = after.find((c) => c.id === result.backupCheckpointId);
    expect(backup).toBeDefined();
    expect(backup?.scope).toBe('pre-rollback');

    // 用兜底快照再回滚一次 → 恢复到 v2
    await h.checkpoints.rollback({
      session: h.session,
      env,
      checkpointId: result.backupCheckpointId,
    });
    expect(fs.readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('v2');
  });

  it('checkpoint/restored 正确投影进模型后续消息', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'v1');
    const ctx = h.makeContext({ turnId: 'turn-project' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'v2' }, ctx);
    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    await h.checkpoints.rollback({ session: h.session, env, checkpointId });

    const messages = deriveModelMessages(h.events as never);
    const notice = messages.find((m) => m.content.includes('[系统通知]'));
    expect(notice).toBeDefined();
    expect(notice?.role).toBe('user');
    expect(notice?.content).toContain(checkpointId);
    expect(notice?.content).toContain('read_file');
  });

  it('maxPerProject 超限自动淘汰旧快照并 GC 无引用 blob', async () => {
    const h = makeHarness({ checkpointMaxPerProject: 2 });
    for (let i = 0; i < 4; i += 1) {
      const ctx = h.makeContext({ turnId: `turn-${i}` });
      await h.registry.execute(
        'write_file',
        { path: `f${i}.txt`, content: `content-${i}` },
        ctx,
      );
    }
    const list = await h.checkpoints.listCheckpoints(h.session.id);
    expect(list.length).toBeLessThanOrEqual(3);

    // GC 后仍然存在被引用的 blob（最后一个快照引用的文件必须能读回）
    const status = await h.checkpoints.status();
    expect(status.blobCount).toBeGreaterThan(0);
  });

  it('PathFence 禁止模型工具读写 checkpoints 目录', async () => {
    const h = makeHarness();
    const checkpointsDir = path.join(h.stateRoot, 'checkpoints');
    const ctx = h.makeContext({ turnId: 'turn-fence' });

    const read = await h.registry.execute(
      'read_file',
      { path: path.join(checkpointsDir, 'index.json') },
      ctx,
    );
    expect(read.isError).toBe(true);
    expect(read.content).toContain('受保护区域');

    const write = await h.registry.execute(
      'write_file',
      { path: path.join(checkpointsDir, 'evil.txt'), content: 'x' },
      ctx,
    );
    expect(write.isError).toBe(true);
    expect(write.content).toContain('受保护区域');

    const bash = await h.registry.execute(
      'bash',
      { cmd: `cat ${checkpointsDir}/index.json` },
      ctx,
    );
    expect(bash.isError).toBe(true);
    expect(bash.content).toContain('受保护路径');
  });

  it('回滚前的 Diff 预览输出红绿行级差异', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'line1\nline2\n');
    const ctx = h.makeContext({ turnId: 'turn-preview' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'line1\nline2-changed\n' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const preview = await h.checkpoints.previewRollback({
      sessionId: h.session.id,
      env,
      checkpointId,
    });
    expect(preview.changes.length).toBeGreaterThan(0);
    const change = preview.changes.find((c) => c.path === 'a.txt');
    expect(change?.status).toBe('modified');
    expect(change?.diffLines.some((l) => l.type === 'del')).toBe(true);
    expect(change?.diffLines.some((l) => l.type === 'add')).toBe(true);
    expect(preview.totalAdditions).toBeGreaterThan(0);
  });

  it('非 Git 目录下 WorkspaceDiffService 回退到会话基线检查点', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'v1');
    const ctx = h.makeContext({ turnId: 'turn-baseline' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'v2' }, ctx);

    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const service = new WorkspaceDiffService({ checkpoints: h.checkpoints });
    const diff = await service.getWorkspaceDiff({
      sessionId: h.session.id,
      env,
      workspaceRoot: h.workspace,
    });
    expect(diff.basis).toBe('baseline-checkpoint');
    expect(diff.changes.some((c) => c.path === 'a.txt')).toBe(true);
    expect(diff.totalAdditions).toBeGreaterThan(0);
  });

  it('Git 模式下 WorkspaceDiffService 对比 HEAD 输出红绿 Diff', async () => {
    const h = makeHarness();
    const { execFileSync } = await import('node:child_process');
    const git = (args: string[]): string =>
      execFileSync('git', args, { cwd: h.workspace, encoding: 'utf8' }).trim();
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Nexus Test']);
    fs.writeFileSync(path.join(h.workspace, 'tracked.txt'), 'one\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
    fs.writeFileSync(path.join(h.workspace, 'tracked.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(h.workspace, 'new.txt'), 'brand new\n');

    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const service = new WorkspaceDiffService({ checkpoints: h.checkpoints });
    const diff = await service.getWorkspaceDiff({
      sessionId: h.session.id,
      env,
      workspaceRoot: h.workspace,
    });
    expect(diff.basis).toBe('git-head');
    const changed = diff.changes.find((c) => c.path === 'tracked.txt');
    expect(changed?.status).toBe('modified');
    expect(changed?.additions).toBeGreaterThan(0);
    expect(diff.changes.some((c) => c.path === 'new.txt' && c.status === 'added')).toBe(true);
  });

  it('回滚路径校验：拒绝绝对路径与 .. 穿越', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'v1');
    const ctx = h.makeContext({ turnId: 'turn-path' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'v2' }, ctx);
    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });

    await expect(
      h.checkpoints.rollback({
        session: h.session,
        env,
        checkpointId,
        paths: ['/etc/passwd'],
      }),
    ).rejects.toThrow(/绝对路径/);

    await expect(
      h.checkpoints.rollback({
        session: h.session,
        env,
        checkpointId,
        paths: ['../escape.txt'],
      }),
    ).rejects.toThrow(/\.\./);
  });

  it('测试全过程零残留：状态根目录之外不产生任何文件', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'v1');
    const ctx = h.makeContext({ turnId: 'turn-clean' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'v2' }, ctx);
    // 快照文件全部落在 stateRoot/checkpoints 之下
    const entries = fs.readdirSync(h.stateRoot);
    expect(entries).toContain('checkpoints');
    expect(fs.existsSync(path.join(h.workspace, '.nexus-checkpoint'))).toBe(false);
    expect(fs.existsSync(path.join(h.workspace, '.nexus'))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* V4 一审返修回归                                                       */
/* ------------------------------------------------------------------ */

describe('V4 一审返修：选择性回滚与容量治理', () => {
  it('P0-1 场景 A：单文件选择性回滚绝不误删工作区其它新建文件', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'a-original');
    fs.writeFileSync(path.join(h.workspace, 'b.txt'), 'b-original');

    const ctx = h.makeContext({ turnId: 'turn-p01-a' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'a-changed' }, ctx);
    await h.registry.execute('write_file', { path: 'b.txt', content: 'b-changed' }, ctx);
    await h.registry.execute('write_file', { path: 'c.txt', content: 'c-new' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const result = await h.checkpoints.rollback({
      session: h.session,
      env,
      checkpointId,
      paths: ['a.txt'],
    });

    expect(result.restoredPaths).toContain('a.txt');
    expect(result.deletedPaths).not.toContain('c.txt');
    expect(fs.readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('a-original');
    // b.txt 未被选中 → 保持修改态
    expect(fs.readFileSync(path.join(h.workspace, 'b.txt'), 'utf8')).toBe('b-changed');
    // c.txt 未被选中 → 必须完好无损地留在工作区
    expect(fs.existsSync(path.join(h.workspace, 'c.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(h.workspace, 'c.txt'), 'utf8')).toBe('c-new');
  });

  it('P0-1 场景 B：可单独选择性回滚（删除）一个检查点之后新建的文件', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'a-original');
    fs.writeFileSync(path.join(h.workspace, 'b.txt'), 'b-original');

    const ctx = h.makeContext({ turnId: 'turn-p01-b' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'a-changed' }, ctx);
    await h.registry.execute('write_file', { path: 'b.txt', content: 'b-changed' }, ctx);
    await h.registry.execute('write_file', { path: 'c.txt', content: 'c-new' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const result = await h.checkpoints.rollback({
      session: h.session,
      env,
      checkpointId,
      paths: ['c.txt'],
    });

    expect(result.deletedPaths).toContain('c.txt');
    expect(result.restoredPaths).not.toContain('a.txt');
    expect(fs.existsSync(path.join(h.workspace, 'c.txt'))).toBe(false);
    // a.txt / b.txt 未被选中 → 保持修改态
    expect(fs.readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('a-changed');
    expect(fs.readFileSync(path.join(h.workspace, 'b.txt'), 'utf8')).toBe('b-changed');
  });

  it('P0-1：选择性回滚预览只包含被选中的路径', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'a-original');
    const ctx = h.makeContext({ turnId: 'turn-p01-preview' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'a-changed' }, ctx);
    await h.registry.execute('write_file', { path: 'c.txt', content: 'c-new' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });

    const selective = await h.checkpoints.previewRollback({
      sessionId: h.session.id,
      env,
      checkpointId,
      paths: ['a.txt'],
    });
    expect(selective.changes.map((c) => c.path)).toEqual(['a.txt']);

    // 选中新建文件时也只预览这一个
    const selectiveNew = await h.checkpoints.previewRollback({
      sessionId: h.session.id,
      env,
      checkpointId,
      paths: ['c.txt'],
    });
    expect(selectiveNew.changes.map((c) => c.path)).toEqual(['c.txt']);

    // 整轮预览仍然列出全部新建文件
    const full = await h.checkpoints.previewRollback({
      sessionId: h.session.id,
      env,
      checkpointId,
    });
    expect(full.changes.map((c) => c.path).sort()).toEqual(['a.txt', 'c.txt']);
  });

  it('P0-1：选择性回滚一个既不在清单中又不存在于工作区的路径必须报错', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'a-original');
    const ctx = h.makeContext({ turnId: 'turn-p01-missing' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'a-changed' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    await expect(
      h.checkpoints.rollback({
        session: h.session,
        env,
        checkpointId,
        paths: ['never-existed.txt'],
      }),
    ).rejects.toThrow(/检查点中不存在文件/);
  });

  it('P0-1：默认忽略目录里的既有文件绝不被当成「新建文件」删掉', async () => {
    const h = makeHarness();
    // dist/ 是默认忽略目录：它从不进入快照清单
    fs.mkdirSync(path.join(h.workspace, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'dist', 'keep.js'), 'keep-me');
    fs.writeFileSync(path.join(h.workspace, 'a.txt'), 'a-original');

    const ctx = h.makeContext({ turnId: 'turn-p01-ignored' });
    await h.registry.execute('write_file', { path: 'a.txt', content: 'a-changed' }, ctx);

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const checkpointId = list[0]?.id as string;
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });

    // 选择一个「清单里没有、但工作区里存在」的忽略目录文件 → 必须拒绝，绝不删除
    await expect(
      h.checkpoints.rollback({
        session: h.session,
        env,
        checkpointId,
        paths: ['dist/keep.js'],
      }),
    ).rejects.toThrow(/检查点中不存在文件/);
    expect(fs.existsSync(path.join(h.workspace, 'dist', 'keep.js'))).toBe(true);
    expect(fs.readFileSync(path.join(h.workspace, 'dist', 'keep.js'), 'utf8')).toBe('keep-me');
  });

  it('P1-2：全局容量超限时只淘汰最旧的必要快照，最新快照与索引保持一致', async () => {
    const h = makeHarness({ checkpointMaxTotalSizeMb: 2 });
    const bigFile = path.join(h.workspace, 'big.bin');
    const contents: Buffer[] = [];

    // 三个各约 700KB 的不可压缩快照
    for (let i = 0; i < 3; i += 1) {
      const content = randomBytes(700 * 1024);
      contents.push(content);
      fs.writeFileSync(bigFile, content);
      const id = await h.checkpoints.ensureLocalTurnCheckpoint({
        session: h.session,
        turnId: `turn-cap-${i}`,
        triggerTool: 'write_file',
        reason: '容量治理测试快照',
        workspaceRoot: h.workspace,
      });
      expect(id).toBeTruthy();
    }

    const list = await h.checkpoints.listCheckpoints(h.session.id);
    const ids = list.map((c) => c.id);
    // 三个快照里最旧的必须被淘汰，最新的两个必须完好保留
    expect(ids.length).toBe(2);
    expect(ids.length).toBeGreaterThan(0);

    // 索引与磁盘清单必须一致（不得残留已删除的 checkpointId）
    const indexRaw = JSON.parse(
      fs.readFileSync(path.join(h.stateRoot, 'checkpoints', 'index.json'), 'utf8'),
    ) as { projects: Record<string, { checkpointIds: string[] }> };
    const project = indexRaw.projects[h.workspace];
    expect(project).toBeDefined();
    expect([...project!.checkpointIds].sort()).toEqual([...ids].sort());

    // 最新快照的内容仍可从 CAS 还原
    const newest = list[0] as (typeof list)[number];
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(h.stateRoot, 'checkpoints', 'manifests', h.session.id, `${newest.id}.json`),
        'utf8',
      ),
    ) as { files: Record<string, { sha256: string }> };
    const sha = manifest.files['big.bin']?.sha256 as string;
    expect(sha).toBeTruthy();
    const blob = fs.readFileSync(
      path.join(h.stateRoot, 'checkpoints', 'blobs', sha.slice(0, 2), `${sha}.gz`),
    );
    expect(zlib.gunzipSync(blob).equals(contents[2])).toBe(true);
  });
});

