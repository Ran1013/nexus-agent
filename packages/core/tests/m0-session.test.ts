import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { JsonlSessionLog } from '../src/session/JsonlSessionLog.js';
import { deriveModelMessages, projectSessionView } from '../src/session/SessionProjector.js';

function tmpFile(name = 'log.jsonl'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-session-'));
  return path.join(dir, name);
}

describe('JsonlSessionLog', () => {
  it('追加的事件带单调递增 seq 且可回放', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({ type: 'session/created', mode: 'chat', workspacePath: '/tmp' });
    await log.append({ type: 'user/message', content: '你好', source: 'user' });
    const events = log.getEvents();
    expect(events).toHaveLength(2);
    expect(events[0]?.seq).toBe(1);
    expect(events[1]?.seq).toBe(2);
    const { log: reopened } = await JsonlSessionLog.open(file);
    expect(reopened.getEvents()).toHaveLength(2);
  });

  it('打开时截断半截 JSON 行', async () => {
    const file = tmpFile();
    fs.writeFileSync(file, `${JSON.stringify({ seq: 1, timestamp: 't', id: 'a', type: 'user/message', content: 'ok', source: 'user' })}\n{"seq":2,"type":"user/me`);
    const { log, repaired } = await JsonlSessionLog.open(file);
    expect(repaired).toBe(true);
    expect(log.getEvents()).toHaveLength(1);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(1);
  });

  it('P0-4 含中文的日志在截断半截行后彻底清除损坏内容，后续 append 正常', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    const long = '这是一段很长的中文消息，用来验证字节数与字符数不一致时的截断行为。'.repeat(10);
    await log.append({ type: 'user/message', content: long, source: 'user' });
    await log.append({ type: 'assistant/message', content: long, toolCalls: [] });
    await log.append({ type: 'user/message', content: '第三条消息', source: 'user' });

    // 模拟崩溃：末尾留下半截损坏行
    fs.appendFileSync(file, '{"seq":3,"type":"user/mes');

    const { log: reopened, repaired } = await JsonlSessionLog.open(file);
    expect(repaired).toBe(true);

    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.trim().split('\n');
    // 半截行必须被彻底清除（否则每行都要能被解析）
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(raw).toContain('第三条消息');

    // 后续 append 仍能逐行正常解析
    await reopened.append({ type: 'assistant/message', content: '后续回复', toolCalls: [] });
    const after = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(after).toHaveLength(4);
    for (const line of after) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(reopened.getEvents()).toHaveLength(4);
  });

  it('自愈未闭合的 tool/call 并补齐 step/end 与 turn/end', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({ type: 'turn/start', turnId: 't1', prompt: 'p', source: 'user' });
    await log.append({ type: 'step/start', turnId: 't1', stepId: 's1', index: 0 });
    await log.append({
      type: 'tool/call',
      turnId: 't1',
      stepId: 's1',
      callId: 'call-1',
      name: 'bash',
      args: { cmd: 'ls' },
    });
    const { log: reopened } = await JsonlSessionLog.open(file);
    const types = reopened.getEvents().map((e) => e.type);
    expect(types).toContain('tool/result');
    expect(types).toContain('step/end');
    expect(types).toContain('turn/end');
    const result = reopened.getEvents().find((e) => e.type === 'tool/result');
    expect(result && 'isError' in result ? result.isError : null).toBe(true);
    expect(result && 'content' in result ? result.content : '').toContain('Interrupted');
  });

  it('P0-5 自愈 assistant/message 中缺少对应 tool/result 的 toolCalls', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({ type: 'turn/start', turnId: 't1', prompt: 'p', source: 'user' });
    await log.append({ type: 'step/start', turnId: 't1', stepId: 's1', index: 0 });
    await log.append({
      type: 'assistant/message',
      content: '',
      toolCalls: [{ id: 'c9', name: 'bash', args: { cmd: 'ls' } }],
    });

    const { log: reopened, repaired } = await JsonlSessionLog.open(file);
    expect(repaired).toBe(true);
    const result = reopened.getEvents().find((e) => e.type === 'tool/result');
    expect(result && 'callId' in result ? result.callId : null).toBe('c9');
    expect(result && 'content' in result ? result.content : '').toContain('Interrupted');

    // 补齐后不变量成立：每个 assistant.toolCalls 都有对应的 tool 结果
    const msgs = deriveModelMessages(reopened.getEvents());
    const toolIds = new Set(
      msgs.filter((m) => m.role === 'tool').map((m) => m.toolCallId),
    );
    for (const msg of msgs) {
      for (const call of msg.toolCalls ?? []) {
        expect(toolIds.has(call.id)).toBe(true);
      }
    }
  });

  it('自愈未闭合的 approval/asked', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({
      type: 'approval/asked',
      approvalId: 'a1',
      toolName: 'bash',
      title: 't',
      reason: 'danger',
      params: {},
    });
    const { log: reopened } = await JsonlSessionLog.open(file);
    const decided = reopened.getEvents().find((e) => e.type === 'approval/decided');
    expect(decided && 'decision' in decided ? decided.decision : null).toBe('unavailable');
  });
});

