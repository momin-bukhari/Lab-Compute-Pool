import { useEffect, useRef, useState } from 'react';
import { API_BASE, getStoredToken, readApiError } from './client';
import type { JobEventDto } from './types';

/**
 * A Server-Sent Events reader for a job's log.
 *
 * `EventSource` cannot be used here. The log endpoint sits behind the JWT
 * guard, and `EventSource` has no way to send an `Authorization` header, so a
 * naive implementation connects, is rejected with a 401, and silently never
 * receives a single line. `fetch` can send the header and exposes the body as
 * a `ReadableStream`, which is what this module reads.
 *
 * The API replays the whole event history when the client supplies no cursor,
 * so the stream alone is enough: there is no separate backfill request, and a
 * page opened halfway through a job still shows its beginning.
 */

/** One parsed Server-Sent Events frame. */
export interface SseFrame {
  /** The value of the `event:` field, or `message` when there was none. */
  event: string;
  /** The joined `data:` lines of the frame. */
  data: string;
}

/**
 * An incremental Server-Sent Events parser.
 *
 * The parser is separated from the transport so it can be tested without a
 * network. It follows the event-stream format: lines are separated by a
 * newline, a frame is dispatched by a blank line, a line starting with a colon
 * is a comment, and a `data:` field may appear more than once, in which case
 * the values are joined with newlines.
 */
export class SseParser {
  private buffer = '';
  private dataLines: string[] = [];
  private eventType = '';

  /**
   * Feeds a chunk of text in and returns the frames it completed.
   *
   * A chunk may end in the middle of a frame, so the remainder is kept until
   * the next call.
   */
  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];

    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const frame = this.consumeLine(stripCarriageReturn(line));
      if (frame) {
        frames.push(frame);
      }
      newline = this.buffer.indexOf('\n');
    }

    return frames;
  }

  /**
   * Dispatches whatever is left when the connection ends.
   *
   * A stream that closes without a trailing blank line still has a final frame
   * to deliver, and a last line that was never terminated still has to be read.
   */
  flush(): SseFrame[] {
    const frames: SseFrame[] = [];

    if (this.buffer.length > 0) {
      const line = stripCarriageReturn(this.buffer);
      this.buffer = '';
      const frame = this.consumeLine(line);
      if (frame) {
        frames.push(frame);
      }
    }

    const trailing = this.dispatch();
    if (trailing) {
      frames.push(trailing);
    }

    return frames;
  }

  /** Handles one line. Returns a frame when the line dispatched one. */
  private consumeLine(line: string): SseFrame | null {
    if (line === '') {
      return this.dispatch();
    }

    // A comment. The API does not send any today, but the format reserves them
    // for keep-alives, and a keep-alive must not be mistaken for an event.
    if (line.startsWith(':')) {
      return null;
    }

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);

    // Exactly one leading space after the colon belongs to the framing, not to
    // the value.
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'data') {
      this.dataLines.push(value);
    } else if (field === 'event') {
      this.eventType = value;
    }
    // Any other field, `id:` and `retry:` among them, is ignored. The `id` the
    // server sends is the event's own identifier, which this client uses to
    // recognise an event it has already seen.

    return null;
  }

  /** Dispatches the accumulated frame, if there is one. */
  private dispatch(): SseFrame | null {
    if (this.dataLines.length === 0) {
      // A frame with no data carries nothing. The event type is reset anyway so
      // it cannot leak into the next frame.
      this.eventType = '';
      return null;
    }

    const frame: SseFrame = {
      event: this.eventType || 'message',
      data: this.dataLines.join('\n'),
    };

    this.dataLines = [];
    this.eventType = '';

    return frame;
  }
}

/** Removes a trailing carriage return, which is how CRLF line endings arrive. */
function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** One event from the log stream. */
export interface JobStreamEvent {
  /** `job-event` for a log line or state change, `job-finished` at the end. */
  type: string;
  /** The parsed payload. */
  data: unknown;
}

