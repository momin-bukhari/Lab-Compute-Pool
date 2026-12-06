import { cx } from '../lib/cx';
import type { AttemptStatus, JobStatus } from '../api/types';

/**
 * Status chips.
 *
 * A chip always carries a text label. Colour is a second channel, never the
 * only one: a student who cannot distinguish the failure red from the pending
 * amber still reads "Retrying" and "Lost" and knows what is happening. The
 * reverse is also true, which is why the labels are specific rather than
 * rounded off to a colour name.
 */

/** The four colour families a status can belong to. */
export type ChipTone = 'accent' | 'pending' | 'failure' | 'muted';

const toneClasses: Record<ChipTone, string> = {
  accent: 'border-accent text-accent bg-accent-tint',
  pending: 'border-pending text-pending bg-pending-tint',
  failure: 'border-failure text-failure bg-failure-tint',
  muted: 'border-hairline-strong text-ink-faint bg-transparent',
};

interface StatusChipProps {
  label: string;
  tone: ChipTone;
  /** Draws the border as a dashed rule instead of a solid one. */
  dashed?: boolean;
}

/** A single status chip. */
export function StatusChip({ label, tone, dashed = false }: StatusChipProps) {
  return (
    <span
      className={cx(
        'inline-flex items-center whitespace-nowrap rounded-chip border px-[6px] py-[2px]',
        'text-xs font-medium leading-none',
        toneClasses[tone],
        dashed && 'border-dashed bg-transparent',
      )}
    >
      {label}
    </span>
  );
}

/**
 * The chip for a job's status.
 *
 * A queued job that has already been attempted once is showing as "Retrying",
 * not as "Queued". The distinction is derived, not stored: the API's only
 * evidence is `attempt_count`, and a student looking at a job that has been
 * requeued needs to know it failed on a machine before they see it queue
 * again.
 */
export function jobStatusChip(job: {
  status: JobStatus;
  attempt_count: number;
}): { label: string; tone: ChipTone } {
  switch (job.status) {
    case 'QUEUED':
      return job.attempt_count > 0
        ? { label: 'Retrying', tone: 'pending' }
        : { label: 'Queued', tone: 'pending' };
    case 'RUNNING':
      return { label: 'Running', tone: 'accent' };
    case 'SUCCEEDED':
      return { label: 'Succeeded', tone: 'accent' };
    case 'FAILED':
      return { label: 'Failed', tone: 'failure' };
    case 'CANCELLED':
      return { label: 'Cancelled', tone: 'muted' };
  }
}

/**
 * The chip for one attempt's status.
 *
 * LOST and FAILED are kept apart on purpose, and LOST gets a dashed border.
 * A lost attempt means the machine disappeared and the job will run again;
 * a failed attempt means the script ran and did not succeed. They look alike in
 * a list and mean opposite things, so they are made to look different.
 */
export function attemptStatusChip(status: AttemptStatus): {
  label: string;
  tone: ChipTone;
  dashed: boolean;
} {
  switch (status) {
    case 'RUNNING':
      return { label: 'Running', tone: 'accent', dashed: false };
    case 'SUCCEEDED':
      return { label: 'Succeeded', tone: 'accent', dashed: false };
    case 'FAILED':
      return { label: 'Failed', tone: 'failure', dashed: false };
    case 'LOST':
      return { label: 'Lost', tone: 'failure', dashed: true };
  }
}
