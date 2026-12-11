import type { ApprovalDecision } from '@nexus/protocol';
import type { PluginRegistry } from '../plugins/PluginRegistry.js';
import type {
  ApprovalDecisionSource,
  ChannelAdapter,
  ChannelStatusSnapshot,
} from '../plugins/types.js';
import type { Session } from '../host/Session.js';
import type { PendingApproval } from '../approval/ApprovalService.js';

export interface ChannelManagerOptions {
  plugins: PluginRegistry;
  /** 通道状态变化时回调（宿主用于 SSE 广播）。 */
  onStatusChange?: (snapshot: ChannelStatusSnapshot) => void;
}

/**
 * 通道管理器：聚合插件注册的全部 `ChannelAdapter`，统一桥接会话事件、
 * 审批生命周期、Cron 完成与 `/goal` 状态变化到已注册的通道。
 *
 * **安全红线**：所有对外通知一律 try/catch 隔离，
 * 任何外部网络异常绝不影响本地内核主循环。
 */
export class ChannelManager {
  private readonly plugins: PluginRegistry;
  private readonly onStatusChange?: (snapshot: ChannelStatusSnapshot) => void;
  private started = false;

  constructor(options: ChannelManagerOptions) {
    this.plugins = options.plugins;
    this.onStatusChange = options.onStatusChange;
  }

  /** 全部已注册通道。 */
  list(): ChannelAdapter[] {
    return this.plugins.getChannels();
  }

  /** 启动全部通道（未实现 start 的通道自动跳过）。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const adapter of this.list()) {
      if (!adapter.start) continue;
      try {
        await adapter.start();
      } catch (err) {
        this.reportError(adapter, err);
      }
    }
  }

  /** 停止全部通道。 */
  async stop(): Promise<void> {
    this.started = false;
    for (const adapter of this.list()) {
      if (!adapter.stop) continue;
      try {
        await adapter.stop();
      } catch (err) {
        this.reportError(adapter, err);
      }
    }
  }

  /** 热重载指定通道（或全部通道）。 */
  async reload(id?: string): Promise<void> {
    for (const adapter of this.list()) {
      if (id && adapter.id !== id) continue;
      try {
        // 通道实现了自己的 reload 时**只**调用 reload（它内部已含 stop + start）；
        // 否则才走 stop + start。缺 else 会导致 reload 后重复调用 start()。
        if (adapter.reload) {
          await adapter.reload();
        } else {
          if (adapter.stop) await adapter.stop();
          if (adapter.start) await adapter.start();
        }
      } catch (err) {
        this.reportError(adapter, err);
      }
    }
  }

  /** 全部通道的运行态。 */
  listStatuses(): ChannelStatusSnapshot[] {
    return this.list().map((adapter) => this.snapshotOf(adapter));
  }

  private snapshotOf(adapter: ChannelAdapter): ChannelStatusSnapshot {
    try {
      if (adapter.status) return adapter.status();
    } catch {
      /* 状态查询失败时退化为 disabled，不影响其他通道 */
    }
    return {
      id: adapter.id,
      enabled: false,
      state: 'disabled',
      lastConnectedAt: null,
      lastError: null,
      boundSessions: 0,
      recentRejectedSenders: [],
    };
  }

  /** 向指定通道推送审批请求。 */
  async notifyApprovalAsked(
    channelId: string,
    ctx: { session: Session; pending: PendingApproval },
  ): Promise<void> {
    for (const adapter of this.list()) {
      if (adapter.id !== channelId || !adapter.onApprovalAsked) continue;
      try {
        await adapter.onApprovalAsked(ctx);
      } catch (err) {
        this.reportError(adapter, err);
      }
    }
  }

  /** 向全部通道广播审批裁决结果。 */
  async notifyApprovalDecided(ctx: {
    session: Session;
    approvalId: string;
    decision: ApprovalDecision;
    note?: string;
    source?: ApprovalDecisionSource;
  }): Promise<void> {
    for (const adapter of this.list()) {
      if (!adapter.onApprovalDecided) continue;
      try {
        await adapter.onApprovalDecided(ctx);
      } catch (err) {
        this.reportError(adapter, err);
      }
    }
  }

  /** 向全部通道广播轮次完成事件。 */
  async notifyTurnCompleted(ctx: {
    session: Session;
    turnId: string;
    source: 'user' | 'goal' | 'cron' | 'plugin';
    reason: string;
    assistantText: string;
    originChannel?: string;
  }): Promise<void> {
    for (const adapter of this.list()) {
      if (!adapter.onTurnCompleted) continue;
      try {
        await adapter.onTurnCompleted(ctx);
      } catch (err) {
        this.reportError(adapter, err);
      }
    }
  }

  /** 广播通道状态变化。 */
  emitStatus(snapshot: ChannelStatusSnapshot): void {
    try {
      this.onStatusChange?.(snapshot);
    } catch {
      /* 状态回调失败绝不影响内核 */
    }
  }

  private reportError(adapter: ChannelAdapter, err: unknown): void {
    const snapshot = this.snapshotOf(adapter);
    this.emitStatus({
      ...snapshot,
      state: 'error',
      lastError: (err as Error).message,
    });
  }
}