/**
 * Reads a job's log stream.
 *
 * Yields one object per frame until the stream ends, the signal is aborted, or
 * the server reports that the job has reached a terminal state.
 *
 * @param jobId  the job whose log to follow
 * @param token  the access token to present
 * @param signal aborts the request when the caller navigates away
 */
export async function* streamJobEvents(
  jobId: string,
  token: string,
  signal: AbortSignal,
): AsyncGenerator<JobStreamEvent> {
  const response = await fetch(`${API_BASE}/jobs/${jobId}/logs`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal,
    cache: 'no-store',
  });

  if (!response.ok) {
    throw await readApiError(response, token);
  }

  if (!response.body) {
    throw new Error('The log stream returned no body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
        yield toStreamEvent(frame);
      }
    }

    for (const frame of parser.flush()) {
      yield toStreamEvent(frame);
    }
  } finally {
    reader.releaseLock();
  }
}

/** Converts a parsed frame into a stream event. */
function toStreamEvent(frame: SseFrame): JobStreamEvent {
  return { type: frame.event, data: parseJson(frame.data) };
}

/** Parses a frame's payload, tolerating a body that is not JSON. */
function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

/** Narrows a stream event's payload to a log event. */
export function isJobEvent(event: JobStreamEvent): event is { type: 'job-event'; data: JobEventDto } {
  return event.type === 'job-event' && typeof event.data === 'object' && event.data !== null;
}

/** The state of a live log connection. */
export type LogStreamState = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'error';

/**
 * Follows a job's log.
 *
 * The hook owns the connection rather than the component, because the
 * connection outlives any single render and the accumulated transcript has to
 * survive re-renders caused by the job's own status polling.
 *
 * Reconnection replays the whole history from the server, because the client
 * cannot build the compound cursor the API's resume parameter needs. Events are
 * therefore de-duplicated by their identifier, which the server keeps stable
 * across a replay.
 */
export function useJobLogStream(jobId: string, enabled: boolean) {
  const [events, setEvents] = useState<JobEventDto[]>([]);
  const [state, setState] = useState<LogStreamState>('connecting');
  const seenIds = useRef(new Set<string>());
  const attempt = useRef(0);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let cancelled = false;
    let controller: AbortController | null = null;
    let retryTimer: number | undefined;

    const connect = async (): Promise<void> => {
      const token = getStoredToken();
      if (!token) {
        setState('error');
        return;
      }

      controller = new AbortController();
      // The first attempt is a connection; the later ones are reconnections
      // after the stream dropped. They are reported differently, because a
      // reader watching a job that is still running needs to know that the
      // output is briefly not arriving.
      setState(attempt.current === 0 ? 'connecting' : 'reconnecting');

      try {
        for await (const event of streamJobEvents(jobId, token, controller.signal)) {
          if (cancelled) {
            return;
          }

          if (event.type === 'job-finished') {
            setState('closed');
            return;
          }

          if (isJobEvent(event)) {
            const payload = event.data;
            if (seenIds.current.has(payload.id)) {
              // Already delivered during an earlier replay of the same stream.
              continue;
            }
            seenIds.current.add(payload.id);
            setEvents((previous) => [...previous, payload]);
            setState('live');
          }
        }

        // The stream ended without a terminal event. The job is probably still
        // running and the connection was cut, so reconnect.
        if (!cancelled) {
          scheduleReconnect();
        }
      } catch {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setState('error');
        scheduleReconnect();
      }
    };

    const scheduleReconnect = (): void => {
      attempt.current += 1;
      const delay = Math.min(1_000 * 2 ** (attempt.current - 1), 10_000);
      retryTimer = window.setTimeout(() => {
        void connect();
      }, delay);
    };

    void connect();

    return () => {
      cancelled = true;
      controller?.abort();
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [jobId, enabled]);

  return { events, state };
}
