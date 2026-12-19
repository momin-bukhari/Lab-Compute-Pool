import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
jest.mock('@nestjs/schedule', () => ({ Interval: () => () => undefined }));
import { ArchiveCleanupService } from '../../src/archives/archive-cleanup.service';

describe('archive cleanup', () => {
  let directory: string;
  let prisma: { jobArchive: { findMany: jest.Mock; deleteMany: jest.Mock } };
  let service: ArchiveCleanupService;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'archive-cleanup-test-'));
    prisma = { jobArchive: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    service = new ArchiveCleanupService(prisma as never, { getOrThrow: () => directory } as never);
  });

  afterEach(async () => rm(directory, { recursive: true, force: true }));

  it('selects stale uploads and expired unattached or terminal-job archives', async () => {
    await service.sweep();
    const filter = prisma.jobArchive.findMany.mock.calls[0][0].where;
    expect(filter.OR).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'UPLOADING', createdAt: { lte: expect.any(Date) } }),
      expect.objectContaining({ jobId: null, expiresAt: { lte: expect.any(Date) } }),
      expect.objectContaining({ job: { status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] } } }),
    ]));
  });

  it('removes the file before deleting by id and tolerates another sweep deleting the row', async () => {
    const archive = { id: 'archive-1', storageKey: 'archive-file' };
    await writeFile(join(directory, archive.storageKey), 'archive');
    prisma.jobArchive.findMany.mockResolvedValue([archive]);
    prisma.jobArchive.deleteMany.mockResolvedValue({ count: 0 });

    await service.sweep();

    expect(prisma.jobArchive.deleteMany).toHaveBeenCalledWith({ where: { id: archive.id } });
    await expect(access(join(directory, archive.storageKey))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('treats missing files as removed and continues deleting the row', async () => {
    prisma.jobArchive.findMany.mockResolvedValue([{ id: 'missing', storageKey: 'missing-file' }]);
    await expect(service.sweep()).resolves.toBeUndefined();
    expect(prisma.jobArchive.deleteMany).toHaveBeenCalledWith({ where: { id: 'missing' } });
  });
});
