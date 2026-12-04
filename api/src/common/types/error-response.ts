/**
 * Stable, machine-readable error codes returned alongside the HTTP status.
 *
 * The status code alone is often ambiguous: a 409 can mean "job is not
 * cancellable" or "your lease is gone". Clients, including the Go worker, can
 * branch on `code` without parsing prose.
 */
export enum ErrorCode {
  ValidationError = 'VALIDATION_ERROR',
  Unauthenticated = 'UNAUTHENTICATED',
  InvalidCredentials = 'INVALID_CREDENTIALS',
  AccountDisabled = 'ACCOUNT_DISABLED',
  Forbidden = 'FORBIDDEN',
  NotFound = 'NOT_FOUND',
  Conflict = 'CONFLICT',
  LeaseLost = 'LEASE_LOST',
  AttemptMismatch = 'ATTEMPT_MISMATCH',
  InvalidState = 'INVALID_STATE',
  PayloadTooLarge = 'PAYLOAD_TOO_LARGE',
  RateLimited = 'RATE_LIMITED',
  ImageNotAllowed = 'IMAGE_NOT_ALLOWED',
  WorkerNotApproved = 'WORKER_NOT_APPROVED',
  WorkerNotEligible = 'WORKER_NOT_ELIGIBLE',
  DatabaseError = 'DATABASE_ERROR',
  InternalError = 'INTERNAL_ERROR',
}

/**
 * One field-level validation problem.
 *
 * Mirrors the documented error envelope so a form can highlight the offending
 * input instead of displaying a single opaque message.
 */
export interface ValidationErrorDetail {
  field: string;
  message: string;
}

/**
 * The single error response shape used by every endpoint.
 *
 * Constructed by `AllExceptionsFilter` (see common/filters). Keeping one shape
 * means clients need a single error-handling path.
 */
export interface ErrorResponseBody {
  statusCode: number;
  code: ErrorCode;
  message: string;
  details?: ValidationErrorDetail[];
  /** Only present outside production, where it aids local debugging. */
  stack?: string;
}
