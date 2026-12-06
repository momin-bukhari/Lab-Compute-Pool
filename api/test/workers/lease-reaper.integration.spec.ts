import { INestApplication } from '@nestjs/common';
import { LeaseReaperService } from '../../src/workers/lease-reaper.service';
import { PrismaService } from '../../src/database/prisma.service';
import {
  createImage,
  createQueuedJob,
  createUser,
  createWorker,
  loginAs,
  request,
} from '../integration/fixtures';
import {
  assertTestDatabase,
  createHarness,
  hasTestDatabase,
  resetDatabase,
} from '../integration/test-harness';

const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('lease reaper (requires PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let reaper: LeaseReaperService;
  let jobId: string;
  let worker: Awaited<ReturnType<typeof createWorker>>;

  beforeAll(async () => {
    assertTestDatabase();
    ({ app, prisma } = await createHarness());
    reaper = app.get(LeaseReaperService);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    const userId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    jobId = await createQueuedJob(prisma, { userId, imageId });
    worker = await createWorker(prisma);
  });

  function workerPost(target: typeof worker, path: string) {
    return request(app.getHttpServer())
      .post(`/workers/${target.id}/${path}`)
      .set('Authorization', `Bearer ${target.token}`);
  }

  function expireLease() {
    return prisma.jobLease.update({
      where: { jobId },
      data: {
        createdAt: new Date(Date.now() - 20_000),
        leaseExpiresAt: new Date(Date.now() - 1_000),
      },
    });
  }

  it('requeues a lost attempt once and lets a second worker finish the job', async () => {
    await workerPost(worker, 'claim').expect(200);
    await expireLease();

    const concurrentReaper = new LeaseReaperService(prisma);
    await Promise.all([reaper.sweep(), concurrentReaper.sweep()]);

    const job = await prisma.job.findUniqueOrThrow({
      where: { id: jobId },
      include: { attempts: true, lease: true },
    });
    expect(job).toMatchObject({
      status: 'QUEUED',
      attemptCount: 1,
      startedAt: null,
      finishedAt: null,
      failureReason: null,
      lease: null,
      attempts: [
        {
          attemptNo: 1,
          status: 'LOST',
          finishedAt: expect.any(Date),
          failureReason: 'lease_expired',
        },
      ],
    });
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } })).toMatchObject({
      runtimeStatus: 'IDLE',
      isIdle: true,
    });
    expect(
      await prisma.jobEvent.findMany({ where: { jobId, message: { contains: 'lease expired' } } }),
    ).toMatchObject([
      {
        type: 'STATE',
        attemptNo: 1,
        message: 'Attempt 1 lost: worker lease expired; requeued for attempt 2',
      },
    ]);

    const report = { attempt_no: 1, exit_code: 0, timed_out: false };
    await workerPost(worker, `jobs/${jobId}/complete`).send(report).expect(409);

    const replacement = await createWorker(prisma);
    const claim = await workerPost(replacement, 'claim').expect(200);
    expect(claim.body).toMatchObject({ job_id: jobId, attempt_no: 2 });
    await workerPost(worker, `jobs/${jobId}/complete`).send(report).expect(409);
    await workerPost(replacement, `jobs/${jobId}/complete`)
      .send({ ...report, attempt_no: 2 })
      .expect(200);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: 'SUCCEEDED',
      attemptCount: 2,
    });
  });

  it('fails the job after three lease expiries', async () => {
    for (const attemptNo of [1, 2, 3]) {
      const claim = await workerPost(worker, 'claim').expect(200);
      expect(claim.body).toMatchObject({ job_id: jobId, attempt_no: attemptNo });
      await expireLease();
      await reaper.sweep();
    }

    await workerPost(worker, 'claim').expect(204);
    const job = await prisma.job.findUniqueOrThrow({
      where: { id: jobId },
      include: { attempts: { orderBy: { attemptNo: 'asc' } }, lease: true },
    });
    expect(job).toMatchObject({
      status: 'FAILED',
      finishedAt: expect.any(Date),
      failureReason: 'lease_expired_retries_exhausted',
      attemptCount: 3,
      lease: null,
    });
    expect(job.attempts.map(({ status }) => status)).toEqual(['LOST', 'LOST', 'LOST']);
  });

  it('cleans up an expired lease without requeuing a cancelled job', async () => {
    await workerPost(worker, 'claim').expect(200);
    const finishedAt = new Date();
    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'CANCELLED', finishedAt, cancelledAt: finishedAt },
    });
    await expireLease();
    await reaper.sweep();

    expect(
      await prisma.job.findUniqueOrThrow({ where: { id: jobId }, include: { lease: true } }),
    ).toMatchObject({ status: 'CANCELLED', finishedAt, attemptCount: 1, lease: null });
  });

  it('leaves a live lease alone and does not retry a nonzero exit', async () => {
    await workerPost(worker, 'claim').expect(200);
    await reaper.sweep();
    await workerPost(worker, `jobs/${jobId}/complete`)
      .send({ attempt_no: 1, exit_code: 1, timed_out: false })
      .expect(200);

    await reaper.sweep();
    await workerPost(worker, 'claim').expect(204);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: 'FAILED',
      attemptCount: 1,
      failureReason: 'exit_nonzero',
    });
  });

  it('requeues a revoked worker’s job at lease expiry and keeps the worker offline', async () => {
    await workerPost(worker, 'claim').expect(200);
    await createUser(prisma, { email: 'admin@test.local', role: 'ADMIN' });
    const adminToken = await loginAs(app, 'admin@test.local');
    await request(app.getHttpServer())
      .post(`/workers/${worker.id}/revoke`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(204);
    await workerPost(worker, `jobs/${jobId}/heartbeat`).send({ attempt_no: 1 }).expect(403);

    await expireLease();
    await reaper.sweep();
    expect(await prisma.job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: 'QUEUED',
    });
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } })).toMatchObject({
      approvalStatus: 'REVOKED',
      runtimeStatus: 'OFFLINE',
      isIdle: false,
    });
  });

  it('marks a stale worker offline and restores its leased status on heartbeat', async () => {
    await workerPost(worker, 'claim').expect(200);
    const fresh = await createWorker(prisma);
    await prisma.worker.update({ where: { id: fresh.id }, data: { lastSeen: new Date() } });
    await prisma.worker.update({
      where: { id: worker.id },
      data: { lastSeen: new Date(Date.now() - 61_000) },
    });

    await reaper.sweep();
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } })).toMatchObject({
      runtimeStatus: 'OFFLINE',
      isIdle: false,
    });
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({
      runtimeStatus: 'IDLE',
      isIdle: true,
    });

    const heartbeat = { load1: 0.1, mem_free_mb: 8000, active_jobs: 0, is_idle: true };
    await workerPost(worker, 'heartbeat').send(heartbeat).expect(200);
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } })).toMatchObject({
      runtimeStatus: 'RUNNING',
    });

    await prisma.worker.update({
      where: { id: worker.id },
      data: { lastSeen: new Date(Date.now() - 61_000) },
    });
    await expireLease();
    await reaper.sweep();
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } })).toMatchObject({
      runtimeStatus: 'OFFLINE',
      isIdle: false,
    });

    await workerPost(worker, 'heartbeat').send(heartbeat).expect(200);
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } })).toMatchObject({
      runtimeStatus: 'IDLE',
      isIdle: true,
    });
  });
});
