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
  createWorker,
  request,
} from '../integration/fixtures';

/**
 * Completion correctness.
 *
 * The completion transaction is the place where a stale or duplicate worker could
 * corrupt a job's final state, so these tests target the boundaries rather than
 * the happy path: an expired lease, a worker that no longer owns the attempt, two
 * simultaneous completions, and a duplicate retry arriving after the machine has
 * already moved on to another job.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('completion correctness (requires PostgreSQL)', () => {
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

  /** Sets up a student, image, worker and one claimed job. */
  async function claimedJob(hostname = 'completer') {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    await createQueuedJob(prisma, { userId: studentId, imageId, cpu: 1, memoryMb: 512 });

    const worker = await createWorker(prisma, { hostname });
    // Give the machine room for the job so capacity does not interfere.
    await prisma.worker.update({
      where: { id: worker.id },
      data: { cpuTotal: 4, memTotal: 8192 },
    });

    const claim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);
    expect(claim.status).toBe(200);

    return { worker, jobId: claim.body.job_id as string };
  }

  /** Posts a completion report. */
  async function complete(
    worker: { id: string; token: string },
    jobId: string,
    body: { attempt_no?: number; exit_code?: number; timed_out?: boolean } = {},
  ) {
    return request(app.getHttpServer())
      .post(`/workers/${worker.id}/jobs/${jobId}/complete`)
      .set('Authorization', `Bearer ${worker.token}`)
      .send({ attempt_no: 1, exit_code: 0, timed_out: false, ...body });
  }

  it('refuses completion when the lease has expired', async () => {
    const { worker, jobId } = await claimedJob();

    // Move the lease into the past, keeping `lease_expires_at > created_at` so the
    // CHECK constraint stays satisfied: this is exactly what a stale lease looks
    // like after three missed renewals.
    const past = new Date(Date.now() - 120_000);
    await prisma.jobLease.update({
      where: { jobId },
      data: {
        createdAt: past,
        leaseExpiresAt: new Date(past.getTime() + 15_000),
        heartbeatAt: past,
      },
    });

    const response = await complete(worker, jobId);

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('LEASE_LOST');

    // The job must still be RUNNING: a late report must not finalise it.
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('RUNNING');
    expect(job.finishedAt).toBeNull();

    const attempt = await prisma.jobAttempt.findFirstOrThrow({ where: { jobId } });
    expect(attempt.status).toBe('RUNNING');
  });

  it('refuses completion from a worker that does not own the lease', async () => {
    const { jobId } = await claimedJob('real-owner');
    const intruder = await createWorker(prisma, { hostname: 'intruder' });

    const response = await complete(intruder, jobId);

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('LEASE_LOST');

    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('RUNNING');
  });

  it('refuses completion for a wrong attempt number', async () => {
    const { worker, jobId } = await claimedJob();

    const response = await complete(worker, jobId, { attempt_no: 99 });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('ATTEMPT_MISMATCH');

    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('RUNNING');
  });

  it('applies a completion exactly once and releases the worker', async () => {
    const { worker, jobId } = await claimedJob();

    const response = await complete(worker, jobId, { exit_code: 0 });

    expect(response.status).toBe(200);

    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('SUCCEEDED');
    expect(job.finishedAt).not.toBeNull();

    const attempt = await prisma.jobAttempt.findFirstOrThrow({ where: { jobId } });
    expect(attempt.status).toBe('SUCCEEDED');
    expect(attempt.exitCode).toBe(0);
    expect(attempt.finishedAt).not.toBeNull();

    // The lease is gone and the machine is back in the pool.
    expect(await prisma.jobLease.findUnique({ where: { jobId } })).toBeNull();
    const released = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(released.runtimeStatus).toBe('IDLE');
    expect(released.isIdle).toBe(true);
  });

  it('answers a duplicate completion with 200 and does not change the job twice', async () => {
    const { worker, jobId } = await claimedJob();

    const first = await complete(worker, jobId, { exit_code: 0 });
    expect(first.status).toBe(200);

    const second = await complete(worker, jobId, { exit_code: 0 });
    expect(second.status).toBe(200);

    // Only one terminal transition and one completion event.
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('SUCCEEDED');

    const completionEvents = await prisma.jobEvent.findMany({
      where: { jobId, type: 'STATE', message: { contains: 'completed successfully' } },
    });
    expect(completionEvents).toHaveLength(1);
  });

  it('does not clear a worker that is already running another job on a duplicate', async () => {
    const { worker, jobId } = await claimedJob();

    // First job completes normally, returning the worker to the pool.
    expect((await complete(worker, jobId, { exit_code: 0 })).status).toBe(200);

    // The worker immediately claims a second job.
    const studentId = await createUser(prisma, { email: 'second@test.local' });
    const imageId = await createImage(prisma, { name: 'alpine:3.19' });
    const secondJob = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 1,
      memoryMb: 512,
    });

    const secondClaim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);
    expect(secondClaim.status).toBe(200);
    expect(secondClaim.body.job_id).toBe(secondJob);

    // A late retry of the *first* completion must be idempotent and must not
    // release the machine that is now busy with the second job.
    const retry = await complete(worker, jobId, { exit_code: 0 });
    expect(retry.status).toBe(200);

    const row = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(row.runtimeStatus).toBe('RUNNING');
    expect(row.isIdle).toBe(false);

    // The second job still holds its lease.
    const lease = await prisma.jobLease.findUnique({ where: { jobId: secondJob } });
    expect(lease).not.toBeNull();
  });

  it('allows exactly one of two concurrent completions to apply', async () => {
    const { worker, jobId } = await claimedJob();

    // Fire both at once. The row lock makes them serialise: one applies, the other
    // sees the attempt already terminal and is treated as a duplicate.
    const [first, second] = await Promise.all([
      complete(worker, jobId, { exit_code: 0 }),
      complete(worker, jobId, { exit_code: 0 }),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 200]);

    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('SUCCEEDED');

    // Exactly one completion event proves the transition happened once.
    const completionEvents = await prisma.jobEvent.findMany({
      where: { jobId, type: 'STATE', message: { contains: 'completed successfully' } },
    });
    expect(completionEvents).toHaveLength(1);

    // And a single attempt row, still SUCCEEDED.
    const attempts = await prisma.jobAttempt.findMany({ where: { jobId } });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.status).toBe('SUCCEEDED');
  });

  it('records a non-zero exit as a terminal failure', async () => {
    const { worker, jobId } = await claimedJob();

    const response = await complete(worker, jobId, { exit_code: 3 });
    expect(response.status).toBe(200);

    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('FAILED');
    expect(job.failureReason).toBe('exit_nonzero');
    // Terminal: it must not be requeued for retry.
    expect(job.status).not.toBe('QUEUED');
  });

  it('records a timeout as a terminal failure', async () => {
    const { worker, jobId } = await claimedJob();

    const response = await complete(worker, jobId, { exit_code: -1, timed_out: true });
    expect(response.status).toBe(200);

    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('FAILED');
    expect(job.failureReason).toBe('timed_out');
  });
});
