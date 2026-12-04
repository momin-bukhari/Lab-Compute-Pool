import { ImageStatus, UserRole } from '@prisma/client';
import { resolveImageReference } from '../../src/workers/workers.repository';
import { canAccessJob } from '../../src/jobs/types/job.types';
import { parseDurationToSeconds, validateEnvironment } from '../../src/config/env.validation';

/**
 * Unit tests for cross-cutting rules that are easy to break silently: the image
 * reference handed to the worker, the job ownership rule, and environment
 * validation. None of them need a database.
 */

describe('resolveImageReference', () => {
  it('returns the plain tag when no digest is known', () => {
    expect(resolveImageReference('alpine:3', null)).toBe('alpine:3');
  });

  it('pins the reference to its digest when one is known', () => {
    // The worker reads `image`, so the digest has to be folded into that value
    // instead of being returned in a separate field the worker would ignore.
    expect(resolveImageReference('alpine:3', 'sha256:abc')).toBe('alpine:3@sha256:abc');
  });

  it('does not double-append a digest to an already pinned name', () => {
    expect(resolveImageReference('alpine@sha256:abc', 'sha256:def')).toBe('alpine@sha256:abc');
  });
});

describe('canAccessJob', () => {
  const ownerId = '11111111-1111-4111-8111-111111111111';
  const otherId = '22222222-2222-4222-8222-222222222222';

  it('lets a student read their own job', () => {
    expect(canAccessJob({ id: ownerId, role: UserRole.STUDENT }, ownerId)).toBe(true);
  });

  it("denies a student access to another student's job", () => {
    expect(canAccessJob({ id: otherId, role: UserRole.STUDENT }, ownerId)).toBe(false);
  });

  it('lets an administrator read any job', () => {
    expect(canAccessJob({ id: otherId, role: UserRole.ADMIN }, ownerId)).toBe(true);
  });
});

describe('parseDurationToSeconds', () => {
  it.each([
    ['900s', 900],
    ['15m', 900],
    ['1h', 3600],
    ['1d', 86_400],
    ['45', 45],
  ])('parses %s as %d seconds', (input, expected) => {
    expect(parseDurationToSeconds(input)).toBe(expected);
  });

  it('throws on an unparseable value', () => {
    expect(() => parseDurationToSeconds('soon')).toThrow();
  });
});

describe('validateEnvironment', () => {
  /** A complete, valid base environment used by the assertions below. */
  const validEnvironment = () => ({
    NODE_ENV: 'development',
    PORT: '3000',
    DATABASE_URL: 'postgresql://labpool:secret@localhost:5432/labpool',
    JWT_SECRET: 'a'.repeat(40),
    JWT_EXPIRES_IN: '15m',
    WORKER_TOKEN_PEPPER: 'a'.repeat(20),
  });

  it('accepts a valid environment', () => {
    expect(() => validateEnvironment(validEnvironment())).not.toThrow();
  });

  it('rejects a JWT secret shorter than 32 characters', () => {
    expect(() => validateEnvironment({ ...validEnvironment(), JWT_SECRET: 'short' })).toThrow(
      /JWT_SECRET/,
    );
  });

  it('rejects a non-postgres database URL', () => {
    expect(() =>
      validateEnvironment({ ...validEnvironment(), DATABASE_URL: 'mysql://localhost/db' }),
    ).toThrow();
  });

  it('rejects production with a development JWT placeholder', () => {
    // The whole point of the check: a placeholder must not silently survive into
    // production.
    expect(() =>
      validateEnvironment({
        ...validEnvironment(),
        NODE_ENV: 'production',
        JWT_SECRET: 'replace_with_a_secure_random_secret_at_least_32_characters',
      }),
    ).toThrow(/development/);
  });
});

describe('ImageStatus', () => {
  it('exposes the two states the allow-list relies on', () => {
    expect(ImageStatus.ALLOWLISTED).toBe('ALLOWLISTED');
    expect(ImageStatus.BLOCKED).toBe('BLOCKED');
  });
});
