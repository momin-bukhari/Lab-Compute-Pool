import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { ErrorCode } from '../types/error-response';

/**
 * Semantic exception helpers.
 *
 * They exist so a service can say "this is a lease conflict" instead of "this is
 * a 409", which keeps the error code consistent across the codebase and makes
 * the worker-facing contract explicit. Each helper produces the same envelope
 * that `AllExceptionsFilter` renders.
 */

export class ResourceNotFoundException extends NotFoundException {
  constructor(message = 'The requested resource does not exist') {
    super({ statusCode: HttpStatus.NOT_FOUND, code: ErrorCode.NotFound, message });
  }
}

/**
 * Used when an authenticated student requests a resource owned by someone else.
 *
 * The response is 404 rather than 403 on purpose: telling a caller that a job
 * exists but belongs to another student already discloses that the identifier is
 * valid. Answering "not found" reveals nothing.
 */
export class ResourceNotVisibleException extends NotFoundException {
  constructor(message = 'The requested resource does not exist') {
    super({ statusCode: HttpStatus.NOT_FOUND, code: ErrorCode.NotFound, message });
  }
}

export class InsufficientRoleException extends ForbiddenException {
  constructor(message = 'This operation requires administrator privileges') {
    super({ statusCode: HttpStatus.FORBIDDEN, code: ErrorCode.Forbidden, message });
  }
}

/**
 * A state machine violation: the requested transition is not legal from the
 * current state (for example cancelling a job that already finished).
 */
export class StateConflictException extends ConflictException {
  constructor(message: string) {
    super({ statusCode: HttpStatus.CONFLICT, code: ErrorCode.InvalidState, message });
  }
}

/**
 * The presented attempt is not the current one for this job.
 *
 * The Go worker treats 409 on the job heartbeat as "stop reporting this
 * attempt" (see worker/internal/report/reporter.go and DR-9), so this helper is
 * what produces that behaviour.
 */
export class AttemptMismatchException extends ConflictException {
  constructor(message = 'This attempt is no longer active for the job') {
    super({ statusCode: HttpStatus.CONFLICT, code: ErrorCode.AttemptMismatch, message });
  }
}

/**
 * The caller does not hold the job's active lease.
 *
 * Returned by lease renewal, event ingestion and completion when the lease
 * expired or moved to another machine.
 */
export class LeaseLostException extends ConflictException {
  constructor(message = 'The job lease is no longer held by this worker') {
    super({ statusCode: HttpStatus.CONFLICT, code: ErrorCode.LeaseLost, message });
  }
}

export class ImageNotAllowedException extends ConflictException {
  constructor(message = 'The requested image is not on the approved list') {
    super({ statusCode: HttpStatus.CONFLICT, code: ErrorCode.ImageNotAllowed, message });
  }
}

export class WorkerNotApprovedException extends ForbiddenException {
  constructor(message = 'This worker is not approved to claim jobs') {
    super({ statusCode: HttpStatus.FORBIDDEN, code: ErrorCode.WorkerNotApproved, message });
  }
}
