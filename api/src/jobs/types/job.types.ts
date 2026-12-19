import { JobAttempt, JobStatus, UserRole } from '@prisma/client';

/** Response of a successful job submission: HTTP 202. */
export interface SubmitJobResponse {
  job_id: string;
  status: 'QUEUED';
}

/** A single job in a list response. */
export interface JobSummary {
  job_id: string;
  status: JobStatus;
  image: string;
  command: string[];
  cpu: number;
  memory_mb: number;
  timeout_s: number;
  attempt_count: number;
  max_attempts: number;
  submitted_at: string;
  started_at: string | null;
  finished_at: string | null;
  /**
   * The machine that holds the most recent attempt, or null when the job has
   * never been dispatched.
   *
   * The id is returned rather than a hostname because a hostname is a property
   * of the pool's membership, not of the job: a client resolves it against the
   * worker catalog, which is the same source of truth the attempts table uses.
   */
  worker_id: string | null;
  input_archive: { id: string; size_bytes: number; sha256: string } | null;
}

/** One attempt inside a job detail response. */
export interface JobAttemptSummary {
  attempt_no: number;
  worker_id: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  exit_code: number | null;
  failure_reason: string | null;
}

/** Full job detail, including owner and attempt history. */
export interface JobDetailResponse extends JobSummary {
  owner: {
    id: string;
    email: string;
    display_name: string;
  };
  failure_reason: string | null;
  cancelled_at: string | null;
  attempts: JobAttemptSummary[];
  /** Digest of the image, when the allow-list entry has one. */
  image_digest: string | null;
}

/**
 * One event as delivered over SSE or the log listing.
 *
 * `ts` mirrors the worker's own field name for a log line so a client can reuse
 * the same parsing code for stored and live events.
 */
export interface JobEventDto {
  id: string;
  ts: string;
  attempt_no: number | null;
  type: 'LOG' | 'STATE';
  stream: 'STDOUT' | 'STDERR' | null;
  text: string;
}

/**
 * Wire form of the compound log cursor.
 *
 * These three fields are exactly the query parameters accepted by the log
 * endpoints, so a client can pass the returned object straight back. Together they
 * identify one row unambiguously even when several events share a timestamp.
 */
export interface LogCursorDto {
  after_ts: string;
  after_created_at: string;
  after_id: string;
}

/** Maps a stored attempt row to the response shape. */
export function toAttemptSummary(attempt: JobAttempt): JobAttemptSummary {
  return {
    attempt_no: attempt.attemptNo,
    worker_id: attempt.workerId,
    status: attempt.status,
    started_at: attempt.startedAt.toISOString(),
    finished_at: attempt.finishedAt ? attempt.finishedAt.toISOString() : null,
    exit_code: attempt.exitCode,
    failure_reason: attempt.failureReason,
  };
}

/**
 * True when the caller may read or cancel the given job.
 *
 * Administrators may act on any job; students only on their own. Expressed as a
 * function so the same rule is used by the controller, the service and the SSE
 * endpoint instead of being re-implemented three times.
 */
export function canAccessJob(caller: { id: string; role: UserRole }, jobOwnerId: string): boolean {
  return caller.role === UserRole.ADMIN || caller.id === jobOwnerId;
}
