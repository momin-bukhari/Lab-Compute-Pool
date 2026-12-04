/**
 * Central definition of the job resource limits.
 *
 * These numbers appear in three places and must stay consistent:
 *   - request validation (so the student gets a readable 400),
 *   - the CHECK constraints in the database (so no path can bypass them),
 *   - the documentation in docs/API_CONTRACT.md.
 *
 * Keeping them in one module means the controllers and the seed data never
 * hard-code their own copy, which is the usual way such limits drift apart.
 */

/** Smallest CPU request accepted, in vCPU. */
export const MIN_CPU = 0.5;

/** Largest CPU request accepted, in vCPU. A single lab machine has 4. */
export const MAX_CPU = 4;

/**
 * Granularity of a CPU request, in vCPU.
 *
 * Requests must be an exact multiple of this value. Docker accepts fractional
 * `--cpus` values such as 0.7, but the pool's capacity accounting is meaningless
 * at arbitrary precision, and a student asking for 0.7 of a 4-vCPU machine
 * leaves a slice no other job can use. Half-vCPU steps keep the arithmetic exact.
 *
 * The same rule is enforced by the `jobs_cpu_half_increment_check` database
 * constraint, so a path that bypasses the DTO still cannot store it.
 */
export const CPU_STEP = 0.5;

/** Smallest memory request accepted, in megabytes. */
export const MIN_MEMORY_MB = 1;

/** Largest memory request accepted, in megabytes (half of a 16 GB machine). */
export const MAX_MEMORY_MB = 8192;

/** Shortest job timeout accepted, in seconds. */
export const MIN_TIMEOUT_S = 60;

/** Longest job timeout accepted, in seconds (24 hours). */
export const MAX_TIMEOUT_S = 86400;

/** Retry budget for machine failures only. See implementation plan I-DR3. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** Maximum length of a single container argument, in characters. */
export const MAX_COMMAND_ARG_LENGTH = 4096;

/** Maximum number of arguments in a container command. */
export const MAX_COMMAND_ARGS = 64;

/**
 * Lease time to live in seconds.
 *
 * The worker renews every 5 seconds, so 15 seconds tolerates two consecutive
 * missed renewals before the executive considers the machine gone. This is a
 * constant rather than configuration because the worker's cadence is fixed by
 * the worker's own implementation.
 */
export const LEASE_TTL_SECONDS = 15;

/** Maximum accepted size of one log-batch request, in bytes. */
export const MAX_EVENT_BATCH_BYTES = 64 * 1024;

/** Maximum length of a single log line, in bytes. Longer lines are truncated. */
export const MAX_LOG_LINE_BYTES = 8 * 1024;

/** Maximum total log storage per job, in bytes. */
export const MAX_JOB_LOG_BYTES = 5 * 1024 * 1024;

/**
 * Marker appended to a job's log stream when the 5 MB cap is reached.
 *
 * Without this the student would simply see logs stop with no explanation. The
 * marker is written once, and further batches for that job are dropped without
 * another marker, so the record stays truthful about why output is missing.
 */
export const LOG_TRUNCATION_MARKER =
  '[labpool] Log storage for this job reached the 5 MB limit. Further output was dropped.';

/** Retention window for job logs and events, in days (FR-9). */
export const LOG_RETENTION_DAYS = 30;

/** Default and maximum page size for list endpoints. */
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
