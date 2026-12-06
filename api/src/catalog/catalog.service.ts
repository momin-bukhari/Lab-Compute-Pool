import { Injectable } from '@nestjs/common';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../config/job-limits';
import { CatalogRepository } from './catalog.repository';
import { CatalogImageDto, CatalogWorkerDto } from './dto/catalog.dto';

/**
 * Read-only reference data for the student dashboard.
 *
 * The catalog exists because the administrative endpoints that already list
 * images and machines are role-gated: `GET /images` and `GET /workers` sit
 * behind an ADMIN-only controller. A student-facing dashboard needs the same
 * information to populate an image picker and to label the machine that ran a
 * job, and it must not be given administrative access to obtain it.
 *
 * The service therefore exposes a narrow projection of the same rows rather
 * than weakening the admin routes or duplicating their filters.
 */
@Injectable()
export class CatalogService {
  constructor(private readonly repository: CatalogRepository) {}

  /**
   * Lists the images a student may submit against.
   *
   * The response is `{ items, total }`: `total` is the count of rows matching
   * the filter, not the count of rows returned, so a client can tell whether it
   * is looking at a complete list.
   */
  async listImages(options: {
    limit?: number;
    offset?: number;
  }): Promise<{ items: CatalogImageDto[]; total: number }> {
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, options.offset ?? 0);

    const { items, total } = await this.repository.listAllowedImages({ limit, offset });

    return { items, total };
  }

  /**
   * Lists the machines in the pool.
   *
   * Same shape as the image listing, so a dashboard can treat both as
   * reference tables it loads once and joins against client-side.
   */
  async listWorkers(options: {
    limit?: number;
    offset?: number;
  }): Promise<{ items: CatalogWorkerDto[]; total: number }> {
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, options.offset ?? 0);

    const { items, total } = await this.repository.listApprovedWorkers({ limit, offset });

    return {
      items: items.map((worker) => ({
        id: worker.id,
        hostname: worker.hostname,
        runtime_status: worker.runtimeStatus,
        is_idle: worker.isIdle,
        cpu_total: worker.cpuTotal,
        mem_total: worker.memTotal,
      })),
      total,
    };
  }
}

/**
 * Applies the page-size rules shared by every list endpoint.
 *
 * A missing value becomes the default and an oversized one is clamped rather
 * than rejected, so a stale client cannot break the endpoint while still being
 * unable to request an unbounded page.
 */
function clampLimit(requested: number | undefined): number {
  if (!requested || requested <= 0) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(requested, MAX_PAGE_SIZE);
}
