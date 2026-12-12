import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CronRunRecord } from '@nexus/protocol';
import { nexusPaths, type NexusPaths } from '../paths.js';

export interface CronRunStoreOptions {
  stateRoot: string;
  /** 单任务最多保留的运行记录条数（默认 200）。 */
  maxRecordsPerTask?: number;
}

export interface CronRunPage {
  taskId: string;
  records: CronRunRecord[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * 任务 id 的文件名安全化：只保留安全字符，杜绝路径穿越。
 *
 * 点号也一并去掉：`..` 必须在**字符级**就消失，
 * 否则 `../../etc/passwd` 会变成 `.._.._etc_passwd` 这种仍含 `..` 的名字。
 */
export function safeTaskFileName(taskId: string): string {
  const cleaned = taskId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'unknown';
}

/**
 * V10：Cron 运行历史仓库（JSONL 持久化）。
 *
 * 铁律：
 * - 每个任务一个文件：`<stateRoot>/cron/runs/<taskId>.jsonl`；
 * - 文件权限 0600（运行记录含用户工作内容，绝不放开给同机其他用户）；
 * - 单任务最多保留最新 200 条，超出时整文件原子重写；
 * - 读取按时间倒序分页（最新在前）。
 */
export class CronRunStore {
  readonly stateRoot: string;
  readonly paths: NexusPaths;
  private readonly maxRecords: number;
  /** 同一任务的追加串行化（避免并发写交错出半截行）。 */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(options: CronRunStoreOptions) {
    this.stateRoot = path.resolve(options.stateRoot);
    this.paths = nexusPaths(this.stateRoot);
    this.maxRecords = options.maxRecordsPerTask ?? 200;
  }

  /** 某任务的运行记录文件路径。 */
  fileFor(taskId: string): string {
    return path.join(this.paths.cronRunsDir, `${safeTaskFileName(taskId)}.jsonl`);
  }

  /** 追加一条运行记录。 */
  async append(record: CronRunRecord): Promise<CronRunRecord> {
    const taskId = record.taskId;
    const run = async (): Promise<CronRunRecord> => {
      const file = this.fileFor(taskId);
      await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const line = `${JSON.stringify(record)}\n`;
      await fsp.appendFile(file, line, { mode: 0o600 });
      await fsp.chmod(file, 0o600).catch(() => undefined);
      await this.prune(file);
      return record;
    };
    const task = this.chains.get(taskId) ?? Promise.resolve();
    const next = task.then(run, run);
    this.chains.set(
      taskId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** 读取某任务的全部运行记录（按时间倒序，最新在前）。 */
  async list(taskId: string): Promise<CronRunRecord[]> {
    const raw = await fsp.readFile(this.fileFor(taskId), 'utf8').catch(() => '');
    const out: CronRunRecord[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as CronRunRecord);
      } catch {
        /* 忽略损坏行（半截 JSON），绝不因此让整个列表失败 */
      }
    }
    out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
    return out;
  }

  /** 分页读取运行记录（倒序）。 */
  async page(taskId: string, options: { limit?: number; offset?: number } = {}): Promise<CronRunPage> {
    const all = await this.list(taskId);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    return {
      taskId,
      records: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    };
  }

  /** 全部任务 id（由已存在的运行记录文件推断）。 */
  async listTaskIds(): Promise<string[]> {
    const entries = await fsp.readdir(this.paths.cronRunsDir).catch(() => [] as string[]);
    return entries
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.replace(/\.jsonl$/, ''))
      .sort();
  }

  /** 生成一条新的运行记录骨架（调用方补齐状态字段）。 */
  static newRecord(input: {
    taskId: string;
    triggerSource: CronRunRecord['triggerSource'];
    startedAt?: string;
    sessionId?: string | null;
  }): CronRunRecord {
    const startedAt = input.startedAt ?? new Date().toISOString();
    return {
      runId: randomUUID(),
      taskId: input.taskId,
      triggerSource: input.triggerSource,
      startedAt,
      finishedAt: startedAt,
      durationMs: 0,
      status: 'success',
      attempts: 1,
      sessionId: input.sessionId ?? null,
      summary: '',
      deliveredTo: 'none',
      deliveryRef: null,
      error: null,
    };
  }

  /** 超出上限时整文件原子重写（只保留最新 N 条）。 */
  private async prune(file: string): Promise<void> {
    const raw = await fsp.readFile(file, 'utf8').catch(() => '');
    if (!raw) return;
    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    if (lines.length <= this.maxRecords) return;
    const keep = lines.slice(lines.length - this.maxRecords);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, `${keep.join('\n')}\n`, { mode: 0o600 });
    await fsp.rename(tmp, file);
    await fsp.chmod(file, 0o600).catch(() => undefined);
  }
}
