import { useCallback, useEffect, useRef, useState } from 'react';
import { cx } from '../lib/cx';
import { formatClockTime } from '../lib/format';
import type { JobEventDto } from '../api/types';
import type { LogStreamState } from '../api/sse';

/**
 * The console transcript.
 *
 * The transcript is the product's core artifact: a student submits a script and
 * watches it run. It is therefore a literal console, not a summary of one:
 * monospaced and timestamped, with stderr distinguished from stdout.
 *
 * The one rule that shapes the whole component is that the reader must never
 * lose their place. New lines append at the bottom, the view follows the tail
 * only while the reader is already at the bottom, and scrolling up reveals the
 * control that freezes the tail so a region of the log can be read without it
 * moving underneath.
 */

/** How close to the bottom counts as "at the bottom". */
const TAIL_THRESHOLD_PX = 24;

interface LogViewerProps {
  events: JobEventDto[];
  state: LogStreamState;
}

export function LogViewer({ events, state }: LogViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  /** Whether the view follows the tail as new lines arrive. */
  const [following, setFollowing] = useState(true);
  /** Whether the tail is frozen. */
  const [paused, setPaused] = useState(false);
  /** How many events were visible when the tail was frozen. */
  const [frozenCount, setFrozenCount] = useState<number | null>(null);

  const visible = frozenCount === null ? events : events.slice(0, frozenCount);

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, []);

  // Follow the tail, but only while the reader has not scrolled away from it.
  useEffect(() => {
    if (following && !paused) {
      scrollToBottom();
    }
  }, [visible.length, following, paused, scrollToBottom]);

  /**
   * Tracks whether the reader is at the bottom.
   *
   * Scrolling back to the bottom resumes following, and also releases a frozen
   * tail: the reader has made clear that they want to see the live output
   * again.
   */
  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }

    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    const atBottom = distanceFromBottom <= TAIL_THRESHOLD_PX;

    setFollowing(atBottom);

    if (atBottom && paused) {
      setPaused(false);
      setFrozenCount(null);
    }
  }, [paused]);

  /** Freezes the transcript so the reader's region of the log stops moving. */
  const handlePause = useCallback(() => {
    setFrozenCount(events.length);
    setPaused(true);
    setFollowing(false);
  }, [events.length]);

  /** Releases the freeze and returns to the live tail. */
  const handleResume = useCallback(() => {
    setPaused(false);
    setFrozenCount(null);
    setFollowing(true);
    scrollToBottom();
  }, [scrollToBottom]);

  const showControl = !following || paused;

  return (
    <section className="flex flex-col border border-hairline bg-panel">
      <header className="flex h-9 shrink-0 items-center justify-between border-b border-hairline px-3">
        <div className="flex items-center gap-2">
          <span className={cx('h-1.5 w-1.5 rounded-full', dotClass(state))} aria-hidden="true" />
          <span className={cx('text-xs font-medium', labelClass(state))}>{stateLabel(state)}</span>
        </div>
        <span className="text-xs text-ink-faint">{events.length} lines</span>
      </header>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="transcript min-h-[280px] max-h-[460px] flex-1 overflow-y-auto px-3 py-2"
      >
        {visible.length === 0 ? (
          <p className="text-ink-faint">Waiting for the first line of output.</p>
        ) : (
          visible.map((event) =>
            event.type === 'STATE' ? (
              <div
                key={event.id}
                className="my-1 flex gap-3 border-y border-hairline py-1 text-ink-muted"
              >
                <span className="shrink-0 text-ink-faint">{formatClockTime(event.ts)}</span>
                <span className="whitespace-pre-wrap break-words">{event.text}</span>
              </div>
            ) : (
              <div
                key={event.id}
                className={cx(
                  'flex min-w-0 gap-3 pl-2',
                  event.stream === 'STDERR'
                    ? 'border-l-2 border-failure font-medium text-failure'
                    : 'text-ink',
                )}
              >
                <span className="shrink-0 font-normal text-ink-faint">
                  {formatClockTime(event.ts)}
                </span>
                <span className="min-w-0 whitespace-pre-wrap break-words">{event.text}</span>
              </div>
            ),
          )
        )}
      </div>

      {showControl ? (
        <footer className="flex shrink-0 justify-end border-t border-hairline px-3 py-1.5">
          <button
            type="button"
            onClick={paused ? handleResume : handlePause}
            className="rounded-chip px-1 text-xs text-accent hover:underline"
          >
            {paused ? 'Resume' : 'Pause'}
          </button>
        </footer>
      ) : null}
    </section>
  );
}

/** The colour of the status dot in the panel header. */
function dotClass(state: LogStreamState): string {
  switch (state) {
    case 'live':
      return 'bg-accent';
    case 'connecting':
    case 'reconnecting':
      return 'bg-hairline-strong';
    case 'error':
      return 'bg-failure';
    case 'closed':
      return 'bg-ink-faint';
  }
}

/** The colour of the word beside the status dot. */
function labelClass(state: LogStreamState): string {
  switch (state) {
    case 'live':
      return 'text-accent';
    case 'error':
      return 'text-failure';
    case 'connecting':
    case 'reconnecting':
    case 'closed':
      return 'text-ink-faint';
  }
}

/** The word beside the status dot. */
function stateLabel(state: LogStreamState): string {
  switch (state) {
    case 'live':
      return 'live';
    case 'connecting':
      return 'connecting';
    case 'reconnecting':
      return 'reconnecting';
    case 'error':
      return 'disconnected';
    case 'closed':
      return 'finished';
  }
}
