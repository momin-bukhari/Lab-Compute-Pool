import { Injectable } from '@nestjs/common';
import { Image, ImageStatus, Prisma, Worker } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

/**
 * Database access for administrative operations.
 *
 * Kept separate from the jobs and workers repositories because these queries are
 * operator-facing: they scan across all users and machines rather than working
 * within one student's or one machine's records.
 */
@Injectable()
export class AdminRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Lists registered workers without exposing token hashes.
   *
   * The `select` is an allow-list rather than an exclude-list, so a column added to
   * the `workers` table later cannot leak through this endpoint by default.
   */
  async listWorkers(options: {
    approvalStatus?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: WorkerPublicRow[]; total: number }> {
    const where: Prisma.WorkerWhereInput = options.approvalStatus
      ? {
          approvalStatus: options.approvalStatus as Prisma.EnumWorkerApprovalStatusFilter['equals'],
        }
      : {};

    const [items, total] = await this.prisma.$transaction([
      this.prisma.worker.findMany({
        where,
        select: {
          id: true,
          hostname: true,
          approvalStatus: true,
          runtimeStatus: true,
          agentVersion: true,
          lastSeen: true,
          cpuTotal: true,
          memTotal: true,
          isIdle: true,
          createdAt: true,
          updatedAt: true,
          revokedAt: true,
        },
        orderBy: { createdAt: 'asc' },
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.worker.count({ where }),
    ]);

    return { items, total };
  }

  async findWorkerById(workerId: string): Promise<Worker | null> {
    return this.prisma.worker.findUnique({ where: { id: workerId } });
  }

  /**
   * Approves a pending worker.
   *
   * The status guard means approving an already-approved worker is a no-op that
   * reports "not changed", rather than silently rewriting `updated_at`. A revoked
   * worker is deliberately not re-approvable through this path: revocation is an
   * operator decision that should require a fresh enrolment, not an undo button.
   */
  async approveWorker(workerId: string): Promise<boolean> {
    const updated = await this.prisma.worker.updateMany({
      where: { id: workerId, approvalStatus: 'PENDING' },
      data: { approvalStatus: 'APPROVED' },
    });
    return updated.count === 1;
  }

  /**
   * Revokes a worker.
   *
   * Sets the revocation timestamp and forces the runtime state to a non-idle value,
   * which the `workers_revoked_is_not_idle_check` constraint also enforces. Any
   * lease the machine holds is removed in the same transaction so it stops being
   * the authoritative holder of a running attempt immediately.
   *
   * The attempt and job rows are intentionally left alone here. Reconciling an
   * in-flight attempt is the lease reaper's job (deferred to M2), and pretending
   * the job succeeded or failed at revocation time would record an outcome that
   * never happened.
   */
  async revokeWorker(workerId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();

      const updated = await tx.worker.updateMany({
        where: { id: workerId, approvalStatus: { not: 'REVOKED' } },
        data: {
          approvalStatus: 'REVOKED',
          runtimeStatus: 'OFFLINE',
          isIdle: false,
          revokedAt: now,
        },
      });

      if (updated.count !== 1) {
        return false;
      }

      await tx.jobLease.deleteMany({ where: { workerId } });

      return true;
    });
  }

  async listImages(options: {
    status?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: ImagePublicRow[]; total: number }> {
    const where: Prisma.ImageWhereInput = options.status
      ? { status: options.status as ImageStatus }
      : {};

    const [items, total] = await this.prisma.$transaction([
      this.prisma.image.findMany({
        where,
        select: {
          id: true,
          name: true,
          digest: true,
          status: true,
          addedBy: true,
          addedAt: true,
          updatedAt: true,
        },
        orderBy: { addedAt: 'asc' },
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.image.count({ where }),
    ]);

    return { items, total };
  }

  /**
   * Adds an image to the allow-list.
   *
   * `name` is unique at the database level, so a duplicate is rejected by the
   * constraint rather than by a check-then-insert race. The caller turns the
   * resulting unique violation into a 409.
   */
  async createImage(input: {
    name: string;
    digest: string | null;
    status: ImageStatus;
    addedBy: string;
  }): Promise<Image> {
    return this.prisma.image.create({
      data: {
        name: input.name,
        digest: input.digest,
        status: input.status,
        addedBy: input.addedBy,
      },
    });
  }

  /** Reads one image by id, so the service can distinguish 404 from a conflict. */
  async findImageById(imageId: string): Promise<Image | null> {
    return this.prisma.image.findUnique({ where: { id: imageId } });
  }

  /**
   * Changes an image's allow-list status.
   *
   * Returns the updated row, or null when the id does not exist. The status is
   * the only mutable column: the name and digest identify the image and changing
   * them here would re-point historical jobs.
   */
  async updateImageStatus(imageId: string, status: ImageStatus): Promise<Image | null> {
    const updated = await this.prisma.image.updateMany({
      where: { id: imageId },
      data: { status },
    });

    if (updated.count !== 1) {
      return null;
    }
    return this.prisma.image.findUnique({ where: { id: imageId } });
  }
}

/** Columns exposed for a worker. Deliberately excludes `tokenHash`. */
export interface WorkerPublicRow {
  id: string;
  hostname: string;
  approvalStatus: string;
  runtimeStatus: string;
  agentVersion: string | null;
  lastSeen: Date | null;
  cpuTotal: number;
  memTotal: number;
  isIdle: boolean;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
}

/** Columns exposed for an image. */
export interface ImagePublicRow {
  id: string;
  name: string;
  digest: string | null;
  status: string;
  addedBy: string | null;
  addedAt: Date;
  updatedAt: Date;
}
