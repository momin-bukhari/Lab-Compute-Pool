import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { JobArchive } from '@prisma/client';
import { rm } from 'node:fs/promises';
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
      const candidates = await this.prisma.jobArchive.findMany({
        where: {
          OR: [
            { status: 'UPLOADING', createdAt: { lte: staleUploadCutoff } },
            { jobId: null, expiresAt: { lte: now } },
            { expiresAt: { lte: now }, job: { status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] } } },
          ],
        },
      });

      const directory = archiveStorageDirectory(this.config);
      for (const archive of candidates) {
        await removeFile(directory, archive);
        const result = await this.prisma.jobArchive.deleteMany({ where: { id: archive.id } });
        removed += result.count;
      }
    } finally {
      this.running = false;
      this.logger.log(`Archive cleanup removed ${removed} archive${removed === 1 ? '' : 's'}`);
    }
  }
}

async function removeFile(directory: string, archive: Pick<JobArchive, 'storageKey'>): Promise<void> {
  await rm(join(directory, archive.storageKey), { force: true });
}
