import { z } from 'zod';

/**
 * V4：远程 SSH 主机档案协议。
 *
 * 安全红线：
 * - `privateKey`（粘贴的 PEM 私钥）在磁盘上必须以 `nx1:` 密文存储；
 * - 对外视图 `SshProfileView` **绝不**包含明文私钥，只暴露
 *   `hasPrivateKey` 与 `maskedPrivateKey`。
 */

/** 免交互认证模式。 */
export const SshAuthModeSchema = z.enum(['keyFile', 'pastedKey', 'agent']);
export type SshAuthMode = z.infer<typeof SshAuthModeSchema>;

export const SshProfileSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().optional(),
  authMode: SshAuthModeSchema.default('agent'),
  /** authMode === 'keyFile' 时本机私钥路径（如 ~/.ssh/id_ed25519）。 */
  keyFilePath: z.string().optional(),
  /** authMode === 'pastedKey' 时的 PEM 私钥（落盘强制 nx1:... 密文）。 */
  privateKey: z.string().optional(),
  /** 新建绑定该主机的 Build 会话时默认打开的远端工作区路径。 */
  defaultWorkspacePath: z.string().default('~'),
  connectTimeoutSec: z.number().int().min(3).max(120).default(15),
});
export type SshProfile = z.infer<typeof SshProfileSchema>;

/** 对外脱敏视图：绝不返回明文 privateKey。 */
export const SshProfileViewSchema = SshProfileSchema.omit({ privateKey: true }).extend({
  hasPrivateKey: z.boolean(),
  maskedPrivateKey: z.string().nullable(),
});
export type SshProfileView = z.infer<typeof SshProfileViewSchema>;

/** SSH 主机档案列表响应。 */
export const SshProfileListResponseSchema = z.object({
  profiles: z.array(SshProfileViewSchema).default([]),
});
export type SshProfileListResponse = z.infer<typeof SshProfileListResponseSchema>;

/** SSH 连接探测结果。 */
export const SshProbeResultSchema = z.object({
  ok: z.boolean(),
  uname: z.string().optional(),
  remoteHome: z.string().optional(),
  error: z.string().optional(),
});
export type SshProbeResult = z.infer<typeof SshProbeResultSchema>;

/**
 * 会话级执行环境绑定。
 *
 * 历史 V1–V3 会话的 log.jsonl 里没有 environment 字段，
 * Zod `.default({ kind: 'local' })` 会自动把它们兼容为本地会话。
 */
export const SessionEnvironmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  z.object({
    kind: z.literal('ssh'),
    profileId: z.string(),
    label: z.string().optional(),
  }),
]);
export type SessionEnvironment = z.infer<typeof SessionEnvironmentSchema>;
