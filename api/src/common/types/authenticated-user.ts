import { UserRole } from '@prisma/client';

/**
 * The authenticated dashboard user, attached to the request by `JwtAuthGuard`.
 *
 * Only fields the request handlers legitimately need are included. The password
 * hash is never part of this object, so it cannot leak through a controller that
 * returns `req.user` by accident.
 */
export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  /** Session identifier of the presented token, needed for logout. */
  sessionId: string;
}

/**
 * The authenticated worker, attached to the request by `WorkerAuthGuard`.
 *
 * `tokenHash` is intentionally absent: the guard verifies it and then discards
 * it, so application code cannot re-expose or log it.
 */
export interface AuthenticatedWorker {
  id: string;
  hostname: string;
  approvalStatus: string;
  runtimeStatus: string;
}

/**
 * Authenticated dashboard user plus the role check helpers used by guards.
 */
export function isAdmin(user: AuthenticatedUser): boolean {
  return user.role === UserRole.ADMIN;
}

/**
 * Payload carried inside the access token.
 *
 * `jti` identifies the database session row; `sub` is the user id. Both are
 * standard claims so the token remains inspectable with ordinary JWT tooling.
 */
export interface AccessTokenPayload {
  sub: string;
  jti: string;
  email: string;
  role: UserRole;
  iat?: number;
  exp?: number;
}
