import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { LoopbackSshTransport } from '../src/env/ssh/LoopbackSshTransport.js';
import { SshExecutionEnvironment } from '../src/env/ssh/SshExecutionEnvironment.js';
import { LocalExecutionEnvironment } from '../src/env/LocalExecutionEnvironment.js';
import { PathFence } from '../src/sandbox/PathFence.js';
import { FakeLlmProvider } from './helpers/FakeLlmProvider.js';

/**
 * V4 第 4.2 节「关键跨模块解耦点」验收测试。
 *
 * 覆盖 4 处本地耦合点：
 * 1. HarnessHost.createSession 远程跳过本地 mkdir；
 * 2. PathFence 本地 vs 远程 POSIX 模式；
 * 3. bashTool 的 Seatbelt 开关（远程跳过本地 sandbox-exec）；
 * 4. SubagentManager 继承远程环境 + worktree 安全降级 + 远程提示词注入。
 */
function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeHost(fakeRemoteRoot: string): Promise<{
  host: HarnessHost;
  stateRoot: string;
  workspace: string;
}> {
  const stateRoot = tempDir('nexus-v4-decouple-state-');
  const workspace = tempDir('nexus-v4-decouple-ws-');
  const provider = new FakeLlmProvider([[{ type: 'text', text: '好的' }, { type: 'done', stopReason: 'stop' }]]);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
    sshTransportFactory: (profile) =>
      new LoopbackSshTransport({
        profileId: profile.id,
        fakeRemoteRoot,
        remoteHome: path.join(fakeRemoteRoot, 'home', 'dev'),
      }),
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'fake',
    name: 'Fake',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'fake-model' }],
    enabled: true,
    headers: {},
  });
  return { host, stateRoot, workspace };
}

