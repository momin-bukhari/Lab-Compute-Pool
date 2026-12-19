import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_COMMAND_ARGS } from '../../config/job-limits';

/**
 * Worker heartbeat request.
 *
 * Mirrors the payload built by `internal/api.Client.Heartbeat` in the Go worker
 * (worker/internal/api/client.go): load1, mem_free_mb, active_jobs, is_idle. The
 * field names are part of the contract and cannot be renamed.
 */
export class WorkerHeartbeatDto {
  @Type(() => Number)
  @IsNumber({}, { message: 'load1 must be a number' })
  @Min(0, { message: 'load1 must not be negative' })
  load1!: number;

  @Type(() => Number)
  @IsInt({ message: 'mem_free_mb must be an integer' })
  @Min(0, { message: 'mem_free_mb must not be negative' })
  mem_free_mb!: number;

  @Type(() => Number)
  @IsInt({ message: 'active_jobs must be an integer' })
  @Min(0, { message: 'active_jobs must not be negative' })
  active_jobs!: number;

  @IsBoolean({ message: 'is_idle must be a boolean' })
  is_idle!: boolean;
}

/**
 * Lease renewal request: `{ "attempt_no": 1 }`.
 *
 * The worker sends only the attempt number; the job and worker identities come
 * from the route.
 */
export class JobLeaseHeartbeatDto {
  @Type(() => Number)
  @IsInt({ message: 'attempt_no must be an integer' })
  @Min(1, { message: 'attempt_no must be at least 1' })
  attempt_no!: number;
}

/**
 * One log line inside an event batch.
 *
 * Shape taken from `internal/api.LogLine`: ts, stream, text. Only "stdout" and
 * "stderr" are accepted, matching the worker's two emitters.
 */
export class LogLineDto {
  @IsISO8601(
    { strict: true },
    { message: 'ts must be an ISO 8601 timestamp, for example 2026-12-02T10:00:05Z' },
  )
  ts!: string;

  @IsIn(['stdout', 'stderr'], { message: 'stream must be either stdout or stderr' })
  stream!: 'stdout' | 'stderr';

  /**
   * No MaxLength here on purpose. The worker already truncates lines at 8 KB, but
   * the backend must enforce its own limit because it cannot trust the client. The
   * service truncates rather than rejects so a single long line does not fail an
   * entire batch; see the size accounting in WorkersService.appendEvents.
   */
  @IsString({ message: 'text must be a string' })
  text!: string;
}

/**
 * Log batch request: `{ attempt_no, batch: [...] }`.
 *
 * The 64 KB cap is enforced against the serialised body by the service, not by a
 * decorator, because it is a limit on the whole request rather than on one field.
 * `ArrayMaxSize` here is a coarse guard so a hostile client cannot make the
 * validator iterate over millions of entries.
 */
export class PostEventsDto {
  @Type(() => Number)
  @IsInt({ message: 'attempt_no must be an integer' })
  @Min(1, { message: 'attempt_no must be at least 1' })
  attempt_no!: number;

  @IsArray({ message: 'batch must be an array' })
  @ArrayMaxSize(2048, { message: 'batch must not contain more than 2048 lines' })
  @ValidateNested({ each: true })
  @Type(() => LogLineDto)
  batch!: LogLineDto[];
}

/**
 * Completion request: `{ attempt_no, exit_code, timed_out }`.
 *
 * The current worker sends these three fields and no output manifest (M2 defers
 * it). `manifest` is therefore not part of the required contract; the service
 * ignores it if present so a future worker version does not break.
 */
export class CompleteJobDto {
  @Type(() => Number)
  @IsInt({ message: 'attempt_no must be an integer' })
  @Min(1, { message: 'attempt_no must be at least 1' })
  attempt_no!: number;

  /**
   * Process exit code. Negative values are accepted because the Go worker reports
   * -1 when it fails to start the container at all (see scheduler.executeJob).
   */
  @Type(() => Number)
  @IsInt({ message: 'exit_code must be an integer' })
  exit_code!: number;

  @IsBoolean({ message: 'timed_out must be a boolean' })
  timed_out!: boolean;
}

/**
 * The job specification handed to a worker on a successful claim.
 *
 * This is the exact shape `internal/api.JobSpec` decodes. Field names, nesting and
 * types are fixed by the Go struct and must not change. In particular the field is
 * `image`, not `image_digest`: the current worker reads `image` and ignores
 * anything else, so the digest-pinned reference is placed in `image`.
 */
export interface ClaimedJobSpec {
  job_id: string;
  attempt_no: number;
  image: string;
  command: string[];
  cpu: number;
  memory_mb: number;
  timeout_s: number;
  lease_expires_at: string;
  input_archive?: { id: string; size_bytes: number; sha256: string };
}

/** Worker heartbeat response. Commands stay empty until M3 wires cancellation. */
export interface WorkerHeartbeatResponse {
  commands: string[];
}

/** Lease renewal response. */
export interface LeaseResponse {
  lease_expires_at: string;
}

/** Shape of one event returned to a caller reading the stored log. */
export interface StoredEvent {
  id: string;
  ts: string;
  attempt_no: number | null;
  type: 'LOG' | 'STATE';
  stream: 'STDOUT' | 'STDERR' | null;
  text: string;
}

/** Compile-time guard that the command array can never exceed the DB limit. */
export type ValidatedCommand = string[] & { readonly __maxArgs?: typeof MAX_COMMAND_ARGS };
