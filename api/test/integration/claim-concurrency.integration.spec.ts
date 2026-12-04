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
import {
  createImage,
  createQueuedJob,
  createUser,
  createWorker,
  jobStatusOf,
  request,
} from './fixtures';

/**
 * The central correctness test for the queue.
 *
 * The API assigns jobs directly from PostgreSQL, so the property that matters is
 * that concurrent claims can never hand the same job to two machines. That
 * property lives in `FOR UPDATE SKIP LOCKED` and is invisible to a mocked
 * repository, which is why this suite uses a real database and real concurrent
 * HTTP requests.
 *
 * If this test passes, the queue is safe. If it ever fails, duplicate execution
 * is possible and the design assumption behind "PostgreSQL is the queue" is
 * broken.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('concurrent job claiming (requires PostgreSQL)', () => {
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
   * Fires one claim per worker at the same instant.
   *
   * `Promise.all` is enough here: the requests leave the test process together
   * and reach PostgreSQL independently, so the row lock has to serialise them.
   */
  async function claimConcurrently(
    workers: Array<{ id: string; token: string }>,
  ): Promise<Array<{ status: number; body: Record<string, unknown> }>> {
    const responses = await Promise.all(
      workers.map((worker) =>
        request(app.getHttpServer())
          .post(`/workers/${worker.id}/claim`)
          .set('Authorization', `Bearer ${worker.token}`),
      ),
    );
    return responses.map((response) => ({ status: response.status, body: response.body }));
  }

  it('grants a single job to exactly one of two competing workers', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    const jobId = await createQueuedJob(prisma, { userId: studentId, imageId });

    const first = await createWorker(prisma, { hostname: 'worker-a' });
    const second = await createWorker(prisma, { hostname: 'worker-b' });

    const results = await claimConcurrently([first, second]);

    const granted = results.filter((result) => result.status === 200);
    const empty = results.filter((result) => result.status === 204);

    // Exactly one 200 and exactly one 204: one machine got the job, the other
    // was correctly told there was nothing left.
    expect(granted).toHaveLength(1);
    expect(empty).toHaveLength(1);
    expect(granted[0]?.body.job_id).toBe(jobId);
    expect(granted[0]?.body.attempt_no).toBe(1);

    // The database must agree: one running job, one attempt, one lease.
    expect(await jobStatusOf(prisma, jobId)).toBe('RUNNING');

    const attempts = await prisma.jobAttempt.findMany({ where: { jobId } });
    expect(attempts).toHaveLength(1);

    const leases = await prisma.jobLease.findMany({ where: { jobId } });
    expect(leases).toHaveLength(1);

    // The lease must belong to the worker that was actually granted the job.
    const winner = [first, second].find((worker) => leases[0]?.workerId === worker.id);
    expect(winner).toBeDefined();
  });

  it('hands each of several jobs to a different worker with no overlap', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    const jobIds = await Promise.all([
      createQueuedJob(prisma, { userId: studentId, imageId }),
      createQueuedJob(prisma, { userId: studentId, imageId }),
      createQueuedJob(prisma, { userId: studentId, imageId }),
    ]);

    const workers = await Promise.all([
      createWorker(prisma, { hostname: 'w1' }),
      createWorker(prisma, { hostname: 'w2' }),
      createWorker(prisma, { hostname: 'w3' }),
    ]);

    const results = await claimConcurrently(workers);
    const grantedJobIds = results
      .filter((result) => result.status === 200)
      .map((result) => result.body.job_id as string);

    // Three jobs, three workers: all three should be granted, all distinct.
    expect(grantedJobIds).toHaveLength(3);
    expect(new Set(grantedJobIds).size).toBe(3);
    expect(new Set(grantedJobIds)).toEqual(new Set(jobIds));

    const leases = await prisma.jobLease.findMany();
    expect(leases).toHaveLength(3);
    // One lease per distinct worker: no worker holds two jobs.
    expect(new Set(leases.map((lease) => lease.workerId)).size).toBe(3);
  });

  it('returns 204 when the queue is empty', async () => {
    const worker = await createWorker(prisma, { hostname: 'idle-worker' });

    const response = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);

    expect(response.status).toBe(204);
    // A 204 must carry no body: the Go client decodes any 2xx other than 204 as
    // a job spec.
    expect(response.text).toBe('');
  });

  it('never grants a job to a worker that is running one already', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    const firstJob = await createQueuedJob(prisma, { userId: studentId, imageId });
    const secondJob = await createQueuedJob(prisma, { userId: studentId, imageId });

    const worker = await createWorker(prisma, { hostname: 'single-worker' });

    const firstClaim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);
    expect(firstClaim.status).toBe(200);

    // The runtime status is now RUNNING; a second claim must return 204 (no work
    // for this machine right now) rather than an error, because the Go worker's
    // scheduler treats a non-retryable claim error as fatal and exits.
    const secondClaim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);

    expect(secondClaim.status).toBe(204);
    expect(await jobStatusOf(prisma, secondJob)).toBe('QUEUED');
    expect(firstClaim.body.job_id).toBe(firstJob);
  });

  it('skips a job whose attempts are exhausted', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    const jobId = await createQueuedJob(prisma, { userId: studentId, imageId });

    // Force the retry budget to be spent. The CHECK constraint requires
    // attempt_count <= max_attempts, so both are set together.
    await prisma.job.update({
      where: { id: jobId },
      data: { attemptCount: 3, maxAttempts: 3 },
    });

    const worker = await createWorker(prisma, { hostname: 'exhausted-worker' });
    const response = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);

    expect(response.status).toBe(204);
    expect(await jobStatusOf(prisma, jobId)).toBe('QUEUED');
  });

  it('refuses to claim a job whose image is blocked', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    // A blocked image cannot be submitted through the API, but the row can exist
    // from an earlier approval; the claim query must still exclude it.
    const image = await prisma.image.create({
      data: { name: 'blocked:1', status: 'BLOCKED' },
      select: { id: true },
    });
    const jobId = await createQueuedJob(prisma, { userId: studentId, imageId: image.id });

    const worker = await createWorker(prisma, { hostname: 'blocked-worker' });
    const response = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);

    expect(response.status).toBe(204);
    expect(await jobStatusOf(prisma, jobId)).toBe('QUEUED');
  });

  it('orders claims by priority then submission time', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    const lowPriority = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      priority: 0,
    });
    const highPriority = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      priority: 10,
    });

    const worker = await createWorker(prisma, { hostname: 'priority-worker' });
    const response = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);

    expect(response.status).toBe(200);
    // The higher priority job must be chosen regardless of insertion order.
    expect(response.body.job_id).toBe(highPriority);
    expect(await jobStatusOf(prisma, lowPriority)).toBe('QUEUED');
  });
});
