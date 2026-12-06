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
 * The student-facing catalog endpoints.
 *
 * The catalog exists because the administrative list endpoints are role-gated,
 * and a dashboard needs the same reference data without administrative access.
 * The property under test is the filter: the catalog must show a student what
 * they may act on and nothing else.
 */
const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('catalog (requires PostgreSQL)', () => {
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

  /** Logs in a student and returns the token. */
  async function studentToken(): Promise<string> {
    await createUser(prisma, { email: 'student@test.local' });
    return loginAs(app, 'student@test.local');
  }

  describe('GET /catalog/images', () => {
    it('lists the allow-listed images', async () => {
      await createImage(prisma, { name: 'alpine:3' });
      await createImage(prisma, { name: 'ubuntu:24.04' });
      const token = await studentToken();

      const response = await request(app.getHttpServer())
        .get('/catalog/images')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.total).toBe(2);
      expect(response.body.items.map((item: { name: string }) => item.name).sort()).toEqual([
        'alpine:3',
        'ubuntu:24.04',
      ]);
    });

    it('omits a blocked image entirely', async () => {
      const blockedId = await createImage(prisma, { name: 'debian:12' });
      await prisma.image.update({ where: { id: blockedId }, data: { status: 'BLOCKED' } });
      await createImage(prisma, { name: 'alpine:3' });
      const token = await studentToken();

      const response = await request(app.getHttpServer())
        .get('/catalog/images')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.total).toBe(1);
      expect(response.body.items[0].name).toBe('alpine:3');
      expect(
        response.body.items.some((item: { name: string }) => item.name === 'debian:12'),
      ).toBe(false);
    });

    it('returns the documented shape', async () => {
      const digest = `sha256:${'a'.repeat(64)}`;
      await createImage(prisma, { name: 'alpine:3', digest });
      const token = await studentToken();

      const response = await request(app.getHttpServer())
        .get('/catalog/images')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(Object.keys(response.body.items[0]).sort()).toEqual(['digest', 'id', 'name']);
      expect(response.body.items[0].digest).toBe(digest);
    });

    it('requires a session', async () => {
      const response = await request(app.getHttpServer()).get('/catalog/images');

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('GET /catalog/workers', () => {
    it('lists the approved machines', async () => {
      await createWorker(prisma, { hostname: 'lab-pc-07', approvalStatus: 'APPROVED' });
      await createWorker(prisma, { hostname: 'lab-pc-11', approvalStatus: 'APPROVED' });
      const token = await studentToken();

      const response = await request(app.getHttpServer())
        .get('/catalog/workers')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.total).toBe(2);
      expect(
        response.body.items.map((item: { hostname: string }) => item.hostname).sort(),
      ).toEqual(['lab-pc-07', 'lab-pc-11']);
    });

    it('omits pending and revoked machines', async () => {
      await createWorker(prisma, { hostname: 'lab-pc-07', approvalStatus: 'APPROVED' });
      await createWorker(prisma, { hostname: 'lab-pc-22', approvalStatus: 'PENDING' });
      await createWorker(prisma, { hostname: 'lab-pc-03', approvalStatus: 'REVOKED' });
      const token = await studentToken();

      const response = await request(app.getHttpServer())
        .get('/catalog/workers')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.total).toBe(1);
      expect(response.body.items[0].hostname).toBe('lab-pc-07');
    });

    it('returns the documented shape', async () => {
      await createWorker(prisma, { hostname: 'lab-pc-07', approvalStatus: 'APPROVED' });
      const token = await studentToken();

      const response = await request(app.getHttpServer())
        .get('/catalog/workers')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(Object.keys(response.body.items[0]).sort()).toEqual([
        'cpu_total',
        'hostname',
        'id',
        'is_idle',
        'mem_total',
        'runtime_status',
      ]);
      expect(response.body.items[0].runtime_status).toBe('IDLE');
      expect(response.body.items[0].is_idle).toBe(true);
      expect(response.body.items[0].cpu_total).toBe(4);
      expect(response.body.items[0].mem_total).toBe(16384);
    });

    it('requires a session', async () => {
      const response = await request(app.getHttpServer()).get('/catalog/workers');

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('UNAUTHENTICATED');
    });
  });
});
