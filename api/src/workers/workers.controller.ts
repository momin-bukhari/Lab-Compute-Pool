import {
  Body,
  Controller,
  HttpCode,
  Inject,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Get,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ApprovedWorkerAuthGuard } from '../common/guards/approved-worker-auth.guard';
import { WorkerAuthGuard } from '../common/guards/worker-auth.guard';
import { WorkersService } from './workers.service';
import { ArchivesRepository } from '../archives/archives.repository';
import { archiveStorageDirectory } from '../archives/archive-storage';
import { ConfigService } from '@nestjs/config';
import { LeaseLostException, ResourceNotFoundException } from '../common/exceptions/domain.exceptions';
import { EnrollWorkerDto } from '../requests/dto/request.dto';
import { RequestsService } from '../requests/requests.service';
import { ConfigType } from '@nestjs/config';
import configuration from '../config/configuration';
import {
  ClaimedJobSpec,
  CompleteJobDto,
  JobLeaseHeartbeatDto,
  LeaseResponse,
  PostEventsDto,
  WorkerHeartbeatDto,
  WorkerHeartbeatResponse,
} from './dto/worker.dto';

/** Shape of `req.worker`, set by the worker guards. */
interface WorkerRequest {
  params: Record<string, string>;
  worker?: { id: string; hostname: string };
}

/**
 * The worker-facing HTTP surface.
 *
 * These five routes are fixed by the existing Go worker
 * (worker/internal/api/client.go) and must not change:
 *
 *   POST /workers/:id/claim                          -> 200 spec | 204 no work
 *   POST /workers/:id/heartbeat                      -> 200 {commands: []}
 *   POST /workers/:id/jobs/:jobId/heartbeat          -> 200 {lease_expires_at} | 409
 *   POST /workers/:id/jobs/:jobId/events             -> 202
 *   POST /workers/:id/jobs/:jobId/complete           -> 200
 *
 * All of them are POST with no body on claim. Authentication is a bearer worker
 * token plus the id in the path, handled by `WorkerAuthGuard`. The worker id in the
 * path and the authenticated worker are cross-checked: the guard loads the worker
 * named in the path, so a token can only ever act as its own machine.
 */
@Controller('workers')
export class WorkersController {
  constructor(
    private readonly workersService: WorkersService,
    private readonly requestsService: RequestsService,
    @Inject(configuration.KEY) private readonly config: ConfigType<typeof configuration>,
    private readonly archivesRepository: ArchivesRepository,
    private readonly configService: ConfigService,
  ) {}

  @Get(':id/jobs/:jobId/attempts/:attemptNo/archive')
  @UseGuards(WorkerAuthGuard)
  async downloadArchive(
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
    @Param('jobId', new ParseUUIDPipe({ version: '4' })) jobId: string,
    @Param('attemptNo') attemptNoText: string,
    @Res() response: Response,
  ): Promise<void> {
    const attemptNo = Number(attemptNoText);
    if (!Number.isInteger(attemptNo) || attemptNo < 1) throw new ResourceNotFoundException('Attempt not found');
    const result = await this.archivesRepository.findForAttempt({ workerId, jobId, attemptNo });
    if (result.kind === 'missing') throw new ResourceNotFoundException('Archive not found');
    if (result.kind === 'lease-lost') throw new LeaseLostException();
    const filePath = join(archiveStorageDirectory(this.configService), result.archive.storageKey);
    if (!existsSync(filePath)) throw new ResourceNotFoundException('Archive not found');
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('X-Archive-Sha256', result.archive.sha256);
    createReadStream(filePath).pipe(response);
  }

  @Post('enroll')
  @HttpCode(HttpStatus.OK)
  enroll(@Body() dto: EnrollWorkerDto) {
    return this.requestsService.enroll(dto, this.config.workerTokenPepper);
  }

  /**
   * Hands out the next job, or answers 204 when the queue has nothing for this
   * machine.
   *
   * 204 with an empty body is what the Go client checks for: it treats any 2xx
   * other than 204 as a job spec, so an empty 200 would be a decode error.
   *
   * Claiming additionally requires approval, hence the stricter guard.
   */
  @Post(':id/claim')
  @UseGuards(ApprovedWorkerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async claim(
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ClaimedJobSpec | undefined> {
    const spec = await this.workersService.claimJob(workerId);
    if (!spec) {
      response.status(HttpStatus.NO_CONTENT);
      return undefined;
    }
    return spec;
  }

  /**
   * Records machine health and returns pending server-side commands.
   *
   * A pending (not yet approved) worker is allowed to heartbeat so an
   * administrator can see it come online and approve it. It still cannot claim.
   */
  @Post(':id/heartbeat')
  @UseGuards(WorkerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async heartbeat(
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
    @Body() dto: WorkerHeartbeatDto,
  ): Promise<WorkerHeartbeatResponse> {
    return this.workersService.heartbeat(workerId, dto);
  }

  /**
   * Renews the lease on a running attempt.
   *
   * Answers 409 when the worker no longer owns the attempt, which is the signal the
   * reporter uses to stop reporting (DR-9).
   */
  @Post(':id/jobs/:jobId/heartbeat')
  @UseGuards(WorkerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async jobHeartbeat(
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
    @Param('jobId', new ParseUUIDPipe({ version: '4' })) jobId: string,
    @Body() dto: JobLeaseHeartbeatDto,
  ): Promise<LeaseResponse> {
    return this.workersService.renewLease(workerId, jobId, dto);
  }

  /**
   * Stores a batch of container output.
   *
   * 202 means the batch was accepted; the worker does not wait for anything. A
   * batch that exceeds 64 KB is rejected with 413, and a stale attempt with 409.
   */
  @Post(':id/jobs/:jobId/events')
  @UseGuards(WorkerAuthGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async postEvents(
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
    @Param('jobId', new ParseUUIDPipe({ version: '4' })) jobId: string,
    @Body() dto: PostEventsDto,
  ): Promise<{ accepted: number }> {
    return this.workersService.appendEvents(workerId, jobId, dto);
  }

  /**
   * Reports the terminal result of an attempt.
   *
   * Answers 200 for a successful transition and also for a duplicate report of an
   * attempt this worker already finished, so a retried POST does not look like a
   * lease loss.
   */
  @Post(':id/jobs/:jobId/complete')
  @UseGuards(WorkerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async complete(
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
    @Param('jobId', new ParseUUIDPipe({ version: '4' })) jobId: string,
    @Body() dto: CompleteJobDto,
    @Req() _request: WorkerRequest,
  ): Promise<{ job_id: string; attempt_no: number; status: string }> {
    await this.workersService.completeJob(workerId, jobId, dto);

    // Echo the identifiers so the worker's client, which only reads the status
    // code, still has something meaningful in the body when debugging with curl.
    return { job_id: jobId, attempt_no: dto.attempt_no, status: 'accepted' };
  }
}
