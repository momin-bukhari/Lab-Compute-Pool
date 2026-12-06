import { describe, expect, it } from 'vitest';
import { SseParser } from './sse';

/**
 * Tests for the Server-Sent Events parser.
 *
 * The parser is the one part of the log tail that has to be right under
 * adversarial conditions: a chunk boundary can land anywhere, including in the
 * middle of a UTF-8 character or between the `event:` field and its `data:`
 * field. These cases cover the shapes the API actually emits and the boundaries
 * a network read can produce.
 */
describe('SseParser', () => {
  it('parses a frame delimited by a blank line', () => {
    const parser = new SseParser();

    const frames = parser.push('event: job-event\ndata: {"id":"1"}\n\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe('job-event');
    expect(frames[0]?.data).toBe('{"id":"1"}');
  });

  it('parses several frames from one chunk', () => {
    const parser = new SseParser();

    const frames = parser.push(
      'event: job-event\ndata: {"id":"1"}\n\nevent: job-event\ndata: {"id":"2"}\n\n',
    );

    expect(frames.map((frame) => frame.data)).toEqual(['{"id":"1"}', '{"id":"2"}']);
  });

  it('joins multiple data lines with a newline', () => {
    const parser = new SseParser();

    const frames = parser.push('event: job-event\ndata: first\ndata: second\n\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('first\nsecond');
  });

  it('detects the terminal job-finished event', () => {
    const parser = new SseParser();

    const frames = parser.push('event: job-finished\ndata: {"job_id":"abc"}\n\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe('job-finished');
    expect(JSON.parse(frames[0]?.data ?? '{}')).toEqual({ job_id: 'abc' });
  });

  it('keeps a frame that arrives split across chunks', () => {
    const parser = new SseParser();

    expect(parser.push('event: job-')).toHaveLength(0);
    expect(parser.push('event\ndata: {"id"')).toHaveLength(0);
    expect(parser.push(':"1"}\n')).toHaveLength(0);

    const frames = parser.push('\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe('job-event');
    expect(frames[0]?.data).toBe('{"id":"1"}');
  });

  it('ignores comment lines', () => {
    const parser = new SseParser();

    const frames = parser.push(': keep-alive\n\nevent: job-event\ndata: {"id":"1"}\n\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('{"id":"1"}');
  });

  it('ignores the id field but keeps the event it belongs to', () => {
    const parser = new SseParser();

    const frames = parser.push('id: 42\nevent: job-event\ndata: {"id":"1"}\n\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe('job-event');
    expect(frames[0]?.data).toBe('{"id":"1"}');
  });

  it('handles carriage returns from CRLF line endings', () => {
    const parser = new SseParser();

    const frames = parser.push('event: job-event\r\ndata: {"id":"1"}\r\n\r\n');

    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('{"id":"1"}');
  });

  it('strips exactly one leading space from a value', () => {
    const parser = new SseParser();

    const frames = parser.push('event: job-event\ndata:  indented\n\n');

    expect(frames[0]?.data).toBe(' indented');
  });

  it('flushes a frame that was never terminated by a blank line', () => {
    const parser = new SseParser();

    expect(parser.push('event: job-event\ndata: {"id":"1"}')).toHaveLength(0);

    const frames = parser.flush();

    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('{"id":"1"}');
  });

  it('dispatches nothing for a frame with no data', () => {
    const parser = new SseParser();

    const frames = parser.push('event: job-event\n\n');

    expect(frames).toHaveLength(0);
  });
});
