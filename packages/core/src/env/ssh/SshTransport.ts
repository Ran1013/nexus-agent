import type { ExecCommandResult } from '../types.js';

export interface SshExecOptions {
  /** 通过 stdin 管道流式写入的内容（绝不作为命令行参数）。 */
  stdin?: Buffer | string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SshProbeResult {
  ok: boolean;
  uname?: string;
  remoteHome?: string;
  error?: string;
}

/**
 * SSH 传输层窄接口。
 *
 * 传输层只负责「把一条远端命令跑起来」，不关心路径语义与工具层。
 * 生产实现走系统 OpenSSH 客户端（`OpenSshTransport`），
 * 测试实现走本地回环（`LoopbackSshTransport`），二者 100% 可离线互换。
 */
export interface SshTransport {
  readonly profileId: string;
  /** 目标标签，如 `ubuntu@10.0.1.8:22`。 */
  readonly targetLabel: string;
  exec(remoteCommand: string, options?: SshExecOptions): Promise<ExecCommandResult>;
  probe(): Promise<SshProbeResult>;
  close?(): Promise<void>;
}
