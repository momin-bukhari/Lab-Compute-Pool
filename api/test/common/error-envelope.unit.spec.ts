import { HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter';
import { ErrorCode } from '../../src/common/types/error-response';
import {
  AttemptMismatchException,
  ImageNotAllowedException,
  LeaseLostException,
  ResourceNotVisibleException,
  StateConflictException,
} from '../../src/common/exceptions/domain.exceptions';

/**
 * Unit tests for the global exception filter.
 *
 * The filter is the only place that decides the shape of an error response, so a
 * mistake here affects every endpoint and could leak internals. The tests drive
 * it with the exception types the codebase actually throws and assert the
 * documented envelope, including that production responses never carry a stack.
 */

/** Minimal ArgumentsHost double that records the response the filter writes. */
function makeHost() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const response = { status };

  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ method: 'GET', url: '/jobs/abc' }),
    }),
  };

  return { host: host as never, status, json };
}

describe('AllExceptionsFilter', () => {
  it('renders a domain conflict with its stable code', () => {
    const { host, status, json } = makeHost();

    new AllExceptionsFilter(false).catch(new LeaseLostException(), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        code: ErrorCode.LeaseLost,
      }),
    );
  });

  it('renders other domain conflicts with their own codes', () => {
    const cases: Array<[HttpException, ErrorCode]> = [
      [new AttemptMismatchException(), ErrorCode.AttemptMismatch],
      [new StateConflictException('bad state'), ErrorCode.InvalidState],
      [new ImageNotAllowedException(), ErrorCode.ImageNotAllowed],
    ];

    for (const [exception, expectedCode] of cases) {
      const { host, json } = makeHost();
      new AllExceptionsFilter(false).catch(exception, host);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: expectedCode }));
    }
  });

  it('renders a hidden resource as 404', () => {
    const { host, status } = makeHost();

    new AllExceptionsFilter(false).catch(new ResourceNotVisibleException(), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
  });

  it('maps a unique-constraint violation to 409', () => {
    const { host, status, json } = makeHost();
    const prismaError = new Prisma.PrismaClientKnownRequestError('duplicate', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['name'] },
    });

    new AllExceptionsFilter(false).catch(prismaError, host);

    expect(status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.Conflict,
        details: [{ field: 'name', message: 'This value is already in use' }],
      }),
    );
  });

  it('turns an unknown error into a 500 without a stack in production', () => {
    const { host, status, json } = makeHost();

    new AllExceptionsFilter(false).catch(new Error('secret internal detail'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    const body = json.mock.calls[0][0] as Record<string, unknown>;
    expect(body.code).toBe(ErrorCode.InternalError);
    expect(body.message).toBe('An unexpected error occurred');
    expect(body.stack).toBeUndefined();
    // The original message must not reach the client.
    expect(JSON.stringify(body)).not.toContain('secret internal detail');
  });

  it('attaches a stack outside production for local debugging', () => {
    const { host, json } = makeHost();

    new AllExceptionsFilter(true).catch(new Error('boom'), host);

    expect((json.mock.calls[0][0] as Record<string, unknown>).stack).toBeDefined();
  });

  it('never reports a failed operation as 200', () => {
    const { host, status } = makeHost();

    new AllExceptionsFilter(false).catch(new HttpException('nope', HttpStatus.BAD_REQUEST), host);

    expect(status).not.toHaveBeenCalledWith(HttpStatus.OK);
  });
});