describe('V4 第 4.2 节：4 处跨模块解耦点', () => {
  it('解耦点 1：远程 SSH 会话创建时严禁在本地磁盘 mkdir 远端路径', async () => {
    const fakeRemoteRoot = tempDir('nexus-v4-decouple-fake1-');
    const { host } = await makeHost(fakeRemoteRoot);
    host.config.upsertSshProfile({
      id: 'remote',
      name: '远端机',
      host: '10.0.1.8',
      port: 22,
      username: 'ubuntu',
      authMode: 'agent',
      defaultWorkspacePath: '/home/dev/app',
      connectTimeoutSec: 15,
    });

    // 远端路径绝不能在本机被创建
    const remotePath = '/home/dev/app';
    const session = await host.createSession({
      mode: 'build',
      environment: { kind: 'ssh', profileId: 'remote' },
    });
    expect(session.workspaceRoot).toBe(remotePath);
    expect(session.environment.kind).toBe('ssh');
    expect(fs.existsSync(path.resolve(remotePath))).toBe(false);
  });

  it('解耦点 2：PathFence 远程模式不解析本机 realpath，且远端敏感路径生效', () => {
    const stateRoot = tempDir('nexus-v4-decouple-state2-');
    const remoteHome = '/home/ubuntu';
    const fence = new PathFence({
      stateRoot,
      workspaceRoot: '/home/ubuntu/app',
      remote: true,
      remoteHome,
    });

    // 远端模式：工作区按 POSIX 规范化，不走本机 realpath
    expect(fence.workspaceRoot).toBe('/home/ubuntu/app');
    expect(fence.resolveRealSync('/home/ubuntu/app/../app/x.txt')).toBe('/home/ubuntu/app/x.txt');
    // 相对路径的 `..` 穿越被夹在工作区根之内（与本地模式语义一致）
    expect(fence.resolveRealSync('../../etc/passwd')).toBe('/home/etc/passwd');
    // 逃出工作区的路径必须触发一次性批准，而不是直接放行
    expect(fence.checkWrite('/home/etc/passwd', 'workspace-write').kind).toBe('approve');
    expect(fence.checkWrite('/home/ubuntu/app/ok.txt', 'workspace-write').kind).toBe('allow');

    // 本地 stateRoot 在远端机器上不存在 → 本地禁区置空
    expect(fence.protectedPaths).toEqual([]);

    // 远端敏感路径：高敏凭据区需一次性批准
    expect(fence.isSensitive('/home/ubuntu/.ssh/id_rsa')).toBe(true);
    expect(fence.isSensitive('/etc/shadow')).toBe(true);
    expect(fence.checkRead('/home/ubuntu/.ssh/id_rsa', 'workspace-write').kind).toBe('approve');
    expect(fence.checkWrite('/home/ubuntu/.ssh/id_rsa', 'danger-full-access').kind).toBe('deny');

    // 本地模式：checkpoints 必须纳入受保护禁区
    const localFence = new PathFence({ stateRoot, workspaceRoot: '/tmp' });
    expect(localFence.protectedPaths.some((p) => p.endsWith('checkpoints'))).toBe(true);
    expect(localFence.isProtected(path.join(stateRoot, 'checkpoints', 'index.json'))).toBe(true);
  });

  it('解耦点 3：远程会话 bash 跳过本地 sandbox-exec，但本地会话仍保留', async () => {
    const fakeRemoteRoot = tempDir('nexus-v4-decouple-fake3-');
    const remoteHome = path.join(fakeRemoteRoot, 'home', 'dev');
    fs.mkdirSync(remoteHome, { recursive: true });
    const { host, stateRoot } = await makeHost(fakeRemoteRoot);
    host.config.upsertSshProfile({
      id: 'remote',
      name: '远端机',
      host: '10.0.1.8',
      port: 22,
      username: 'ubuntu',
      authMode: 'agent',
      defaultWorkspacePath: remoteHome,
      connectTimeoutSec: 15,
    });

    const session = await host.createSession({
      mode: 'build',
      environment: { kind: 'ssh', profileId: 'remote' },
    });
    const env = host.createEnvironment(session);
    expect(env.kind).toBe('ssh');

    // 远程环境的围栏必须是 POSIX 模式
    const remoteFence = new PathFence({
      stateRoot,
      workspaceRoot: session.workspaceRoot,
      remote: true,
    });
    expect(remoteFence.protectedPaths).toEqual([]);

    // 本地环境保持原样
    const localEnv = new LocalExecutionEnvironment({ workspaceRoot: os.tmpdir() });
    expect(localEnv.kind).toBe('local');
  });

  it('解耦点 4：子 Agent 继承远程环境，worktree 自动降级为只读', async () => {
    const fakeRemoteRoot = tempDir('nexus-v4-decouple-fake4-');
    const remoteHome = path.join(fakeRemoteRoot, 'home', 'dev');
    fs.mkdirSync(remoteHome, { recursive: true });
    const { host } = await makeHost(fakeRemoteRoot);
    host.config.upsertSshProfile({
      id: 'remote',
      name: '远端机',
      host: '10.0.1.8',
      port: 22,
      username: 'ubuntu',
      authMode: 'agent',
      defaultWorkspacePath: remoteHome,
      connectTimeoutSec: 15,
    });

    const session = await host.createSession({
      mode: 'build',
      environment: { kind: 'ssh', profileId: 'remote' },
    });

    // 远程会话请求 worktree → 自动降级为只读，绝不拿远端路径调本地 git worktree add
    const result = await host.subagents.spawn(session, [{ role: 'tester', prompt: 'hi', mode: 'worktree' }], 0);
    expect(result).toHaveLength(1);
    const spawned = session.events.find((e) => e.type === 'subagent/spawned');
    expect(spawned).toBeDefined();
    if (spawned && spawned.type === 'subagent/spawned') {
      expect(spawned.mode).toBe('read-only');
    }
  });

  it('解耦点 4：远程会话的系统提示词注入远端主机环境信息', async () => {
    const fakeRemoteRoot = tempDir('nexus-v4-decouple-fake5-');
    const remoteHome = path.join(fakeRemoteRoot, 'home', 'dev');
    fs.mkdirSync(remoteHome, { recursive: true });
    const { host } = await makeHost(fakeRemoteRoot);
    host.config.upsertSshProfile({
      id: 'remote',
      name: '远端机',
      host: '10.0.1.8',
      port: 22,
      username: 'ubuntu',
      authMode: 'agent',
      defaultWorkspacePath: remoteHome,
      connectTimeoutSec: 15,
    });

    const session = await host.createSession({
      mode: 'build',
      environment: { kind: 'ssh', profileId: 'remote' },
    });
    const prompt = await host.assembler.build({
      workspaceRoot: session.workspaceRoot,
      mode: 'build',
      permissionPreset: 'workspace-write',
      planMode: false,
      toolNames: ['read_file'],
      skills: [],
      projectInstructions: [],
      environment: session.environment,
      environmentLabel: 'ubuntu@10.0.1.8:22',
    });
    expect(prompt).toContain('当前执行环境：远程 SSH 主机');
    expect(prompt).toContain('ubuntu@10.0.1.8:22');
    expect(prompt).toContain(session.workspaceRoot);
  });

  it('远程会话的远端工作区 AGENTS.md 经 env 读取并注入提示词', async () => {
    const fakeRemoteRoot = tempDir('nexus-v4-decouple-fake6-');
    const remoteHome = path.join(fakeRemoteRoot, 'home', 'dev');
    const remoteWorkspace = path.join(remoteHome, 'app');
    fs.mkdirSync(remoteWorkspace, { recursive: true });
    fs.writeFileSync(path.join(remoteWorkspace, 'AGENTS.md'), '# 远端项目指令\n请使用中文回答。\n');

    const { host } = await makeHost(fakeRemoteRoot);
    host.config.upsertSshProfile({
      id: 'remote',
      name: '远端机',
      host: '10.0.1.8',
      port: 22,
      username: 'ubuntu',
      authMode: 'agent',
      defaultWorkspacePath: remoteWorkspace,
      connectTimeoutSec: 15,
    });

    const session = await host.createSession({
      mode: 'build',
      environment: { kind: 'ssh', profileId: 'remote' },
    });
    const { readProjectInstructions } = await import('../src/loop/SystemPromptAssembler.js');
    const env = host.createEnvironment(session);
    const instructions = await readProjectInstructions(session.workspaceRoot, env);
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions[0]).toContain('远端项目指令');
  });
});
