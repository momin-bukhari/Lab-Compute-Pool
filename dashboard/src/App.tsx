import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { AdminPage, RequestsPage } from './pages/RequestsPage';
import { Layout } from './components/Layout';
import { JobDetailPage } from './pages/JobDetailPage';
import { JobsPage } from './pages/JobsPage';
import { LoginPage } from './pages/LoginPage';
import { NewJobPage } from './pages/NewJobPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { AuthProvider, useAuth } from './state/auth';

/**
 * The dashboard's route table.
 *
 * Three groups of routes: the sign-in page, the pages behind a session, and
 * the fallback for an address that matches nothing.
 */

/**
 * The query client.
 *
 * The default stale time is deliberately short. The pool is a live thing and a
 * dashboard that shows a job as queued when it started running is worse than
 * one that asks the server a little more often.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1_000,
      refetchOnWindowFocus: true,
      retry: 1,
    },
  },
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<RequireSession />}>
              <Route element={<Layout />}>
                <Route index element={<Home />} />
                <Route path="/requests" element={<RequestsPage />} />
                <Route path="/admin" element={<RequireAdmin />} />
                <Route path="/jobs" element={<JobsPage />} />
                <Route path="/jobs/new" element={<NewJobPage />} />
                <Route path="/jobs/:id" element={<JobDetailPage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Route>
            </Route>
          </Routes>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

/**
 * Gate for the pages that need a session.
 *
 * While the stored token is still being checked the router waits, rather than
 * bouncing the browser to the sign-in page and back. The redirect keeps the
 * address the student was heading for, so signing in returns them to it.
 */
function RequireSession() {
  const { status } = useAuth();
  const { pathname, search, hash } = useLocation();

  if (status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas">
        <p className="text-sm text-ink-faint">Loading.</p>
      </div>
    );
  }

  if (status === 'anonymous') {
    return <Navigate to="/login" replace state={{ from: pathname + search + hash }} />;
  }

  return <Outlet />;
}

function Home() {
  const { user } = useAuth();
  return <Navigate to={user?.role === 'ADMIN' ? '/admin' : '/jobs'} replace />;
}

function RequireAdmin() {
  const { user } = useAuth();
  return user?.role === 'ADMIN' ? <AdminPage /> : <Navigate to="/jobs" replace />;
}
