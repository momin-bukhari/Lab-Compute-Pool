import { apiFetch, clearStoredToken, storeToken } from './client';
import type { LoginResponse, PublicUser } from './types';

/**
 * Authentication endpoints.
 *
 * The three calls here are the whole session lifecycle: sign in, check the
 * session is still good, sign out.
 */

/**
 * Exchanges credentials for an access token and stores it.
 *
 * The token is persisted before the caller is told about it, so a page reload
 * right after signing in does not drop the session.
 */
export async function login(email: string, password: string): Promise<LoginResponse> {
  const response = await apiFetch<LoginResponse>('/auth/login', {
    method: 'POST',
    body: { email, password },
  });

  storeToken(response.access_token);
  return response;
}

/**
 * Reads the profile behind the stored token.
 *
 * Used on boot to decide whether a token in `localStorage` is still valid. A
 * rejected token produces a 401, which the client turns into a cleared token.
 */
export async function fetchCurrentUser(): Promise<PublicUser> {
  return apiFetch<PublicUser>('/auth/me');
}

/**
 * Revokes the session and clears the stored token.
 *
 * The local token is removed even when the server call fails: a user who asked
 * to sign out must end up signed out on this device regardless of the network.
 */
export async function logout(): Promise<void> {
  try {
    await apiFetch<void>('/auth/logout', { method: 'POST' });
  } finally {
    clearStoredToken();
  }
}
