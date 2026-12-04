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
import { createImage, createUser, loginAs, request } from '../integration/fixtures';
import { hashWorkerToken } from '../../src/common/security/worker-token';

/**
 * The end-to-end acceptance test.
 *
 * It walks the whole documented sequence with no fixtures for the parts under
 * test: a real student logs in, submits a job, a real approved worker claims it,
 * streams logs, renews its lease, completes, the student reads the log back, and
 * a second student is denied. The only rows created directly are the image
 * allow-list entry and the worker, because those are administrator/enrolment
 * actions rather than the flow being verified.
 *
 * This is the sequence the brief names as "the most important acceptance test",
 * and it is also the closest automated analogue of the Go worker talking to this
 * API: every worker request uses only the documented fields.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('end-to-end smoke test (requires PostgreSQL)', () => {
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

  it('runs a job from submission to a readable SUCCEEDED result', async () => {
    // ---------------------------------------------------------------------
    // Arrange: an allow-listed image and an approved worker, as an operator
    // would have created them.
    // ---------------------------------------------------------------------
    await createImage(prisma, { name: 'alpine:3' });

    const workerId = '11111111-1111-4111-8111-111111111111';
    const workerToken = 'e2e-worker-token';
    await prisma.worker.create({
      data: {
        id: workerId,
        hostname: 'e2e-worker',
        tokenHash: hashWorkerToken(workerToken, process.env.WORKER_TOKEN_PEPPER ?? ''),
        approvalStatus: 'APPROVED',
        runtimeStatus: 'IDLE',
        isIdle: true,
        cpuTotal: 4,
        memTotal: 16_384,
      },
    });

    await createUser(prisma, { email: 'student@test.local' });
    await createUser(prisma, { email: 'other-student@test.local' });

    // ---------------------------------------------------------------------
    // 1. The student authenticates.
    // ---------------------------------------------------------------------
    const studentToken = await loginAs(app, 'student@test.local');
    expect(studentToken).toBeTruthy();

    // ---------------------------------------------------------------------
    // 2. The student submits a job.
    // ---------------------------------------------------------------------
    const submission = await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        image: 'alpine:3',
        command: ['sh', '-c', 'echo hello from the pool'],
        cpu: 1,
        memory_mb: 512,
        timeout_s: 300,
      });

    expect(submission.status).toBe(202);
    const jobId = submission.body.job_id as string;
    expect(submission.body.status).toBe('QUEUED');

    // ---------------------------------------------------------------------
    // 3. The job is confirmed QUEUED.
    // ---------------------------------------------------------------------
    const queued = await request(app.getHttpServer())
      .get(`/jobs/${jobId}`)
      .set('Authorization', `Bearer ${studentToken}`);
    expect(queued.body.status).toBe('QUEUED');

    // ---------------------------------------------------------------------
    // 4. The approved worker claims the job.
    // ---------------------------------------------------------------------
    const claim = await request(app.getHttpServer())
      .post(`/workers/${workerId}/claim`)
      .set('Authorization', `Bearer ${workerToken}`);

    expect(claim.status).toBe(200);
    expect(claim.body).toMatchObject({
      job_id: jobId,
      attempt_no: 1,
      image: 'alpine:3',
      command: ['sh', '-c', 'echo hello from the pool'],
      cpu: 1,
      memory_mb: 512,
      timeout_s: 300,
    });
    const attemptNo = claim.body.attempt_no as number;

    // ---------------------------------------------------------------------
    // 5. The job is confirmed RUNNING.
    // ---------------------------------------------------------------------
    const running = await request(app.getHttpServer())
      .get(`/jobs/${jobId}`)
      .set('Authorization', `Bearer ${studentToken}`);
    expect(running.body.status).toBe('RUNNING');

    // ---------------------------------------------------------------------
    // 6. The worker submits logs.
    // ---------------------------------------------------------------------
    // Timestamps are relative to now rather than fixed: the backend clamps a
    // client timestamp that is in the future, so a hard-coded date would be
    // rewritten and the two lines would collapse onto the same instant.
    const baseTime = Date.now() - 5_000;
    const events = await request(app.getHttpServer())
      .post(`/workers/${workerId}/jobs/${jobId}/events`)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({
        attempt_no: attemptNo,
        batch: [
          {
            ts: new Date(baseTime).toISOString(),
            stream: 'stdout',
            text: 'hello from the pool',
          },
          {
            ts: new Date(baseTime + 1_000).toISOString(),
            stream: 'stderr',
            text: 'a warning line',
          },
        ],
      });
    expect(events.status).toBe(202);

    // ---------------------------------------------------------------------
    // 7. The worker renews its lease.
    // ---------------------------------------------------------------------
    const renewal = await request(app.getHttpServer())
      .post(`/workers/${workerId}/jobs/${jobId}/heartbeat`)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({ attempt_no: attemptNo });
    expect(renewal.status).toBe(200);
    expect(renewal.body.lease_expires_at).toEqual(expect.any(String));

    // ---------------------------------------------------------------------
    // 8. The worker completes the job successfully.
    // ---------------------------------------------------------------------
    const completion = await request(app.getHttpServer())
      .post(`/workers/${workerId}/jobs/${jobId}/complete`)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({ attempt_no: attemptNo, exit_code: 0, timed_out: false });
    expect(completion.status).toBe(200);

    // ---------------------------------------------------------------------
    // 9. The job is confirmed SUCCEEDED.
    // ---------------------------------------------------------------------
    const finished = await request(app.getHttpServer())
      .get(`/jobs/${jobId}`)
      .set('Authorization', `Bearer ${studentToken}`);
    expect(finished.body.status).toBe('SUCCEEDED');
    expect(finished.body.started_at).toEqual(expect.any(String));
    expect(finished.body.finished_at).toEqual(expect.any(String));
    expect(finished.body.attempts).toHaveLength(1);
    expect(finished.body.attempts[0]).toMatchObject({ attempt_no: 1, exit_code: 0 });

    // ---------------------------------------------------------------------
    // 10. The student retrieves the logs.
    // ---------------------------------------------------------------------
    const history = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/logs/history`)
      .set('Authorization', `Bearer ${studentToken}`);

    expect(history.status).toBe(200);
    const logLines = (history.body.events as Array<{ type: string; text: string }>).filter(
      (event) => event.type === 'LOG',
    );
    expect(logLines.map((line) => line.text)).toEqual(['hello from the pool', 'a warning line']);

    // ---------------------------------------------------------------------
    // 11. A different student cannot see the job or its logs.
    // ---------------------------------------------------------------------
    const otherToken = await loginAs(app, 'other-student@test.local');

    const forbiddenDetail = await request(app.getHttpServer())
      .get(`/jobs/${jobId}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(forbiddenDetail.status).toBe(404);

    const forbiddenLogs = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/logs/history`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(forbiddenLogs.status).toBe(404);

    // The worker is back in the pool and can claim again.
    const nextClaim = await request(app.getHttpServer())
      .post(`/workers/${workerId}/claim`)
      .set('Authorization', `Bearer ${workerToken}`);
    expect(nextClaim.status).toBe(204);
  });
});
