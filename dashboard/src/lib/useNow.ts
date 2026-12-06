import { useSyncExternalStore } from 'react';

/**
 * A clock that ticks once a second.
 *
 * `useSyncExternalStore` is the right tool here: the current time is an
 * external value that changes on its own, and the store keeps every reader of
 * it consistent within a single render.
 *
 * Reading `Date.now()` during a render instead would be a different thing: the
 * value would differ between two renders of the same data, and a component
 * that formats a duration would show a different number every time it
 * happened to re-render for an unrelated reason.
 */
export function useNow(intervalMs = 1_000): number {
  return useSyncExternalStore(
    (onChange) => {
      const timer = window.setInterval(onChange, intervalMs);
      return () => window.clearInterval(timer);
    },
    () => Date.now(),
    () => Date.now(),
  );
}
