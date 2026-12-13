import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { hostnameOf, useCatalogWorkersQuery } from '../api/catalog';
import { useJobsQuery } from '../api/jobs';
import { DataTable } from '../components/DataTable';
import type { Column } from '../components/DataTable';
import { EmptyState } from '../components/EmptyState';
import { jobStatusChip, StatusChip } from '../components/JobStatusChip';
import { SegmentedControl } from './NewJobPage';
import { formatDuration, formatElapsed, formatRelative, shortJobId } from '../lib/format';
import { useNow } from '../lib/useNow';
import type { JobStatus, JobSummary } from '../api/types';

/**
 * The student's job list.
 *
 * A dense table, read top to bottom: what is happening now, then what each
 * job was, then how long it has been waiting. The table refreshes every three
 * seconds while something is still running and stops when nothing is, because a
 * list of finished jobs does not change on its own.
 *
 * The footer reports when the list was last read.
 */

/** The page size of the list. */
const PAGE_SIZE = 50;
const SEARCH_DELAY_MS = 300;

/** The status filters offered above the table. */
const FILTERS: Array<{ value: string; label: string; status?: JobStatus }> = [
  { value: 'all', label: 'All' },
  { value: 'queued', label: 'Queued', status: 'QUEUED' },
  { value: 'running', label: 'Running', status: 'RUNNING' },
  { value: 'finished', label: 'Finished', status: 'SUCCEEDED' },
  { value: 'failed', label: 'Failed', status: 'FAILED' },
  { value: 'cancelled', label: 'Cancelled', status: 'CANCELLED' },
];

