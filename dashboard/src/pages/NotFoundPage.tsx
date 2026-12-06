import { Link } from 'react-router';
import { EmptyState } from '../components/EmptyState';

/**
 * The page shown for an address that matches nothing.
 *
 * It says what happened and offers the one route that leads somewhere useful.
 */
export function NotFoundPage() {
  return (
    <div className="px-6 py-6">
      <EmptyState
        title="Page not found."
        description="This address does not match any page in the pool console."
        action={
          <Link
            to="/jobs"
            className="inline-flex h-8 items-center rounded-chip border border-hairline-strong px-3 text-sm text-ink"
          >
            Back to my jobs
          </Link>
        }
      />
    </div>
  );
}
