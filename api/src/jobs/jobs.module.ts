import { Module } from '@nestjs/common';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';
import { JobsRepository } from './jobs.repository';
import { JobLogStreamService } from './job-log-stream.service';

/**
 * Student-facing job submission, listing and log streaming.
 *
 * The module owns the `jobs` and `job_events` tables for writes initiated by
 * students. The workers module owns the same tables for writes initiated by lab
 * machines, which is why the queue's transactional logic lives there and not here.
 */
@Module({
  controllers: [JobsController],
  providers: [JobsService, JobsRepository, JobLogStreamService],
  exports: [JobsService, JobsRepository],
})
export class JobsModule {}
