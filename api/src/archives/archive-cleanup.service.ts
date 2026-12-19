import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { opendir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PrismaService } from '../database/prisma.service';
import { archiveStorageDirectory } from './archive-storage';

export const ARCHIVE_CLEANUP_INTERVAL = 'archive-cleanup';
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const UPLOAD_EXPIRY_MS = 60 * 60 * 1000;

@Injectable()
export class ArchiveCleanupService {
  private readonly logger = new Logger(ArchiveCleanupService.name);
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  @Interval(ARCHIVE_CLEANUP_INTERVAL, SWEEP_INTERVAL_MS)
  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let removed = 0;
    try {
      const now = new Date();
      const staleUploadCutoff = new Date(now.getTime() - UPLOAD_EXPIRY_MS);
      const expired: Prisma.JobArchiveWhereInput = {
        OR: [
          { status: 'UPLOADING', createdAt: { lte: staleUploadCutoff } },
          { jobId: null, expiresAt: { lte: now } },
          { expiresAt: { lte: now }, job: { status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] } } },
        ],
      };
      const candidates = await this.prisma.jobArchive.findMany({ where: expired });
      const directory = archiveStorageDirectory(this.config);
      for (const archive of candidates) {
        // A submission may have attached the archive since the scan.
        const result = await this.prisma.jobArchive.deleteMany({
          where: { id: archive.id, ...expired },
        });
        if (result.count) {
          await rm(join(directory, archive.storageKey), { force: true });
          removed++;
        }
      }
      await this.removeOrphans(join(directory, '.incoming'), staleUploadCutoff, true);
      await this.removeOrphans(directory, staleUploadCutoff, false);
    } finally {
      this.running = false;
      this.logger.log(`Archive cleanup removed ${removed} archive${removed === 1 ? '' : 's'}`);
    }
  }

  // A crash can leave bytes behind before the READY row is committed.
  private async removeOrphans(directory: string, cutoff: Date, incoming: boolean) {
    const entries = await opendir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entries) return;
    for await (const entry of entries) {
      if (!entry.isFile()) continue;
      if (incoming ? !entry.name.endsWith('.upload') : !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info || info.mtime > cutoff) continue;
      if (!incoming) {
        const tracked = await this.prisma.jobArchive.findFirst({
          where: { storageKey: entry.name },
          select: { id: true },
        });
        if (tracked) continue;
      }
      await rm(path, { force: true });
    }
  }
}