export function JobsPage() {
  const [view, setView] = useState({ filter: 'all', offset: 0, search: '' });
  const [search, setSearch] = useState('');
  const normalizedSearch = search.trim().toLowerCase();
  const isDebouncing = normalizedSearch !== view.search;

  useEffect(() => {
    if (!isDebouncing) return;
    const timer = window.setTimeout(() => {
      setView((current) => ({ ...current, search: normalizedSearch, offset: 0 }));
    }, SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isDebouncing, normalizedSearch]);

  const active = FILTERS.find((entry) => entry.value === view.filter);
  const jobs = useJobsQuery({
    limit: PAGE_SIZE,
    offset: view.offset,
    ...(active?.status ? { status: active.status } : {}),
    ...(view.search ? { search: view.search } : {}),
  }, !isDebouncing);
  const workers = useCatalogWorkersQuery();

  const items = jobs.data?.items ?? [];
  const total = jobs.data?.total ?? 0;

  // The clock behind the relative timestamps. It is a subscription rather than
  // a value read during render, so a re-render never observes a different
  // "now" than the one the last render used.
  const now = useNow();

  const columns: Column<JobSummary>[] = [
    {
      key: 'status',
      header: 'Status',
      width: '104px',
      render: (job) => {
        const chip = jobStatusChip(job);
        return <StatusChip label={chip.label} tone={chip.tone} />;
      },
    },
    {
      key: 'job',
      header: 'Job',
      width: '104px',
      render: (job) => (
        <Link
          to={`/jobs/${job.job_id}`}
          className="font-mono text-sm text-ink underline decoration-hairline-strong hover:decoration-ink"
        >
          {shortJobId(job.job_id)}
        </Link>
      ),
    },
    {
      key: 'image',
      header: 'Image',
      render: (job) => <span className="font-mono text-sm text-ink">{job.image}</span>,
    },
    {
      key: 'cpu',
      header: 'CPU',
      width: '72px',
      render: (job) => (
        <span className="font-mono text-sm tabular-nums text-ink">{job.cpu}</span>
      ),
    },
    {
      key: 'mem',
      header: 'Mem',
      width: '88px',
      render: (job) => (
        <span className="font-mono text-sm tabular-nums text-ink">{job.memory_mb} MB</span>
      ),
    },
    {
      key: 'submitted',
      header: 'Submitted',
      width: '150px',
      render: (job) => (
        <span className="text-sm text-ink-muted">{formatRelative(job.submitted_at, now)}</span>
      ),
    },
    {
      key: 'elapsed',
      header: 'Elapsed',
      width: '96px',
      render: (job) => (
        <span className="font-mono text-sm tabular-nums text-ink">
          {formatElapsed(job.submitted_at, job.finished_at, now)}
        </span>
      ),
    },
    {
      key: 'attempts',
      header: 'Attempts',
      width: '88px',
      render: (job) => (
        <span className="font-mono text-sm tabular-nums text-ink">
          {job.attempt_count} of {job.max_attempts}
        </span>
      ),
    },
    {
      key: 'machine',
      header: 'Machine',
      width: '144px',
      className: 'whitespace-nowrap',
      render: (job) => (
        <span className="font-mono text-sm text-ink">{hostnameOf(workers.data?.items, job.worker_id)}</span>
      ),
    },
  ];

  const firstRow = items.length > 0 ? view.offset + 1 : 0;
  const lastRow = items.length > 0 ? view.offset + items.length : 0;

  return (
    <div className="px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">My jobs</h1>
        <Link to="/jobs/new" className="ui-button ui-button-primary">
          Submit job
        </Link>
      </header>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
        <SegmentedControl
          label="Filter by job status"
          className="max-sm:grid max-sm:w-full max-sm:grid-cols-3"
          options={FILTERS.map((entry) => ({ value: entry.value, label: entry.label }))}
          value={view.filter}
          onChange={(filter) => setView((current) => ({ ...current, filter, offset: 0 }))}
        />
        <div className="w-full sm:w-auto">
          <label htmlFor="job-search" className="sr-only">
            Search job id
          </label>
          <input
            id="job-search"
            type="search"
            placeholder="Search job id"
            value={search}
            onChange={(event) => {
              const next = event.target.value;
              setSearch(next);
              if (!next.trim()) setView((current) => ({ ...current, search: '', offset: 0 }));
            }}
            className="ui-field w-full sm:w-[200px]"
          />
        </div>
      </div>

      <div className="mt-3 border-y border-hairline">
        {!isDebouncing && jobs.isError ? (
          <div className="flex flex-wrap items-center gap-3 px-3 py-3">
            <p role="alert" className="text-sm text-failure">
              {jobs.data ? 'Could not refresh jobs.' : 'Could not load jobs.'}
            </p>
            <button
              type="button"
              disabled={jobs.isFetching}
              onClick={() => void jobs.refetch()}
              className="ui-button ui-button-secondary"
            >
              {jobs.isFetching ? 'Retrying…' : 'Try again'}
            </button>
          </div>
        ) : null}
        {isDebouncing || jobs.isPending ? (
          <p role="status" className="px-3 py-6 text-sm text-ink-faint">
            {normalizedSearch ? 'Searching jobs…' : 'Loading jobs.'}
          </p>
        ) : null}
        {!isDebouncing && jobs.data ? (
          <DataTable
            label="Jobs"
            columns={columns}
            rows={items}
            rowKey={(job) => job.job_id}
            empty={
              total === 0 && view.filter === 'all' && !view.search ? (
                <EmptyState
                  title="No jobs yet."
                  description="Submit a job to start using idle lab machines."
                />
              ) : (
                <EmptyState title="No jobs match this filter." />
              )
            }
          />
        ) : null}
      </div>

      {!isDebouncing && (jobs.data || view.offset > 0) ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
          <div className="min-w-0 wrap-anywhere">
            {jobs.data ? (
              <>
                <p>Showing {firstRow}–{lastRow} of {total}</p>
                <UpdatedAt timestamp={jobs.dataUpdatedAt} />
              </>
            ) : null}
          </div>
          {total > PAGE_SIZE || view.offset > 0 ? (
            <nav aria-label="Job pages" className="flex items-center gap-2">
              <button
                type="button"
                disabled={view.offset === 0}
                onClick={() => setView((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }))}
                className="ui-button ui-button-secondary"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={view.offset + items.length >= total}
                onClick={() => setView((current) => ({ ...current, offset: current.offset + PAGE_SIZE }))}
                className="ui-button ui-button-secondary"
              >
                Next
              </button>
            </nav>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The time since the list was last read.
 *
 * The clock comes from a subscription rather than from `Date.now()` during
 * render, so the value only changes when the clock ticks and never in the
 * middle of a render.
 */
function UpdatedAt({ timestamp }: { timestamp: number }) {
  const now = useNow();
  const age = now - timestamp;

  return (
    <p className="mt-1 text-ink-faint">
      {age < 1_000 ? 'Updated just now' : `Updated ${formatDuration(age)} ago`}
    </p>
  );
}
