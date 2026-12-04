import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Hashing and comparison helpers for worker tokens.
 *
 * Why not Argon2 here? Argon2id is the right choice for human-chosen passwords
 * because it is deliberately slow and salted per record. A worker token is a
 * machine-generated 256-bit secret, so there is no dictionary to brute-force; the
 * risk being defended against is "a database dump hands over working machine
 * credentials". A keyed hash (HMAC-SHA256 with a server-side pepper) removes that
 * risk completely: without the pepper the stored hashes are useless, and the
 * comparison stays fast enough for the worker's five-second polling cycle.
 *
 * Argon2id is still used for user passwords; see auth/password.service.ts.
 */

/** Number of random bytes in a generated worker token (256 bits). */
const WORKER_TOKEN_BYTES = 32;

/**
 * Generates a new worker token.
 *
 * Base64url keeps the token safe to place in an `Authorization: Bearer` header
 * and in environment files without escaping.
 */
export function generateWorkerToken(): string {
  return randomBytes(WORKER_TOKEN_BYTES).toString('base64url');
}

/**
 * Produces the stored representation of a worker token.
 *
 * The pepper is mixed in as the HMAC key, not as a suffix, so even a guessed
 * candidate token cannot be verified without the server secret.
 */
export function hashWorkerToken(token: string, pepper: string): string {
  return createHmac('sha256', pepper).update(token, 'utf8').digest('hex');
}

/**
 * Compares a presented token against a stored hash in constant time.
 *
 * `timingSafeEqual` requires equal-length buffers, so the length is checked
 * first. That length comparison is not itself secret: the digest is always 32
 * bytes.
 */
export function verifyWorkerToken(token: string, storedHash: string, pepper: string): boolean {
  const candidate = Buffer.from(hashWorkerToken(token, pepper), 'hex');
  let expected: Buffer;
  try {
    expected = Buffer.from(storedHash, 'hex');
  } catch {
    return false;
  }

  if (candidate.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(candidate, expected);
}

/**
 * Extracts a bearer token from an Authorization header.
 *
 * Returns null for a missing or malformed header so callers can answer 401
 * without distinguishing "no header" from "wrong scheme" to the client.
 */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}
