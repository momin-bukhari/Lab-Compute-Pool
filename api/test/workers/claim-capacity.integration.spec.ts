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
 * Capacity-aware claiming.
 *
 * A worker must never be handed a job that requests more CPU or memory than the
 * machine has registered. The rule lives in the claim query rather than in the
 * service, so it is enforced inside the same transaction that grants the job.
 *
 * The fourth case, several eligible jobs and several workers, is the one that
 * proves the capacity filter did not break the concurrency guarantee: every job
 * must still go to exactly one machine.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('capacity-aware claiming (requires PostgreSQL)', () => {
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

  /** Creates a worker with an explicit capacity profile. */
  async function worker(
    hostname: string,
    capacity: { cpu: number; mem: number },
  ): Promise<{ id: string; token: string }> {
    const created = await createWorker(prisma, { hostname });
    await prisma.worker.update({
      where: { id: created.id },
      data: { cpuTotal: capacity.cpu, memTotal: capacity.mem },
    });
    return created;
  }

  /** Claims once for the given worker and returns the response. */
  async function claim(id: string, token: string) {
    return request(app.getHttpServer())
      .post(`/workers/${id}/claim`)
      .set('Authorization', `Bearer ${token}`);
  }

  it('refuses a job that exceeds the worker CPU capacity', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    // 4 vCPU requested, 2 vCPU machine.
    const jobId = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 4,
      memoryMb: 512,
    });

    const smallWorker = await worker('small-cpu', { cpu: 2, mem: 8192 });
    const response = await claim(smallWorker.id, smallWorker.token);

    // 204, not an error: "nothing this machine can run right now" is exactly what
    // the Go scheduler expects instead of a fatal claim failure.
    expect(response.status).toBe(204);
    expect(await jobStatusOf(prisma, jobId)).toBe('QUEUED');

    // The machine must not have been left marked as running.
    const row = await prisma.worker.findUniqueOrThrow({ where: { id: smallWorker.id } });
    expect(row.runtimeStatus).toBe('IDLE');
  });

  it('refuses a job that exceeds the worker memory capacity', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    // 8192 MB requested, 1024 MB machine.
    const jobId = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 1,
      memoryMb: 8192,
    });

    const lowMemWorker = await worker('low-mem', { cpu: 4, mem: 1024 });
    const response = await claim(lowMemWorker.id, lowMemWorker.token);

    expect(response.status).toBe(204);
    expect(await jobStatusOf(prisma, jobId)).toBe('QUEUED');
  });

  it('skips an oversized job and claims the next eligible one', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    // The oversized job is submitted first, so it sits earlier in the queue.
    const oversizedJob = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 4,
      memoryMb: 8192,
    });
    const eligibleJob = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 1,
      memoryMb: 512,
    });

    const midWorker = await worker('mid', { cpu: 2, mem: 2048 });
    const response = await claim(midWorker.id, midWorker.token);

    // The too-large job must not block the queue behind it.
    expect(response.status).toBe(200);
    expect(response.body.job_id).toBe(eligibleJob);
    expect(await jobStatusOf(prisma, oversizedJob)).toBe('QUEUED');
    expect(await jobStatusOf(prisma, eligibleJob)).toBe('RUNNING');
  });

  it('claims a job that exactly matches the worker capacity', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    // Boundary: exactly 2 vCPU and exactly 2048 MB must be claimable.
    const jobId = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 2,
      memoryMb: 2048,
    });

    const exactWorker = await worker('exact', { cpu: 2, mem: 2048 });
    const response = await claim(exactWorker.id, exactWorker.token);

    expect(response.status).toBe(200);
    expect(response.body.job_id).toBe(jobId);
  });

  it('still lets multiple workers claim eligible jobs with no overlap', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    const jobIds = await Promise.all([
      createQueuedJob(prisma, { userId: studentId, imageId, cpu: 1, memoryMb: 512 }),
      createQueuedJob(prisma, { userId: studentId, imageId, cpu: 1, memoryMb: 512 }),
      createQueuedJob(prisma, { userId: studentId, imageId, cpu: 1, memoryMb: 512 }),
    ]);

    // One machine is too small for anything and must never receive a job.
    const tooSmall = await worker('too-small', { cpu: 0.5, mem: 256 });
    // Two machines can run a 1 vCPU / 512 MB job but only one job each.
    const capableA = await worker('capable-a', { cpu: 2, mem: 4096 });
    const capableB = await worker('capable-b', { cpu: 1, mem: 512 });

    const responses = await Promise.all([
      claim(tooSmall.id, tooSmall.token),
      claim(capableA.id, capableA.token),
      claim(capableB.id, capableB.token),
    ]);

    const granted = responses
      .filter((response) => response.status === 200)
      .map((response) => response.body.job_id as string);

    // The undersized machine gets nothing; the other two each get a distinct job.
    expect(granted).toHaveLength(2);
    expect(new Set(granted).size).toBe(2);
    expect(jobIds).toEqual(expect.arrayContaining(granted));

    const leases = await prisma.jobLease.findMany();
    expect(leases).toHaveLength(2);
    expect(new Set(leases.map((lease) => lease.workerId)).size).toBe(2);
    // The undersized machine holds no lease.
    expect(leases.some((lease) => lease.workerId === tooSmall.id)).toBe(false);
  });

  it('leaves a job queued when no machine in the pool is large enough', async () => {
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const imageId = await createImage(prisma);

    const hugeJob = await createQueuedJob(prisma, {
      userId: studentId,
      imageId,
      cpu: 4,
      memoryMb: 8192,
    });

    const tinyWorker = await worker('tiny', { cpu: 1, mem: 512 });
    const response = await claim(tinyWorker.id, tinyWorker.token);

    expect(response.status).toBe(204);
    expect(await jobStatusOf(prisma, hugeJob)).toBe('QUEUED');
    expect(await prisma.jobAttempt.count({ where: { jobId: hugeJob } })).toBe(0);
  });
});
