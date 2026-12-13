import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { fetchCurrentUser, login as loginRequest, logout as logoutRequest } from '../api/auth';
import { clearStoredToken, getStoredToken, storeToken, TOKEN_STORAGE_KEY, UNAUTHORIZED_EVENT } from '../api/client';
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
  sessionToken: string | null;
  /** Whether the session is still being established. */
  status: AuthStatus;
  /** Signs in and stores the session. */
  signIn: (email: string, password: string) => Promise<void>;
  /** Signs out and clears the session. */
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<{ user: PublicUser; token: string } | null>();
  const queryClient = useQueryClient();
  const generation = useRef(0);

  useEffect(() => {
    const invalidateSession = () => ++generation.current;
    const restore = async () => {
      const request = invalidateSession();
      const token = getStoredToken();
      queryClient.clear();
      setSession(token ? undefined : null);
      if (!token) return;

      try {
        const user = await fetchCurrentUser(token);
        if (request === generation.current && token === getStoredToken()) {
          setSession({ user, token });
        }
      } catch {
        if (request === generation.current) setSession(null);
      }
    };

    const handleStorage = (event: StorageEvent) => {
      // A null key means another tab cleared all storage.
      if (event.key === TOKEN_STORAGE_KEY || event.key === null) void restore();
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(UNAUTHORIZED_EVENT, restore);
    void restore();
    return () => {
      invalidateSession();
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(UNAUTHORIZED_EVENT, restore);
    };
  }, [queryClient]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<void> => {
      const previous = getStoredToken();
      const request = generation.current;
      const response = await loginRequest(email, password);
      if (request !== generation.current || previous !== getStoredToken()) {
        throw new Error('Session changed during sign-in');
      }
      generation.current++;
      storeToken(response.access_token);
      queryClient.clear();
      setSession({ user: response.user, token: response.access_token });
    },
    [queryClient],
  );

  const signOut = useCallback(async (): Promise<void> => {
    if (!session || session.token !== getStoredToken()) return;
    const request = ++generation.current;
    try {
      await logoutRequest(session.token);
    } finally {
      if (request === generation.current && session.token === getStoredToken()) {
        clearStoredToken();
        queryClient.clear();
        setSession(null);
      }
    }
  }, [queryClient, session]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user: session?.user ?? null,
      sessionToken: session?.token ?? null,
      status: session === undefined ? 'loading' : session ? 'authenticated' : 'anonymous',
      signIn,
      signOut,
    }),
    [session, signIn, signOut],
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
