import { apiFetch } from './client';
import type { LoginResponse, PublicUser } from './types';

/**
 * Authentication endpoints.
 *
 * The three calls here are the whole session lifecycle: sign in, check the
 * session is still good, sign out.
 */

export function login(email: string, password: string): Promise<LoginResponse> {
  return apiFetch<LoginResponse>('/auth/login', {
    method: 'POST',
    body: { email, password },
  });
}

export function fetchCurrentUser(token: string): Promise<PublicUser> {
  return apiFetch<PublicUser>('/auth/me', { token });
}

export function logout(token: string): Promise<void> {
  return apiFetch<void>('/auth/logout', { method: 'POST', token });
}
