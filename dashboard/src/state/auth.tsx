import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { fetchCurrentUser, login as loginRequest, logout as logoutRequest } from '../api/auth';
import { clearStoredToken, getStoredToken, UNAUTHORIZED_EVENT } from '../api/client';
import type { PublicUser } from '../api/types';

/**
 * The dashboard's session state.
 *
 * The token lives in `localStorage` so a reload does not sign the student out,
 * and the profile is re-read from the API on boot rather than trusted from
 * storage: a token that has expired or been revoked is only discoverable by
 * asking the server, and showing a signed-in shell for a session that no longer
 * exists would be a lie.
 */

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

interface AuthContextValue {
  /** The signed-in account, or null when there is none. */
  user: PublicUser | null;
  /** Whether the session is still being established. */
  status: AuthStatus;
  /** Signs in and stores the session. */
  signIn: (email: string, password: string) => Promise<void>;
  /** Signs out and clears the session. */
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const queryClient = useQueryClient();

  // Establish the session on boot.
  useEffect(() => {
    let cancelled = false;

    const restore = async (): Promise<void> => {
      if (!getStoredToken()) {
        if (!cancelled) {
          setStatus('anonymous');
        }
        return;
      }

      try {
        const profile = await fetchCurrentUser();
        if (!cancelled) {
          setUser(profile);
          setStatus('authenticated');
        }
      } catch {
        // The token was rejected. The client has already cleared it.
        if (!cancelled) {
          setUser(null);
          setStatus('anonymous');
        }
      }
    };

    void restore();

    return () => {
      cancelled = true;
    };
  }, []);

  // A 401 from any request ends the session everywhere, not only on the page
  // that happened to make the request.
  useEffect(() => {
    const handleUnauthorized = (): void => {
      clearStoredToken();
      setUser(null);
      setStatus('anonymous');
      void queryClient.clear();
    };

    window.addEventListener(UNAUTHORIZED_EVENT, handleUnauthorized);
    return () => {
      window.removeEventListener(UNAUTHORIZED_EVENT, handleUnauthorized);
    };
  }, [queryClient]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<void> => {
      const response = await loginRequest(email, password);
      // A new session must not see the previous one's cached data.
      queryClient.clear();
      setUser(response.user);
      setStatus('authenticated');
    },
    [queryClient],
  );

  const signOut = useCallback(async (): Promise<void> => {
    try {
      await logoutRequest();
    } finally {
      queryClient.clear();
      setUser(null);
      setStatus('anonymous');
    }
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({ user, status, signIn, signOut }),
    [user, status, signIn, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Reads the session state. Must be used inside an `AuthProvider`. */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return context;
}
