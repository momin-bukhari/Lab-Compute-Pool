import { Injectable, Logger, PayloadTooLargeException } from '@nestjs/common';
import { AttemptStatus, JobStatus } from '@prisma/client';
import {
  AttemptMismatchException,
  LeaseLostException,
  StateConflictException,
  WorkerNotApprovedException,
} from '../common/exceptions/domain.exceptions';
import {
  LEASE_TTL_SECONDS,
  LOG_TRUNCATION_MARKER,
  MAX_EVENT_BATCH_BYTES,
  MAX_JOB_LOG_BYTES,
  MAX_LOG_LINE_BYTES,
} from '../config/job-limits';
import { PrismaService } from '../database/prisma.service';
import {
  ClaimedJobSpec,
  CompleteJobDto,
  JobLeaseHeartbeatDto,
  LogLineDto,
  PostEventsDto,
  WorkerHeartbeatDto,
  WorkerHeartbeatResponse,
  LeaseResponse,
} from './dto/worker.dto';
import { WorkersRepository } from './workers.repository';

/**
 * The worker-facing plane: claiming, heartbeats, log ingestion and completion.
 *
 * This is the system's serialisation point. Three invariants are enforced on every
 * call that touches a running job:
 *
 *   1. The worker owns an active, unexpired lease for the job.
 *   2. The attempt number in the request is the attempt the lease covers.
 *   3. The job is still RUNNING.
 *
 * Any failure produces 409, which the Go worker interprets as "lease lost, stop
 * reporting this attempt" (worker/internal/report/reporter.go, DR-9). Returning
 * 200 for a stale write would let a machine that lost its lease overwrite a newer
 * attempt's result.
 */
@Injectable()
export class WorkersService {
  private readonly logger = new Logger(WorkersService.name);

