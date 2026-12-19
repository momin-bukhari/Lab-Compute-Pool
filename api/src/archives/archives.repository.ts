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

  async findForAttempt(input: { workerId: string; jobId: string; attemptNo: number }) {
    const now = new Date();
    const attempt = await this.prisma.jobAttempt.findUnique({
      where: { jobId_attemptNo: { jobId: input.jobId, attemptNo: input.attemptNo } },
      select: { workerId: true, status: true, job: { select: { status: true, archive: { select: { id: true, sha256: true, storageKey: true } }, lease: { select: { workerId: true, attemptNo: true, leaseExpiresAt: true } } } } },
    });
    if (!attempt || !attempt.job.archive) return { kind: 'missing' as const };
    const lease = attempt.job.lease;
    if (attempt.job.status !== 'RUNNING' || attempt.status !== 'RUNNING' || !lease || lease.workerId !== input.workerId || lease.attemptNo !== input.attemptNo || lease.leaseExpiresAt <= now) return { kind: 'lease-lost' as const };
    return { kind: 'ready' as const, archive: attempt.job.archive };
  }
}
