import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../src/database/prisma.service';
import {
  assertTestDatabase,
  createHarness,
  hasTestDatabase,
  Harness,
  resetDatabase,
  SKIP_REASON,
} from './test-harness';
import { createUser, request } from './fixtures';

/**
 * Login rate limiting.
 *
 * The suite normally disables throttling (see test/setup/integration-env.ts),
 * because a test run performs far more logins than a human ever would. This file
 * is the one place that turns it back on and proves the limit actually fires, so
 * switching it off for convenience elsewhere does not leave the protection
 * untested.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('login rate limiting (requires PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    assertTestDatabase();
    // Throttling is enabled for this suite only.
    process.env.THROTTLE_DISABLED = 'false';

    harness = await createHarness();
    app = harness.app;
    prisma = harness.prisma;
  });

  afterAll(async () => {
    await app?.close();
    // Restore the setting so a later suite is not affected by ordering.
    process.env.THROTTLE_DISABLED = 'true';
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  if (!hasTestDatabase()) {
    it('is skipped', () => {
      console.warn(SKIP_REASON);
    });
  }

  it('answers 429 after ten failed attempts in a minute', async () => {
    await createUser(prisma, { email: 'student@test.local' });

    // The login route allows ten attempts per minute. The eleventh must be
    // rejected with 429 regardless of whether the credentials are correct.
    const attempts = [];
    for (let i = 0; i < 11; i += 1) {
      attempts.push(
        await request(app.getHttpServer())
          .post('/auth/login')
          .send({ email: 'student@test.local', password: 'wrong-password' }),
      );
    }

    const statuses = attempts.map((response) => response.status);
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(attempts[10]?.body.code).toBe('RATE_LIMITED');
  });
});
