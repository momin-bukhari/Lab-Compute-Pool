import type { ReactNode } from 'react';

/**
 * The empty state for a table or a page.
 *
 * The copy is operational. It says what is missing and what to do about it, and
 * it never congratulates the reader or suggests they are early for trying.
 */
interface EmptyStateProps {
  /** What is missing, in a few words. */
  title: string;
  /** What to do next. */
  description?: string | undefined;
  /** The one action that resolves the state. */
  action?: ReactNode;
}

export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-start gap-3 px-6 py-12">
      <p className="text-lg font-medium text-ink">{title}</p>
      {description ? <p className="max-w-[52ch] text-base text-ink-muted">{description}</p> : null}
      {action}
    </div>
  );
}
