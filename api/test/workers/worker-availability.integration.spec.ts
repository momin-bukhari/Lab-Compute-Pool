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
 * Worker availability as reported by heartbeats.
 *
 * The defect this guards against: an occupied machine that is not idle must not be
 * reported as IDLE, because IDLE is what makes it claimable. A heartbeat also must
 * never downgrade a machine this API has leased a job to, and a machine revoked
 * mid-request must not have its heartbeat accepted.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('worker availability (requires PostgreSQL)', () => {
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

  /** Sends one heartbeat and returns the response. */
  async function heartbeat(
    worker: { id: string; token: string },
    body: { load1?: number; mem_free_mb?: number; active_jobs?: number; is_idle?: boolean },
  ) {
    return request(app.getHttpServer())
      .post(`/workers/${worker.id}/heartbeat`)
      .set('Authorization', `Bearer ${worker.token}`)
      .send({ load1: 0.1, mem_free_mb: 8000, active_jobs: 0, is_idle: true, ...body });
  }

  it('reports IDLE when the machine is idle with no job', async () => {
    const worker = await createWorker(prisma);

    const response = await heartbeat(worker, { active_jobs: 0, is_idle: true });

    expect(response.status).toBe(200);
    const row = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(row.runtimeStatus).toBe('IDLE');
  });

  it('reports BUSY, never IDLE, when the machine is occupied but has no job', async () => {
    const worker = await createWorker(prisma);

    // The correction under test: no active job, but the machine says it is not
    // idle. Previously this fell through to IDLE and made it claimable.
    const response = await heartbeat(worker, { active_jobs: 0, is_idle: false });

    expect(response.status).toBe(200);
    const row = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(row.runtimeStatus).toBe('BUSY');
    expect(row.runtimeStatus).not.toBe('IDLE');
    expect(row.isIdle).toBe(false);
  });

  it('reports RUNNING when the machine reports an active job', async () => {
    const worker = await createWorker(prisma);

    const response = await heartbeat(worker, { active_jobs: 1, is_idle: false });

    expect(response.status).toBe(200);
    const row = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(row.runtimeStatus).toBe('RUNNING');
  });

  it('a BUSY machine is not offered a job', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    const jobId = await createQueuedJob(prisma, { userId: studentId, imageId });

    const worker = await createWorker(prisma);
    // Report busy even though it is not idle: it must be marked BUSY.
    await heartbeat(worker, { active_jobs: 0, is_idle: false });

    const claim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);

    // `is_idle=false` alone already blocks the claim, and BUSY is additionally
    // excluded by the claim statement.
    expect(claim.status).toBe(204);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('QUEUED');
  });

  it('does not downgrade a RUNNING machine that heartbeats as idle', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);
    await createQueuedJob(prisma, { userId: studentId, imageId });

    const worker = await createWorker(prisma);
    await prisma.worker.update({ where: { id: worker.id }, data: { cpuTotal: 4, memTotal: 8192 } });

    const claim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);
    expect(claim.status).toBe(200);

    // The machine now sends a heartbeat that claims to be idle with no active job.
    // That must not make it claimable while our lease is held.
    const response = await heartbeat(worker, { active_jobs: 0, is_idle: true });
    expect(response.status).toBe(200);

    const row = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(row.runtimeStatus).toBe('RUNNING');

    // A second claim is refused while the first job is still leased.
    const secondClaim = await request(app.getHttpServer())
      .post(`/workers/${worker.id}/claim`)
      .set('Authorization', `Bearer ${worker.token}`);
    expect(secondClaim.status).toBe(204);
  });

  it('does not record a heartbeat for a worker revoked mid-request', async () => {
    const worker = await createWorker(prisma);

    // Revoke directly, simulating the operator action landing between the guard
    // check and the write. The guard already passed because the token is valid, so
    // this exercises the repository's own guard inside the UPDATE.
    await prisma.worker.update({
      where: { id: worker.id },
      data: {
        approvalStatus: 'REVOKED',
        runtimeStatus: 'OFFLINE',
        isIdle: false,
        revokedAt: new Date(),
      },
    });

    const response = await heartbeat(worker, { active_jobs: 0, is_idle: true });

    // Rejected rather than silently accepted.
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);

    // Crucially, no heartbeat row was stored for the revoked machine.
    const samples = await prisma.workerHeartbeat.count({ where: { workerId: worker.id } });
    expect(samples).toBe(0);
  });

  it('stamps last_seen and stores the sample for an accepted heartbeat', async () => {
    const worker = await createWorker(prisma);

    const response = await heartbeat(worker, {
      load1: 0.75,
      mem_free_mb: 4096,
      active_jobs: 0,
      is_idle: true,
    });
    expect(response.status).toBe(200);

    const row = await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(row.lastSeen).not.toBeNull();

    const samples = await prisma.workerHeartbeat.findMany({ where: { workerId: worker.id } });
    expect(samples).toHaveLength(1);
    expect(samples[0]?.load1).toBe(0.75);
    expect(samples[0]?.memFreeMb).toBe(4096);
  });
});
