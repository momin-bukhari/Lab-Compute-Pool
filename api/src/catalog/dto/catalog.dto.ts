import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * Query parameters shared by both catalog listings.
 *
 * The catalog endpoints are read-only reference data that a dashboard loads once
 * per session, so the page size is bounded generously but still finite: an
 * unbounded read would let one request pull the whole image allow-list into
 * memory.
 *
 * There is no status filter here on purpose. The catalog exposes exactly the
 * rows a student may act on, so "which images are blocked" is not a question the
 * endpoint answers at all. That question belongs to the admin module.
 */
export class ListCatalogQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be an integer' })
  @Min(1, { message: 'limit must be at least 1' })
  @Max(100, { message: 'limit must not exceed 100' })
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'offset must be an integer' })
  @Min(0, { message: 'offset must not be negative' })
  offset?: number;
}

/**
 * One allow-listed image, as returned to a client.
 *
 * `digest` is nullable because the allow-list can hold a tag before the pool
 * pins content digests. The dashboard renders a short digest beside the image
 * name when one is present and leaves the column out when it is not.
 */
export interface CatalogImageDto {
  id: string;
  name: string;
  digest: string | null;
}

/**
 * One lab machine, as returned to a client.
 *
 * This is the narrow set of fields a student needs to see which machine ran a
 * job. It carries no token hash, no agent version and no approval state: the
 * catalog answers "which machines are there", not "how are they administered".
 */
export interface CatalogWorkerDto {
  id: string;
  hostname: string;
  runtime_status: string;
  is_idle: boolean;
  cpu_total: number;
  mem_total: number;
}
