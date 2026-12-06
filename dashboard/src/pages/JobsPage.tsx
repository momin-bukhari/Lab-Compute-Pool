import { useMemo, useState } from 'react';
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
 * The timestamp under the toolbar says when the list was last read rather than
 * showing a spinner: a spinner says "something is happening", and the student
 * needs to know that the data they are looking at is current.
 */

/** The page size of the list. */
const PAGE_SIZE = 50;

/** The status filters offered above the table. */
const FILTERS: Array<{ value: string; label: string; status?: JobStatus }> = [
  { value: 'all', label: 'All' },
  { value: 'queued', label: 'Queued', status: 'QUEUED' },
  { value: 'running', label: 'Running', status: 'RUNNING' },
  { value: 'finished', label: 'Finished', status: 'SUCCEEDED' },
  { value: 'failed', label: 'Failed', status: 'FAILED' },
];

export function JobsPage() {
  // The filter and the page live in one piece of state, so changing the filter
  // returns to the first page without an effect that has to correct the offset
  // after a render.
  const [view, setView] = useState({ filter: 'all', offset: 0 });
  const [search, setSearch] = useState('');

  const active = FILTERS.find((entry) => entry.value === view.filter);
  const jobs = useJobsQuery({
    limit: PAGE_SIZE,
    offset: view.offset,
    ...(active?.status ? { status: active.status } : {}),
  });
  const workers = useCatalogWorkersQuery();

  const items = useMemo(() => jobs.data?.items ?? [], [jobs.data]);
  const total = jobs.data?.total ?? 0;

  // The search matches on the job id. It filters the page that is loaded, so
  // the footer says as much when it is in use.
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) {
      return items;
    }
    return items.filter((job) => job.job_id.toLowerCase().includes(query));
  }, [items, search]);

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
      width: '120px',
      render: (job) => (
        <span className="font-mono text-sm text-ink">{hostnameOf(workers.data?.items, job.worker_id)}</span>
      ),
    },
  ];

  const isFiltered = search.trim().length > 0;
  const firstRow = total === 0 ? 0 : view.offset + 1;
  const lastRow = view.offset + items.length;

  return (
    <div className="px-6 py-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">My jobs</h1>
          <p className="mt-1 text-xs text-ink-faint">
            <UpdatedAt timestamp={jobs.dataUpdatedAt} />
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <SegmentedControl
            options={FILTERS.map((entry) => ({ value: entry.value, label: entry.label }))}
            value={view.filter}
            onChange={(filter) => setView({ filter, offset: 0 })}
          />

          <label htmlFor="job-search" className="sr-only">
            Search job id
          </label>
          <input
            id="job-search"
            type="search"
            placeholder="Search job id"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-8 w-[180px] rounded-chip border border-hairline-strong bg-panel px-2 font-mono text-sm text-ink"
          />

          <Link
            to="/jobs/new"
            className="inline-flex h-8 items-center rounded-chip bg-accent px-3 text-sm font-medium text-white"
          >
            Submit job
          </Link>
        </div>
      </div>

      <div className="mt-4 border-t border-hairline">
        {jobs.isError ? (
          <p role="alert" className="px-3 py-6 text-sm text-failure">
            The pool did not respond. Retry in 4s.
          </p>
        ) : jobs.isPending ? (
          <p className="px-3 py-6 text-sm text-ink-faint">Loading jobs.</p>
        ) : (
          <DataTable
            columns={columns}
            rows={visible}
            rowKey={(job) => job.job_id}
            empty={
              total === 0 ? (
                <EmptyState
                  title="No jobs yet."
                  description="Submit a job to start using idle lab machines."
                  action={
                    <Link
                      to="/jobs/new"
                      className="inline-flex h-8 items-center rounded-chip bg-accent px-3 text-sm font-medium text-white"
                    >
                      Submit a job
                    </Link>
                  }
                />
              ) : (
                <EmptyState title="No jobs match this filter." />
              )
            }
          />
        )}
      </div>

      <div className="mt-3 flex items-center justify-between text-xs text-ink-muted">
        <span>
          {isFiltered
            ? `${visible.length} of ${items.length} rows on this page match “${search.trim()}”`
            : `Showing ${firstRow}–${lastRow} of ${total}`}
        </span>

        <span className="flex items-center gap-2">
          <button
            type="button"
            disabled={view.offset === 0}
            onClick={() => setView((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }))}
            className="rounded-chip border border-hairline-strong px-2 py-1 disabled:cursor-not-allowed disabled:text-ink-faint"
          >
            Previous
          </button>
          <button
            type="button"
            disabled={view.offset + items.length >= total}
            onClick={() => setView((current) => ({ ...current, offset: current.offset + PAGE_SIZE }))}
            className="rounded-chip border border-hairline-strong px-2 py-1 disabled:cursor-not-allowed disabled:text-ink-faint"
          >
            Next
          </button>
        </span>
      </div>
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

  if (!timestamp) {
    return <span className="text-ink-faint">updated just now</span>;
  }

  return <span className="text-ink-faint">updated {formatDuration(now - timestamp)} ago</span>;
}
