import { UserRole } from '@prisma/client';

/** The subset of a user record that is safe to return to a client. */
export interface PublicUser {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
}

/** Successful login response, matching the documented contract exactly. */
export interface LoginResponse {
  access_token: string;
  token_type: 'Bearer';
  /** Access token lifetime in seconds. */
  expires_in: number;
  user: PublicUser;
}

/**
 * Maps a database user row to the public shape.
 *
 * Kept as a function rather than scattered object literals so a new column can
 * never be exposed by accident: the mapping is an allow-list, not a spread of
 * the whole row.
 */
export function toPublicUser(user: {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
}): PublicUser {
  return {
    id: user.id,
    email: user.email,
    display_name: user.displayName,
    role: user.role,
  };
}
