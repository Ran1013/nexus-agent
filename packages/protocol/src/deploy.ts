import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* V11：原生守护进程服务安装器                                          */
/* ------------------------------------------------------------------ */

/** 守护进程服务目标平台。 */
export const DaemonServicePlatformSchema = z.enum(['darwin', 'linux']);
export type DaemonServicePlatform = z.infer<typeof DaemonServicePlatformSchema>;

/**
 * 守护进程服务描述。
 *
 * 全部字段均为纯数据，由 `ServiceGenerator` 渲染成 plist / systemd unit；
 * 生成器绝不调用真实 `launchctl` / `systemctl`。
 */
export const DaemonServiceSpecSchema = z.object({
  /** 服务名（darwin 下作为 LaunchAgent Label 的后缀）。 */
  name: z.string().min(1),
  /** 可执行文件绝对路径。 */
  executable: z.string().min(1),
  /** 启动参数（逐项独立转义，绝不拼接成 shell 字符串）。 */
  args: z.array(z.string()).default([]),
  /** 守护进程工作目录。 */
  workingDirectory: z.string().optional(),
  /** 环境变量（key 不允许包含控制字符）。 */
  env: z.record(z.string()).default({}),
  /** 日志目录（stdout / stderr 各自落盘）。 */
  logDirectory: z.string().optional(),
  /** 状态目录（NEXUS_HOME）。 */
  stateRoot: z.string().optional(),
  /** 监听端口（写入环境变量 PORT）。 */
  port: z.number().int().positive().optional(),
});
export type DaemonServiceSpec = z.infer<typeof DaemonServiceSpecSchema>;

/** 服务安装状态。 */
export const DaemonServiceStatusSchema = z.object({
  platform: DaemonServicePlatformSchema,
  /** 服务文件绝对路径。 */
  filePath: z.string(),
  /** 文件是否已存在。 */
  installed: z.boolean(),
  /** 是否为 dry-run 预览（未落盘）。 */
  dryRun: z.boolean().default(false),
  /** 安装 / 预览时生成的内容。 */
  content: z.string(),
});
export type DaemonServiceStatus = z.infer<typeof DaemonServiceStatusSchema>;
