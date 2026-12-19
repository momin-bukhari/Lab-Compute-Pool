import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../src/database/prisma.service';
import { verifyWorkerToken } from '../../src/common/security/worker-token';
import { assertTestDatabase, createHarness, hasTestDatabase, Harness, resetDatabase, SKIP_REASON } from '../integration/test-harness';
import { createImage, createQueuedJob, createUser, loginAs, request } from '../integration/fixtures';

const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('requests, enrollment and audited decisions (requires PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    assertTestDatabase();
    harness = await createHarness();
    app = harness.app;
    prisma = harness.prisma;
  });
  afterAll(async () => app?.close());
  beforeEach(async () => resetDatabase(prisma));
  if (!hasTestDatabase()) it('is skipped', () => console.warn(SKIP_REASON));

  async function login(email: string, role: 'STUDENT' | 'ADMIN' = 'STUDENT') {
    await createUser(prisma, { email, role });
    return loginAs(app, email);
  }

  it('creates and lists owner-visible image and machine requests with outcomes', async () => {
    const token = await login('owner@requests.local', 'ADMIN');
    const image = await request(app.getHttpServer()).post('/requests/images').set('Authorization', `Bearer ${token}`).send({ image: 'python:3.12' });
    const machine = await request(app.getHttpServer()).post('/requests/machines').set('Authorization', `Bearer ${token}`).send({ hostname: 'lab-requests-1' });
    expect(image.status).toBe(201);
    expect(machine.status).toBe(201);
    expect(machine.body.enrollment_code).toBeDefined();
    expect(machine.body.request.enrollmentCodeHash).toBeUndefined();
    const listed = await request(app.getHttpServer()).get('/requests/mine').set('Authorization', `Bearer ${token}`);
    expect(listed.body.image_requests).toHaveLength(1);
    expect(listed.body.machine_association_requests[0]).toMatchObject({ hostname: 'lab-requests-1', status: 'APPROVED' });
    expect(listed.body.machine_association_requests[0].enrollment_code_hash).toBeUndefined();
  });

  it('approves and rejects requests once, creates the approved image, and audits decisions', async () => {
    const student = await login('requester@requests.local');
    const admin = await login('admin@requests.local', 'ADMIN');
    const img = await request(app.getHttpServer()).post('/requests/images').set('Authorization', `Bearer ${student}`).send({ image: 'python:3.12' });
    const machine = await request(app.getHttpServer()).post('/requests/machines').set('Authorization', `Bearer ${admin}`).send({ hostname: 'lab-requests-2' });
    const approve = await request(app.getHttpServer()).post(`/admin/requests/images/${img.body.id}/decision`).set('Authorization', `Bearer ${admin}`).send({ decision: 'APPROVED', decision_note: 'Reviewed' });
    const reject = await request(app.getHttpServer()).post(`/admin/requests/machines/${machine.body.request.id}/decision`).set('Authorization', `Bearer ${admin}`).send({ decision: 'REJECTED' });
    await request(app.getHttpServer()).post('/workers/enroll')
      .send({ enrollment_code: machine.body.enrollment_code, hostname: 'lab-requests-2' }).expect(404);
    expect(approve.status).toBe(200);
    expect(reject.status).toBe(200);
    expect(await prisma.image.findUnique({ where: { name: 'python:3.12' } })).not.toBeNull();
    const duplicate = await request(app.getHttpServer()).post(`/admin/requests/images/${img.body.id}/decision`).set('Authorization', `Bearer ${admin}`).send({ decision: 'REJECTED' });
    expect(duplicate.status).toBe(409);
    expect(await prisma.adminAction.count()).toBe(3);
  });

  it('denies student access to every request admin action', async () => {
    const student = await login('admin-denied@requests.local');
    const create = await request(app.getHttpServer()).post('/requests/images').set('Authorization', `Bearer ${student}`).send({ image: 'python:3.12' });
    const pending = await request(app.getHttpServer()).get('/admin/requests/pending').set('Authorization', `Bearer ${student}`);
    const decision = await request(app.getHttpServer()).post(`/admin/requests/images/${create.body.id}/decision`).set('Authorization', `Bearer ${student}`).send({ decision: 'APPROVED' });
    await request(app.getHttpServer()).post('/requests/machines')
      .set('Authorization', `Bearer ${student}`).send({ hostname: 'student-pc' }).expect(403);
    expect(pending.status).toBe(403);
    expect(decision.status).toBe(403);
    const inventory = await request(app.getHttpServer())
      .get('/admin/machines')
      .set('Authorization', `Bearer ${student}`);
    expect(inventory.status).toBe(403);
  });

  it('enrolls an authorized worker once and allows claims without a second decision', async () => {
    const admin = await login('approver@requests.local', 'ADMIN');
    const machine = await request(app.getHttpServer()).post('/requests/machines').set('Authorization', `Bearer ${admin}`).send({ hostname: 'lab-enrollment-1' });
    const code = machine.body.enrollment_code as string;
    const pending = await request(app.getHttpServer()).get('/admin/requests/pending')
      .set('Authorization', `Bearer ${admin}`).expect(200);
    expect(pending.body.machine_association_requests).toEqual([
      expect.objectContaining({ id: machine.body.request.id, status: 'APPROVED', worker_id: null }),
    ]);
    const enroll = await request(app.getHttpServer()).post('/workers/enroll').send({ enrollment_code: code, hostname: 'lab-enrollment-1', cpu_total: 4, mem_total: 8192 });
    expect(enroll.status).toBe(200);
    const worker = await prisma.worker.findUniqueOrThrow({ where: { id: enroll.body.worker_id } });
    expect(worker.approvalStatus).toBe('APPROVED');
    expect(worker.tokenHash).not.toBe(enroll.body.worker_token);
    expect(verifyWorkerToken(enroll.body.worker_token, worker.tokenHash, process.env.WORKER_TOKEN_PEPPER ?? '')).toBe(true);
    const heartbeat = await request(app.getHttpServer()).post(`/workers/${worker.id}/heartbeat`).set('Authorization', `Bearer ${enroll.body.worker_token}`).send({ load1: 0, mem_free_mb: 4096, active_jobs: 0, is_idle: true });
    expect(heartbeat.status).toBe(200);
    const imageId = await createImage(prisma);
    const ownerId = await createUser(prisma, { email: 'job-owner@requests.local' });
    await createQueuedJob(prisma, { userId: ownerId, imageId });
    const claimApproved = await request(app.getHttpServer()).post(`/workers/${worker.id}/claim`).set('Authorization', `Bearer ${enroll.body.worker_token}`);
    expect(claimApproved.status).toBe(200);
    const reused = await request(app.getHttpServer()).post('/workers/enroll').send({ enrollment_code: code, hostname: 'lab-enrollment-1' });
    expect(reused.status).toBe(404);
  });

  it('preserves separate approval for previously issued pending codes', async () => {
    const admin = await login('reviewer@requests.local', 'ADMIN');
    const hostname = 'rejected-pc';
    const server = app.getHttpServer();
    const machine = await request(server).post('/requests/machines')
      .set('Authorization', `Bearer ${admin}`).send({ hostname }).expect(201);
    await prisma.machineAssociationRequest.update({
      where: { id: machine.body.request.id },
      data: { status: 'PENDING', decidedBy: null, decidedAt: null },
    });
    const decide = (decision: string) => request(server)
      .post(`/admin/requests/machines/${machine.body.request.id}/decision`)
      .set('Authorization', `Bearer ${admin}`).send({ decision });
    await decide('APPROVED').expect(409);
    const enrolled = await request(server).post('/workers/enroll')
      .send({ hostname, enrollment_code: machine.body.enrollment_code, cpu_total: 2, mem_total: 4096 })
      .expect(200);
    await decide('REJECTED').expect(200);
    await decide('APPROVED').expect(409);
    await request(server).post(`/workers/${enrolled.body.worker_id}/claim`)
      .set('Authorization', `Bearer ${enrolled.body.worker_token}`).expect(403);
  });

  it('rejects a legacy enrollment code issued to a student', async () => {
    const admin = await login('issuer@requests.local', 'ADMIN');
    const studentId = await createUser(prisma, { email: 'legacy@requests.local' });
    const hostname = 'legacy-pc';
    const server = app.getHttpServer();
    const machine = await request(server).post('/requests/machines')
      .set('Authorization', `Bearer ${admin}`).send({ hostname }).expect(201);
    await prisma.machineAssociationRequest.update({
      where: { id: machine.body.request.id },
      data: { requesterId: studentId },
    });
    await request(server).post('/workers/enroll')
      .send({ hostname, enrollment_code: machine.body.enrollment_code }).expect(404);
    expect(await prisma.worker.count()).toBe(0);
  });

  it('rejects an expired enrollment code', async () => {
    const admin = await login('expiry@requests.local', 'ADMIN');
    const machine = await request(app.getHttpServer()).post('/requests/machines').set('Authorization', `Bearer ${admin}`).send({ hostname: 'lab-expired' });
    await prisma.machineAssociationRequest.update({ where: { id: machine.body.request.id }, data: { enrollmentExpiresAt: new Date(Date.now() - 1000) } });
    const result = await request(app.getHttpServer()).post('/workers/enroll').send({ enrollment_code: machine.body.enrollment_code, hostname: 'lab-expired' });
    expect(result.status).toBe(404);
  });

  it('rejects an invalid image request decision transition', async () => {
    const student = await login('invalid-transition@requests.local');
    const admin = await login('invalid-transition-admin@requests.local', 'ADMIN');
    const created = await request(app.getHttpServer()).post('/requests/images').set('Authorization', `Bearer ${student}`).send({ image: 'python:3.12' });
    const first = await request(app.getHttpServer()).post(`/admin/requests/images/${created.body.id}/decision`).set('Authorization', `Bearer ${admin}`).send({ decision: 'REJECTED' });
    const invalid = await request(app.getHttpServer()).post(`/admin/requests/images/${created.body.id}/decision`).set('Authorization', `Bearer ${admin}`).send({ decision: 'APPROVED' });
    expect(first.status).toBe(200);
    expect(invalid.status).toBe(409);
  });
});
