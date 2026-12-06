import { Injectable } from '@nestjs/common';
import { ImageStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

/**
 * Read-only database access for the student-facing catalog.
 *
 * The catalog answers two questions a dashboard needs before it can render
 * anything useful: which images may be submitted, and which machines exist in the
 * pool. Both are reads, so this repository deliberately exposes no write method.
 *
 * The column lists are the same ones the admin repository uses
 * (`ImagePublicRow` / `WorkerPublicRow`), so no new projection is invented here.
 * The difference is the filter: the admin module sees every row including the
 * blocked and revoked ones, while the catalog sees only the rows a student is
 * allowed to act on.
 */
@Injectable()
export class CatalogRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Lists the images a student may submit a job against.
   *
   * Only ALLOWLISTED rows are returned. Blocked images are omitted entirely
   * rather than returned with a flag, because the allow-list is the mechanism
   * that decides what runs on a lab machine: an image that does not appear in
   * the list cannot be chosen.
   */
  async listAllowedImages(options: {
    limit: number;
    offset: number;
  }): Promise<{ items: CatalogImageRow[]; total: number }> {
    const where: Prisma.ImageWhereInput = { status: ImageStatus.ALLOWLISTED };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.image.findMany({
        where,
        select: {
          id: true,
          name: true,
          digest: true,
        },
        orderBy: { name: 'asc' },
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.image.count({ where }),
    ]);

    return { items, total };
  }

  /**
   * Lists the machines that are part of the pool.
   *
   * Only APPROVED workers are returned. A PENDING machine is awaiting an
   * administrator's decision and has never run a job, and a REVOKED one has been
   * removed from the pool, so neither belongs in a student's view of the pool.
   */
  async listApprovedWorkers(options: {
    limit: number;
    offset: number;
  }): Promise<{ items: CatalogWorkerRow[]; total: number }> {
    const where: Prisma.WorkerWhereInput = { approvalStatus: 'APPROVED' };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.worker.findMany({
        where,
        select: {
          id: true,
          hostname: true,
          runtimeStatus: true,
          isIdle: true,
          cpuTotal: true,
          memTotal: true,
        },
        orderBy: { hostname: 'asc' },
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.worker.count({ where }),
    ]);

    return { items, total };
  }
}

/**
 * One allow-listed image, in the wire shape.
 *
 * `digest` is nullable because the allow-list can hold a tag before the pool
 * pins content digests. The dashboard renders a short digest beside the image
 * name when one is present and omits the column when it is not.
 */
export interface CatalogImageRow {
  id: string;
  name: string;
  digest: string | null;
}

/**
 * One lab machine, as read from the database.
 *
 * The column names are the Prisma ones. The service maps them to the snake_case
 * wire shape (`CatalogWorkerDto`), which is where the API's public contract
 * lives.
 */
export interface CatalogWorkerRow {
  id: string;
  hostname: string;
  runtimeStatus: string;
  isIdle: boolean;
  cpuTotal: number;
  memTotal: number;
}
