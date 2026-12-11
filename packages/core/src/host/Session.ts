import { EventEmitter } from 'node:events';
import type {
  PermissionPreset,
  RuntimeStreamEvent,
  SessionBudgetSnapshot,
  SessionEnvironment,
  SessionEvent,
  SessionView,
} from '@nexus/protocol';
import { projectSessionView } from '../session/SessionProjector.js';
import type { JsonlSessionLog, NewEventInput } from '../session/JsonlSessionLog.js';

export interface SessionOptions {
  id: string;
  mode: 'chat' | 'build';
  workspaceRoot: string;
  stateRoot: string;
  log: JsonlSessionLog;
  events: SessionEvent[];
  permissionPreset: PermissionPreset;
  providerId: string | null;
  modelId: string | null;
  title?: string;
  parentSessionId?: string;
  /** V4：会话绑定的执行环境（本地 / 远程 SSH）。 */
  environment?: SessionEnvironment;
}

/**
 * 会话运行时：日志 + 状态 + 实时事件总线。
 * 任何发给模型的内容都必须先落盘，日志是唯一事实源。
 */
export class Session {
  readonly id: string;
  readonly mode: 'chat' | 'build';
  readonly workspaceRoot: string;
  readonly stateRoot: string;
  readonly log: JsonlSessionLog;
  readonly events: SessionEvent[];
  readonly parentSessionId?: string;
  /** V4：会话绑定的执行环境。 */
  readonly environment: SessionEnvironment;

  permissionPreset: PermissionPreset;
  /** plan 模式下写操作被网关硬拦截。 */
  planMode: 'plan' | 'execute';
  providerId: string | null;
  modelId: string | null;
  title: string;
  /** V5：本会话预算快照提供者（由宿主注入，投影进会话视图）。 */
  usageSnapshotProvider?: () => SessionBudgetSnapshot | undefined;

  private readonly emitter = new EventEmitter();

  constructor(options: SessionOptions) {
    this.id = options.id;
    this.mode = options.mode;
    this.workspaceRoot = options.workspaceRoot;
    this.stateRoot = options.stateRoot;
    this.log = options.log;
    this.events = options.events;
    this.permissionPreset = options.permissionPreset;
    this.planMode = 'execute';
    this.providerId = options.providerId;
    this.modelId = options.modelId;
    this.title = options.title ?? '新会话';
    this.parentSessionId = options.parentSessionId;
    this.environment = options.environment ?? { kind: 'local' };
    this.emitter.setMaxListeners(200);
  }

  /** 订阅实时流事件（SSE 广播）。 */
  subscribe(listener: (event: RuntimeStreamEvent) => void): () => void {
    this.emitter.on('runtime', listener);
    return () => this.emitter.off('runtime', listener);
  }

  emitRuntime(event: RuntimeStreamEvent): void {
    this.emitter.emit('runtime', event);
  }

  /** 追加持久化事件并同步到内存事件列表。 */
  async append(event: NewEventInput): Promise<SessionEvent> {
    const persisted = await this.log.append(event);
    this.events.push(persisted);
    return persisted;
  }

  view(): SessionView {
    return projectSessionView(this.id, this.events, {
      usageSummary: this.usageSnapshotProvider?.(),
    });
  }
}
