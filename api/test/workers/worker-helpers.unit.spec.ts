import { truncateLine, clampTimestamp } from '../../src/workers/workers.service';
import { MAX_LOG_LINE_BYTES } from '../../src/config/job-limits';

/**
 * Unit tests for the pure helpers in the workers service.
 *
 * These functions enforce the two log-size rules that protect the database from
 * a chatty or hostile job: a single line is truncated rather than rejected, and
 * a wildly skewed client timestamp is replaced rather than trusted. Both are
 * cheap to test in isolation and difficult to observe through the HTTP surface,
 * which is why they are exported.
 */

describe('truncateLine', () => {
  it('returns a short line unchanged', () => {
    const result = truncateLine(
      { ts: '2026-12-02T10:00:00Z', stream: 'stdout', text: 'hello' },
      1024,
    );
    expect(result).toBe('hello');
  });

  it('truncates a line longer than the byte budget', () => {
    const text = 'a'.repeat(MAX_LOG_LINE_BYTES + 500);
    const result = truncateLine(
      { ts: '2026-12-02T10:00:00Z', stream: 'stdout', text },
      MAX_LOG_LINE_BYTES,
    );

    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(MAX_LOG_LINE_BYTES);
    expect(result.length).toBe(MAX_LOG_LINE_BYTES);
  });

  it('does not cut a multi-byte character in half', () => {
    // A four-byte emoji repeated so the boundary falls inside a character.
    const text = '🚀'.repeat(10);
    const result = truncateLine({ ts: '2026-12-02T10:00:00Z', stream: 'stdout', text }, 7);

    // 7 bytes cuts the second emoji; the decoded string must stay valid UTF-8
    // and re-encode to no more than the budget.
    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(7);
    expect(result).not.toContain('\uFFFD');
  });
});

describe('clampTimestamp', () => {
  const now = Date.parse('2026-12-02T10:00:00Z');
  const earliest = now - 24 * 60 * 60 * 1000;

  it('keeps a timestamp inside the window', () => {
    const value = '2026-12-02T09:59:00Z';
    expect(clampTimestamp(value, earliest, now).toISOString()).toBe(new Date(value).toISOString());
  });

  it('replaces a timestamp far in the past with now', () => {
    expect(clampTimestamp('2020-01-01T00:00:00Z', earliest, now).getTime()).toBe(now);
  });

  it('replaces a timestamp far in the future with now', () => {
    expect(clampTimestamp('2030-01-01T00:00:00Z', earliest, now).getTime()).toBe(now);
  });

  it('replaces an unparseable value with now', () => {
    expect(clampTimestamp('not-a-date', earliest, now).getTime()).toBe(now);
  });

  it('tolerates a small forward skew', () => {
    // Thirty seconds ahead is within the 60 s tolerance and is kept as-is.
    const value = new Date(now + 30_000).toISOString();
    expect(clampTimestamp(value, earliest, now).toISOString()).toBe(value);
  });
});