  constructor(
    private readonly repository: WorkersRepository,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Grants the next admissible job to a worker, or returns null when there is no
   * work this machine may take (which the controller turns into 204).
   *
   * "No work" covers three cases that must all look identical to the Go client:
   *
   *   - the queue is empty,
   *   - the machine is already running a job,
   *   - the machine is not idle.
   *
   * They are unified because the worker's scheduler treats an unexpected claim
   * error as fatal: returning 409 for "busy" would make the agent exit instead
   * of polling again. (The one error it tolerates on claim is 403, which means
   * "not approved yet" — it waits and retries.) Eligibility is therefore
   * decided inside the claim transaction, where it can be enforced atomically.
   */
  async claimJob(workerId: string): Promise<ClaimedJobSpec | null> {
    const worker = await this.repository.findWorkerForAuth(workerId);

    // The guard already verified the token and approval. This check keeps the
    // service safe if it is ever reached from another entry point; it still
    // answers "no work" rather than an error, for the reason above.
    if (!worker || worker.approvalStatus !== 'APPROVED') {
      return null;
    }

    const claim = await this.repository.claimJob(workerId, LEASE_TTL_SECONDS);
    if (!claim) {
      return null;
    }

    this.logger.log(
      `Worker ${worker.hostname} claimed job ${claim.jobId} attempt ${claim.attemptNo}`,
    );

    // The response shape is fixed by internal/api.JobSpec. Note `lease_expires_at`
    // is serialised with toISOString(), which the Go time.Time decoder accepts.
    return {
      job_id: claim.jobId,
      attempt_no: claim.attemptNo,
      image: claim.image,
      command: claim.command,
      cpu: claim.cpu,
      memory_mb: claim.memoryMb,
      timeout_s: claim.timeoutS,
      lease_expires_at: claim.leaseExpiresAt.toISOString(),
      ...(claim.inputArchive ? { input_archive: { id: claim.inputArchive.id, size_bytes: claim.inputArchive.sizeBytes, sha256: claim.inputArchive.sha256 } } : {}),
    };
  }

  /**
   * Records a heartbeat and returns the commands the worker should execute.
   *
   * `commands` is always empty: server-pushed cancellation is M3. The array is
   * returned rather than omitted because the worker decodes it unconditionally.
   *
   * If the machine was revoked between the guard check and the write, the
   * repository records nothing and this answers 403. A heartbeat failure is not
   * fatal to the Go agent (its scheduler logs and retries on the next tick), so
   * refusing a removed machine here does not stop the agent; it simply stops the
   * pool from storing samples for a machine that is no longer a member.
   */
  async heartbeat(workerId: string, dto: WorkerHeartbeatDto): Promise<WorkerHeartbeatResponse> {
    const recorded = await this.repository.recordHeartbeat({
      workerId,
      load1: dto.load1,
      memFreeMb: dto.mem_free_mb,
      activeJobs: dto.active_jobs,
      isIdle: dto.is_idle,
    });

    if (!recorded) {
      throw new WorkerNotApprovedException('This worker is no longer approved');
    }

    return { commands: [] };
  }

  /**
   * Renews the lease on a running attempt.
   *
   * The ownership conditions are applied inside the UPDATE, so a worker cannot
   * extend a lease it does not hold, and an already-expired lease is not revived.
   * Either case answers 409.
   */
  async renewLease(
    workerId: string,
    jobId: string,
    dto: JobLeaseHeartbeatDto,
  ): Promise<LeaseResponse> {
    const lease = await this.repository.findLeaseWithJob(jobId);

    if (!lease) {
      throw new LeaseLostException('No active lease exists for this job');
    }
    if (lease.workerId !== workerId) {
      // The job was requeued and claimed by another machine.
      throw new LeaseLostException('This job is now leased to a different worker');
    }
    if (lease.attemptNo !== dto.attempt_no) {
      throw new AttemptMismatchException(
        `Attempt ${dto.attempt_no} is not the active attempt for this job`,
      );
    }
    if (lease.job.status !== JobStatus.RUNNING) {
      throw new StateConflictException(`The job is in state ${lease.job.status}, not RUNNING`);
    }

    const newExpiry = await this.repository.extendLease({
      jobId,
      workerId,
      attemptNo: dto.attempt_no,
      leaseSeconds: LEASE_TTL_SECONDS,
    });

    if (!newExpiry) {
      // The lease expired between the read above and the update. Treating this as
      // "lost" is correct: the reaper may already have requeued the job.
      throw new LeaseLostException('The lease had already expired and could not be renewed');
    }

    return { lease_expires_at: newExpiry.toISOString() };
  }

  /**
   * Stores a batch of log lines for a running attempt.
   *
   * Three limits are enforced, matching the documented contract:
   *
   *   - the serialised batch must not exceed 64 KB (413 when it does),
   *   - each line is truncated to 8 KB rather than rejected, so one long line
   *     cannot fail a whole batch,
   *   - the job's total log storage is capped at 5 MB. Once the cap is reached a
   *     single truncation marker is written and later batches are silently
   *     dropped, so the student sees why output stopped.
   *
   * Ownership, attempt number and job status are verified first, so a stale worker
   * cannot append to a newer attempt.
   */
  async appendEvents(
    workerId: string,
    jobId: string,
    dto: PostEventsDto,
  ): Promise<{ accepted: number }> {
    await this.assertAttemptOwnership(workerId, jobId, dto.attempt_no);

    // Size accounting is done on the re-serialised batch so the measurement is of
    // what will actually be stored, not of whatever whitespace the client sent.
    const serialised = JSON.stringify(dto.batch);
    if (Buffer.byteLength(serialised, 'utf8') > MAX_EVENT_BATCH_BYTES) {
      throw new PayloadTooLargeException({
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: `A log batch must not exceed ${MAX_EVENT_BATCH_BYTES} bytes`,
      });
    }

    // Timestamps are clamped into a sane window. A machine with a badly skewed
    // clock could otherwise inject an event dated in the future and permanently
    // corrupt the ordering of a job's log.
    const now = Date.now();
    const earliest = now - 24 * 60 * 60 * 1000;

    const prepared = dto.batch
      .filter((line) => line.text.length > 0)
      .map((line) => ({
        jobId,
        attemptNo: dto.attempt_no,
        timestamp: clampTimestamp(line.ts, earliest, now),
        stream: (line.stream === 'stderr' ? 'STDERR' : 'STDOUT') as 'STDOUT' | 'STDERR',
        message: truncateLine(line, MAX_LOG_LINE_BYTES),
      }));

    if (prepared.length === 0) {
      return { accepted: 0 };
    }

    return this.prisma.$transaction(async (tx) => {
      // Re-verify ownership inside the transaction: the lease could have been
      // revoked between the first check and this write.
      const lease = await tx.jobLease.findUnique({
        where: { jobId },
        select: { workerId: true, attemptNo: true, leaseExpiresAt: true },
      });

      if (!lease || lease.workerId !== workerId || lease.attemptNo !== dto.attempt_no) {
        throw new LeaseLostException('The lease was lost before the batch could be stored');
      }
      if (lease.leaseExpiresAt.getTime() <= Date.now()) {
        throw new LeaseLostException('The lease expired before the batch could be stored');
      }

      // Read the job's current byte usage inside the same transaction so two
      // concurrent batches cannot both observe "just under the cap" and overshoot.
      // The row-level read of the job below takes a shared lock on the parent row,
      // which serialises concurrent appends for this job.
      await tx.$queryRaw`SELECT id FROM jobs WHERE id = ${jobId}::uuid FOR UPDATE`;

      const existingBytes = await this.currentLogBytes(tx, jobId);
      const remaining = Math.max(0, MAX_JOB_LOG_BYTES - existingBytes);

      if (remaining === 0) {
        await this.ensureTruncationMarker(tx, jobId, dto.attempt_no);
        return { accepted: 0 };
      }

      // Fit as many complete lines as the remaining budget allows. A line that
      // does not fit is dropped and the marker records the truncation.
      const accepted: typeof prepared = [];
      let used = 0;
      for (const event of prepared) {
        const size = Buffer.byteLength(event.message, 'utf8');
        if (used + size > remaining) {
          break;
        }
        accepted.push(event);
        used += size;
      }

      if (accepted.length > 0) {
        await this.repository.insertLogEvents(tx, accepted);
      }

      if (accepted.length < prepared.length) {
        await this.ensureTruncationMarker(tx, jobId, dto.attempt_no);
      }

      return { accepted: accepted.length };
    });
  }

  /**
   * Finalises an attempt and its job.
   *
   * Outcome rules (implementation plan I-DR3):
   *   - timed_out = true            -> job FAILED (terminal, not retried)
   *   - exit_code = 0               -> job SUCCEEDED
   *   - any other exit code         -> job FAILED (terminal, not retried)
   *
   * All correctness decisions are made inside the repository transaction, against
   * locked rows: lease ownership, attempt number, lease expiry and job state. This
   * method only translates the tagged outcome into an HTTP response.
   *
   * A duplicate report of an attempt this same worker already finished is a
   * success (200): the transition happened exactly once and the worker's retried
   * POST must not look like a lease loss. The duplicate path deliberately does not
   * touch the worker row, because the machine may already be running a different
   * job and clearing it would let it claim a second one.
   */
  async completeJob(workerId: string, jobId: string, dto: CompleteJobDto): Promise<void> {
    const succeeded = !dto.timed_out && dto.exit_code === 0;
    const jobStatus = succeeded ? JobStatus.SUCCEEDED : JobStatus.FAILED;
    const attemptStatus = succeeded ? AttemptStatus.SUCCEEDED : AttemptStatus.FAILED;

    // Failure reasons are stable identifiers rather than prose, so the dashboard
    // can group failures without parsing English.
    const failureReason = succeeded ? null : dto.timed_out ? 'timed_out' : 'exit_nonzero';

    const outcome = await this.repository.completeAttempt({
      jobId,
      workerId,
      attemptNo: dto.attempt_no,
      exitCode: dto.exit_code,
      timedOut: dto.timed_out,
      jobStatus,
      attemptStatus,
      failureReason,
    });

    switch (outcome.kind) {
      case 'applied':
        this.logger.log(
          `Job ${jobId} attempt ${dto.attempt_no} completed as ${jobStatus} ` +
            `(exit ${dto.exit_code}, timed_out ${dto.timed_out})`,
        );
        return;

      case 'duplicate':
        // The transition already happened for this worker and attempt. Answer 200
        // and leave the worker row alone: it may be running another job by now.
        this.logger.log(
          `Job ${jobId} attempt ${dto.attempt_no} completion is a duplicate; already applied`,
        );
        return;

      case 'lease-expired':
        throw new LeaseLostException('The lease expired before the job could be completed');

      case 'other-worker':
        throw new LeaseLostException('This job is now leased to a different worker');

      case 'attempt-mismatch':
        throw new AttemptMismatchException(
          `Attempt ${dto.attempt_no} is not the active attempt for this job`,
        );

      case 'job-not-running':
        throw new StateConflictException(`The job is in state ${outcome.jobStatus}, not RUNNING`);

      case 'no-lease':
      default:
        throw new LeaseLostException('No active lease exists for this job');
    }
  }

  /**
   * Verifies that this worker currently owns the given attempt and that the job is
   * running. Throws the appropriate 409 otherwise.
   *
   * Shared by event ingestion so the ownership rules cannot diverge from completion.
   */
  private async assertAttemptOwnership(
    workerId: string,
    jobId: string,
    attemptNo: number,
  ): Promise<void> {
    const lease = await this.repository.findLeaseWithJob(jobId);

    if (!lease) {
      throw new LeaseLostException('No active lease exists for this job');
    }
    if (lease.workerId !== workerId) {
      throw new LeaseLostException('This job is now leased to a different worker');
    }
    if (lease.attemptNo !== attemptNo) {
      throw new AttemptMismatchException(`Attempt ${attemptNo} is not the active attempt`);
    }
    if (lease.leaseExpiresAt.getTime() <= Date.now()) {
      throw new LeaseLostException('The lease has expired');
    }
    if (lease.job.status !== JobStatus.RUNNING) {
      throw new StateConflictException(`The job is in state ${lease.job.status}, not RUNNING`);
    }
  }

  /**
   * Reads current log byte usage within a transaction.
   *
   * Duplicated from the repository rather than shared because it must run on the
   * transaction client, not on the root client, to see the same snapshot as the
   * insert that follows.
   */
  private async currentLogBytes(
    tx: Parameters<typeof this.repository.insertLogEvents>[0],
    jobId: string,
  ): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ total: bigint | null }>>`
      SELECT COALESCE(SUM(octet_length(message)), 0) AS total
      FROM job_events
      WHERE job_id = ${jobId}::uuid
        AND type = 'LOG'
    `;
    return Number(rows[0]?.total ?? 0n);
  }

  /**
   * Writes the truncation marker at most once per job.
   *
   * The marker is a STATE event so it is visible in the log stream without being
   * counted against the log byte budget.
   */
  private async ensureTruncationMarker(
    tx: Parameters<typeof this.repository.insertLogEvents>[0],
    jobId: string,
    attemptNo: number,
  ): Promise<void> {
    const existing = await tx.jobEvent.findFirst({
      where: { jobId, type: 'STATE', message: LOG_TRUNCATION_MARKER },
      select: { id: true },
    });

    if (existing) {
      return;
    }

    await tx.jobEvent.create({
      data: {
        jobId,
        attemptNo,
        timestamp: new Date(),
        type: 'STATE',
        stream: null,
        message: LOG_TRUNCATION_MARKER,
      },
    });
  }
}

