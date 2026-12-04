import { ExecutionContext, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import configuration from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { ErrorCode } from '../types/error-response';
import { WorkerAuthGuard } from './worker-auth.guard';

/**
 * Worker authentication that additionally requires an approved machine.
 *
 * Used by the claim endpoint, which is the point where student code is handed to
 * a machine. A registered but unapproved machine may heartbeat (see
 * `WorkerAuthGuard`) but must never receive work.
 *
 * The guard has an explicit constructor because Nest reads constructor metadata
 * from the concrete class; relying on inherited metadata silently loses the
 * injected dependencies.
 */
@Injectable()
export class ApprovedWorkerAuthGuard extends WorkerAuthGuard {
  constructor(
    @Inject(PrismaService) prisma: PrismaService,
    @Inject(configuration.KEY) cfg: ConfigType<typeof configuration>,
  ) {
    super(prisma, cfg);
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const authenticated = await super.canActivate(context);
    if (!authenticated) {
      return false;
    }

    const request = context.switchToHttp().getRequest<{ worker?: { approvalStatus: string } }>();
    if (request.worker?.approvalStatus !== 'APPROVED') {
      throw new ForbiddenException({
        statusCode: 403,
        code: ErrorCode.WorkerNotApproved,
        message: 'This worker is not approved to claim jobs',
      });
    }

    return true;
  }
}
