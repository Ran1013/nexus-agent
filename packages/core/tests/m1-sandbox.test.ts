import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PermissionPreset } from '@nexus/protocol';
import { PathFence } from '../src/sandbox/PathFence.js';
import { LocalExecutionEnvironment } from '../src/env/LocalExecutionEnvironment.js';
import { ApprovalService } from '../src/approval/ApprovalService.js';
import { QuestionService } from '../src/approval/QuestionService.js';
import { createToolGuards } from '../src/tools/guards.js';
import { isReadOnlyCommand } from '../src/sandbox/dangerousCommands.js';
import { buildSeatbeltProfile } from '../src/sandbox/seatbelt.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { fileTools } from '../src/tools/builtin/fileTools.js';
import { bashTool } from '../src/tools/builtin/bashTool.js';
import type { ToolContext } from '../src/tools/types.js';

interface Harness {
  root: string;
  workspace: string;
  outside: string;
  registry: ToolRegistry;
  approval: ApprovalService;
  fence: PathFence;
  makeContext(preset: PermissionPreset, mode?: 'plan' | 'execute'): ToolContext;
}

function makeHarness(): Harness {
  // 四个互相独立的临时目录：workspace / outside / stateRoot / tmpAllow，
  // 确保 outside 既不在工作区内也不在临时目录白名单内。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m1-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m1-ws-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m1-out-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m1-state-'));
  const tmpAllow = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m1-tmp-'));
  fs.mkdirSync(path.join(stateRoot, 'config'), { recursive: true });
  fs.writeFileSync(path.join(stateRoot, 'config', 'models.json'), '{"providers":{}}');

  const fence = new PathFence({ stateRoot, workspaceRoot: workspace, tmpDir: tmpAllow });
  const approval = new ApprovalService({ timeoutMs: 5000 });
  const registry = new ToolRegistry();
  for (const tool of [...fileTools, bashTool]) registry.register(tool);

  const makeContext = (preset: PermissionPreset, mode: 'plan' | 'execute' = 'execute'): ToolContext => {
    const env = new LocalExecutionEnvironment({ workspaceRoot: workspace });
    return {
      env,
      fence,
      guards: createToolGuards({ fence, approval, permissionPreset: preset, mode }),
      approval,
      questions: new QuestionService(),
      sessionId: 's1',
      workspaceRoot: workspace,
      stateRoot,
      spillDir: path.join(stateRoot, 'spill'),
      permissionPreset: preset,
      mode,
      depth: 0,
      signal: new AbortController().signal,
    };
  };

  return { root, workspace, outside, registry, approval, fence, makeContext };
}

