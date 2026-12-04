import { Injectable, Logger, MessageEvent } from '@nestjs/common';
import { JobStatus } from '@prisma/client';
import { Observable } from 'rxjs';
import { JobsRepository, LogCursor } from './jobs.repository';
import { JobEventDto } from './types/job.types';

/**
 * Server-Sent Events feed for a job's log.
 *
 * Behaviour:
 *   1. Replay every stored event from the requested point, in chronological
 *      order, so a client that connects late still sees the beginning of the job.
 *   2. Then poll for new events on a timer, emitting them as they arrive.
 *   3. End the stream once the job is terminal and no further events exist.
 *
 * Why polling rather than LISTEN/NOTIFY: the architecture notes LISTEN/NOTIFY as
 * the latency upgrade path (DR-1), and the current load does not justify the extra
 * connection management. Polling here is bounded to one indexed query per
 * connected client per interval, and it stops entirely on disconnect because the
 * timer lives inside the Observable's teardown.
 *
 * The service keeps no per-job buffer in memory. Each tick asks the database for
 * rows after the last timestamp it sent, which is what keeps memory flat no matter
 * how long a job runs or how much it logs.
 */
@Injectable()
export class JobLogStreamService {
  private readonly logger = new Logger(JobLogStreamService.name);

  /**
   * How often to look for new events. One second matches the worker's own log
   * flush cadence, so a line is at most about a second old when it is shown.
   */
  private static readonly POLL_INTERVAL_MS = 1_000;

  /** Rows fetched per query while catching up. */
  private static readonly REPLAY_BATCH_SIZE = 500;

  constructor(private readonly repository: JobsRepository) {}

  /**
   * Builds the event stream for one job.
   *
   * The Observable is cold: nothing happens until a client subscribes, and its
   * teardown clears the timer, so a disconnected browser stops costing queries
   * immediately.
   *
   * @param jobId  job whose events to stream
   * @param cursor resume point; only rows that sort strictly after it are sent
   */
  streamJobEvents(jobId: string, cursor?: LogCursor): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      let position: LogCursor | undefined = cursor;
      let finished = false;
      // Guards against overlapping ticks if a query is slower than the interval.
      let inFlight = false;

      /** Emits one batch and advances the cursor. Returns false when nothing was sent. */
      const emitBatch = async (): Promise<boolean> => {
        const events = await this.repository.listEvents({
          jobId,
          cursor: position,
          limit: JobLogStreamService.REPLAY_BATCH_SIZE,
        });

        if (events.length === 0) {
          return false;
        }

        for (const event of events) {
          const payload: JobEventDto = {
            id: event.id,
            ts: event.timestamp.toISOString(),
            attempt_no: event.attemptNo,
            type: event.type as JobEventDto['type'],
            stream: event.stream as JobEventDto['stream'],
            text: event.message,
          };
          subscriber.next({ id: event.id, type: 'job-event', data: payload });
          // Advance the compound cursor to this row, so the next query resumes
          // strictly after it even when another row shares the millisecond.
          position = {
            timestamp: event.timestamp,
            createdAt: event.createdAt,
            id: event.id,
          };
        }

        return true;
      };

      /** Reads the current job status to know when the stream can end. */
      const jobIsTerminal = async (): Promise<boolean> => {
        const job = await this.repository.findJobOwnership(jobId);
        if (!job) {
          return true;
        }
        return (
          job.status === JobStatus.SUCCEEDED ||
          job.status === JobStatus.FAILED ||
          job.status === JobStatus.CANCELLED
        );
      };

      /** One poll cycle: drain everything available, then decide whether to stop. */
      const tick = async (): Promise<void> => {
        if (inFlight || finished) {
          return;
        }
        inFlight = true;

        try {
          // Loop so a large burst of pending events is delivered completely
          // rather than one batch per interval.
          while (await emitBatch()) {
            // keep draining until a query returns nothing
          }

          if (await jobIsTerminal()) {
            // Confirm there is genuinely nothing left before closing, so a
            // completion event is never dropped by a race with the final tick.
            const remaining = await emitBatch();
            if (!remaining) {
              finished = true;
              subscriber.next({ type: 'job-finished', data: { job_id: jobId } });
              // Completing the subscriber also runs the teardown below, which is
              // what clears the poll timer. Clearing it here as well would be
              // redundant and would require a forward reference to the timer.
              subscriber.complete();
            }
          }
        } catch (error) {
          // A transient database error should not kill a long log tail; log it
          // and let the next tick retry.
          this.logger.warn(
            `Log stream for job ${jobId} hit an error and will retry: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        } finally {
          inFlight = false;
        }
      };

      // The timer is started before the first tick so the teardown below can
      // clear a definite value, and the first tick is fired explicitly rather
      // than waiting a full interval for the initial catch-up.
      const pollTimer = setInterval(() => {
        void tick();
      }, JobLogStreamService.POLL_INTERVAL_MS);

      // Deliberately not `from(promise)`: an initial failure must not terminate
      // the stream before the client has seen anything.
      void tick();

      // Teardown: runs on client disconnect, on completion, and on error.
      return () => {
        finished = true;
        clearInterval(pollTimer);
      };
    });
  }
}
