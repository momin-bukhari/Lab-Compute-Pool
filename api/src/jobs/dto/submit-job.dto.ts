import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  Matches,
  IsString,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import {
  CPU_STEP,
  MAX_COMMAND_ARGS,
  MAX_COMMAND_ARG_LENGTH,
  MAX_CPU,
  MAX_MEMORY_MB,
  MAX_TIMEOUT_S,
  MIN_CPU,
  MIN_MEMORY_MB,
  MIN_TIMEOUT_S,
} from '../../config/job-limits';

/**
 * Validates that a number is an exact multiple of a step.
 *
 * `class-validator`'s built-in `@IsDivisibleBy` delegates to the `validator`
 * package, which stringifies the value and does not handle a fractional divisor
 * such as 0.5 (it rejects 1 and 2 as well as 0.7). Rather than depend on that,
 * the test is done in integer space: scale both the value and the step by 100,
 * round, and require an exact remainder. CPU values have at most two decimal
 * places, so this is exact and free of floating-point drift.
 */
@ValidatorConstraint({ name: 'isMultipleOfStep', async: false })
class IsMultipleOfStepConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    const [step] = args.constraints as [number];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return false;
    }
    const scaledValue = Math.round(value * 100);
    const scaledStep = Math.round(step * 100);
    return scaledStep !== 0 && scaledValue % scaledStep === 0;
  }

  defaultMessage(args: ValidationArguments): string {
    const [step] = args.constraints as [number];
    return `cpu must be a multiple of ${step} vCPU`;
  }
}

/**
 * Request body for submitting a job.
 *
 * Compatibility note: the current Go worker claims a job spec whose image field
 * is a plain Docker reference (`"image": "alpine:3"`). The architecture
 * documentation discusses an `image_digest` field for a later milestone. This
 * DTO therefore accepts `image` as the primary field and `image_digest` as an
 * optional alternative, and the service resolves either to an allow-listed
 * image record. Returning the digest-pinned reference to the worker happens at
 * claim time, so the worker contract is unchanged.
 *
 * There is no archive field. The Go worker's current contract has no input
 * mounting and no output relay (implementation plan M2), so accepting an upload
 * would promise something the pipeline cannot deliver. See
 * docs/API_CONTRACT.md for the documented limitation.
 */
export class SubmitJobDto {
  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, { message: 'archive_id must be a UUID v4' })
  archive_id?: string;
  /**
   * Docker image reference, for example "alpine:3". Must match an approved image
   * on the allow-list. A tag or a digest-pinned reference is accepted; an
   * arbitrary repository is rejected by the service.
   */
  @IsOptional()
  @IsString()
  @MaxLength(512, { message: 'image must not exceed 512 characters' })
  image?: string;

  /**
   * Alternative to `image`: a content digest such as "sha256:abc...". Accepted so
   * clients written against the architecture document keep working.
   */
  @IsOptional()
  @IsString()
  @MaxLength(512, { message: 'image_digest must not exceed 512 characters' })
  image_digest?: string;

  /**
   * Container argv. The first element is the executable, as with `docker run`.
   * Validated as an array of non-empty strings because the worker passes these
   * elements to the Docker CLI verbatim.
   */
  @IsArray({ message: 'command must be an array of strings' })
  @ArrayMinSize(1, { message: 'command must contain at least one argument' })
  @ArrayMaxSize(MAX_COMMAND_ARGS, {
    message: `command must not contain more than ${MAX_COMMAND_ARGS} arguments`,
  })
  @IsString({ each: true, message: 'every command argument must be a string' })
  @IsNotEmpty({ each: true, message: 'command arguments must not be empty' })
  @MaxLength(MAX_COMMAND_ARG_LENGTH, {
    each: true,
    message: `each command argument must not exceed ${MAX_COMMAND_ARG_LENGTH} characters`,
  })
  command!: string[];

  /**
   * vCPU request. Must be an exact multiple of `CPU_STEP` (0.5), because the
   * pool accounts capacity in half-vCPU slots and a value such as 0.7 leaves a
   * slice no other job can use. `@Type` converts a JSON string to a number so a
   * form post that sends "2" is treated the same as 2.
   */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'cpu must be a number' })
  @Min(MIN_CPU, { message: `cpu must be at least ${MIN_CPU}` })
  @Max(MAX_CPU, { message: `cpu must not exceed ${MAX_CPU} vCPU` })
  @Validate(IsMultipleOfStepConstraint, [CPU_STEP])
  cpu!: number;

  @Type(() => Number)
  @IsInt({ message: 'memory_mb must be an integer' })
  @Min(MIN_MEMORY_MB, { message: `memory_mb must be at least ${MIN_MEMORY_MB}` })
  @Max(MAX_MEMORY_MB, { message: `memory_mb must not exceed ${MAX_MEMORY_MB}` })
  memory_mb!: number;

  @Type(() => Number)
  @IsInt({ message: 'timeout_s must be an integer' })
  @Min(MIN_TIMEOUT_S, { message: `timeout_s must be at least ${MIN_TIMEOUT_S}` })
  @Max(MAX_TIMEOUT_S, { message: `timeout_s must not exceed ${MAX_TIMEOUT_S}` })
  timeout_s!: number;
}

/**
 * Query parameters for the job list endpoint.
 *
 * Both values are optional. `limit` is capped at the documented maximum so a
 * client cannot ask for an unbounded page, which is what keeps the list endpoint
 * cheap for a student with a long history.
 */
export class ListJobsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be an integer' })
  @Min(1, { message: 'limit must be at least 1' })
  @Max(100, { message: 'limit must not exceed 100' })
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'offset must be an integer' })
  @Min(0, { message: 'offset must not be negative' })
  offset?: number;

  /**
   * Optional status filter, useful for a dashboard tab that shows only running
   * jobs. The values match the JobStatus enum exactly.
   */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsIn(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'], {
    message: 'status must be one of QUEUED, RUNNING, SUCCEEDED, FAILED, CANCELLED',
  })
  status?: string;

  /** Optional substring of a job UUID. */
  @IsOptional()
  @IsString()
  search?: string;
}

/**
 * Query parameters for the log stream and history endpoints.
 *
 * Resume uses a compound cursor rather than a single timestamp, because log lines
 * frequently share a millisecond and a timestamp-only cursor would replay or skip
 * them. The three parts mirror the sort order exactly:
 *
 *   `after_ts`        - event timestamp (ISO 8601)
 *   `after_created_at` - row insertion time (ISO 8601), the middle tie-break
 *   `after_id`        - event UUID, the final total tie-break
 *
 * All three are required together. Supplying only some of them is rejected, since
 * a partial cursor cannot express "sort strictly after this row".
 */
export class StreamLogsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  after_ts?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  after_created_at?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  after_id?: string;

  /**
   * Page size for the history endpoint. Ignored by the SSE stream, which uses its
   * own internal batch size. Clamped in the controller so a client cannot ask for
   * an unbounded page.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be an integer' })
  @Min(1, { message: 'limit must be at least 1' })
  @Max(1000, { message: 'limit must not exceed 1000' })
  limit?: number;
}
