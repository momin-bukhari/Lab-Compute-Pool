import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CatalogRepository } from './catalog.repository';
import { CatalogService } from './catalog.service';

/**
 * Read-only reference data for the student dashboard.
 *
 * The module is separate from the admin module even though both read the
 * `images` and `workers` tables, because they answer different questions to
 * different audiences. The admin module sees every row and can change them;
 * the catalog sees only the rows a student may act on and can change nothing.
 */
@Module({
  controllers: [CatalogController],
  providers: [CatalogService, CatalogRepository],
  exports: [CatalogService],
})
export class CatalogModule {}
