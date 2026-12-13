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
import { createImage, createUser, createWorker, loginAs, request } from '../integration/fixtures';

/**
 * Student-facing job endpoints: submission, listing, detail, ownership and
 * cancellation.
 *
 * The ownership assertions are the important ones: a student must never be able
 * to read or cancel another student's job, and the API answers 404 rather than
 * 403 so it does not confirm that the identifier exists.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

/** A valid submission body. */
const validSubmission = {
  image: 'alpine:3',
  command: ['sh', '-c', 'echo hello'],
  cpu: 1,
  memory_mb: 512,
  timeout_s: 300,
};

describeWithDatabase('jobs (requires PostgreSQL)', () => {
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
    await createImage(prisma, { name: 'alpine:3' });
  });

  if (!hasTestDatabase()) {
    it('is skipped', () => {
      console.warn(SKIP_REASON);
    });
  }

  /** Creates a student and returns `{ id, token }`. */
  async function student(email = 'student@test.local') {
    const id = await createUser(prisma, { email });
    const token = await loginAs(app, email);
    return { id, token };
  }

  describe('POST /jobs', () => {
    it('queues a valid job and returns 202', async () => {
      const { token } = await student();

      const response = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send(validSubmission);

      expect(response.status).toBe(202);
      expect(response.body).toEqual({ job_id: expect.any(String), status: 'QUEUED' });

      const job = await prisma.job.findUniqueOrThrow({ where: { id: response.body.job_id } });
      expect(job.status).toBe('QUEUED');

      // Submission writes an initial state event so a connected log stream has
      // something to show immediately.
      const events = await prisma.jobEvent.findMany({ where: { jobId: job.id } });
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('STATE');
    });

    it('rejects a non-allow-listed image', async () => {
      const { token } = await student();

      const response = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validSubmission, image: 'evil/unknown:latest' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('IMAGE_NOT_ALLOWED');
    });

    it('rejects a blocked image', async () => {
      await prisma.image.create({ data: { name: 'busybox:1.36', status: 'BLOCKED' } });
      const { token } = await student();

      const response = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validSubmission, image: 'busybox:1.36' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('IMAGE_NOT_ALLOWED');
    });

    it.each([
      ['cpu too low', { cpu: 0.1 }],
      ['cpu too high', { cpu: 8 }],
      ['memory too low', { memory_mb: 0 }],
      ['memory too high', { memory_mb: 16_384 }],
      ['timeout too low', { timeout_s: 1 }],
      ['timeout too high', { timeout_s: 200_000 }],
    ])('rejects %s with 400', async (_label, override) => {
      const { token } = await student();

      const response = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validSubmission, ...override });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });

    it('requires authentication', async () => {
      const response = await request(app.getHttpServer()).post('/jobs').send(validSubmission);
      expect(response.status).toBe(401);
    });
  });

  describe('GET /jobs', () => {
    it("lists only the caller's jobs", async () => {
      const alice = await student('alice@test.local');
      const bob = await student('bob@test.local');

      await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${alice.token}`)
        .send(validSubmission);
      await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${bob.token}`)
        .send(validSubmission);

      const response = await request(app.getHttpServer())
        .get('/jobs')
        .set('Authorization', `Bearer ${alice.token}`);

      expect(response.status).toBe(200);
      expect(response.body.items).toHaveLength(1);
      expect(response.body.total).toBe(1);
    });

    it('paginates and never returns an unbounded page', async () => {
      const { token } = await student();
      for (let i = 0; i < 3; i += 1) {
        await request(app.getHttpServer())
          .post('/jobs')
          .set('Authorization', `Bearer ${token}`)
          .send(validSubmission);
      }

      const response = await request(app.getHttpServer())
        .get('/jobs?limit=2&offset=0')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.items).toHaveLength(2);
      expect(response.body.total).toBe(3);
      expect(response.body.limit).toBe(2);
    });

    it('searches IDs across pages and totals only matches visible to the caller', async () => {
      const alice = await student('alice@test.local');
      const bob = await student('bob@test.local');
      const image = await prisma.image.findUniqueOrThrow({ where: { name: 'alpine:3' } });
      const newestId = '33333333-bbbb-4333-8333-000000000003';
      const latestMatch = '22222222-aaaa-4222-8222-000000000002';
      const oldestMatch = '11111111-aaaa-4111-8111-000000000001';
      const foreignMatch = '44444444-aaaa-4444-8444-000000000004';
      const base = { imageId: image.id, command: validSubmission.command, cpu: 1, memoryMb: 512, timeoutS: 300 };
      await prisma.job.createMany({
        data: [
          { ...base, id: newestId, userId: alice.id, submittedAt: new Date('2026-12-04') },
          { ...base, id: latestMatch, userId: alice.id, submittedAt: new Date('2026-12-03') },
          {
            ...base, id: oldestMatch, userId: alice.id, submittedAt: new Date('2026-12-02'),
            status: 'SUCCEEDED', finishedAt: new Date('2026-12-02'),
          },
          { ...base, id: foreignMatch, userId: bob.id, submittedAt: new Date('2026-12-05') },
        ],
      });
      const list = (query: Record<string, string | number>) => request(app.getHttpServer())
        .get('/jobs')
        .query({ limit: 1, ...query })
        .set('Authorization', `Bearer ${alice.token}`);

      const unfiltered = await list({ search: '  ' });
      expect(unfiltered.status).toBe(200);
      expect(unfiltered.body).toMatchObject({ items: [{ job_id: newestId }], total: 3, limit: 1, offset: 0 });

      const first = await list({ search: ' AAAA- ' });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ items: [{ job_id: latestMatch }], total: 2, limit: 1, offset: 0 });

      const second = await list({ search: 'aaaa-', offset: 1 });
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ items: [{ job_id: oldestMatch }], total: 2, limit: 1, offset: 1 });

      const pastLast = await list({ search: 'aaaa-', offset: 2 });
      expect(pastLast.status).toBe(200);
      expect(pastLast.body).toEqual({ items: [], total: 2, limit: 1, offset: 2 });

      const finished = await list({ search: 'AAAA-', status: 'succeeded' });
      expect(finished.status).toBe(200);
      expect(finished.body).toMatchObject({ items: [{ job_id: oldestMatch }], total: 1 });

      const exact = await list({ search: oldestMatch.toUpperCase() });
      expect(exact.status).toBe(200);
      expect(exact.body).toMatchObject({ items: [{ job_id: oldestMatch }], total: 1 });

      for (const search of [foreignMatch, 'cccc-', '%_']) {
        const empty = await list({ search });
        expect(empty.status).toBe(200);
        expect(empty.body).toEqual({ items: [], total: 0, limit: 1, offset: 0 });
      }
      const anonymous = await request(app.getHttpServer()).get('/jobs').query({ search: 'aaaa-' });
      expect(anonymous.status).toBe(401);
    });

    it('rejects an oversized limit', async () => {
      const { token } = await student();
      const response = await request(app.getHttpServer())
        .get('/jobs?limit=10000')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(400);
    });

    it('lets an administrator list every job', async () => {
      const alice = await student('alice@test.local');
      await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${alice.token}`)
        .send(validSubmission);

      await createUser(prisma, { email: 'admin@test.local', role: 'ADMIN' });
      const adminToken = await loginAs(app, 'admin@test.local');

      const response = await request(app.getHttpServer())
        .get('/jobs')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
      expect(response.body.total).toBe(1);
    });
  });

  describe('GET /jobs/:id', () => {
    it('returns the job with its owner and attempts', async () => {
      const { token, id } = await student();
      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send(validSubmission);

      const response = await request(app.getHttpServer())
        .get(`/jobs/${created.body.job_id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        job_id: created.body.job_id,
        status: 'QUEUED',
        image: 'alpine:3',
        command: ['sh', '-c', 'echo hello'],
        cpu: 1,
        memory_mb: 512,
        timeout_s: 300,
        owner: { id },
        attempts: [],
      });
    });

    it("returns 404 for another student's job", async () => {
      const alice = await student('alice@test.local');
      const bob = await student('bob@test.local');

      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${alice.token}`)
        .send(validSubmission);

      const response = await request(app.getHttpServer())
        .get(`/jobs/${created.body.job_id}`)
        .set('Authorization', `Bearer ${bob.token}`);

      // 404, not 403: confirming the id exists would already leak information.
      expect(response.status).toBe(404);
    });

    it('can reuse a job configuration in a new submission without changing its history', async () => {
      const { id, token } = await student();
      const { id: workerId } = await createWorker(prisma);
      const image = await prisma.image.findUniqueOrThrow({ where: { name: 'alpine:3' } });
      const finishedAt = new Date();
      const startedAt = new Date(finishedAt.getTime() - 1000);
      const original = await prisma.job.create({
        data: {
          userId: id,
          imageId: image.id,
          command: validSubmission.command,
          cpu: 2.5,
          memoryMb: 1024,
          timeoutS: 120,
          status: 'SUCCEEDED',
          attemptCount: 1,
          startedAt,
          finishedAt,
          attempts: {
            create: { attemptNo: 1, workerId, status: 'SUCCEEDED', exitCode: 0, startedAt, finishedAt },
          },
          events: {
            create: { type: 'LOG', attemptNo: 1, stream: 'STDOUT', message: 'original output', timestamp: finishedAt },
          },
        },
        include: { attempts: true, events: true },
      });
      const { body: detail, status } = await request(app.getHttpServer())
        .get(`/jobs/${original.id}`)
        .set('Authorization', `Bearer ${token}`);
      expect(status).toBe(200);

      const { image: imageName, command, cpu, memory_mb, timeout_s } = detail;
      const copied = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send({ image: imageName, command, cpu, memory_mb, timeout_s });

      expect(copied.status).toBe(202);
      expect(copied.body.job_id).not.toBe(original.id);
      const clone = await prisma.job.findUniqueOrThrow({
        where: { id: copied.body.job_id },
        include: { attempts: true },
      });
      expect(clone).toMatchObject({
        userId: id, imageId: image.id, command, status: 'QUEUED', attempts: [],
        cpu: original.cpu, memoryMb: original.memoryMb, timeoutS: original.timeoutS,
      });
      expect(await prisma.job.findUniqueOrThrow({
        where: { id: original.id },
        include: { attempts: true, events: true },
      })).toEqual(original);
    });

    it('rejects a malformed job id before querying', async () => {
      const { token } = await student();
      const response = await request(app.getHttpServer())
        .get('/jobs/not-a-uuid')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(400);
    });

    it('lets an administrator read any job', async () => {
      const alice = await student('alice@test.local');
      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${alice.token}`)
        .send(validSubmission);

      await createUser(prisma, { email: 'admin@test.local', role: 'ADMIN' });
      const adminToken = await loginAs(app, 'admin@test.local');

      const response = await request(app.getHttpServer())
        .get(`/jobs/${created.body.job_id}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
    });
  });

  describe('POST /jobs/:id/cancel', () => {
    it('cancels a queued job', async () => {
      const { token } = await student();
      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send(validSubmission);

      const response = await request(app.getHttpServer())
        .post(`/jobs/${created.body.job_id}/cancel`)
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(204);

      const job = await prisma.job.findUniqueOrThrow({ where: { id: created.body.job_id } });
      expect(job.status).toBe('CANCELLED');
      expect(job.cancelledAt).not.toBeNull();
    });

    it('is idempotent for an already cancelled job', async () => {
      const { token } = await student();
      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send(validSubmission);

      await request(app.getHttpServer())
        .post(`/jobs/${created.body.job_id}/cancel`)
        .set('Authorization', `Bearer ${token}`);

      const second = await request(app.getHttpServer())
        .post(`/jobs/${created.body.job_id}/cancel`)
        .set('Authorization', `Bearer ${token}`);

      expect(second.status).toBe(204);
    });

    it('refuses to cancel a running job with 409', async () => {
      const { token } = await student();

      // Simulate the job having been claimed. Cancellation of running work needs
      // a worker command that is not implemented yet, so the API must refuse
      // rather than pretend the container stopped.
      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send(validSubmission);
      const jobId = created.body.job_id as string;

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'RUNNING', startedAt: new Date() },
      });

      const response = await request(app.getHttpServer())
        .post(`/jobs/${jobId}/cancel`)
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('INVALID_STATE');

      const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job.status).toBe('RUNNING');
    });

    it("refuses to cancel another student's job", async () => {
      const alice = await student('alice@test.local');
      const bob = await student('bob@test.local');

      const created = await request(app.getHttpServer())
        .post('/jobs')
        .set('Authorization', `Bearer ${alice.token}`)
        .send(validSubmission);

      const response = await request(app.getHttpServer())
        .post(`/jobs/${created.body.job_id}/cancel`)
        .set('Authorization', `Bearer ${bob.token}`);

      expect(response.status).toBe(404);

      const job = await prisma.job.findUniqueOrThrow({ where: { id: created.body.job_id } });
      expect(job.status).toBe('QUEUED');
    });
  });
});
