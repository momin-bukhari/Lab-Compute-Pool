import { INestApplication } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/database/prisma.service';
import { ArchiveCleanupService, ARCHIVE_CLEANUP_INTERVAL } from '../../src/archives/archive-cleanup.service';
import { assertTestDatabase, createHarness, hasTestDatabase, Harness, resetDatabase } from '../integration/test-harness';
import { createImage, createQueuedJob, createUser, createWorker, loginAs, request } from '../integration/fixtures';

const describeWithDatabase = hasTestDatabase() ? describe : describe.skip;

describeWithDatabase('archive upload and cleanup (requires PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;
  let prisma: PrismaService;
  let storageDir: string;
  let priorStorageDir: string | undefined;

  beforeAll(async () => {
    assertTestDatabase();
    storageDir = await mkdtemp(join(tmpdir(), 'labpool-archives-'));
    priorStorageDir = process.env.ARCHIVE_STORAGE_DIR;
    process.env.ARCHIVE_STORAGE_DIR = storageDir;
    harness = await createHarness();
    app = harness.app;
    prisma = harness.prisma;
    app.get(SchedulerRegistry).deleteInterval(ARCHIVE_CLEANUP_INTERVAL);
  });

  afterAll(async () => {
    await app?.close();
    await rm(storageDir, { recursive: true, force: true });
    if (priorStorageDir === undefined) delete process.env.ARCHIVE_STORAGE_DIR;
    else process.env.ARCHIVE_STORAGE_DIR = priorStorageDir;
  });

  beforeEach(async () => resetDatabase(prisma));

  it('creates a READY archive row and stores the uploaded file in ARCHIVE_STORAGE_DIR', async () => {
    await createUser(prisma, { email: 'archive-student@test.local' });
    const token = await loginAs(app, 'archive-student@test.local');
    const response = await request(app.getHttpServer()).post('/jobs/archives')
      .set('Authorization', `Bearer ${token}`).attach('archive', zipBuffer(), 'input.zip');

    expect(response.status).toBe(201);
    const archive = await prisma.jobArchive.findUniqueOrThrow({ where: { id: response.body.archive_id } });
    expect(archive.status).toBe('READY');
    expect(archive.ownerId).toBeTruthy();
    expect(await readFile(join(storageDir, archive.storageKey))).toEqual(zipBuffer());
  });

  it('creates the storage directory when it does not exist yet', async () => {
    const missingStorageDir = join(storageDir, 'not-created-yet');
    process.env.ARCHIVE_STORAGE_DIR = missingStorageDir;
    await createUser(prisma, { email: 'archive-new-dir@test.local' });
    const token = await loginAs(app, 'archive-new-dir@test.local');
    const response = await request(app.getHttpServer()).post('/jobs/archives')
      .set('Authorization', `Bearer ${token}`).attach('archive', zipBuffer(), 'input.zip');

    expect(response.status).toBe(201);
    const archive = await prisma.jobArchive.findUniqueOrThrow({ where: { id: response.body.archive_id } });
    expect(await readFile(join(missingStorageDir, archive.storageKey))).toEqual(zipBuffer());
    process.env.ARCHIVE_STORAGE_DIR = storageDir;
  });

  it('conceals another user’s archive and rejects its use in job submission', async () => {
    const ownerId = await createUser(prisma, { email: 'archive-owner@test.local' });
    await createUser(prisma, { email: 'archive-other@test.local' });
    const ownerToken = await loginAs(app, 'archive-owner@test.local');
    const otherToken = await loginAs(app, 'archive-other@test.local');
    const upload = await request(app.getHttpServer()).post('/jobs/archives')
      .set('Authorization', `Bearer ${ownerToken}`).attach('archive', zipBuffer(), 'input.zip');
    const imageId = await createImage(prisma);
    const image = await prisma.image.findUniqueOrThrow({ where: { id: imageId } });
    expect(upload.status).toBe(201);
    const submission = await request(app.getHttpServer()).post('/jobs')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ image: image.name, command: ['python', 'main.py'], archive_id: upload.body.archive_id,
        cpu: 1, memory_mb: 512, timeout_s: 300 });
    expect(submission.status).toBe(404);
    const row = await prisma.jobArchive.findUniqueOrThrow({ where: { id: upload.body.archive_id } });
    expect(row.ownerId).toBe(ownerId);
    expect(row.jobId).toBeNull();
  });

  it('submits inline and archive jobs, rejects mixed input, and exposes archive metadata', async () => {
    await createUser(prisma, { email: 'submit-archive@test.local' });
    const token = await loginAs(app, 'submit-archive@test.local');
    const imageId = await createImage(prisma);
    const image = await prisma.image.findUniqueOrThrow({ where: { id: imageId } });
    const inline = await request(app.getHttpServer()).post('/jobs').set('Authorization', `Bearer ${token}`)
      .send({ image: image.name, command: ['sh', '-c', 'echo ok'], cpu: 1, memory_mb: 512, timeout_s: 300 }).expect(202);
    expect((await request(app.getHttpServer()).get('/jobs').set('Authorization', `Bearer ${token}`)).body.items[0].input_archive).toBeNull();
    const uploaded = await request(app.getHttpServer()).post('/jobs/archives').set('Authorization', `Bearer ${token}`)
      .attach('archive', zipBuffer(), 'input.zip').expect(201);
    const submitted = await request(app.getHttpServer()).post('/jobs').set('Authorization', `Bearer ${token}`)
      .send({ image: image.name, command: ['python', 'main.py'], archive_id: uploaded.body.archive_id, cpu: 1, memory_mb: 512, timeout_s: 300 }).expect(202);
    const archive = await prisma.jobArchive.findUniqueOrThrow({ where: { id: uploaded.body.archive_id } });
    expect(archive.jobId).toBe(submitted.body.job_id);
    expect(archive.expiresAt.getTime()).toBeGreaterThan(Date.now());
    const detail = await request(app.getHttpServer()).get(`/jobs/${submitted.body.job_id}`).set('Authorization', `Bearer ${token}`).expect(200);
    expect(detail.body.input_archive).toEqual({ id: archive.id, size_bytes: archive.sizeBytes, sha256: archive.sha256 });
    expect(inline.body.status).toBe('QUEUED');
    const mixed = await request(app.getHttpServer()).post('/jobs').set('Authorization', `Bearer ${token}`)
      .send({ image: image.name, command: ['sh', '-c', 'echo mixed'], archive_id: archive.id, cpu: 1, memory_mb: 512, timeout_s: 300 });
    expect(mixed.status).toBe(400);
    expect(mixed.body.code).toBe('VALIDATION_ERROR');
    await request(app.getHttpServer()).post('/jobs').set('Authorization', `Bearer ${token}`)
      .send({ image: image.name, command: ['python', 'main.py'], archive_id: archive.id, cpu: 1, memory_mb: 512, timeout_s: 300 }).expect(404);
    const expired = await createArchive((await prisma.user.findUniqueOrThrow({ where: { email: 'submit-archive@test.local' } })).id,
      { expiresAt: pastDate() });
    await request(app.getHttpServer()).post('/jobs').set('Authorization', `Bearer ${token}`)
      .send({ image: image.name, command: ['python', 'main.py'], archive_id: expired.id, cpu: 1, memory_mb: 512, timeout_s: 300 }).expect(404);
  });

  it('downloads only for the active lease holder and serves the same archive on attempt two', async () => {
    await createUser(prisma, { email: 'download-archive@test.local' });
    await loginAs(app, 'download-archive@test.local');
    const ownerId = (await prisma.user.findUniqueOrThrow({ where: { email: 'download-archive@test.local' } })).id;
    const imageId = await createImage(prisma);
    const jobId = await createQueuedJob(prisma, { userId: ownerId, imageId, command: ['python', 'main.py'] });
    const archive = await createArchive(ownerId, { expiresAt: new Date(Date.now() + 3600000), jobId });
    const worker = await createWorker(prisma);
    const replacement = await createWorker(prisma);
    const get = (w: typeof worker, attemptNo: number) => request(app.getHttpServer())
      .get(`/workers/${w.id}/jobs/${jobId}/attempts/${attemptNo}/archive`).set('Authorization', `Bearer ${w.token}`)
      .buffer(true).parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    const claim = await request(app.getHttpServer()).post(`/workers/${worker.id}/claim`).set('Authorization', `Bearer ${worker.token}`).expect(200);
    expect(claim.body.input_archive).toEqual({ id: archive.id, size_bytes: archive.sizeBytes, sha256: archive.sha256 });
    const first = await get(worker, 1).expect(200);
    expect(first.headers['content-type']).toBe('application/octet-stream');
    expect(first.headers['x-archive-sha256']).toBe(archive.sha256);
    expect(first.body).toEqual(zipBuffer());
    await get(replacement, 1).expect(409);
    const past = new Date(Date.now() - 60_000);
    await prisma.jobLease.update({
      where: { jobId },
      data: { createdAt: new Date(past.getTime() - 60_000), leaseExpiresAt: past },
    });    
    await app.get((await import('../../src/workers/lease-reaper.service')).LeaseReaperService).sweep();
    await get(worker, 1).expect(409);
    await request(app.getHttpServer()).post(`/workers/${replacement.id}/claim`).set('Authorization', `Bearer ${replacement.token}`).expect(200);
    const second = await get(replacement, 2).expect(200);
    expect(second.body).toEqual(zipBuffer());
    await request(app.getHttpServer()).post(`/workers/${replacement.id}/jobs/${jobId}/complete`)
      .set('Authorization', `Bearer ${replacement.token}`).send({ attempt_no: 2, exit_code: 0, timed_out: false }).expect(200);
    const retained = await prisma.jobArchive.findUniqueOrThrow({ where: { id: archive.id } });
    expect(retained.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });

  it('removes expired unattached archives, both row and file', async () => {
    const ownerId = await createUser(prisma, { email: 'expired@test.local' });
    const archive = await createArchive(ownerId, { expiresAt: pastDate() });
    await app.get(ArchiveCleanupService).sweep();
    expect(await prisma.jobArchive.findUnique({ where: { id: archive.id } })).toBeNull();
    await expect(readFile(join(storageDir, archive.storageKey))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes UPLOADING rows and temporary files after one hour', async () => {
    const ownerId = await createUser(prisma, { email: 'stale-upload@test.local' });
    const archive = await createArchive(ownerId, { expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      status: 'UPLOADING', createdAt: pastDate() });
    await app.get(ArchiveCleanupService).sweep();
    expect(await prisma.jobArchive.findUnique({ where: { id: archive.id } })).toBeNull();
    await expect(readFile(join(storageDir, archive.storageKey))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps expired archives attached to non-terminal jobs and removes them after a terminal state', async () => {
    const ownerId = await createUser(prisma, { email: 'job-archive@test.local' });
    const imageId = await createImage(prisma);
    const runningJobId = await createQueuedJob(prisma, { userId: ownerId, imageId });
    await prisma.job.update({ where: { id: runningJobId }, data: { status: 'RUNNING' } });
    const running = await createArchive(ownerId, { expiresAt: pastDate(), jobId: runningJobId });
    const queuedJobId = await createQueuedJob(prisma, { userId: ownerId, imageId });
    const queued = await createArchive(ownerId, { expiresAt: pastDate(), jobId: queuedJobId });
    const terminalJobId = await createQueuedJob(prisma, { userId: ownerId, imageId });
    await prisma.job.update({ where: { id: terminalJobId }, data: { status: 'SUCCEEDED', finishedAt: new Date() } });
    const terminal = await createArchive(ownerId, { expiresAt: pastDate(), jobId: terminalJobId });

    await app.get(ArchiveCleanupService).sweep();
    expect(await prisma.jobArchive.findUnique({ where: { id: running.id } })).not.toBeNull();
    expect(await prisma.jobArchive.findUnique({ where: { id: queued.id } })).not.toBeNull();
    expect(await prisma.jobArchive.findUnique({ where: { id: terminal.id } })).toBeNull();
    await expect(readFile(join(storageDir, terminal.storageKey))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('deletes the row without failing when its file is already missing', async () => {
    const ownerId = await createUser(prisma, { email: 'missing-file@test.local' });
    const archive = await createArchive(ownerId, { expiresAt: pastDate() });
    await rm(join(storageDir, archive.storageKey), { force: true });
    await expect(app.get(ArchiveCleanupService).sweep()).resolves.toBeUndefined();
    expect(await prisma.jobArchive.findUnique({ where: { id: archive.id } })).toBeNull();
  });

  async function createArchive(ownerId: string, options: {
    expiresAt: Date; jobId?: string; status?: 'READY' | 'UPLOADING'; createdAt?: Date;
  }) {
    const storageKey = randomUUID();
    await writeFile(join(storageDir, storageKey), zipBuffer());
    return prisma.jobArchive.create({ data: {
      ownerId, jobId: options.jobId ?? null, storageKey, sizeBytes: zipBuffer().length,
      sha256: 'a'.repeat(64), status: options.status ?? 'READY', expiresAt: options.expiresAt,
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    } });
  }
});

function pastDate(): Date { return new Date(Date.now() - 2 * 60 * 60 * 1000); }

// A one-file, uncompressed ZIP built in memory so no binary fixture is needed.
function zipBuffer(): Buffer {
  const name = Buffer.from('main.py');
  const contents = Buffer.from('print("hello")\n');
  const crc = crc32(contents);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(contents.length, 18); local.writeUInt32LE(contents.length, 22);
  local.writeUInt16LE(name.length, 26); name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(contents.length, 20); central.writeUInt32LE(contents.length, 24);
  central.writeUInt16LE(name.length, 28); name.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length + contents.length, 16);
  return Buffer.concat([local, contents, central, end]);
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
