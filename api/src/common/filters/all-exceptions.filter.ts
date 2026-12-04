import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';
import { ErrorCode, ErrorResponseBody, ValidationErrorDetail } from '../types/error-response';

/**
 * Converts every thrown error into the one documented response envelope.
 *
 * Three groups are handled:
 *   1. `HttpException` from Nest itself or from `common/exceptions` helpers.
 *   2. Prisma errors that have a meaningful HTTP equivalent (unique violation,
 *      missing record, constraint violation).
 *   3. Anything else, which becomes a 500 with the detail removed.
 *
 * The filter never returns a 200 for a failure, and it never leaks a stack trace
 * or an internal message in production, because both can disclose schema details
 * or file paths.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  constructor(private readonly exposeDetails: boolean) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<Request>();

    const body = this.toErrorBody(exception, request);

    // Server-side faults are logged in full; client mistakes are not, because
    // they would flood the log under a malformed client or a fuzzing attempt.
    if (body.statusCode >= HttpStatus.INTERNAL_SERVER_ERROR) {
      const error = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(
        `${request.method} ${request.url} -> ${body.statusCode} ${body.code}: ${error.message}`,
        error.stack,
      );
    }

    response.status(body.statusCode).json(body);
  }

  private toErrorBody(exception: unknown, request: Request): ErrorResponseBody {
    if (exception instanceof HttpException) {
      return this.fromHttpException(exception);
    }

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return this.fromPrismaError(exception, request);
    }

    // A malformed JSON body is thrown by body-parser, not as an HttpException,
    // but still represents a client error.
    if (exception instanceof SyntaxError && 'body' in exception) {
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        code: ErrorCode.ValidationError,
        message: 'Request body is not valid JSON',
      };
    }

    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ErrorCode.InternalError,
      message: 'An unexpected error occurred',
      stack: this.exposeDetails && exception instanceof Error ? exception.stack : undefined,
    };
  }

  private fromHttpException(exception: HttpException): ErrorResponseBody {
    const statusCode = exception.getStatus();
    const payload = exception.getResponse();

    if (typeof payload === 'string') {
      return { statusCode, code: codeForStatus(statusCode), message: payload };
    }

    const record = payload as Record<string, unknown>;
    const rawMessage = record.message;

    // Nest's ValidationPipe reports an array of messages; the custom exception
    // classes in this project report a `details` array instead.
    const details = extractDetails(record);
    const message =
      typeof rawMessage === 'string'
        ? rawMessage
        : Array.isArray(rawMessage)
          ? 'Request validation failed'
          : exception.message;

    const code =
      typeof record.code === 'string' ? (record.code as ErrorCode) : codeForStatus(statusCode);

    return {
      statusCode,
      code,
      message,
      details: details.length > 0 ? details : undefined,
    };
  }

  private fromPrismaError(
    exception: Prisma.PrismaClientKnownRequestError,
    request: Request,
  ): ErrorResponseBody {
    switch (exception.code) {
      case 'P2002': {
        // Unique constraint. The target column is surfaced as a field detail so
        // the caller learns which value clashed without revealing table names.
        const target = formatTarget(exception.meta?.target);
        return {
          statusCode: HttpStatus.CONFLICT,
          code: ErrorCode.Conflict,
          message: target
            ? `A record with this ${target} already exists`
            : 'A duplicate record exists',
          details: target
            ? [{ field: target, message: 'This value is already in use' }]
            : undefined,
        };
      }
      case 'P2025':
        return {
          statusCode: HttpStatus.NOT_FOUND,
          code: ErrorCode.NotFound,
          message: 'The requested record does not exist',
        };
      case 'P2003':
        return {
          statusCode: HttpStatus.CONFLICT,
          code: ErrorCode.Conflict,
          message: 'The operation references a record that does not exist',
        };
      case 'P2004':
        // A CHECK constraint fired. This means application validation and the
        // database disagreed, which is a bug worth logging loudly.
        this.logger.error(
          `Database constraint rejected ${request.method} ${request.url}: ${exception.message}`,
        );
        return {
          statusCode: HttpStatus.BAD_REQUEST,
          code: ErrorCode.ValidationError,
          message: 'The request violates a database constraint',
        };
      default:
        this.logger.error(`Unhandled Prisma error ${exception.code}: ${exception.message}`);
        return {
          statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
          code: ErrorCode.DatabaseError,
          message: 'A database error occurred',
        };
    }
  }
}

/**
 * Derives a default error code from the HTTP status.
 *
 * Explicit `code` values set by the project's exception helpers take
 * precedence; this is only the fallback for errors thrown by Nest internals.
 */
function codeForStatus(statusCode: number): ErrorCode {
  switch (statusCode) {
    case HttpStatus.BAD_REQUEST:
      return ErrorCode.ValidationError;
    case HttpStatus.UNAUTHORIZED:
      return ErrorCode.Unauthenticated;
    case HttpStatus.FORBIDDEN:
      return ErrorCode.Forbidden;
    case HttpStatus.NOT_FOUND:
      return ErrorCode.NotFound;
    case HttpStatus.CONFLICT:
      return ErrorCode.Conflict;
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return ErrorCode.PayloadTooLarge;
    case HttpStatus.TOO_MANY_REQUESTS:
      return ErrorCode.RateLimited;
    default:
      return ErrorCode.InternalError;
  }
}

/**
 * Normalises the many shapes a validation failure can take into the documented
 * `details` array.
 */
function extractDetails(record: Record<string, unknown>): ValidationErrorDetail[] {
  const provided = record.details;
  if (Array.isArray(provided)) {
    return provided.filter(
      (item): item is ValidationErrorDetail =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as ValidationErrorDetail).field === 'string' &&
        typeof (item as ValidationErrorDetail).message === 'string',
    );
  }

  // Nest's ValidationPipe produces `message: string[]` with entries such as
  // "cpu must not be greater than 4". The property name is the first word.
  const message = record.message;
  if (Array.isArray(message)) {
    return message
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => {
        const [firstWord, ...rest] = entry.split(' ');
        return {
          field: rest.length > 0 ? (firstWord ?? 'request') : 'request',
          message: entry,
        };
      });
  }

  return [];
}

/** Renders Prisma's `meta.target`, which may be a string or a string array. */
function formatTarget(target: unknown): string | undefined {
  if (typeof target === 'string') {
    return target;
  }
  if (Array.isArray(target) && target.every((item) => typeof item === 'string')) {
    return target.join(', ');
  }
  return undefined;
}