describe('SessionProjector', () => {
  it('deriveModelMessages 还原出符合协议的消息序列', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({ type: 'system/snapshot', content: 'SYS' });
    await log.append({ type: 'user/message', content: '帮我看看', source: 'user' });
    await log.append({
      type: 'assistant/message',
      content: '好的',
      toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }],
    });
    await log.append({
      type: 'tool/result',
      turnId: 't',
      stepId: 's',
      callId: 'c1',
      name: 'read_file',
      content: '文件内容',
      isError: false,
    });
    const msgs = deriveModelMessages(log.getEvents());
    expect(msgs[0]).toMatchObject({ role: 'system', content: 'SYS' });
    expect(msgs[1]).toMatchObject({ role: 'user', content: '帮我看看' });
    expect(msgs[2]?.toolCalls?.[0]?.name).toBe('read_file');
    expect(msgs[3]).toMatchObject({ role: 'tool', toolCallId: 'c1', content: '文件内容' });
  });

  it('context/compacted 之后只保留摘要与新消息', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({ type: 'user/message', content: '旧消息', source: 'user' });
    await log.append({ type: 'context/compacted', summary: '摘要内容', replacedMessages: 1 });
    await log.append({ type: 'user/message', content: '新消息', source: 'user' });
    const msgs = deriveModelMessages(log.getEvents());
    const joined = msgs.map((m) => m.content).join('|');
    expect(joined).toContain('摘要内容');
    expect(joined).toContain('新消息');
    expect(joined).not.toContain('旧消息');
  });

  it('projectSessionView 折叠出消息、工具步骤与当前状态', async () => {
    const file = tmpFile();
    const { log } = await JsonlSessionLog.open(file);
    await log.append({ type: 'session/created', mode: 'build', workspacePath: '/tmp/proj' });
    await log.append({ type: 'permission/change', preset: 'read-only' });
    await log.append({ type: 'user/message', content: '跑一下', source: 'user' });
    await log.append({
      type: 'assistant/message',
      content: '好的',
      toolCalls: [{ id: 'c1', name: 'bash', args: { cmd: 'ls' } }],
    });
    await log.append({
      type: 'tool/call',
      turnId: 't',
      stepId: 's',
      callId: 'c1',
      name: 'bash',
      args: { cmd: 'ls' },
    });
    await log.append({
      type: 'tool/result',
      turnId: 't',
      stepId: 's',
      callId: 'c1',
      name: 'bash',
      content: 'a.txt',
      isError: false,
      durationMs: 12,
    });
    const view = projectSessionView('s1', log.getEvents());
    expect(view.permissionPreset).toBe('read-only');
    expect(view.mode).toBe('build');
    expect(view.messages).toHaveLength(2);
    expect(view.messages[1]?.toolSteps[0]).toMatchObject({ name: 'bash', status: 'done' });
    expect(view.status).toBe('idle');
  });
});
