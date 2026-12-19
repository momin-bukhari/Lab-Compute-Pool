/**
 * Wire types for the Lab Compute Pool API.
 *
 * These mirror the server's own types rather than being invented here:
 *
 *   - job shapes        -> api/src/jobs/types/job.types.ts
 *   - account shapes    -> api/src/auth/types/auth.types.ts
 *   - catalog shapes    -> api/src/catalog/dto/catalog.dto.ts
 *
 * The API speaks snake_case on the wire, so these types do too. Converting to
 * camelCase would move the translation to every component and spread the
 * difference across the codebase, which is how a client and a server drift
 * apart.
 */

export type UserRole = 'STUDENT' | 'ADMIN';

export type JobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

/**
 * The state of one execution attempt.
 *
 * LOST and FAILED are different things and the dashboard never merges them:
 * LOST means the machine stopped reporting and the job will be retried
 * elsewhere, FAILED means the container ran and exited non-zero.
 */
export type AttemptStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'LOST';

export type JobEventType = 'LOG' | 'STATE';

export type LogStream = 'STDOUT' | 'STDERR';

/** The account behind a session. */
export interface PublicUser {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
}

/** Response of a successful login. */
export interface LoginResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: PublicUser;
}

/** A single job in a list response. */
export interface JobSummary {
  job_id: string;
  status: JobStatus;
  image: string;
  command: string[];
  input_archive?: { id: string; size_bytes: number; sha256: string } | null;
  cpu: number;
  memory_mb: number;
  timeout_s: number;
  attempt_count: number;
  max_attempts: number;
  submitted_at: string;
  started_at: string | null;
  finished_at: string | null;
  worker_id: string | null;
}

/** One attempt inside a job detail response. */
export interface JobAttemptSummary {
  attempt_no: number;
  worker_id: string;
  status: AttemptStatus;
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
  image_digest: string | null;
}

/** A page of jobs. */
export interface JobListResponse {
  items: JobSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** Response of a successful submission. */
export interface SubmitJobResponse {
  job_id: string;
  status: 'QUEUED';
}

/** One event as delivered over SSE. */
export interface JobEventDto {
  id: string;
  ts: string;
  attempt_no: number | null;
  type: JobEventType;
  stream: LogStream | null;
  text: string;
}

/** One allow-listed image. */
export interface CatalogImage {
  id: string;
  name: string;
  digest: string | null;
}

/** One lab machine in the pool. */
export interface CatalogWorker {
  id: string;
  hostname: string;
  runtime_status: string;
  is_idle: boolean;
  cpu_total: number;
  mem_total: number;
}

/** A listing of catalog rows. */
export interface CatalogResponse<T> {
  items: T[];
  total: number;
}

/** One field-level validation problem, as the API reports it. */
export interface ApiErrorDetail {
  field: string;
  message: string;
}
