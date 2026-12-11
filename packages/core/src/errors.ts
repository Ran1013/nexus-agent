/**
 * 内核错误分类：让 HTTP 层能把「语义明确的失败」映射到正确的状态码，
 * 而不是统统落到 500。
 *
 * - ValidationError → HTTP 400（参数校验失败 / MemoryGuard 拦截 / 重复处理）
 * - NotFoundError   → HTTP 404（草稿 / 快照 / 资源不存在）
 * - ConflictError   → HTTP 409（状态冲突，当前统一按 400 语义使用时可改）
 */
export type NexusErrorStatus = 400 | 404 | 409;

export class NexusError extends Error {
  readonly status: NexusErrorStatus;

  constructor(message: string, status: NexusErrorStatus) {
    super(message);
    this.name = 'NexusError';
    this.status = status;
  }
}

/** 参数校验失败 / 安全校验拦截 / 非法状态操作。 */
export class ValidationError extends NexusError {
  constructor(message: string) {
    super(message, 400);
    this.name = 'ValidationError';
  }
}

/** 资源不存在。 */
export class NotFoundError extends NexusError {
  constructor(message: string) {
    super(message, 404);
    this.name = 'NotFoundError';
  }
}

/** 状态冲突（草稿已被处理等）。 */
export class ConflictError extends NexusError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'ConflictError';
  }
}
