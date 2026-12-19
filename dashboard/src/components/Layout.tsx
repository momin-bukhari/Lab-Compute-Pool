import type { CSSProperties, ReactNode } from 'react';
import { Outlet, NavLink, useMatch } from 'react-router';
import { useCatalogWorkersQuery } from '../api/catalog';
import { useQueueDepthQuery } from '../api/jobs';
import { useAuth } from '../state/auth';
import { cx } from '../lib/cx';

/**
 * The application shell.
 *
 * The navigation and account sit above the content on narrow screens and
 * move to a fixed left rail on larger screens.
 *
 * The shell is deliberately quiet. It uses hairline rules and ink colours only,
 * because the colour in this product belongs to job status, and a chrome that
 * competes with the status is chrome that hides it.
 */

/** Width of the left rail. */
const RAIL_WIDTH = 216;

export function Layout() {
  const { user, signOut } = useAuth();
  const queueDepth = useQueueDepthQuery();
  const workers = useCatalogWorkersQuery();
  const isSubmitPage = Boolean(useMatch('/jobs/new'));

  const workerData = workers.isError ? undefined : workers.data;

  return (
    <div
      className="min-h-screen bg-canvas md:pl-(--rail-width)"
      style={{ '--rail-width': `${RAIL_WIDTH}px` } as CSSProperties}
    >
      <a
        href="#main-content"
        className="sr-only z-30 focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:bg-panel focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <nav
        aria-label="Primary"
        className="grid grid-cols-[minmax(0,1fr)_auto] items-center border-b border-hairline bg-panel md:fixed md:inset-y-0 md:left-0 md:z-20 md:flex md:w-(--rail-width) md:flex-col md:items-stretch md:overflow-y-auto md:border-r md:border-b-0"
      >
        <div className="flex min-h-[52px] shrink-0 items-center px-4 md:border-b md:border-hairline">
          <span className="text-base font-semibold tracking-tight text-ink">Lab Compute Pool</span>
        </div>

        <div className="col-span-2 row-start-2 flex flex-wrap gap-0.5 px-2 pb-2 md:flex-1 md:flex-col md:p-2">
          {user?.role === 'ADMIN' && <RailLink to="/admin">Administration</RailLink>}
          <RailLink to="/jobs" end={isSubmitPage}>{user?.role === 'ADMIN' ? 'All jobs' : 'My jobs'}</RailLink>
          <RailLink to="/jobs/new">Submit job</RailLink>
          <RailLink to="/requests">My requests</RailLink>
        </div>

        <div className="col-start-2 row-start-1 shrink-0 px-4 md:border-t md:border-hairline md:p-3">
          <p className="hidden truncate text-sm font-medium text-ink md:block">{user?.display_name ?? '—'}</p>
          <p className="hidden truncate text-xs text-ink-faint md:block">{user?.email ?? ''}</p>
          <button
            type="button"
            onClick={() => {
              void signOut();
            }}
            className="ui-button ui-button-secondary md:mt-2"
          >
            Sign out
          </button>
        </div>
      </nav>

      <div className="flex flex-col md:min-h-screen">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-hairline bg-canvas px-4 py-3 sm:px-6 md:sticky md:top-0 md:z-10 md:min-h-[52px]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 md:gap-x-6">
            <Readout
              label={user?.role === 'ADMIN' ? 'Queue depth' : 'My queued jobs'}
              value={queueDepth.isError ? undefined : queueDepth.data?.total}
            />
            <Readout label="Machines" value={workerData?.total} />
            <Readout label="Idle" value={workerData?.items.filter((worker) => worker.is_idle).length} />
          </div>
          <span className="hidden text-right text-xs text-ink-faint lg:block">
            {user?.role === 'ADMIN' ? 'Administrator' : 'User'}
          </span>
        </header>

        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/** One link in the left rail. */
function RailLink({ to, end, children }: { to: string; end?: boolean; children: ReactNode }) {
  return (
    <NavLink
      to={to}
      end={end ?? false}
      className={({ isActive }) =>
        cx(
          'rounded-chip px-3 py-2 text-sm',
          isActive
            ? 'bg-accent-tint font-medium text-accent'
            : 'text-ink-muted hover:bg-canvas hover:text-ink',
        )
      }
    >
      {children}
    </NavLink>
  );
}

/** One count in the top bar. */
function Readout({ label, value }: { label: string; value: number | undefined }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="text-xs text-ink-faint">{label}</span>
      {value === undefined ? (
        <span title="Count unavailable">
          <span aria-hidden="true">—</span>
          <span className="sr-only">Unavailable</span>
        </span>
      ) : (
        <span className="font-mono text-sm tabular-nums text-ink">{value}</span>
      )}
    </div>
  );
}
