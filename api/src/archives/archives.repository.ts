import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';

@Injectable()
export class ArchivesRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createReady(input: { ownerId: string; sizeBytes: number; sha256: string; storageKey: string; expiresAt: Date }) {
    return this.prisma.jobArchive.create({
      data: { ...input, status: 'READY' },
    });
  }
}
