import type { ReactNode } from 'react';
import { Outlet, NavLink } from 'react-router';
import { useCatalogWorkersQuery } from '../api/catalog';
import { useQueueDepthQuery } from '../api/jobs';
import { useAuth } from '../state/auth';
import { cx } from '../lib/cx';

/**
 * The application shell.
 *
 * A fixed left rail carries the navigation and the account, and a 52 pixel bar
 * across the top carries the state of the pool. Everything else is content.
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

  const machineCount = workers.data?.total ?? 0;
  const idleCount = workers.data?.items.filter((worker) => worker.is_idle).length ?? 0;

  return (
    <div className="min-h-screen bg-canvas">
      <nav
        aria-label="Primary"
        className="fixed inset-y-0 left-0 z-20 flex flex-col border-r border-hairline bg-panel"
        style={{ width: RAIL_WIDTH }}
      >
        <div className="flex h-[52px] shrink-0 items-center border-b border-hairline px-4">
          <span className="text-base font-semibold tracking-tight text-ink">Lab Compute Pool</span>
        </div>

        <div className="flex flex-1 flex-col gap-0.5 p-2">
          <RailLink to="/jobs">My jobs</RailLink>
          <RailLink to="/jobs/new">Submit job</RailLink>
        </div>

        <div className="shrink-0 border-t border-hairline p-3">
          <p className="truncate text-sm font-medium text-ink">{user?.display_name ?? '—'}</p>
          <p className="truncate text-xs text-ink-faint">{user?.email ?? ''}</p>
          <button
            type="button"
            onClick={() => {
              void signOut();
            }}
            className="mt-2 rounded-chip border border-hairline-strong px-2 py-1 text-xs text-ink-muted hover:border-ink hover:text-ink"
          >
            Sign out
          </button>
        </div>
      </nav>

      <div className="flex min-h-screen flex-col" style={{ marginLeft: RAIL_WIDTH }}>
        <header className="sticky top-0 z-10 flex h-[52px] shrink-0 items-center justify-between border-b border-hairline bg-canvas px-6">
          <div className="flex items-center gap-6">
            <Readout label="Queue depth" value={queueDepth.data?.total ?? 0} />
            <Readout label="Machines" value={machineCount} />
            <Readout label="Idle" value={idleCount} />
          </div>
          <span className="text-xs text-ink-faint">
            SE-315 · shared batch compute for teaching labs
          </span>
        </header>

        <main className="flex-1">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/** One link in the left rail. */
function RailLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <NavLink
      to={to}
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

/**
 * One number in the top bar.
 *
 * The label sits above the value and both are quiet: the top bar reports the
 * pool's state, it does not present it.
 */
function Readout({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="text-xs text-ink-faint">{label}</span>
      <span className="font-mono text-sm tabular-nums text-ink">{value}</span>
    </div>
  );
}
