import { INestApplication } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/database/prisma.service';
import { ArchiveCleanupService, ARCHIVE_CLEANUP_INTERVAL } from '../../src/archives/archive-cleanup.service';
import { assertTestDatabase, createHarness, hasTestDatabase, Harness, resetDatabase } from '../integration/test-harness';
import { createImage, createQueuedJob, createUser, loginAs, request } from '../integration/fixtures';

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

  it.skip('conceals another user’s archive and rejects its use in job submission', async () => {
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

  it('keeps expired archives for RUNNING jobs and removes them after a terminal state', async () => {
    const ownerId = await createUser(prisma, { email: 'job-archive@test.local' });
    const imageId = await createImage(prisma);
    const runningJobId = await createQueuedJob(prisma, { userId: ownerId, imageId });
    await prisma.job.update({ where: { id: runningJobId }, data: { status: 'RUNNING' } });
    const running = await createArchive(ownerId, { expiresAt: pastDate(), jobId: runningJobId });
    const terminalJobId = await createQueuedJob(prisma, { userId: ownerId, imageId });
    await prisma.job.update({ where: { id: terminalJobId }, data: { status: 'SUCCEEDED', finishedAt: new Date() } });
    const terminal = await createArchive(ownerId, { expiresAt: pastDate(), jobId: terminalJobId });

    await app.get(ArchiveCleanupService).sweep();
    expect(await prisma.jobArchive.findUnique({ where: { id: running.id } })).not.toBeNull();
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
