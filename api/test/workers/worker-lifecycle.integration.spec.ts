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
  jobStatusOf,
  request,
} from '../integration/fixtures';

/**
 * Full worker lifecycle against the real database and the real HTTP surface:
 * heartbeat, claim, lease renewal, log ingestion and completion.
 *
 * This is the suite that proves the backend speaks the exact contract the
 * existing Go worker implements (worker/internal/api/client.go), including the
 * 409 that tells a stale worker to stop reporting.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

/** Claims a job for `worker` and returns the response body. */
async function claim(app: INestApplication, worker: { id: string; token: string }) {
  const response = await request(app.getHttpServer())
    .post(`/workers/${worker.id}/claim`)
    .set('Authorization', `Bearer ${worker.token}`);
  return response;
}

describeWithDatabase('worker lifecycle (requires PostgreSQL)', () => {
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

  describe('worker authentication', () => {
    it('rejects a request with no token', async () => {
      const worker = await createWorker(prisma);
      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/heartbeat`)
        .send({ load1: 0, mem_free_mb: 100, active_jobs: 0, is_idle: true });

      expect(response.status).toBe(401);
    });

    it('rejects a wrong token', async () => {
      const worker = await createWorker(prisma);
      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/heartbeat`)
        .set('Authorization', 'Bearer the-wrong-token')
        .send({ load1: 0, mem_free_mb: 100, active_jobs: 0, is_idle: true });

      expect(response.status).toBe(401);
    });

    it('rejects a revoked worker', async () => {
      const worker = await createWorker(prisma, { approvalStatus: 'REVOKED' });
      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ load1: 0, mem_free_mb: 100, active_jobs: 0, is_idle: true });

      // The credential is checked first, then revocation, so a revoked machine
      // that still holds its token is told 403 rather than 401.
      expect(response.status).toBe(403);
    });

    it('rejects a pending worker trying to claim', async () => {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma, { approvalStatus: 'PENDING' });
      const response = await claim(app, worker);

      // A registered but unapproved machine may heartbeat, but never receive work.
      expect(response.status).toBe(403);
    });
  });

  describe('heartbeat', () => {
    it('records the sample and updates the worker', async () => {
      const worker = await createWorker(prisma);

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ load1: 0.45, mem_free_mb: 8000, active_jobs: 0, is_idle: true });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ commands: [] });

      const heartbeats = await prisma.workerHeartbeat.findMany({
        where: { workerId: worker.id },
      });
      expect(heartbeats).toHaveLength(1);
      expect(heartbeats[0]?.load1).toBe(0.45);
      expect(heartbeats[0]?.memFreeMb).toBe(8000);

      const updated = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
      expect(updated.lastSeen).not.toBeNull();
      expect(updated.runtimeStatus).toBe('IDLE');
    });

    it('marks the worker RUNNING when it reports an active job', async () => {
      const worker = await createWorker(prisma);

      await request(app.getHttpServer())
        .post(`/workers/${worker.id}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ load1: 2.5, mem_free_mb: 1000, active_jobs: 1, is_idle: false });

      const updated = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
      expect(updated.runtimeStatus).toBe('RUNNING');
    });

    it('rejects a malformed body', async () => {
      const worker = await createWorker(prisma);

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ load1: -1, mem_free_mb: 0, active_jobs: 0, is_idle: true });

      expect(response.status).toBe(400);
    });
  });

  describe('claim response contract', () => {
    it('returns exactly the fields the Go worker decodes', async () => {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma, { name: 'alpine:3' });
      const jobId = await createQueuedJob(prisma, {
        userId: studentId,
        imageId,
        command: ['sh', '-c', 'echo hello'],
        cpu: 1,
        memoryMb: 512,
        timeoutS: 300,
      });

      const worker = await createWorker(prisma);
      const response = await claim(app, worker);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        job_id: jobId,
        attempt_no: 1,
        image: 'alpine:3',
        command: ['sh', '-c', 'echo hello'],
        cpu: 1,
        memory_mb: 512,
        timeout_s: 300,
        lease_expires_at: expect.any(String),
      });
      // The lease timestamp must parse as the Go time.Time decoder expects.
      expect(Number.isNaN(Date.parse(response.body.lease_expires_at))).toBe(false);
    });

    it('returns a digest-pinned image reference when the image has a digest', async () => {
      const digest = `sha256:${'a'.repeat(64)}`;
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma, { name: 'alpine:3', digest });
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma);
      const response = await claim(app, worker);

      // The field is still called `image`; the digest is folded into the value
      // so the unmodified worker pulls exactly the approved content.
      expect(response.body.image).toBe(`alpine:3@${digest}`);
    });
  });

  describe('lease renewal', () => {
    it('extends the lease for the owning worker', async () => {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma);
      const claimResponse = await claim(app, worker);
      const jobId = claimResponse.body.job_id as string;

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1 });

      expect(response.status).toBe(200);
      expect(response.body.lease_expires_at).toEqual(expect.any(String));
    });

    it('answers 409 for a wrong attempt number', async () => {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma);
      const claimResponse = await claim(app, worker);
      const jobId = claimResponse.body.job_id as string;

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 99 });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ATTEMPT_MISMATCH');
    });

    it('answers 409 when a different worker tries to renew the lease', async () => {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const owner = await createWorker(prisma, { hostname: 'owner' });
      const other = await createWorker(prisma, { hostname: 'other' });

      const claimResponse = await claim(app, owner);
      const jobId = claimResponse.body.job_id as string;

      const response = await request(app.getHttpServer())
        .post(`/workers/${other.id}/jobs/${jobId}/heartbeat`)
        .set('Authorization', `Bearer ${other.token}`)
        .send({ attempt_no: 1 });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('LEASE_LOST');
    });

    it('answers 409 once the lease has expired', async () => {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma);
      const claimResponse = await claim(app, worker);
      const jobId = claimResponse.body.job_id as string;

      // Simulate three missed renewals. The CHECK constraint
      // `job_leases_expiry_after_created_check` requires the expiry to be after
      // the creation time, so the row cannot be edited to an obviously invalid
      // state; instead both timestamps are shifted into the past, which is
      // exactly what a genuinely stale lease looks like.
      const past = new Date(Date.now() - 120_000);
      await prisma.jobLease.update({
        where: { jobId },
        data: {
          createdAt: past,
          leaseExpiresAt: new Date(past.getTime() + 15_000),
          heartbeatAt: past,
        },
      });

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/heartbeat`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1 });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('LEASE_LOST');
    });
  });

  describe('log ingestion', () => {
    /** Claims a job and returns its id for the caller. */
    async function setupRunningJob(): Promise<{
      worker: { id: string; token: string };
      jobId: string;
    }> {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma);
      const claimResponse = await claim(app, worker);
      return { worker, jobId: claimResponse.body.job_id as string };
    }

    it('stores a batch and returns 202', async () => {
      const { worker, jobId } = await setupRunningJob();

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/events`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({
          attempt_no: 1,
          batch: [
            { ts: '2026-12-02T10:00:05Z', stream: 'stdout', text: 'Hello from Docker' },
            { ts: '2026-12-02T10:00:06Z', stream: 'stderr', text: 'Example error output' },
          ],
        });

      expect(response.status).toBe(202);
      expect(response.body.accepted).toBe(2);

      const events = await prisma.jobEvent.findMany({
        where: { jobId, type: 'LOG' },
        orderBy: { timestamp: 'asc' },
      });
      expect(events).toHaveLength(2);
      expect(events[0]?.stream).toBe('STDOUT');
      expect(events[1]?.stream).toBe('STDERR');
    });

    it('rejects an oversized batch with 413', async () => {
      const { worker, jobId } = await setupRunningJob();

      // One batch above the 64 KB limit. The service measures the serialised
      // batch, so a single large line is enough to exceed it.
      const bigLine = 'x'.repeat(70 * 1024);
      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/events`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({
          attempt_no: 1,
          batch: [{ ts: '2026-12-02T10:00:05Z', stream: 'stdout', text: bigLine }],
        });

      expect(response.status).toBe(413);
    });

    it('rejects strays from a stale attempt with 409', async () => {
      const { worker, jobId } = await setupRunningJob();

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/events`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({
          attempt_no: 2,
          batch: [{ ts: '2026-12-02T10:00:05Z', stream: 'stdout', text: 'stale' }],
        });

      expect(response.status).toBe(409);
    });

    it('rejects an invalid stream name', async () => {
      const { worker, jobId } = await setupRunningJob();

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/events`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({
          attempt_no: 1,
          batch: [{ ts: '2026-12-02T10:00:05Z', stream: 'syslog', text: 'nope' }],
        });

      expect(response.status).toBe(400);
    });
  });

  describe('completion', () => {
    /** Claims a job and returns its id. */
    async function setupRunningJob(workerHostname = 'completer') {
      const studentId = await createUser(prisma, { email: 'student@test.local' });
      const imageId = await createImage(prisma);
      await createQueuedJob(prisma, { userId: studentId, imageId });

      const worker = await createWorker(prisma, { hostname: workerHostname });
      const claimResponse = await claim(app, worker);
      return { worker, jobId: claimResponse.body.job_id as string, studentId };
    }

    it('marks the job SUCCEEDED on exit code zero', async () => {
      const { worker, jobId } = await setupRunningJob();

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/complete`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1, exit_code: 0, timed_out: false });

      expect(response.status).toBe(200);

      const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job.status).toBe('SUCCEEDED');
      expect(job.finishedAt).not.toBeNull();

      const attempt = await prisma.jobAttempt.findFirstOrThrow({ where: { jobId } });
      expect(attempt.status).toBe('SUCCEEDED');
      expect(attempt.exitCode).toBe(0);

      // The lease must be released and the worker returned to the pool.
      expect(await prisma.jobLease.findUnique({ where: { jobId } })).toBeNull();
      const released = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
      expect(released.runtimeStatus).toBe('IDLE');
      expect(released.isIdle).toBe(true);
    });

    it('marks the job FAILED on a non-zero exit code', async () => {
      const { worker, jobId } = await setupRunningJob();

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/complete`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1, exit_code: 2, timed_out: false });

      expect(response.status).toBe(200);

      const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job.status).toBe('FAILED');
      expect(job.failureReason).toBe('exit_nonzero');
      // Application failure is terminal: it must not be requeued.
      expect(job.status).not.toBe('QUEUED');
    });

    it('marks the job FAILED on a timeout', async () => {
      const { worker, jobId } = await setupRunningJob();

      const response = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/complete`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1, exit_code: -1, timed_out: true });

      expect(response.status).toBe(200);

      const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job.status).toBe('FAILED');
      expect(job.failureReason).toBe('timed_out');
    });

    it('answers a duplicate completion idempotently with 200', async () => {
      const { worker, jobId } = await setupRunningJob();

      const first = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/complete`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1, exit_code: 0, timed_out: false });
      expect(first.status).toBe(200);

      // The worker may retry the POST if its response was lost; that must not be
      // treated as a lease loss.
      const second = await request(app.getHttpServer())
        .post(`/workers/${worker.id}/jobs/${jobId}/complete`)
        .set('Authorization', `Bearer ${worker.token}`)
        .send({ attempt_no: 1, exit_code: 0, timed_out: false });
      expect(second.status).toBe(200);

      // And the transition happened exactly once.
      const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job.status).toBe('SUCCEEDED');
    });

    it('answers 409 when a different worker reports completion', async () => {
      const { jobId } = await setupRunningJob('real-owner');
      const intruder = await createWorker(prisma, { hostname: 'intruder' });

      const response = await request(app.getHttpServer())
        .post(`/workers/${intruder.id}/jobs/${jobId}/complete`)
        .set('Authorization', `Bearer ${intruder.token}`)
        .send({ attempt_no: 1, exit_code: 0, timed_out: false });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('LEASE_LOST');
      expect(await jobStatusOf(prisma, jobId)).toBe('RUNNING');
    });
  });
});
