import {
  extractBearerToken,
  generateWorkerToken,
  hashWorkerToken,
  verifyWorkerToken,
} from '../../src/common/security/worker-token';

/**
 * Unit tests for worker token handling.
 *
 * The property that matters is simple to state and easy to get wrong: a token is
 * verified only when it is the exact value that was hashed with the server-side
 * pepper, and a different pepper makes the same token unusable. If this layer is
 * wrong, an attacker holding the database could impersonate a machine.
 */
describe('worker token security', () => {
  const pepper = 'unit_test_pepper_value';

  it('generates distinct, high-entropy tokens', () => {
    const first = generateWorkerToken();
    const second = generateWorkerToken();

    expect(first).not.toBe(second);
    // 32 random bytes as base64url is 43 characters.
    expect(first).toHaveLength(43);
  });

  it('verifies a token against its own hash', () => {
    const token = generateWorkerToken();
    expect(verifyWorkerToken(token, hashWorkerToken(token, pepper), pepper)).toBe(true);
  });

  it('rejects a different token', () => {
    const token = generateWorkerToken();
    const other = generateWorkerToken();
    expect(verifyWorkerToken(other, hashWorkerToken(token, pepper), pepper)).toBe(false);
  });

  it('rejects the right token under the wrong pepper', () => {
    const token = generateWorkerToken();
    const hash = hashWorkerToken(token, pepper);
    expect(verifyWorkerToken(token, hash, 'a_different_pepper')).toBe(false);
  });

  it('rejects a malformed stored hash without throwing', () => {
    expect(verifyWorkerToken('anything', 'not-hex', pepper)).toBe(false);
  });

  it('produces a stable hash for the same input', () => {
    const token = 'stable-token-value';
    expect(hashWorkerToken(token, pepper)).toBe(hashWorkerToken(token, pepper));
  });
});

describe('extractBearerToken', () => {
  it('reads a well-formed header', () => {
    expect(extractBearerToken('Bearer abc123')).toBe('abc123');
  });

  it('is case-insensitive on the scheme', () => {
    expect(extractBearerToken('bearer abc123')).toBe('abc123');
  });

  it('returns null for a missing header', () => {
    expect(extractBearerToken(undefined)).toBeNull();
  });

  it('returns null for the wrong scheme', () => {
    expect(extractBearerToken('Basic abc123')).toBeNull();
  });

  it('returns null for an empty token', () => {
    expect(extractBearerToken('Bearer   ')).toBeNull();
  });
});
