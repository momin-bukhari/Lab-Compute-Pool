import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { Request } from 'express';
import configuration from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { ErrorCode } from '../types/error-response';
import { WorkerRequestContext } from '../types/express-request';
import { extractBearerToken, verifyWorkerToken } from '../security/worker-token';

/**
 * Authenticates a lab machine on the worker-facing endpoints.
 *
 * The existing Go worker sends `Authorization: Bearer <WORKER_TOKEN>` and puts
 * its configured `WORKER_ID` in the route (`/workers/:id/...`). It cannot be
 * changed, so this guard implements exactly that scheme:
 *
 *   1. Read the worker id from the route.
 *   2. Read the bearer token from the Authorization header.
 *   3. Load the worker row and verify the token against the stored HMAC.
 *   4. Reject a revoked machine.
 *   5. Attach the worker context to the request.
 *
 * What this guard does *not* enforce is approval, because a machine that has
 * registered but not yet been approved must still be able to send heartbeats so
 * an administrator can see it come online. Approval is required to claim work,
 * which is the separate `ApprovedWorkerAuthGuard`.
 *
 * Every credential failure produces the same 401 body regardless of cause, so the
 * guard does not reveal whether a worker id exists or whether the token is merely
 * wrong for it.
 */
@Injectable()
export class WorkerAuthGuard implements CanActivate {
  constructor(
    protected readonly prisma: PrismaService,
    @Inject(configuration.KEY)
    protected readonly config: ConfigType<typeof configuration>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();

    const workerId = request.params?.id;
    if (typeof workerId !== 'string' || !isUuid(workerId)) {
      // A malformed id cannot identify a worker. Answering 401 rather than 400
      // keeps the worker-facing surface uniform: every routing or credential
      // problem looks the same to an unauthenticated caller.
      throw this.unauthorized();
    }

    const token = extractBearerToken(request.headers.authorization);
    if (!token) {
      throw this.unauthorized();
    }

    const worker = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: {
        id: true,
        hostname: true,
        tokenHash: true,
        approvalStatus: true,
        runtimeStatus: true,
      },
    });

    if (!worker) {
      throw this.unauthorized();
    }

    // Constant-time comparison against the HMAC of the presented token.
    if (!verifyWorkerToken(token, worker.tokenHash, this.config.workerTokenPepper)) {
      throw this.unauthorized();
    }

    // Revocation is checked after the credential check so a revoked worker learns
    // it is revoked only after proving it holds the token.
    if (worker.approvalStatus === 'REVOKED') {
      throw new ForbiddenException({
        statusCode: 403,
        code: ErrorCode.WorkerNotApproved,
        message: 'This worker has been revoked',
      });
    }

    const workerContext: WorkerRequestContext = {
      id: worker.id,
      hostname: worker.hostname,
      approvalStatus: worker.approvalStatus,
      runtimeStatus: worker.runtimeStatus,
    };
    request.worker = workerContext;

    return true;
  }

  protected unauthorized(): UnauthorizedException {
    return new UnauthorizedException({
      statusCode: 401,
      code: ErrorCode.Unauthenticated,
      message: 'Worker authentication failed',
    });
  }
}

/**
 * UUID shape check used before touching the database.
 *
 * A cheap syntactic test avoids a pointless query for obviously invalid ids. It
 * is not a security control: the token comparison is what authorises the
 * request.
 */
export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
