import { useQuery } from '@tanstack/react-query';
import { apiFetch } from './client';
import type { CatalogImage, CatalogResponse, CatalogWorker } from './types';

/**
 * Catalog data access.
 *
 * The catalog is the pool's reference data: the images a student may submit
 * against, and the machines that make up the pool. It changes rarely, so the
 * queries are cached for the life of the session and only refetched when the
 * window regains focus.
 */

export async function listCatalog<T>(path: string): Promise<CatalogResponse<T>> {
  const items: T[] = [];
  let total: number;

  do {
    const page: CatalogResponse<T> = await apiFetch(`${path}?limit=100&offset=${items.length}`);
    total = page.total;
    if (page.items.length === 0) break;
    items.push(...page.items);
  } while (items.length < total);

  return { items, total };
}

/** Lists the allow-listed images. */
export function listImages(): Promise<CatalogResponse<CatalogImage>> {
  return listCatalog('/catalog/images');
}

/** Lists the machines in the pool. */
export function listWorkers(): Promise<CatalogResponse<CatalogWorker>> {
  return listCatalog('/catalog/workers');
}

/** The allow-listed images, for the image picker. */
export function useCatalogImagesQuery() {
  return useQuery({
    queryKey: ['catalog', 'images'],
    queryFn: listImages,
    staleTime: 5 * 60_000,
  });
}

/**
 * The machines in the pool.
 *
 * A job's attempts carry a worker id rather than a hostname, so the detail page
 * joins against this list to turn an id into the machine the student
 * recognises.
 */
export function useCatalogWorkersQuery() {
  return useQuery({
    queryKey: ['catalog', 'workers'],
    queryFn: listWorkers,
    staleTime: 60_000,
    refetchInterval: 10_000,
  });
}

/**
 * Maps a worker id to its hostname.
 *
 * A machine that has left the pool resolves to an em dash rather than to
 * nothing, so a table cell never silently collapses.
 */
export function hostnameOf(
  workers: CatalogWorker[] | undefined,
  workerId: string | null,
): string {
  if (!workerId) {
    return '—';
  }
  return workers?.find((worker) => worker.id === workerId)?.hostname ?? '—';
}
