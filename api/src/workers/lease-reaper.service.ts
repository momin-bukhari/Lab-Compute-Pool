import { Injectable } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { JobStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

export const LEASE_REAPER_INTERVAL = 'lease-reaper';
const WORKER_OFFLINE_AFTER_MS = 60_000;

interface ExpiredLease {
  job_id: string;
  worker_id: string;
  attempt_no: number;
  status: JobStatus;
  attempt_count: number;
  max_attempts: number;
}

@Injectable()
export class LeaseReaperService {
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  @Interval(LEASE_REAPER_INTERVAL, 5_000)
  async sweep(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;
    try {
      const offlineCutoff = new Date(Date.now() - WORKER_OFFLINE_AFTER_MS);
      while (await this.reapNextLease(offlineCutoff)) {
        // Commit each lease before selecting the next one.
      }

      await this.prisma.worker.updateMany({
        where: {
          lastSeen: { lt: offlineCutoff },
          OR: [{ runtimeStatus: { not: 'OFFLINE' } }, { isIdle: true }],
        },
        data: { runtimeStatus: 'OFFLINE', isIdle: false },
      });
    } finally {
      this.running = false;
    }
  }

  private async reapNextLease(offlineCutoff: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // Lock the same rows as completion. A competing sweep or completion can
      // own a row while this sweep continues with a different expired lease.
      const [lease] = await tx.$queryRaw<ExpiredLease[]>`
        SELECT l.job_id, l.worker_id, l.attempt_no, j.status, j.attempt_count, j.max_attempts
        FROM job_leases l
        INNER JOIN jobs j ON j.id = l.job_id
        WHERE l.lease_expires_at <= now()
        ORDER BY l.lease_expires_at, l.job_id
        LIMIT 1
        FOR UPDATE OF l, j SKIP LOCKED
      `;

      if (!lease) {
        return false;
      }

      const now = new Date();
      const retry = lease.attempt_count < lease.max_attempts;
      const attempt = await tx.jobAttempt.updateMany({
        where: { jobId: lease.job_id, attemptNo: lease.attempt_no, status: 'RUNNING' },
        data: { status: 'LOST', finishedAt: now, failureReason: 'lease_expired' },
      });

      const isCurrentAttempt =
        lease.status === 'RUNNING' && lease.attempt_count === lease.attempt_no;
      if (isCurrentAttempt) {
        if (attempt.count !== 1) {
          throw new Error(`Expired lease for job ${lease.job_id} has no running attempt`);
        }

        await tx.job.update({
          where: { id: lease.job_id },
          data: retry
            ? { status: 'QUEUED', startedAt: null, finishedAt: null, failureReason: null }
            : {
                status: 'FAILED',
                finishedAt: now,
                failureReason: 'lease_expired_retries_exhausted',
              },
        });
        if (!retry) {
          await tx.jobArchive.updateMany({
            where: { jobId: lease.job_id },
            data: { expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) },
          });
        }
      }

      await tx.jobLease.delete({ where: { jobId: lease.job_id } });
      await tx.worker.updateMany({
        where: {
          id: lease.worker_id,
          approvalStatus: { not: 'REVOKED' },
          OR: [{ lastSeen: null }, { lastSeen: { gte: offlineCutoff } }],
        },
        data: { runtimeStatus: 'IDLE', isIdle: true },
      });

      if (attempt.count === 1) {
        let message = `Attempt ${lease.attempt_no} lost: worker lease expired`;
        if (isCurrentAttempt) {
          message += retry
            ? `; requeued for attempt ${lease.attempt_no + 1}`
            : '; retries exhausted';
        }
        await tx.jobEvent.create({
          data: {
            jobId: lease.job_id,
            attemptNo: lease.attempt_no,
            timestamp: now,
            type: 'STATE',
            message,
          },
        });
      }

      return true;
    });
  }
}
