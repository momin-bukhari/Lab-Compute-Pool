import { Module } from '@nestjs/common';
import { ApprovedWorkerAuthGuard } from '../common/guards/approved-worker-auth.guard';
import { WorkerAuthGuard } from '../common/guards/worker-auth.guard';
import { WorkersController } from './workers.controller';
import { WorkersService } from './workers.service';
import { WorkersRepository } from './workers.repository';
import { LeaseReaperService } from './lease-reaper.service';
import { RequestsModule } from '../requests/requests.module';
import { ArchivesRepository } from '../archives/archives.repository';

/**
 * The worker-facing plane: claim, heartbeat, log ingest and completion.
 *
 * Owns the transactional queue logic. It is separate from the jobs module because
 * the two have different actors and different failure semantics: a student's
 * mistake is a validation error, while a worker's stale write is a lease conflict.
 */
@Module({
  imports: [RequestsModule],
  controllers: [WorkersController],
  providers: [
    WorkersService,
    WorkersRepository,
    ArchivesRepository,
    LeaseReaperService,
    WorkerAuthGuard,
    ApprovedWorkerAuthGuard,
  ],
  exports: [WorkersService, WorkersRepository],
})
export class WorkersModule {}
