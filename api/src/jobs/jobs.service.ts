import { Injectable, Logger } from '@nestjs/common';
import { BadRequestException } from '@nestjs/common';
import { Image, ImageStatus, JobStatus, UserRole } from '@prisma/client';
import {
  ImageNotAllowedException,
  ResourceNotVisibleException,
  StateConflictException,
} from '../common/exceptions/domain.exceptions';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { JobEventType, LogStream } from '@prisma/client';
import { DEFAULT_MAX_ATTEMPTS, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../config/job-limits';
import { JobsRepository, JobWithRelations, LogCursor } from './jobs.repository';
import { SubmitJobDto } from './dto/submit-job.dto';
import {
  JobDetailResponse,
  JobEventDto,
  JobSummary,
  LogCursorDto,
  SubmitJobResponse,
  toAttemptSummary,
} from './types/job.types';

/**
 * Business logic for student-submitted jobs.
 *
 * Responsibilities:
 *   - validate that the requested image is approved,
 *   - create the job in QUEUED state,
 *   - apply ownership rules to every read and cancel,
 *   - expose the job's event log for streaming.
 *
 * The service deliberately does not perform scheduling. Whether a queued job may
 * run is decided by the claim transaction in the workers module, which is the
 * only place that can make the decision atomically.
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(private readonly repository: JobsRepository) {}

  /**
   * Submits a new job for the authenticated student.
   *
   * Only allow-listed images are accepted. The check happens here, before the row
   * is written, so a blocked image never reaches the queue in the first place;
   * the claim transaction does not need to re-validate it.
   */
  async submitJob(userId: string, dto: SubmitJobDto): Promise<SubmitJobResponse> {
    const inline = dto.command[0] === 'sh' && dto.command[1] === '-c';
    if (Boolean(dto.archive_id) === inline) {
      throw new BadRequestException({ statusCode: 400, code: 'VALIDATION_ERROR', message: 'Select exactly one job input mode' });
    }
    const image = await this.resolveApprovedImage(dto);

    const job = await this.repository.createQueuedJob({
      userId,
      imageId: image.id,
      command: dto.command,
      cpu: dto.cpu,
      memoryMb: dto.memory_mb,
      timeoutS: dto.timeout_s,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      archiveId: dto.archive_id,
    });

    this.logger.log(`Job ${job.id} queued for user ${userId} on image ${image.name}`);

    return { job_id: job.id, status: 'QUEUED' };
  }

  /**
   * Resolves the requested image reference to an approved allow-list row.
   *
   * `image` and `image_digest` are both accepted for contract compatibility. At
   * least one must be present; if both are given the digest wins, because it is
   * the immutable reference and a client that supplies both clearly wants the
   * pinned one.
   */
  private async resolveApprovedImage(dto: SubmitJobDto): Promise<Image> {
    const reference = dto.image_digest?.trim() || dto.image?.trim();

    if (!reference) {
      throw new ImageNotAllowedException(
        'An image reference is required: supply `image` or `image_digest`',
      );
    }

    // A digest is matched against the digest column, anything else against the
    // name. This ordering matters: a digest-pinned reference such as
    // "alpine@sha256:..." is stored with the digest, not with the friendly name.
    const image = dto.image_digest
      ? await this.repository.findImageByDigest(reference)
      : await this.repository.findImageByName(reference);

    if (!image) {
      // Deliberately does not echo the submitted value back verbatim beyond what
      // the client already knows, and never lists valid options: that would turn
      // the endpoint into a discovery tool for the allow-list.
      throw new ImageNotAllowedException('The requested image is not on the approved list');
    }

    if (image.status !== ImageStatus.ALLOWLISTED) {
      throw new ImageNotAllowedException(
        'The requested image has been blocked by an administrator',
      );
    }

    return image;
  }

  /**
   * Lists jobs visible to the caller.
   *
   * Students see only their own jobs; administrators see the whole pool. Both
   * cases are paginated, with the page size clamped centrally.
   */
  async listJobs(
    caller: AuthenticatedUser,
    options: { limit?: number; offset?: number; status?: string; search?: string },
  ): Promise<{ items: JobSummary[]; total: number; limit: number; offset: number }> {
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, options.offset ?? 0);
    const status = options.status as JobStatus | undefined;
    const ownerId = caller.role === UserRole.ADMIN ? null : caller.id;
    const search = options.search?.trim().toLowerCase();

    // A UUID can only contain hexadecimal digits and hyphens.
    if (search && !/^[a-f0-9-]{1,36}$/.test(search)) {
      return { items: [], total: 0, limit, offset };
    }

    const { items, total } = await this.repository.listJobs({ ownerId, status, limit, offset, search });

    return {
      items: items.map((job) => this.toSummary(job)),
      total,
      limit,
      offset,
    };
  }

  /**
   * Returns one job with its attempt history.
   *
   * A student asking for another student's job receives 404, not 403: the
   * difference would confirm that the identifier exists.
   */
  async getJob(caller: AuthenticatedUser, jobId: string): Promise<JobDetailResponse> {
    const job = await this.loadAccessibleJob(caller, jobId);
    const attempts = await this.repository.listAttempts(jobId);

    return {
      ...this.toSummary(job),
      owner: {
        id: job.user.id,
        email: job.user.email,
        display_name: job.user.displayName,
      },
      failure_reason: job.failureReason,
      cancelled_at: job.cancelledAt ? job.cancelledAt.toISOString() : null,
      image_digest: job.image.digest,
      attempts: attempts.map((attempt) => toAttemptSummary(attempt)),
    };
  }

  /**
   * Cancels a queued job.
   *
   * A running job cannot be cancelled yet. Stopping a running container requires a
   * cancellation command delivered to the worker through its heartbeat response,
   * which is not implemented (implementation plan M3). The endpoint says so
   * explicitly instead of marking the job cancelled while the container keeps
   * running, because that would make the database lie about reality.
   */
  async cancelJob(caller: AuthenticatedUser, jobId: string): Promise<void> {
    const job = await this.loadAccessibleJob(caller, jobId);

    if (job.status === JobStatus.CANCELLED) {
      // Already cancelled: idempotent success is friendlier than a conflict.
      return;
    }

    if (job.status === JobStatus.RUNNING) {
      throw new StateConflictException(
        'Running jobs cannot be cancelled yet because worker cancellation commands are not implemented',
      );
    }

    if (job.status !== JobStatus.QUEUED) {
      throw new StateConflictException(`A job in state ${job.status} cannot be cancelled`);
    }

    // The repository re-checks the status inside the UPDATE, so a job that was
    // claimed between the read above and this call is not silently cancelled.
    const ownerScope = caller.role === UserRole.ADMIN ? null : caller.id;
    const cancelled = await this.repository.cancelQueuedJob(jobId, ownerScope);

    if (cancelled === 0) {
      throw new StateConflictException(
        'The job is no longer queued and could not be cancelled. It may have just been claimed.',
      );
    }
  }

  /**
   * Loads a job and applies the ownership rule.
   *
   * Shared by every single-job endpoint so the rule cannot diverge. Administrators
   * read without an owner scope; a student's scope is pushed into the query itself,
   * so a job belonging to someone else is simply not returned.
   */
  async loadAccessibleJob(caller: AuthenticatedUser, jobId: string): Promise<JobWithRelations> {
    const ownerScope = caller.role === UserRole.ADMIN ? null : caller.id;
    const job = await this.repository.findJobById(jobId, ownerScope);
    if (!job) {
      throw new ResourceNotVisibleException('Job not found');
    }
    return job;
  }

  /**
   * Reads a page of stored events for a job.
   *
   * Used both by the SSE endpoint's catch-up phase and by the history endpoint.
   * The caller must already have passed the ownership check.
   *
   * The returned `next_cursor` is the compound key of the last row, ready to be
   * sent back as `after_ts` / `after_created_at` / `after_id`. Handing the cursor
   * to the client (rather than making it reconstruct one from the payload) is what
   * makes paging reliable when several events share a millisecond.
   */
  async listJobEvents(options: {
    jobId: string;
    cursor?: LogCursor;
    limit: number;
  }): Promise<{ events: JobEventDto[]; next_cursor: LogCursorDto | null }> {
    const rows = await this.repository.listEvents(options);

    const events = rows.map((row) => ({
      id: row.id,
      ts: row.timestamp.toISOString(),
      attempt_no: row.attemptNo,
      type: row.type as JobEventType,
      stream: row.stream as LogStream | null,
      text: row.message,
    }));

    const last = rows[rows.length - 1];
    const nextCursor: LogCursorDto | null = last
      ? {
          after_ts: last.timestamp.toISOString(),
          after_created_at: last.createdAt.toISOString(),
          after_id: last.id,
        }
      : null;

    return { events, next_cursor: nextCursor };
  }

  /** Serialises a job row into the list shape used by both list and detail. */
  private toSummary(job: JobWithRelations): JobSummary {
    return {
      job_id: job.id,
      status: job.status,
      image: job.image.name,
      command: Array.isArray(job.command) ? (job.command as string[]) : [],
      // Stored as DECIMAL so 0.5 and 0.25 round-trip exactly; Prisma returns a
      // Decimal instance, which is converted to a number for JSON output.
      cpu: Number(job.cpu),
      memory_mb: job.memoryMb,
      timeout_s: job.timeoutS,
      attempt_count: job.attemptCount,
      max_attempts: job.maxAttempts,
      submitted_at: job.submittedAt.toISOString(),
      started_at: job.startedAt ? job.startedAt.toISOString() : null,
      finished_at: job.finishedAt ? job.finishedAt.toISOString() : null,
      // The include loads the newest attempt only, so this is the machine the
      // job is on right now, or null while it is still waiting to be claimed.
      worker_id: job.attempts[0]?.workerId ?? null,
      input_archive: job.archive ? { id: job.archive.id, size_bytes: job.archive.sizeBytes, sha256: job.archive.sha256 } : null,
    };
  }
}

/**
 * Applies the page-size rules: a missing value becomes the default, and an
 * oversized value is clamped rather than rejected, so a stale client cannot break
 * the endpoint while still being unable to request an unbounded page.
 */
function clampLimit(requested: number | undefined): number {
  if (!requested || requested <= 0) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(requested, MAX_PAGE_SIZE);
}
