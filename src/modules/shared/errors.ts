export type DomainErrorCode =
  | "INVALID_ARGUMENT"
  | "UNKNOWN_NODE"
  | "UNKNOWN_CLUSTER"
  | "AMBIGUOUS_SELECTOR"
  | "READONLY_NODE"
  | "CONFIG_INVALID"
  | "ARTIFACT_MISSING"
  | "LOG_FILES_NOT_FOUND"
  | "LOG_LEVELS_UNSUPPORTED"
  | "ENGINE_MISMATCH"
  | "INVALID_PRESET"
  | "APP_NOT_FOUND"
  | "DEVICE_NOT_FOUND"
  | "XML_INVALID"
  | "CONFIG_ERROR"
  | "AUTH_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "TRANSPORT_ERROR";

export interface DomainErrorOptions {
  hint?: string;
  retryWith?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly hint?: string;
  readonly retryWith?: Record<string, unknown>;
  readonly details?: Record<string, unknown>;

  constructor(code: DomainErrorCode, message: string, options: DomainErrorOptions = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.retryWith !== undefined) this.retryWith = options.retryWith;
    if (options.details !== undefined) this.details = options.details;
  }

  toPayload(): {
    code: DomainErrorCode;
    message: string;
    hint?: string;
    retryWith?: Record<string, unknown>;
    details?: Record<string, unknown>;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.retryWith !== undefined ? { retryWith: this.retryWith } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}
