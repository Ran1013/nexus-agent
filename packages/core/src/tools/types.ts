import type { PermissionPreset } from '@nexus/protocol';
import type { ExecutionEnvironment } from '../env/types.js';
import type { PathFence } from '../sandbox/PathFence.js';
import type { ApprovalService } from '../approval/ApprovalService.js';
import type { QuestionService } from '../approval/QuestionService.js';
import type { PlanMode } from '../plan/PlanMode.js';
import type { SkillLoader } from '../skills/SkillLoader.js';
import type { SubagentManager } from '../subagent/SubagentManager.js';
import type { GoalDriver } from '../goal/GoalDriver.js';
import type { Session } from '../host/Session.js';
import type { CheckpointManager } from '../checkpoints/CheckpointManager.js';
import type { AttachmentStore } from '../attachments/AttachmentStore.js';
import type { KnowledgeStore } from '../knowledge/KnowledgeStore.js';
import type { FeishuDocService } from '../channels/feishu/FeishuDocService.js';
import type { BrowserSessionManager } from '../browser/BrowserSessionManager.js';

export class ToolDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolDeniedError';
  }
}

export interface ToolGuards {
  /** 读取路径的守卫（敏感区需一次性批准）。 */
  allowRead(absPath: string): Promise<void>;
  /** 写入路径的守卫。 */
  allowWrite(absPath: string): Promise<void>;
  /**
   * 执行 shell 命令的守卫（高危命令需一次性批准）。
   * 返回值 `escalated` 表示本次执行经过了用户的 `allowed-once` 提权。
   */
  allowCommand(cmd: string): Promise<CommandGuardVerdict>;
}

export interface CommandGuardVerdict {
  /** 本次命令是否经过用户一次性批准提权。 */
  escalated: boolean;
}

export interface ToolContext {
  /** 所属会话（工具需要读取会话级状态时使用）。 */
  session: Session;
  env: ExecutionEnvironment;
  fence: PathFence;
  guards: ToolGuards;
  approval: ApprovalService;
  questions: QuestionService;
  sessionId: string;
  workspaceRoot: string;
  stateRoot: string;
  spillDir: string;
  permissionPreset: PermissionPreset;
  /** plan 模式下写操作被硬拦截。 */
  mode: 'plan' | 'execute';
  /** /plan 模式控制器（仅顶层会话注入）。 */
  plan?: PlanMode;
  /** 技能加载器。 */
  skills?: SkillLoader;
  /** 子 Agent 管理器。 */
  subagents?: SubagentManager;
  /** Goal 自动续跑驱动。 */
  goal?: GoalDriver;
  /** 子 Agent 嵌套深度，0 表示顶层会话。 */
  depth: number;
  signal: AbortSignal;
  /** macOS sandbox-exec 是否可用（可用时 bash 自动套 Seatbelt profile）。 */
  seatbeltAvailable?: boolean;
  /** V4：零侵入快照管理器（写操作前惰性拍取检查点）。 */
  checkpoints?: CheckpointManager;
  /** V6：附件仓库（供 `read_attachment` 工具读取文档提取文本）。 */
  attachmentStore?: AttachmentStore;
  /** V7：离线知识库（供 `kb_list` / `kb_search` 工具检索）。 */
  knowledgeStore?: KnowledgeStore;
  /** V8：飞书云文档服务（供 `feishu_doc_*` 工具读取 / 导入云端文档）。 */
  feishuDocs?: FeishuDocService;
  /** V9：浏览器会话管理器（供 `browser_*` 工具驱动 CDP）。 */
  browser?: BrowserSessionManager;
  /** V4：当前轮次 id（同一轮最多产生一个检查点）。 */
  turnId?: string;
  onProgress?: (detail: string) => void;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  spillPath?: string;
  metadata?: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema（OpenAI function parameters 形态）。 */
  parameters: Record<string, unknown>;
  /** 是否为只读工具（不受写权限约束）。 */
  readOnly: boolean;
  /** 是否会修改外部状态（plan 模式下被拦截）。 */
  mutates: boolean;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}
