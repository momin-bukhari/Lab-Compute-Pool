import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError } from '../api/client';
import { hostnameOf, useCatalogWorkersQuery } from '../api/catalog';
import { useCancelJobMutation, useJobQuery } from '../api/jobs';
import { useJobLogStream } from '../api/sse';
import { DataTable } from '../components/DataTable';
import type { Column } from '../components/DataTable';
import { EmptyState } from '../components/EmptyState';
import { attemptStatusChip, jobStatusChip, StatusChip } from '../components/JobStatusChip';
import { LogViewer } from '../components/LogViewer';
import { formatAttemptTime, formatCommand, formatElapsed, formatTimestamp, shortDigest } from '../lib/format';
import { useNow } from '../lib/useNow';
import type { JobAttemptSummary } from '../api/types';

/**
 * The job detail page.
 *
 * The console transcript takes two thirds of the page and the run metadata one
 * third, because the transcript is what the user came for and the metadata
 * is what they check afterwards. The attempts table runs the full width below
 * both, since it is the record of what happened across machines.
 *
 * The attempt history is the part that makes a failed job legible. A job that
 * was requeued looks like a job that was slow unless the page shows attempt one
 * lost on one machine and attempt two running on another.
 */
export function JobDetailPage() {
  const { id = '' } = useParams();
  return <JobDetail key={id} id={id} />;
}

