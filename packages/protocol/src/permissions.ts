import { z } from 'zod';

/** 三档权限预设。 */
export const PermissionPresetSchema = z.enum([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
export type PermissionPreset = z.infer<typeof PermissionPresetSchema>;

export const PERMISSION_PRESET_LABELS: Record<PermissionPreset, string> = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全访问',
};

/** 审批决定。`allowed-once` 仅放行当前这一次调用，不改变会话预设。 */
export const ApprovalDecisionSchema = z.enum([
  'allowed-once',
  'rejected',
  'cancelled',
  'unavailable',
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalRequestSchema = z.object({
  approvalId: z.string(),
  toolName: z.string(),
  title: z.string(),
  detail: z.string().default(''),
  reason: z.string(),
  target: z.string().optional(),
  params: z.record(z.unknown()).default({}),
  createdAt: z.string(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/** 审批策略：会话可询问用户，子 Agent 固定 never。 */
export const ApprovalPolicySchema = z.enum(['ask', 'never', 'auto-allow']);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;

export const PlanPhaseSchema = z.enum(['active', 'reviewing', 'off']);
export type PlanPhase = z.infer<typeof PlanPhaseSchema>;

export const PlanStateSchema = z.object({
  phase: PlanPhaseSchema.default('off'),
  title: z.string().optional(),
  markdownPlan: z.string().optional(),
  feedback: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type PlanState = z.infer<typeof PlanStateSchema>;

export const GoalPhaseSchema = z.enum(['active', 'paused', 'blocked', 'complete']);
export type GoalPhase = z.infer<typeof GoalPhaseSchema>;

export const GoalActivationSchema = z.enum(['armed', 'disarmed']);
export type GoalActivation = z.infer<typeof GoalActivationSchema>;

export const GoalStateSchema = z.object({
  phase: GoalPhaseSchema.default('complete'),
  goal: z.string().default(''),
  summary: z.string().optional(),
  roundsStarted: z.number().int().default(0),
  maxRounds: z.number().int().default(50),
  /** 仅内存态：重启后一律 disarmed，需用户 /goal resume 才会继续。 */
  activation: GoalActivationSchema.default('disarmed'),
  revision: z.number().int().default(0),
});
export type GoalState = z.infer<typeof GoalStateSchema>;

/** 工具网关对某次调用的判定结果。 */
export const ToolGateDecisionSchema = z.enum([
  'allow',
  'require-approval',
  'deny',
]);
export type ToolGateDecision = z.infer<typeof ToolGateDecisionSchema>;
