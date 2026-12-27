export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_JSON'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'SELF_TRANSFER_FORBIDDEN'
  | 'INVALID_WEBHOOK_SIGNATURE'
  | 'SYSTEM_ACCOUNT_OPERATION_FORBIDDEN'
  | 'ROUTE_NOT_FOUND'
  | 'ACCOUNT_NOT_FOUND'
  | 'TRANSACTION_NOT_FOUND'
  | 'OUTBOX_EVENT_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_REUSE_MISMATCH'
  | 'REQUEST_IN_FLIGHT_RETRY_LATER'
  | 'ALREADY_REVERSED'
  | 'CANNOT_DISPUTE_REVERSED_TX'
  | 'DISPUTE_NOT_ALLOWED'
  | 'INVALID_STATE_TRANSITION'
  | 'REVERSAL_NOT_ALLOWED'
  | 'INSUFFICIENT_FUNDS'
  | 'CURRENCY_MISMATCH'
  | 'INTERNAL_ERROR';

export interface ErrorResponseBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }

  public toJSON(): ErrorResponseBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
