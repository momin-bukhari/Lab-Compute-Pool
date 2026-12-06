/**
 * Formatting helpers for machine-readable values.
 *
 * Every number a student reads is a machine value: an identifier, a timestamp,
 * a duration, a resource request, a digest. They are formatted in one place so
 * they are formatted the same way everywhere, and so the tabular figures line
 * up across a column that updates live.
 */

/** Formats a duration in milliseconds as a compact, tabular-friendly string. */
export function formatDuration(milliseconds: number): string {
  const clamped = Math.max(0, milliseconds);
  const totalSeconds = Math.floor(clamped / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/**
 * The elapsed time of a job.
 *
 * A finished job is measured against its finish time; a running one against
 * the current clock. `submittedAt` is the start of the measurement because
 * that is when the student pressed submit, which is what they are waiting for.
 */
export function formatElapsed(
  submittedAt: string | null,
  finishedAt: string | null,
  now: number = Date.now(),
): string {
  if (!submittedAt) {
    return '—';
  }

  const start = new Date(submittedAt).getTime();
  const end = finishedAt ? new Date(finishedAt).getTime() : now;

  if (Number.isNaN(start) || Number.isNaN(end)) {
    return '—';
  }

  return formatDuration(end - start);
}

/** Formats an absolute timestamp as a readable date and time. */
export function formatTimestamp(iso: string | null): string {
  if (!iso) {
    return '—';
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }

  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

/**
 * Formats a timestamp as a wall-clock time.
 *
 * This is the gutter of the console transcript, where the full date would be
 * noise: the reader wants to see that two lines arrived 200 ms apart.
 */
export function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '--:--:--.---';
  }

  const pad = (value: number, length = 2): string => String(value).padStart(length, '0');

  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3,
  )}`;
}

/** Formats a timestamp as a relative age, such as "6s ago" or "6m 12s ago". */
export function formatRelative(iso: string | null, now: number = Date.now()): string {
  if (!iso) {
    return '—';
  }

  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) {
    return '—';
  }

  return `${formatDuration(now - then)} ago`;
}

/** Formats a digest as a short, recognisable prefix. */
export function shortDigest(digest: string | null): string {
  if (!digest) {
    return '—';
  }

  const withoutAlgorithm = digest.startsWith('sha256:') ? digest.slice(7) : digest;
  if (withoutAlgorithm.length <= 12) {
    return digest;
  }

  return `${digest.slice(0, digest.length - withoutAlgorithm.length)}${withoutAlgorithm.slice(0, 12)}…`;
}

/**
 * Formats a timestamp for the attempts table.
 *
 * An attempt happens within a job's lifetime, so the time of day is what the
 * reader needs and the date is usually redundant. The date is kept when the
 * attempt is not from today, because a job that started yesterday would
 * otherwise be ambiguous.
 */
export function formatAttemptTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) {
    return '—';
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }

  const pad = (value: number): string => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();

  if (sameDay) {
    return time;
  }

  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date) + ` ${time}`;
}

/** Formats a job identifier as the short form used in tables. */
export function shortJobId(jobId: string): string {
  return jobId.slice(0, 8);
}

/**
 * Formats a vCPU request.
 *
 * Whole numbers are shown without a decimal point because "1" is what a student
 * asked for, and "1.0" would suggest a precision the pool does not have.
 */
export function formatCpu(cpu: number): string {
  return Number.isInteger(cpu) ? String(cpu) : String(cpu);
}

/** Formats a memory request in megabytes. */
export function formatMemory(memoryMb: number): string {
  return `${memoryMb} MB`;
}

/**
 * Formats a container command as a single readable line.
 *
 * The command is an argv array. It is shown with its arguments quoted only
 * where they need it, because the common case is a short `sh -c` script that
 * reads far better unquoted.
 */
export function formatCommand(command: string[]): string {
  return command
    .map((argument, index) => {
      if (index === 0) {
        return argument;
      }
      return /[\s"']/.test(argument) ? JSON.stringify(argument) : argument;
    })
    .join(' ');
}