function JobDetail({ id }: { id: string }) {
  const job = useJobQuery(id);
  const workers = useCatalogWorkersQuery();
  const cancel = useCancelJobMutation(id);

  // The stream replays the whole history and closes itself when the job ends,
  // so it is opened for every job and left to finish on its own.
  const log = useJobLogStream(id, Boolean(id) && !job.isError);

  const [cancelError, setCancelError] = useState<string | null>(null);

  // The clock is read before the early returns below, because a hook may not be
  // called conditionally.
  const now = useNow();

  if (job.isPending) {
    return <p className="px-4 py-6 text-sm text-ink-faint sm:px-6">Loading job.</p>;
  }

  if (job.isError) {
    const notFound = job.error instanceof ApiError && job.error.status === 404;
    return (
      <div className="px-4 py-6 sm:px-6">
        <EmptyState
          title={notFound ? 'Job not found.' : 'Could not load this job.'}
          description={
            notFound
              ? 'It may belong to another user or have been deleted.'
              : undefined
          }
          action={
            <div className="flex flex-wrap gap-2">
              {!notFound ? (
                <button
                  type="button"
                  disabled={job.isFetching}
                  onClick={() => void job.refetch()}
                  className="ui-button ui-button-primary"
                >
                  {job.isFetching ? 'Retrying…' : 'Try again'}
                </button>
              ) : null}
              <Link
                to="/jobs"
                className="ui-button ui-button-secondary"
              >
                Back to jobs
              </Link>
            </div>
          }
        />
      </div>
    );
  }

  const detail = job.data;
  const chip = jobStatusChip(detail);
  const isQueued = detail.status === 'QUEUED';
  const isRunning = detail.status === 'RUNNING';

  const attemptColumns: Column<JobAttemptSummary>[] = [
    {
      key: 'attempt',
      header: 'Attempt',
      width: '80px',
      render: (attempt) => (
        <span className="font-mono text-sm tabular-nums text-ink">{attempt.attempt_no}</span>
      ),
    },
    {
      key: 'machine',
      header: 'Machine',
      width: '130px',
      render: (attempt) => (
        <span className="font-mono text-sm text-ink">
          {hostnameOf(workers.data?.items, attempt.worker_id)}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: '110px',
      render: (attempt) => {
        const attemptChip = attemptStatusChip(attempt.status);
        return (
          <StatusChip label={attemptChip.label} tone={attemptChip.tone} dashed={attemptChip.dashed} />
        );
      },
    },
    {
      key: 'started',
      header: 'Started',
      width: '140px',
      render: (attempt) => (
        <span className="font-mono text-sm tabular-nums text-ink-muted">
          {formatAttemptTime(attempt.started_at, now)}
        </span>
      ),
    },
    {
      key: 'finished',
      header: 'Finished',
      width: '140px',
      render: (attempt) => (
        <span className="font-mono text-sm tabular-nums text-ink-muted">
          {formatAttemptTime(attempt.finished_at, now)}
        </span>
      ),
    },
    {
      key: 'exit',
      header: 'Exit code',
      width: '92px',
      render: (attempt) => (
        <span className="font-mono text-sm tabular-nums text-ink">
          {attempt.exit_code === null ? '—' : attempt.exit_code}
        </span>
      ),
    },
    {
      key: 'reason',
      header: 'Failure reason',
      render: (attempt) => (
        <span className="font-mono text-sm text-ink">{attempt.failure_reason ?? '—'}</span>
      ),
    },
  ];

  return (
    <div className="px-4 py-6 sm:px-6">
      {/* Header ---------------------------------------------------------- */}
      <Link to="/jobs" className="inline-block text-sm text-ink-muted underline decoration-hairline-strong underline-offset-3 hover:text-ink hover:decoration-current">
        Jobs
      </Link>
      <header className="mt-3 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-hairline pb-4">
        <div className="min-w-0">
          <h1 className="font-mono text-xl font-medium wrap-anywhere text-ink">
            <span className="sr-only">Job </span>
            {detail.job_id}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
            <StatusChip label={chip.label} tone={chip.tone} />
            <span className="font-mono text-sm wrap-anywhere text-ink-muted">{detail.image}</span>
            <span className="text-sm text-ink-muted">
              Attempt {detail.attempt_count} of {detail.max_attempts}
            </span>
            <span className="text-sm text-ink-muted">
              Elapsed <span className="font-mono">{formatElapsed(detail.submitted_at, detail.finished_at, now)}</span>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={`/jobs/new?${new URLSearchParams({ copy: detail.job_id })}`}
            className="ui-button ui-button-secondary"
          >
            Copy job
          </Link>
          {isQueued ? (
            <button
              type="button"
              disabled={cancel.isPending}
              onClick={() => {
                setCancelError(null);
                cancel
                  .mutateAsync()
                  .catch((caught: unknown) => {
                    setCancelError(
                      caught instanceof ApiError ? caught.message : 'The pool did not respond. Try again.',
                    );
                  });
              }}
              className="ui-button ui-button-secondary"
            >
              {cancel.isPending ? 'Cancelling…' : 'Cancel job'}
            </button>
          ) : null}

          {isRunning ? (
            <>
              <button
                type="button"
                disabled
                aria-describedby="cancel-note"
                className="ui-button ui-button-secondary"
              >
                Cancel job
              </button>
              <span id="cancel-note" className="text-xs text-ink-faint">
                Running jobs cannot be cancelled in this version.
              </span>
            </>
          ) : null}
        </div>
      </header>

      {cancelError ? (
        <p role="alert" className="mt-3 text-sm text-failure">
          {cancelError}
        </p>
      ) : null}

      {/* Body ------------------------------------------------------------ */}
      <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <LogViewer events={log.events} state={log.state} />
        </div>

        <div className="lg:col-span-1 lg:border-l lg:border-hairline lg:pl-6">
          <h2 className="mb-2 text-sm font-semibold text-ink">
            Run details
          </h2>
          <dl className="flex flex-col">
            <MetaRow label="Status">
              <StatusChip label={chip.label} tone={chip.tone} />
            </MetaRow>
            <MetaRow label="Image">
              <span className="font-mono text-sm text-ink">{detail.image}</span>
            </MetaRow>
            <MetaRow label="Image digest">
              <span className="font-mono text-sm text-ink">{shortDigest(detail.image_digest)}</span>
            </MetaRow>
            {detail.input_archive ? (
              <MetaRow label="Source ZIP">
                <span title={detail.input_archive.sha256} className="font-mono text-sm text-ink">
                  {detail.input_archive.size_bytes.toLocaleString()} bytes · {shortDigest(detail.input_archive.sha256)}
                </span>
              </MetaRow>
            ) : null}
            <MetaRow label={detail.input_archive ? 'Entry command' : 'Command'}>
              <span className="font-mono text-sm text-ink">
                {formatCommand(detail.command)}
              </span>
            </MetaRow>
            <MetaRow label="CPU">
              <span className="font-mono text-sm tabular-nums text-ink">{detail.cpu}</span>
            </MetaRow>
            <MetaRow label="Memory">
              <span className="font-mono text-sm tabular-nums text-ink">{detail.memory_mb} MB</span>
            </MetaRow>
            <MetaRow label="Timeout">
              <span className="font-mono text-sm tabular-nums text-ink">{detail.timeout_s} s</span>
            </MetaRow>
            <MetaRow label="Submitted">
              <span className="text-sm text-ink">{formatTimestamp(detail.submitted_at)}</span>
            </MetaRow>
            <MetaRow label="Started">
              <span className="text-sm text-ink">{formatTimestamp(detail.started_at)}</span>
            </MetaRow>
            <MetaRow label="Finished">
              <span className="text-sm text-ink">{formatTimestamp(detail.finished_at)}</span>
            </MetaRow>
            <MetaRow label="Failure reason">
              <span className="font-mono text-sm text-ink">{detail.failure_reason ?? '—'}</span>
            </MetaRow>
          </dl>
        </div>
      </div>

      {/* Attempts -------------------------------------------------------- */}
      <section className="mt-8">
        <h2 className="mb-2 text-sm font-semibold text-ink">
          Attempts
        </h2>
        <div className="border-t border-hairline">
          <DataTable
            label="Attempts"
            columns={attemptColumns}
            rows={detail.attempts}
            rowKey={(attempt) => String(attempt.attempt_no)}
            empty={<EmptyState title="No attempts yet." description="The job has not been claimed." />}
          />
        </div>
      </section>
    </div>
  );
}

/** One label and value row, separated from the next by a hairline. */
function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[104px_1fr] items-start gap-3 border-b border-hairline py-2 last:border-b-0">
      <dt className="text-xs text-ink-faint">{label}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </div>
  );
}
