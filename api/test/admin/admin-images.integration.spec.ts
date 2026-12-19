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
 * The image allow-list status endpoint.
 *
 * Blocking an image must stop new submissions and must make the claim query skip
 * jobs that are already queued with it, so an operator can take a bad image out of
 * service without deleting history. Only an administrator may do it.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('admin image status (requires PostgreSQL)', () => {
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

  /** Logs in an administrator and returns the token. */
  async function adminToken(): Promise<string> {
    await createUser(prisma, { email: 'admin@test.local', role: 'ADMIN' });
    return loginAs(app, 'admin@test.local');
  }

  it('blocks an image and returns the updated row', async () => {
    const imageId = await createImage(prisma, { name: 'alpine:3' });
    const token = await adminToken();

    const response = await request(app.getHttpServer())
      .patch(`/images/${imageId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'BLOCKED' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: imageId, name: 'alpine:3', status: 'BLOCKED' });
    expect(
      await prisma.adminAction.count({ where: { targetId: imageId, action: 'IMAGE_STATUS_CHANGE' } }),
    ).toBe(1);

    const row = await prisma.image.findUniqueOrThrow({ where: { id: imageId } });
    expect(row.status).toBe('BLOCKED');
  });

  it('blocks new submissions that use the image', async () => {
    const imageId = await createImage(prisma, { name: 'alpine:3' });
    const token = await adminToken();

    await request(app.getHttpServer())
      .patch(`/images/${imageId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'BLOCKED' });

    await createUser(prisma, { email: 'student@test.local' });
    const studentToken = await loginAs(app, 'student@test.local');

    const submit = await request(app.getHttpServer())
      .post('/jobs')
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        image: 'alpine:3',
        command: ['sh', '-c', 'echo hi'],
        cpu: 1,
        memory_mb: 512,
        timeout_s: 300,
      });

    expect(submit.status).toBe(409);
    expect(submit.body.code).toBe('IMAGE_NOT_ALLOWED');
  });

  it('makes the claim query skip a job queued against the now-blocked image', async () => {
    const imageId = await createImage(prisma, { name: 'alpine:3' });
    const studentId = await createUser(prisma, { email: 'student@test.local' });
    const jobId = await createQueuedJob(prisma, { userId: studentId, imageId });

    const token = await adminToken();
    await request(app.getHttpServer())
      .patch(`/images/${imageId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'BLOCKED' });

    // A worker capable of running the job must still not receive it.
    const workerId = '22222222-2222-4222-8222-222222222222';
    const workerToken = 'blocked-image-worker';
    const { hashWorkerToken } = await import('../../src/common/security/worker-token');
    await prisma.worker.create({
      data: {
        id: workerId,
        hostname: 'capable-worker',
        tokenHash: hashWorkerToken(workerToken, process.env.WORKER_TOKEN_PEPPER ?? ''),
        approvalStatus: 'APPROVED',
        runtimeStatus: 'IDLE',
        isIdle: true,
        cpuTotal: 4,
        memTotal: 8192,
      },
    });

    const claim = await request(app.getHttpServer())
      .post(`/workers/${workerId}/claim`)
      .set('Authorization', `Bearer ${workerToken}`);

    expect(claim.status).toBe(204);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe('QUEUED');
  });

  it('can restore a blocked image to the allow-list', async () => {
    const imageId = await createImage(prisma, { name: 'alpine:3' });
    await prisma.image.update({ where: { id: imageId }, data: { status: 'BLOCKED' } });
    const token = await adminToken();

    const response = await request(app.getHttpServer())
      .patch(`/images/${imageId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'ALLOWLISTED' });

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ALLOWLISTED');
  });

  it('returns 404 for an unknown image', async () => {
    const token = await adminToken();

    const response = await request(app.getHttpServer())
      .patch('/images/33333333-3333-4333-8333-333333333333')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'BLOCKED' });

    expect(response.status).toBe(404);
  });

  it('rejects an invalid status value', async () => {
    const imageId = await createImage(prisma);
    const token = await adminToken();

    const response = await request(app.getHttpServer())
      .patch(`/images/${imageId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'DELETED' });

    expect(response.status).toBe(400);
  });

  it('forbids a student from changing an image status', async () => {
    const imageId = await createImage(prisma);
    await createUser(prisma, { email: 'student@test.local' });
    const studentToken = await loginAs(app, 'student@test.local');

    const response = await request(app.getHttpServer())
      .patch(`/images/${imageId}`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({ status: 'BLOCKED' });

    expect(response.status).toBe(403);
  });
});
