import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useAuth } from '../state/auth';

/**
 * The sign-in page.
 *
 * A narrow column on the canvas, with the product name and nothing else. The
 * page states plainly which accounts are issued and who the lab machines
 * belong to, because a student signing in for the first time has no idea
 * whether the pool is theirs to use.
 *
 * The failure message is the same whether the email was unknown or the
 * password was wrong. The API enforces that too, and repeating it here would
 * otherwise undo the point.
 */

/** The window of the login rate limit, in seconds. */
const RATE_LIMIT_WINDOW_S = 60;

export function LoginPage() {
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // The countdown for a rate-limited attempt.
  useEffect(() => {
    if (retryIn === null) {
      return;
    }

    const timer = window.setTimeout(() => {
      setRetryIn((current) => (current === null || current <= 1 ? null : current - 1));
    }, 1000);

    return () => window.clearTimeout(timer);
  }, [retryIn]);

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (submitting || retryIn !== null) {
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      await signIn(email, password);
      const destination = (location.state as { from?: string } | null)?.from ?? '/jobs';
      navigate(destination, { replace: true });
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'RATE_LIMITED') {
        setRetryIn(RATE_LIMIT_WINDOW_S);
        setError(null);
      } else if (caught instanceof ApiError && caught.code === 'INVALID_CREDENTIALS') {
        setError('Incorrect email or password.');
      } else if (caught instanceof ApiError) {
        setError(caught.message);
      } else {
        setError('The pool did not respond. Retry in 4s.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-start justify-start bg-canvas px-6 pt-[12vh]">
      <div className="w-full max-w-[380px]">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">Lab Compute Pool</h1>
        <p className="mt-1 text-sm text-ink-muted">SE-315 · shared batch compute for teaching labs</p>

        <form onSubmit={handleSubmit} className="mt-8 flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <label htmlFor="email" className="text-xs font-medium text-ink-muted">
              Email
            </label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className="h-8 rounded-chip border border-hairline-strong bg-panel px-2 text-sm text-ink"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="password" className="text-xs font-medium text-ink-muted">
              Password
            </label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="h-8 rounded-chip border border-hairline-strong bg-panel px-2 text-sm text-ink"
            />
          </div>

          {error ? (
            <p role="alert" className="text-sm text-failure">
              {error}
            </p>
          ) : null}

          {retryIn !== null ? (
            <p role="alert" className="text-sm text-pending">
              Too many attempts. Try again in {retryIn}s.
            </p>
          ) : null}

          <button
            type="submit"
            disabled={submitting || retryIn !== null}
            className="h-8 w-fit rounded-chip bg-accent px-4 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-hairline-strong"
          >
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>

          <button
            type="button"
            disabled
            title="Not enabled in this deployment"
            className="self-start text-xs text-ink-faint underline decoration-hairline-strong"
          >
            Sign in with department SSO
          </button>
        </form>

        <p className="mt-8 text-xs text-ink-faint">
          Accounts are issued by the department. Lab machines are not individually accessible.
        </p>
      </div>
    </div>
  );
}
