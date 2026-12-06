import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CatalogService } from './catalog.service';
import { CatalogImageDto, CatalogWorkerDto, ListCatalogQueryDto } from './dto/catalog.dto';

/**
 * Student-facing catalog endpoints.
 *
 * These routes exist so a dashboard can populate an image picker and label the
 * machine that ran a job without needing administrative access to the
 * administrative list endpoints.
 *
 * Route summary:
 *   GET /catalog/images  - allow-listed images a student may submit against
 *   GET /catalog/workers - the lab machines that make up the pool
 *
 * Every route requires a valid session. Both routes are deliberately read-only:
 * a student can look at the pool, and only an administrator can change it.
 */
@Controller('catalog')
@UseGuards(JwtAuthGuard)
export class CatalogController {
  constructor(private readonly catalogService: CatalogService) {}

  /**
   * Lists the images a job may be submitted against.
   *
   * Only ALLOWLISTED images appear. A blocked image is absent from the list
   * rather than present and disabled, because an image that cannot be chosen
   * should not take up space in a picker.
   */
  @Get('images')
  async listImages(@Query() query: ListCatalogQueryDto): Promise<{
    items: CatalogImageDto[];
    total: number;
  }> {
    return this.catalogService.listImages({
      limit: query.limit,
      offset: query.offset,
    });
  }

  /**
   * Lists the lab machines in the pool.
   *
   * Only APPROVED machines appear. The response is what a job detail page uses
   * to turn an attempt's `worker_id` into the hostname the student recognises.
   */
  @Get('workers')
  async listWorkers(@Query() query: ListCatalogQueryDto): Promise<{
    items: CatalogWorkerDto[];
    total: number;
  }> {
    return this.catalogService.listWorkers({
      limit: query.limit,
      offset: query.offset,
    });
  }
}
