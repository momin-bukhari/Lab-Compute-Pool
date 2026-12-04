import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SubmitJobDto } from '../../src/jobs/dto/submit-job.dto';
import {
  MAX_CPU,
  MAX_MEMORY_MB,
  MAX_TIMEOUT_S,
  MIN_CPU,
  MIN_MEMORY_MB,
  MIN_TIMEOUT_S,
} from '../../src/config/job-limits';

/**
 * Unit tests for job submission validation.
 *
 * These cover the resource limits the assignment requires, without a database:
 * class-validator is the first gate, and a value that passes here is the only
 * kind that reaches the service and then the CHECK constraints.
 */

/** Builds a DTO instance from a plain object, as the ValidationPipe would. */
function makeDto(overrides: Record<string, unknown> = {}): SubmitJobDto {
  return plainToInstance(SubmitJobDto, {
    image: 'alpine:3',
    command: ['sh', '-c', 'echo hello'],
    cpu: 1,
    memory_mb: 512,
    timeout_s: 300,
    ...overrides,
  });
}

/** Returns the list of failed property names for a payload. */
async function failedProperties(payload: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(makeDto(payload), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.map((error) => error.property);
}

describe('SubmitJobDto', () => {
  it('accepts a valid submission', async () => {
    expect(await failedProperties({})).toEqual([]);
  });

  it('accepts the minimum CPU value of 0.5', async () => {
    expect(await failedProperties({ cpu: MIN_CPU })).toEqual([]);
  });

  it.each([0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4])('accepts the half-vCPU step value %s', async (cpu) => {
    expect(await failedProperties({ cpu })).toEqual([]);
  });

  it.each([0.7, 1.1, 1.25, 2.3])('rejects the non-half-vCPU value %s', async (cpu) => {
    expect(await failedProperties({ cpu })).toContain('cpu');
  });

  it('rejects CPU below the minimum', async () => {
    expect(await failedProperties({ cpu: MIN_CPU - 0.1 })).toContain('cpu');
  });

  it('rejects CPU above the maximum', async () => {
    expect(await failedProperties({ cpu: MAX_CPU + 0.5 })).toContain('cpu');
  });

  it('rejects memory below the minimum', async () => {
    expect(await failedProperties({ memory_mb: MIN_MEMORY_MB - 1 })).toContain('memory_mb');
  });

  it('rejects memory above the maximum', async () => {
    expect(await failedProperties({ memory_mb: MAX_MEMORY_MB + 1 })).toContain('memory_mb');
  });

  it('rejects a non-integer memory value', async () => {
    expect(await failedProperties({ memory_mb: 512.5 })).toContain('memory_mb');
  });

  it('rejects a timeout below the minimum', async () => {
    expect(await failedProperties({ timeout_s: MIN_TIMEOUT_S - 1 })).toContain('timeout_s');
  });

  it('rejects a timeout above the maximum', async () => {
    expect(await failedProperties({ timeout_s: MAX_TIMEOUT_S + 1 })).toContain('timeout_s');
  });

  it('rejects an empty command array', async () => {
    expect(await failedProperties({ command: [] })).toContain('command');
  });

  it('rejects a command containing a non-string element', async () => {
    expect(await failedProperties({ command: ['sh', 42] })).toContain('command');
  });

  it('rejects a command containing an empty argument', async () => {
    expect(await failedProperties({ command: ['sh', ''] })).toContain('command');
  });

  it('rejects unknown properties rather than silently dropping them', async () => {
    // `forbidNonWhitelisted` is what turns a misspelled field into an error
    // instead of a job that silently runs with the default value.
    expect(await failedProperties({ cpu_limit: 2 })).toContain('cpu_limit');
  });
});
