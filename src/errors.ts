export type ErrorCode =
  | "INVALID_INPUT"
  | "INVALID_CURSOR"
  | "UNSUPPORTED"
  | "NOT_FOUND"
  | "DELETED"
  | "PRIVATE"
  | "UNAVAILABLE"
  | "UPSTREAM_AUTH"
  | "UPSTREAM_PERMISSION"
  | "UPSTREAM_RESTRICTED"
  | "RATE_LIMITED"
  | "BUSY"
  | "TIMEOUT"
  | "UPSTREAM_FAILURE"
  | "UPSTREAM_SCHEMA"
  | "INTERNAL";

export class ThreadsError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export function unsupported(message: string): never {
  throw new ThreadsError("UNSUPPORTED", message);
}