describe('P0-2 只读命令白名单与 Seatbelt profile', () => {
  it('python3 -c 不再被视为只读', () => {
    expect(isReadOnlyCommand('python3 -c "print(1)"')).toBe(false);
    expect(isReadOnlyCommand('python -c "import os; os.remove(\'x\')"')).toBe(false);
  });

  it('重定向 / 管道 / 命令连接符 / 命令替换一律不是只读', () => {
    expect(isReadOnlyCommand('echo hi > a.txt')).toBe(false);
    expect(isReadOnlyCommand('echo hi >> a.txt')).toBe(false);
    expect(isReadOnlyCommand('cat a.txt < b.txt')).toBe(false);
    expect(isReadOnlyCommand('ls && touch a')).toBe(false);
    expect(isReadOnlyCommand('ls; rm -rf /')).toBe(false);
    expect(isReadOnlyCommand('ls || echo x')).toBe(false);
    expect(isReadOnlyCommand('ls | tee out.txt')).toBe(false);
    expect(isReadOnlyCommand('echo $(rm -rf /)')).toBe(false);
    expect(isReadOnlyCommand('echo `rm -rf /`')).toBe(false);
    expect(isReadOnlyCommand('ls\nrm -rf /')).toBe(false);
  });

  it('find 的 -delete / -exec / -execdir / -ok 不是只读', () => {
    expect(isReadOnlyCommand('find . -name "*.ts"')).toBe(true);
    expect(isReadOnlyCommand('find . -delete')).toBe(false);
    expect(isReadOnlyCommand('find . -exec rm {} ;')).toBe(false);
    expect(isReadOnlyCommand('find . -execdir rm {} ;')).toBe(false);
    expect(isReadOnlyCommand('find . -ok ls {} ;')).toBe(false);
  });

  it('git 只放行纯查询子命令', () => {
    expect(isReadOnlyCommand('git status')).toBe(true);
    expect(isReadOnlyCommand('git log --oneline')).toBe(true);
    expect(isReadOnlyCommand('git diff')).toBe(true);
    expect(isReadOnlyCommand('git show HEAD')).toBe(true);
    expect(isReadOnlyCommand('git branch')).toBe(false);
    expect(isReadOnlyCommand('git remote -v')).toBe(false);
  });

  it('Seatbelt profile 拒绝密钥目录读写、放行 /dev/null，并把拒绝规则放在末尾', () => {
    const profile = buildSeatbeltProfile({
      writableRoots: ['/tmp/workspace'],
      protectedPaths: ['/state/secrets', '/state/config', '/state/daemon.json'],
      sensitivePaths: ['/home/user/.ssh'],
      allowSensitiveRead: false,
    });

    // /dev/null 必须放行（否则 2>/dev/null 会失败）
    expect(profile).toContain('(allow file-write* (literal "/dev/null"))');
    // 受保护目录读写全禁
    expect(profile).toContain('(deny file-read* file-write* (subpath "/state/secrets"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/state/config"))');
    // daemon.json 是单文件，必须用 literal 覆盖
    expect(profile).toContain('(deny file-read* file-write* (literal "/state/daemon.json"))');
    // 高敏路径禁写，未提权时连读也禁
    expect(profile).toContain('(deny file-write* (subpath "/home/user/.ssh"))');
    expect(profile).toContain('(deny file-read* (subpath "/home/user/.ssh"))');
    // 拒绝规则必须排在最后（Seatbelt 后出现的规则优先级更高）
    expect(profile.lastIndexOf('(deny file-read* file-write*')).toBeGreaterThan(
      profile.indexOf('(allow default)'),
    );
  });

  it('Seatbelt profile 在 writableRoots=all 时不限制写入，但仍拒绝密钥目录', () => {
    const profile = buildSeatbeltProfile({
      writableRoots: 'all',
      protectedPaths: ['/state/secrets'],
      sensitivePaths: ['/home/user/.ssh'],
      allowSensitiveRead: true,
    });
    expect(profile).not.toContain('(deny file-write*)');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/state/secrets"))');
    expect(profile).toContain('(deny file-write* (subpath "/home/user/.ssh"))');
    expect(profile).not.toContain('(deny file-read* (subpath "/home/user/.ssh"))');
  });

  it('P0-2 bash 在 Seatbelt 可用时按权限档位套用 profile', async () => {
    const h = makeHarness();
    let capturedCmd = '';
    const base = h.makeContext('workspace-write');
    const ctx: ToolContext = {
      ...base,
      env: {
        kind: 'local',
        workspaceRoot: h.workspace,
        async resolvePath(target: string) {
          return path.isAbsolute(target) ? target : path.join(h.workspace, target);
        },
        async readFile() {
          return { content: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false, bytes: 0 };
        },
        async writeFile() {},
        async stat() {
          return null;
        },
        async glob() {
          return [];
        },
        async grep() {
          return [];
        },
        async execCommand(req: { cmd: string }) {
          capturedCmd = req.cmd;
          return { stdout: '', stderr: '', exitCode: 0, timedOut: false, durationMs: 0 };
        },
      },
      seatbeltAvailable: true,
    };

    const res = await h.registry.execute('bash', { cmd: 'echo hi' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(capturedCmd).toContain('sandbox-exec');
    // 受保护的密钥目录必须在 profile 里被拒绝
    expect(capturedCmd).toContain('deny file-read* file-write*');
    expect(capturedCmd).toContain(path.join(h.fence.stateRoot, 'secrets'));
    expect(capturedCmd).toContain(path.join(h.fence.stateRoot, 'config'));
    // 工作区可写、/dev/null 放行
    expect(capturedCmd).toContain(h.workspace);
    expect(capturedCmd).toContain('/dev/null');
  });

  it('P0-2 只读预设下的非只读命令会触发一次性批准', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('read-only');
    const promise = h.registry.execute('bash', { cmd: 'echo hi > out.txt' }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.approval.listPending()).toHaveLength(1);
    h.approval.decide(h.approval.listPending()[0]!.approvalId, 'rejected');
    const res = await promise;
    expect(res.isError).toBe(true);
  });
});

describe('权限围栏与审批门禁', () => {
  it('workspace-write 允许在工作区内写文件', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('workspace-write');
    const res = await h.registry.execute('write_file', { path: 'a.txt', content: 'hello' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('hello');
  });

  it('越出工作区的写入触发审批，allowed-once 放行一次', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('workspace-write');
    const target = path.join(h.outside, 'b.txt');
    const pending = h.approval.listPending();
    const promise = h.registry.execute('write_file', { path: target, content: 'x' }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    const asked = h.approval.listPending();
    expect(asked).toHaveLength(1);
    h.approval.decide(asked[0]!.approvalId, 'allowed-once');
    const res = await promise;
    expect(res.isError).toBeFalsy();
    expect(fs.existsSync(target)).toBe(true);
  });

  it('拒绝审批后写入被拦截且文件未生成', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('workspace-write');
    const target = path.join(h.outside, 'c.txt');
    const promise = h.registry.execute('write_file', { path: target, content: 'x' }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    h.approval.decide(h.approval.listPending()[0]!.approvalId, 'rejected');
    const res = await promise;
    expect(res.isError).toBe(true);
    expect(res.content).toContain('拒绝');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('read-only 预设下写文件需要审批', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('read-only');
    const promise = h.registry.execute('write_file', { path: 'ro.txt', content: 'x' }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.approval.listPending()).toHaveLength(1);
    h.approval.decide(h.approval.listPending()[0]!.approvalId, 'rejected');
    const res = await promise;
    expect(res.isError).toBe(true);
  });

  it('符号链接逃逸出工作区时写入被拦截', async () => {
    const h = makeHarness();
    const link = path.join(h.workspace, 'escape');
    fs.symlinkSync(h.outside, link);
    const ctx = h.makeContext('workspace-write');
    const target = path.join(link, 'escaped.txt');
    const promise = h.registry.execute('write_file', { path: target, content: 'x' }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    const asked = h.approval.listPending();
    expect(asked).toHaveLength(1);
    h.approval.decide(asked[0]!.approvalId, 'rejected');
    const res = await promise;
    expect(res.isError).toBe(true);
    expect(fs.existsSync(path.join(h.outside, 'escaped.txt'))).toBe(false);
  });

  it('读取受保护配置目录被硬拦截', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('danger-full-access');
    const target = path.join(h.fence.stateRoot, 'config', 'models.json');
    const res = await h.registry.execute('read_file', { path: target }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('受保护');
  });

  it('~/.ssh 永远禁止写入', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('danger-full-access');
    const sshDir = path.join(os.homedir(), '.ssh');
    const res = await h.registry.execute('write_file', { path: path.join(sshDir, 'evil'), content: 'x' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('高敏');
  });

  it('~/.ssh 在 workspace-write 下读取需要一次性批准', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('workspace-write');
    const sshDir = path.join(os.homedir(), '.ssh');
    const promise = h.registry.execute('read_file', { path: sshDir }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.approval.listPending()).toHaveLength(1);
    h.approval.decide(h.approval.listPending()[0]!.approvalId, 'rejected');
    const res = await promise;
    expect(res.isError).toBe(true);
  });

  it('高危 bash 命令需要批准，拒绝后不执行', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('workspace-write');
    const marker = path.join(h.workspace, 'marker.txt');
    const promise = h.registry.execute('bash', { cmd: `rm -rf ${h.outside}` }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.approval.listPending()).toHaveLength(1);
    h.approval.decide(h.approval.listPending()[0]!.approvalId, 'rejected');
    const res = await promise;
    expect(res.isError).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('plan 模式下写操作被确定性拦截', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('danger-full-access', 'plan');
    const res = await h.registry.execute('write_file', { path: 'plan.txt', content: 'x' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain('规划模式');
    expect(fs.existsSync(path.join(h.workspace, 'plan.txt'))).toBe(false);
  });

  it('子 Agent 审批策略 never 时立即拒绝且不挂起', async () => {
    const h = makeHarness();
    const neverApproval = new ApprovalService({ policy: 'never' });
    const env = new LocalExecutionEnvironment({ workspaceRoot: h.workspace });
    const ctx: ToolContext = {
      env,
      fence: h.fence,
      guards: createToolGuards({
        fence: h.fence,
        approval: neverApproval,
        permissionPreset: 'workspace-write',
        mode: 'execute',
      }),
      approval: neverApproval,
      questions: new QuestionService(),
      sessionId: 'sub',
      workspaceRoot: h.workspace,
      stateRoot: h.fence.stateRoot,
      spillDir: path.join(h.fence.stateRoot, 'spill'),
      permissionPreset: 'workspace-write',
      mode: 'execute',
      depth: 1,
      signal: new AbortController().signal,
    };
    const res = await h.registry.execute(
      'write_file',
      { path: path.join(h.outside, 'sub.txt'), content: 'x' },
      ctx,
    );
    expect(res.isError).toBe(true);
    expect(neverApproval.listPending()).toHaveLength(0);
  });

  it('read_file 支持分段读取并输出行号', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'lines.txt'), 'l1\nl2\nl3\nl4\n');
    const ctx = h.makeContext('workspace-write');
    const res = await h.registry.execute('read_file', { path: 'lines.txt', startLine: 2, endLine: 3 }, ctx);
    expect(res.content).toContain('2\tl2');
    expect(res.content).toContain('3\tl3');
    expect(res.content).not.toContain('l4');
  });

  it('edit_file 唯一匹配时替换成功，多匹配时报错', async () => {
    const h = makeHarness();
    fs.writeFileSync(path.join(h.workspace, 'e.txt'), 'foo\nbar\nfoo\n');
    const ctx = h.makeContext('workspace-write');
    const bad = await h.registry.execute(
      'edit_file',
      { path: 'e.txt', oldString: 'foo', newString: 'baz' },
      ctx,
    );
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('出现');
    const ok = await h.registry.execute(
      'edit_file',
      { path: 'e.txt', oldString: 'bar', newString: 'qux' },
      ctx,
    );
    expect(ok.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(h.workspace, 'e.txt'), 'utf8')).toBe('foo\nqux\nfoo\n');
  });

  it('P1-3 edit_file 替换含 $& / $$ / $` 的内容时完全保真', async () => {
    const h = makeHarness();
    fs.writeFileSync(
      path.join(h.workspace, 'special.txt'),
      'const re = /a$/g;\nconst price = "$&";\nconst dollar = "$$";\nconst tick = "$`";\n',
    );
    const ctx = h.makeContext('workspace-write');

    const res = await h.registry.execute(
      'edit_file',
      {
        path: 'special.txt',
        oldString: 'const price = "$&";',
        newString: 'const price = "$& $$ $`";',
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(h.workspace, 'special.txt'), 'utf8')).toContain(
      'const price = "$& $$ $`";',
    );
  });

  it('bash 捕获退出码与 stdout', async () => {
    const h = makeHarness();
    const ctx = h.makeContext('workspace-write');
    const res = await h.registry.execute('bash', { cmd: 'echo hello-nx' }, ctx);
    expect(res.content).toContain('hello-nx');
    expect(res.content).toContain('exit=0');
  });
});