/**
 * Truncates a log line to the byte budget without splitting a character.
 *
 * A naive `bytes.subarray(0, maxBytes).toString('utf8')` can cut a multi-byte
 * character in half, which decodes to a replacement character and permanently
 * records a garbled line. Instead the cut point is walked back until the slice
 * ends on a complete UTF-8 sequence, so the stored log stays faithful to what
 * the container actually printed.
 */
export function truncateLine(line: LogLineDto, maxBytes: number): string {
  const bytes = Buffer.from(line.text, 'utf8');
  if (bytes.length <= maxBytes) {
    return line.text;
  }

  // `fatal: true` makes the decoder reject an incomplete trailing sequence
  // rather than silently substituting U+FFFD. At most three bytes ever need to
  // be dropped, because a UTF-8 character is at most four bytes long.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let end = maxBytes;
  while (end > 0) {
    try {
      return decoder.decode(bytes.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return '';
}

/**
 * Clamps a client-supplied timestamp into a plausible window.
 *
 * The worker's clock is the only source for log ordering, so it cannot be ignored
 * entirely, but an absurd value (before the job existed by more than a day, or in
 * the future) is replaced with "now".
 */
export function clampTimestamp(value: string, earliest: number, now: number): Date {
  const parsed = new Date(value).getTime();
  if (Number.isNaN(parsed)) {
    return new Date(now);
  }
  if (parsed < earliest || parsed > now + 60_000) {
    return new Date(now);
  }
  return new Date(parsed);
}
