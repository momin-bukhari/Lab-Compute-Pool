import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../src/database/prisma.service';
import {
  assertTestDatabase,
  createHarness,
  hasTestDatabase,
  Harness,
  resetDatabase,
  SKIP_REASON,
} from '../integration/test-harness';
import {
  createImage,
  createQueuedJob,
  createUser,
  loginAs,
  request,
} from '../integration/fixtures';

/**
 * Stable compound log cursor.
 *
 * The events of a job are ordered by (timestamp, created_at, id). A cursor that
 * carried only the timestamp would be ambiguous for rows that share a millisecond,
 * which is the normal case for a burst of log lines. These tests page through such
 * a burst and assert that every event is returned exactly once, in order, and that
 * a partial cursor is rejected.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('log cursor (requires PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    assertTestDatabase();
    harness = await createHarness();
    app = harness.app;
    prisma = harness.prisma;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  if (!hasTestDatabase()) {
    it('is skipped', () => {
      console.warn(SKIP_REASON);
    });
  }

  /**
   * Creates a job with `count` LOG events that all share one `timestamp` but have
   * increasing `created_at` values, in insertion order.
   *
   * This is the realistic collision: the worker stamps a whole batch with the same
   * clock reading, while `created_at` records the order the rows were inserted. The
   * compound cursor must use the middle component to keep that order.
   */
  async function jobWithCollidingEvents(
    count: number,
  ): Promise<{ jobId: string; studentToken: string }> {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    const jobId = await createQueuedJob(prisma, { userId: studentId, imageId });

    const sharedTimestamp = new Date('2026-12-02T10:00:00.000Z');
    for (let index = 0; index < count; index += 1) {
      await prisma.jobEvent.create({
        data: {
          jobId,
          attemptNo: 1,
          timestamp: sharedTimestamp,
          // One millisecond apart, in insertion order.
          createdAt: new Date(sharedTimestamp.getTime() + index),
          type: 'LOG',
          stream: 'STDOUT',
          message: `line-${index}`,
        },
      });
    }

    const studentToken = await loginAs(app, 'student@test.local');
    return { jobId, studentToken };
  }

  it('pages through colliding events without dropping or repeating any', async () => {
    const { jobId, studentToken } = await jobWithCollidingEvents(10);

    const seen: string[] = [];
    let cursor: { after_ts: string; after_created_at: string; after_id: string } | undefined;

    // Page two at a time to force the cursor to be exercised repeatedly.
    for (let page = 0; page < 10; page += 1) {
      const query = new URLSearchParams();
      query.set('limit', '2');
      if (cursor) {
        query.set('after_ts', cursor.after_ts);
        query.set('after_created_at', cursor.after_created_at);
        query.set('after_id', cursor.after_id);
      }

      const response = await request(app.getHttpServer())
        .get(`/jobs/${jobId}/logs/history?${query.toString()}`)
        .set('Authorization', `Bearer ${studentToken}`);

      expect(response.status).toBe(200);
      const events = response.body.events as Array<{ id: string; ts: string; text: string }>;
      if (events.length === 0) {
        break;
      }

      for (const event of events) {
        seen.push(event.text);
      }

      // The server hands back the cursor to use for the next page.
      cursor = response.body.next_cursor;
    }

    // Exactly the ten distinct lines, each once, in insertion order.
    expect(seen).toHaveLength(10);
    expect(new Set(seen).size).toBe(10);
    expect(seen).toEqual(Array.from({ length: 10 }, (_, index) => `line-${index}`));
  });

  it('rejects a partial cursor', async () => {
    const { jobId, studentToken } = await jobWithCollidingEvents(1);

    const response = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/logs/history?after_ts=2026-12-02T10:00:00.000Z`)
      .set('Authorization', `Bearer ${studentToken}`);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a non-timestamp cursor part', async () => {
    const { jobId, studentToken } = await jobWithCollidingEvents(1);

    const response = await request(app.getHttpServer())
      .get(
        `/jobs/${jobId}/logs/history?after_ts=not-a-date&after_created_at=2026-12-02T10:00:00.000Z&after_id=abc`,
      )
      .set('Authorization', `Bearer ${studentToken}`);

    expect(response.status).toBe(400);
  });

  it('returns every event when no cursor is supplied', async () => {
    const { jobId, studentToken } = await jobWithCollidingEvents(3);

    const response = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/logs/history`)
      .set('Authorization', `Bearer ${studentToken}`);

    expect(response.status).toBe(200);
    const logs = (response.body.events as Array<{ type: string }>).filter(
      (event) => event.type === 'LOG',
    );
    expect(logs).toHaveLength(3);
  });
});
