/**
 * Pagination envelope used by every list endpoint.
 *
 * List endpoints never return unbounded results: the worker and dashboard both
 * poll, and an unbounded query would grow with pool history until it times out.
 */
export interface PaginatedResult<T> {
  items: T[];
  /** Total rows matching the filter, used by the dashboard for page counts. */
  total: number;
  /** Requested page size that was actually applied. */
  limit: number;
  /** Rows skipped before `items`. */
  offset: number;
}
