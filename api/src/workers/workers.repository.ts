import { Injectable } from '@nestjs/common';
import { AttemptStatus, JobStatus, Prisma, WorkerRuntimeStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

/**
 * Database access for the worker-facing plane.
 *
 * This repository owns the queue. Everything here that mutates job state runs
 * inside a transaction, and the claim path uses raw parameterised SQL because it
 * needs `FOR UPDATE SKIP LOCKED`, which Prisma's query builder cannot express.
 */

/**
 * A row selected by the claim query.
 *
 * Deliberately narrow: the claim only needs the identifiers and the resource
 * request. Re-reading the full job afterwards, inside the same transaction, keeps
 * the locking window short.
 */
export interface ClaimCandidate {
  id: string;
  image_name: string;
  image_digest: string | null;
  command: unknown;
  cpu: string;
  memory_mb: number;
  timeout_s: number;
  attempt_count: number;
  max_attempts: number;
  archive_id: string | null;
  archive_size_bytes: number | null;
  archive_sha256: string | null;
}

/**
 * Result of an attempt to claim a job.
 *
 * `null` means the queue was empty. A non-null result means the transaction
 * committed and the worker owns the attempt.
 */
export interface ClaimResult {
  jobId: string;
  attemptNo: number;
  image: string;
  command: string[];
  cpu: number;
  memoryMb: number;
  timeoutS: number;
  leaseExpiresAt: Date;
  inputArchive?: { id: string; sizeBytes: number; sha256: string };
}

/**
 * Control-flow signal: this worker cannot be granted a job right now.
 *
 * Thrown inside the claim transaction to abort it (which also undoes the worker
 * row update) and caught immediately by `claimJob`, which turns it into `null`.
 * It exists so the "no work for this machine" exit is distinguishable from a
 * real database error, which must still propagate.
 *
 * The distinction matters because of the Go worker's behaviour: its scheduler
 * treats an unexpected claim error as fatal and exits the process. Reporting
 * "busy, ask again later" as a 409 would therefore stop the agent instead of
 * making it poll again. The controller answers 204, which the client reads as
 * "nothing available".
 */
class WorkerNotEligibleError extends Error {
  constructor() {
    super('Worker is not eligible to claim a job');
    this.name = 'WorkerNotEligibleError';
  }
}

/**
 * Outcome of a completion attempt.
 *
 * The service needs to distinguish these because they map to different HTTP
 * responses and because a duplicate must not be treated as a failure. Returning a
 * tagged result rather than a boolean keeps every case explicit.
 */
export type CompletionOutcome =
  | { kind: 'applied' }
  /** The same worker already reported this attempt; the transition happened once. */
  | { kind: 'duplicate' }
  | { kind: 'no-lease' }
  | { kind: 'other-worker' }
  | { kind: 'attempt-mismatch' }
  | { kind: 'lease-expired' }
  | { kind: 'job-not-running'; jobStatus: JobStatus };

@Injectable()
export class WorkersRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Loads the worker row used for authentication and eligibility. */
  async findWorkerForAuth(workerId: string) {
    return this.prisma.worker.findUnique({
      where: { id: workerId },
      select: {
        id: true,
        hostname: true,
        tokenHash: true,
        approvalStatus: true,
        runtimeStatus: true,
        isIdle: true,
      },
    });
  }

  /**
   * Claims the next admissible job for a worker, atomically.
   *
   * The whole operation is one transaction:
   *
   *   1. `UPDATE workers ... WHERE runtime_status <> 'RUNNING' AND is_idle = true`
   *      is a compare-and-set on the worker row. It decides eligibility and takes
   *      the machine out of the pool in the same statement, so two claim requests
   *      for the same worker cannot both proceed.
   *
   *   2. `SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1` picks a queued job and locks
   *      it for the duration of the transaction. `SKIP LOCKED` means a second
   *      worker running this query at the same instant does not block on the
   *      first worker's row; it simply takes the next one. Two workers can
   *      therefore never be granted the same job.
   *
   *   3. The job moves to RUNNING, an attempt row and a lease row are created,
   *      and a state event is recorded, all inside the same transaction.
   *
   * Capacity: the queue query joins the worker's registered `cpu_total` and
   * `mem_total` and skips a job whose request exceeds either. A job that is too
   * large for every machine simply stays QUEUED rather than being granted to a
   * machine that would have to overcommit. Filtering in the query (rather than
   * after selecting) matters because a too-large job must not occupy the single
   * `LIMIT 1` slot and starve smaller eligible jobs behind it.
   *
   * If anything throws, the transaction rolls back and the job stays queued, which
   * is the safe outcome: a failed claim must never lose a job.
   */
  async claimJob(workerId: string, leaseSeconds: number): Promise<ClaimResult | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Step 1: claim the worker itself, atomically.
        //
        // `UPDATE ... WHERE runtime_status <> 'RUNNING' AND is_idle = true` is a
        // compare-and-set on the worker row. It guarantees one machine never
        // holds two jobs at once even if two claim requests for the same worker
        // arrive together: only one can flip the row to RUNNING, the other
        // affects zero rows and aborts. Doing this before selecting a job means
        // the eligibility decision and the job assignment cannot disagree.
        //
        // `approval_status = 'APPROVED'` is repeated here as a database-level
        // guard, so a revocation that lands between the guard check and this
        // statement still prevents a claim. `runtime_status = 'BUSY'` is excluded
        // because a machine that reports itself occupied must not be handed work.
        //
        // `updated_at` is set explicitly: the column has no database default,
        // and Prisma's @updatedAt only applies to Prisma-client writes, not to
        // this raw statement.
        const workerClaimed = await tx.$executeRaw`
          UPDATE workers
             SET runtime_status = 'RUNNING',
                 is_idle = false,
                 last_seen = now(),
                 updated_at = now()
           WHERE id = ${workerId}::uuid
             AND approval_status = 'APPROVED'
             AND runtime_status NOT IN ('RUNNING', 'BUSY')
             AND is_idle = true
        `;

        if (workerClaimed !== 1) {
          // The machine is already running something, is not idle, is marked busy,
          // or is not approved. This is not an error: the caller answers 204.
          throw new WorkerNotEligibleError();
        }

        // Step 2: pick and lock a queued job the worker can actually run.
        //
        // The join to `workers` supplies the machine's registered capacity, and
        // the two comparisons reject a job that would overcommit it. Because this
        // filter runs before `LIMIT 1`, an oversized job does not block the queue
        // for this worker: it is skipped and the next eligible job is considered.
        //
        // `cpu_total` and `mem_total` are integer columns, so the comparison
        // against `j.cpu` (a numeric) is exact.
        const candidates = await tx.$queryRaw<ClaimCandidate[]>`
          SELECT
            j.id,
            i.name        AS image_name,
            i.digest      AS image_digest,
            j.command,
            j.cpu::text   AS cpu,
            j.memory_mb,
            j.timeout_s,
            j.attempt_count,
            j.max_attempts,
            a.id AS archive_id, a.size_bytes AS archive_size_bytes, a.sha256 AS archive_sha256
          FROM jobs j
          INNER JOIN images i ON i.id = j.image_id
          INNER JOIN workers w ON w.id = ${workerId}::uuid
          LEFT JOIN job_archives a ON a.job_id = j.id
          WHERE j.status = 'QUEUED'
            AND j.attempt_count < j.max_attempts
            AND i.status = 'ALLOWLISTED'
            AND j.cpu <= w.cpu_total
            AND j.memory_mb <= w.mem_total
          ORDER BY j.priority DESC, j.submitted_at ASC
          FOR UPDATE OF j SKIP LOCKED
          LIMIT 1
        `;

        const candidate = candidates[0];
        if (!candidate) {
          // No admissible job for this machine. Throwing rolls the transaction
          // back, which also undoes the worker claim above, so the machine stays
          // idle and will poll again on its next tick.
          throw new WorkerNotEligibleError();
        }

        const attemptNo = candidate.attempt_count + 1;
        const startedAt = new Date();
        const leaseExpiresAt = new Date(startedAt.getTime() + leaseSeconds * 1000);

        // Step 3: move the job to RUNNING. The status guard makes this a no-op
        // if the row changed underneath, in which case the count check below
        // aborts the transaction.
        const updated = await tx.job.updateMany({
          where: { id: candidate.id, status: JobStatus.QUEUED },
          data: {
            status: JobStatus.RUNNING,
            attemptCount: attemptNo,
            startedAt: startedAt,
            // A retried job keeps its original submitted_at so queue ordering
            // stays stable, but it must not carry the previous attempt's finish
            // time.
            finishedAt: null,
          },
        });

        if (updated.count !== 1) {
          // Defensive: the row was locked, so this cannot normally happen.
          // Throwing rolls the transaction back and leaves the job queued.
          throw new Error(`Claim race detected for job ${candidate.id}`);
        }

        // Step 4: the attempt, its lease, and a state event, all in the same
        // transaction as the status change above.
        await tx.jobAttempt.create({
          data: {
            jobId: candidate.id,
            attemptNo,
            workerId,
            status: AttemptStatus.RUNNING,
            startedAt,
          },
        });

        await tx.jobLease.create({
          data: {
            jobId: candidate.id,
            workerId,
            attemptNo,
            leaseExpiresAt,
            heartbeatAt: startedAt,
          },
        });

        await tx.jobEvent.create({
          data: {
            jobId: candidate.id,
            attemptNo,
            timestamp: startedAt,
            type: 'STATE',
            stream: null,
            message: `Attempt ${attemptNo} started on worker ${workerId}`,
          },
        });

        const command = Array.isArray(candidate.command) ? (candidate.command as string[]) : [];

        return {
          jobId: candidate.id,
          attemptNo,
          image: resolveImageReference(candidate.image_name, candidate.image_digest),
          command,
          cpu: Number(candidate.cpu),
          memoryMb: candidate.memory_mb,
          timeoutS: candidate.timeout_s,
          leaseExpiresAt,
          ...(candidate.archive_id ? { inputArchive: { id: candidate.archive_id, sizeBytes: candidate.archive_size_bytes!, sha256: candidate.archive_sha256! } } : {}),
        };
      });
    } catch (error) {
      // The two "no work for this machine right now" exits above are control
      // flow, not failures. Everything else is a genuine error and propagates.
      if (error instanceof WorkerNotEligibleError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Records a worker heartbeat and updates its runtime availability.
   *
   * The runtime status is derived, never taken from the client verbatim:
   *
   *   - a machine holding a lease remains `RUNNING`, including when it was
   *     marked offline before its lease expired.
   *   - `active_jobs > 0` means the machine is occupied, so it is `RUNNING`.
   *   - no active jobs and `is_idle` true means `IDLE`.
   *   - no active jobs and `is_idle` false means `BUSY`. This is the important
   *     correction: previously the non-idle case fell through to `IDLE`, which
   *     reported an occupied machine as claimable.
   *
   * The update is a single statement whose WHERE clause excludes a revoked
   * worker. If it matches zero rows the machine was revoked between the guard
   * check and this write, so no heartbeat row is inserted and the caller is told
   * the worker is no longer approved. Inserting the sample anyway would create an
   * "accepted" heartbeat for a machine the pool has already removed.
   *
   * Returns false when no heartbeat was recorded.
   */
  async recordHeartbeat(input: {
    workerId: string;
    load1: number;
    memFreeMb: number;
    activeJobs: number;
    isIdle: boolean;
    agentVersion?: string;
  }): Promise<boolean> {
    const now = new Date();
    // `null` rather than `undefined`, so COALESCE keeps the stored value when the
    // client did not report a version.
    const agentVersion = input.agentVersion ?? null;

    return this.prisma.$transaction(async (tx) => {
      // Serialize with claim before reading leases so the status statement sees
      // any lease that a concurrent claim just committed.
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${input.workerId}::uuid FOR UPDATE`;
      //
      // The CASE expression is cast to the enum type. PostgreSQL types its result
      // as `text`, and assigning text to a `WorkerRuntimeStatus` column is a type
      // error (42804) without the explicit cast.
      const updated = await tx.$executeRaw`
        UPDATE workers
           SET last_seen = ${now},
               is_idle = ${input.isIdle},
               runtime_status = (
                 CASE
                   WHEN EXISTS (SELECT 1 FROM job_leases WHERE worker_id = workers.id) THEN 'RUNNING'
                   WHEN ${input.activeJobs} > 0 THEN 'RUNNING'
                   WHEN ${input.isIdle} THEN 'IDLE'
                   ELSE 'BUSY'
                 END
               )::"WorkerRuntimeStatus",
               agent_version = COALESCE(${agentVersion}::text, agent_version),
               updated_at = ${now}
         WHERE id = ${input.workerId}::uuid
           AND approval_status <> 'REVOKED'
      `;

      if (updated !== 1) {
        // Revoked (or deleted) between the guard check and this statement. Do not
        // store a sample for a machine that is no longer part of the pool.
        return false;
      }

      await tx.workerHeartbeat.create({
        data: {
          workerId: input.workerId,
          timestamp: now,
          load1: input.load1,
          memFreeMb: input.memFreeMb,
          activeJobs: input.activeJobs,
          isIdle: input.isIdle,
        },
      });

      return true;
    });
  }

  /**
   * Loads the active lease for a job together with the job status.
   *
   * Used by lease renewal, event ingestion and completion. The caller compares
   * `workerId` and `attemptNo` against the request, which answers three questions
   * at once: does a lease exist, does it belong to this worker, and does its
   * attempt number match the one the worker claims to be reporting.
   */
  async findLeaseWithJob(jobId: string) {
    return this.prisma.jobLease.findUnique({
      where: { jobId },
      select: {
        jobId: true,
        workerId: true,
        attemptNo: true,
        leaseExpiresAt: true,
        job: { select: { status: true, attemptCount: true, maxAttempts: true } },
      },
    });
  }

  /**
   * Reads one attempt, used to distinguish "stale attempt" from "already finished".
   *
   * Completion needs this to answer a duplicate request with 200 instead of 409:
   * the attempt exists and is the current one, it simply is no longer running.
   */
  async findAttempt(jobId: string, attemptNo: number) {
    return this.prisma.jobAttempt.findUnique({
      where: { jobId_attemptNo: { jobId, attemptNo } },
      select: {
        id: true,
        jobId: true,
        attemptNo: true,
        workerId: true,
        status: true,
      },
    });
  }

  /**
   * Extends a lease.
   *
   * The `updateMany` predicate repeats the ownership conditions so the extension is
   * atomic with respect to the check. Two workers cannot both extend the same
   * lease because only the owning worker's id matches.
   */
  async extendLease(input: {
    jobId: string;
    workerId: string;
    attemptNo: number;
    leaseSeconds: number;
  }): Promise<Date | null> {
    const now = new Date();
    const newExpiry = new Date(now.getTime() + input.leaseSeconds * 1000);

    const updated = await this.prisma.jobLease.updateMany({
      where: {
        jobId: input.jobId,
        workerId: input.workerId,
        attemptNo: input.attemptNo,
        leaseExpiresAt: { gt: now },
      },
      data: { leaseExpiresAt: newExpiry, heartbeatAt: now },
    });

    return updated.count === 1 ? newExpiry : null;
  }

  /**
   * Appends log events for an attempt in a single bulk insert.
   *
   * `createMany` produces one INSERT with many value tuples, which matters because
   * the worker flushes a batch roughly once a second per running job.
   */
  async insertLogEvents(
    tx: Prisma.TransactionClient,
    events: Array<{
      jobId: string;
      attemptNo: number;
      timestamp: Date;
      stream: 'STDOUT' | 'STDERR';
      message: string;
    }>,
  ): Promise<number> {
    if (events.length === 0) {
      return 0;
    }

    const result = await tx.jobEvent.createMany({
      data: events.map((event) => ({
        jobId: event.jobId,
        attemptNo: event.attemptNo,
        timestamp: event.timestamp,
        type: 'LOG' as const,
        stream: event.stream,
        message: event.message,
      })),
    });

    return result.count;
  }

  /**
   * Sums the bytes already stored for a job's log.
   *
   * Uses `octet_length` rather than `length` so the accounting matches the byte
   * cap rather than the character count: a multi-byte character must count as
   * its full encoded size, which is how the worker's batch budget measures it.
   */
  async currentLogBytes(jobId: string): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ total: bigint | null }>>`
      SELECT COALESCE(SUM(octet_length(message)), 0) AS total
      FROM job_events
      WHERE job_id = ${jobId}::uuid
        AND type = 'LOG'
    `;

    const total = rows[0]?.total ?? 0n;
    return Number(total);
  }

  /** True when a truncation marker has already been written for this job. */
  async hasTruncationMarker(jobId: string): Promise<boolean> {
    const marker = await this.prisma.jobEvent.findFirst({
      where: { jobId, type: 'STATE', message: { contains: '[labpool] Log storage for this job' } },
      select: { id: true },
    });
    return marker !== null;
  }

  /**
   * Completes an attempt and the job it belongs to, transactionally.
   *
   * Correctness requirements, all enforced inside one transaction:
   *
   *   1. The job and lease rows are locked first, so two completion requests
   *      cannot interleave between the checks and the writes.
   *   2. The lease must exist, belong to this worker, and cover this attempt.
   *   3. The lease must not be expired. An expired lease means the attempt may
   *      already have been requeued elsewhere, so a late completion must not be
   *      allowed to overwrite the newer attempt's outcome.
   *   4. The job must still be RUNNING.
   *   5. Each write must affect exactly the expected number of rows. If any write
   *      affects a different count, the transaction throws and rolls back, so a
   *      partially applied completion can never be committed.
   *
   * Duplicate handling: if the lease is already gone but the attempt exists, was
   * completed, and belongs to this worker, the original report already applied the
   * transition. That is a `duplicate`, which the endpoint answers 200. It does
   * **not** touch the worker row: by the time a retry arrives the machine may
   * already be running a different job, and clearing it would make a busy machine
   * claimable again.
   */
  async completeAttempt(input: {
    jobId: string;
    workerId: string;
    attemptNo: number;
    exitCode: number;
    timedOut: boolean;
    jobStatus: JobStatus;
    attemptStatus: AttemptStatus;
    failureReason: string | null;
  }): Promise<CompletionOutcome> {
    return this.prisma.$transaction(async (tx) => {
      // Lock the lease and the job together. `FOR UPDATE OF l, j` blocks a
      // concurrent completion of the same job until this transaction finishes,
      // which is what makes the row-count checks below meaningful.
      const locked = await tx.$queryRaw<
        Array<{
          worker_id: string;
          attempt_no: number;
          lease_expires_at: Date;
          job_status: JobStatus;
        }>
      >`
        SELECT l.worker_id, l.attempt_no, l.lease_expires_at, j.status AS job_status
        FROM job_leases l
        INNER JOIN jobs j ON j.id = l.job_id
        WHERE l.job_id = ${input.jobId}::uuid
        FOR UPDATE OF l, j
      `;

      const lease = locked[0];
      const now = new Date();

      if (!lease) {
        // No live lease. Distinguish a genuine retry of an already-finished
        // attempt from a stale worker poking a job it does not own.
        const attempt = await tx.jobAttempt.findUnique({
          where: { jobId_attemptNo: { jobId: input.jobId, attemptNo: input.attemptNo } },
          select: { workerId: true, status: true },
        });

        if (attempt?.workerId === input.workerId && attempt.status === AttemptStatus.LOST) {
          return { kind: 'lease-expired' };
        }

        if (
          attempt &&
          attempt.workerId === input.workerId &&
          attempt.status !== AttemptStatus.RUNNING
        ) {
          // Already completed by this worker. Idempotent success, and crucially
          // the worker row is left untouched.
          return { kind: 'duplicate' };
        }
        return { kind: 'no-lease' };
      }

      // Ownership and attempt identity are checked against the locked rows, so a
      // change that landed since the pre-check cannot slip through.
      if (lease.worker_id !== input.workerId) {
        return { kind: 'other-worker' };
      }
      if (lease.attempt_no !== input.attemptNo) {
        return { kind: 'attempt-mismatch' };
      }
      if (new Date(lease.lease_expires_at).getTime() <= now.getTime()) {
        // The lease lapsed. Completion is refused so a late report cannot
        // overwrite a newer attempt (the reaper may have requeued the job).
        return { kind: 'lease-expired' };
      }
      if (lease.job_status !== JobStatus.RUNNING) {
        return { kind: 'job-not-running', jobStatus: lease.job_status };
      }

      // 1. Close the attempt. The predicate repeats every ownership condition so
      //    the row cannot have changed; exactly one row must match.
      const attemptUpdated = await tx.jobAttempt.updateMany({
        where: {
          jobId: input.jobId,
          attemptNo: input.attemptNo,
          workerId: input.workerId,
          status: AttemptStatus.RUNNING,
        },
        data: {
          status: input.attemptStatus,
          finishedAt: now,
          exitCode: input.exitCode,
          failureReason: input.failureReason,
        },
      });
      if (attemptUpdated.count !== 1) {
        throw new Error(
          `Completion inconsistency: attempt update matched ${attemptUpdated.count} rows for job ${input.jobId}`,
        );
      }

      // 2. Close the job. Guarded on RUNNING; exactly one row must match.
      const jobUpdated = await tx.job.updateMany({
        where: { id: input.jobId, status: JobStatus.RUNNING },
        data: {
          status: input.jobStatus,
          finishedAt: now,
          failureReason: input.failureReason,
        },
      });
      if (jobUpdated.count !== 1) {
        throw new Error(
          `Completion inconsistency: job update matched ${jobUpdated.count} rows for job ${input.jobId}`,
        );
      }
      await tx.jobArchive.updateMany({
        where: { jobId: input.jobId },
        data: { expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) },
      });

      // 3. Delete the lease, scoped to this job, worker and attempt. Deleting by
      //    job alone would remove a lease belonging to a different attempt.
      const leaseDeleted = await tx.jobLease.deleteMany({
        where: {
          jobId: input.jobId,
          workerId: input.workerId,
          attemptNo: input.attemptNo,
        },
      });
      if (leaseDeleted.count !== 1) {
        throw new Error(
          `Completion inconsistency: lease delete matched ${leaseDeleted.count} rows for job ${input.jobId}`,
        );
      }

      // 4. Return the machine to the pool. Guarded so a revoked machine is not
      //    re-marked idle, and so this only affects the worker that owned the
      //    attempt.
      const workerUpdated = await tx.worker.updateMany({
        where: {
          id: input.workerId,
          approvalStatus: { not: 'REVOKED' },
        },
        data: { runtimeStatus: WorkerRuntimeStatus.IDLE, isIdle: true },
      });
      // Zero is acceptable here exactly when the worker was revoked during the
      // job: there is nothing to release and the machine must stay out of the
      // pool. Any count above one would indicate a corrupt worker row.
      if (workerUpdated.count > 1) {
        throw new Error(
          `Completion inconsistency: worker update matched ${workerUpdated.count} rows for ${input.workerId}`,
        );
      }

      // 5. Record the outcome so the log stream shows how the attempt ended.
      await tx.jobEvent.create({
        data: {
          jobId: input.jobId,
          attemptNo: input.attemptNo,
          timestamp: now,
          type: 'STATE',
          stream: null,
          message: buildCompletionMessage(input.exitCode, input.timedOut, input.jobStatus),
        },
      });

      return { kind: 'applied' };
    });
  }
}

/**
 * Chooses the reference handed to the worker for an approved image.
 *
 * Contract note: the current Go worker reads `image` from the claim response and
 * passes it straight to `docker run`. When the allow-list row has a digest, the
 * digest-pinned form `name@sha256:...` is returned so the worker pulls exactly the
 * approved content rather than whatever the tag points at today. When there is no
 * digest (M0 rows seeded by tag only) the plain name is returned.
 *
 * The field is still called `image` because that is what the worker decodes.
 * Returning only `image_digest` would break the current worker, so the digest is
 * folded into the value instead.
 */
export function resolveImageReference(name: string, digest: string | null): string {
  if (!digest) {
    return name;
  }
  // Avoid producing "alpine:3@sha256:..." for a name that somehow already carries
  // a digest, which would be an invalid Docker reference.
  if (name.includes('@')) {
    return name;
  }
  return `${name}@${digest}`;
}

/** Human-readable state event recorded when an attempt finishes. */
function buildCompletionMessage(exitCode: number, timedOut: boolean, status: JobStatus): string {
  if (timedOut) {
    return `Attempt timed out and was killed by the worker (exit code ${exitCode})`;
  }
  if (status === JobStatus.SUCCEEDED) {
    return 'Attempt completed successfully with exit code 0';
  }
  return `Attempt finished with exit code ${exitCode}`;
}
