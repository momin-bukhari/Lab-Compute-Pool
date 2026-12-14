import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { MessageEvent } from '@nestjs/common';
import { Response } from 'express';
import { Observable } from 'rxjs';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { JobsService } from './jobs.service';
import { JobLogStreamService } from './job-log-stream.service';
import { LogCursor } from './jobs.repository';
import { SubmitJobDto, ListJobsQueryDto, StreamLogsQueryDto } from './dto/submit-job.dto';
import {
  JobDetailResponse,
  JobEventDto,
  JobSummary,
  LogCursorDto,
  SubmitJobResponse,
} from './types/job.types';

/**
 * Student-facing job endpoints.
 *
 * Every route requires a dashboard session. A student only ever sees their own
 * jobs; administrators see all of them. The ownership rule is applied in
 * `JobsService.loadAccessibleJob`, so it is impossible for a handler here to
 * forget it.
 *
 * Route summary:
 *   POST /jobs                - submit a job (202)
 *   GET  /jobs                - list visible jobs, paginated
 *   GET  /jobs/:id            - one job with its attempt history
 *   GET  /jobs/:id/logs       - SSE log stream
 *   GET  /jobs/:id/logs/history - stored events as JSON, for tests and resumable UIs
 *   POST /jobs/:id/cancel     - cancel a queued job (204)
 */
@Controller('jobs')
@UseGuards(JwtAuthGuard)
export class JobsController {
  constructor(
    private readonly jobsService: JobsService,
    private readonly logStreamService: JobLogStreamService,
  ) {}

  /**
   * Submits a job.
   *
   * Responds 202 rather than 201 because the job has been accepted and queued, not
   * created and finished; the actual work happens asynchronously on a lab machine.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async submit(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubmitJobDto,
  ): Promise<SubmitJobResponse> {
    return this.jobsService.submitJob(user.id, dto);
  }

  /**
   * Lists jobs the caller may see, newest first.
   *
   * Always paginated; the page size is clamped in the service so an oversized
   * `limit` cannot force an unbounded read.
   */
  @Get()
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListJobsQueryDto,
  ): Promise<{ items: JobSummary[]; total: number; limit: number; offset: number }> {
    return this.jobsService.listJobs(user, {
      limit: query.limit,
      offset: query.offset,
      status: query.status,
      search: query.search,
    });
  }

  /**
   * Returns one job.
   *
   * `ParseUUIDPipe` rejects a malformed identifier before any query runs, so the
   * error is a clear 400 rather than a confusing database miss.
   */
  @Get(':id')
  async detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) jobId: string,
  ): Promise<JobDetailResponse> {
    return this.jobsService.getJob(user, jobId);
  }

  /**
   * Streams a job's log using Server-Sent Events.
   *
   * Access is checked before the stream is created, so an unauthorised caller
   * receives a normal 404 JSON response instead of an open stream that never
   * produces data. Once the stream starts, Nest manages the response: the
   * subscription is torn down when the client disconnects.
   */
  @Sse(':id/logs')
  async streamLogs(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) jobId: string,
    @Query() query: StreamLogsQueryDto,
    @Res({ passthrough: true }) _response: Response,
  ): Promise<Observable<MessageEvent>> {
    // Throws 404 for a job the caller may not read, before any streaming begins.
    await this.jobsService.loadAccessibleJob(user, jobId);

    return this.logStreamService.streamJobEvents(jobId, parseCursor(query));
  }

  /**
   * Returns stored events as a JSON array.
   *
   * This is the non-streaming counterpart of the SSE endpoint. It exists because a
   * test or a CLI client cannot easily consume SSE, and because a dashboard that
   * reconnects may prefer one request over resuming a stream.
   */
  @Get(':id/logs/history')
  async logHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) jobId: string,
    @Query() query: StreamLogsQueryDto,
  ): Promise<{ events: JobEventDto[]; next_cursor: LogCursorDto | null }> {
    await this.jobsService.loadAccessibleJob(user, jobId);

    const events = await this.jobsService.listJobEvents({
      jobId,
      cursor: parseCursor(query),
      // The DTO already bounds this to 1..1000; the fallback covers an omitted
      // value so a client that does not page still gets a full history.
      limit: query.limit ?? 1000,
    });

    return events;
  }

  /**
   * Cancels a queued job.
   *
   * Returns 204 on success. A running job produces 409 with an explanation that
   * worker cancellation is not implemented yet, rather than a false success.
   */
  @Post(':id/cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) jobId: string,
  ): Promise<void> {
    await this.jobsService.cancelJob(user, jobId);
  }
}

/**
 * Builds the compound log cursor from the query parameters.
 *
 * All three parts must be supplied together, because the cursor means "the rows
 * that sort strictly after this tuple". A partial cursor is rejected with 400
 * rather than guessed at: silently completing it would replay or skip events.
 */
function parseCursor(query: StreamLogsQueryDto): LogCursor | undefined {
  const { after_ts: rawTs, after_created_at: rawCreatedAt, after_id: rawId } = query;
  const provided = [rawTs, rawCreatedAt, rawId].filter((value) => value !== undefined);

  if (provided.length === 0) {
    return undefined;
  }
  if (provided.length !== 3) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'A log cursor requires after_ts, after_created_at and after_id together',
      details: [
        {
          field: 'after_ts',
          message: 'Supply all three cursor parts or none',
        },
      ],
    });
  }

  const timestamp = parseTimestamp('after_ts', rawTs as string);
  const createdAt = parseTimestamp('after_created_at', rawCreatedAt as string);

  return { timestamp, createdAt, id: rawId as string };
}

/** Parses one ISO 8601 cursor part, rejecting anything that is not a timestamp. */
function parseTimestamp(field: string, value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `${field} must be an ISO 8601 timestamp`,
      details: [{ field, message: 'Expected a timestamp such as 2026-12-02T10:00:00Z' }],
    });
  }
  return parsed;
}
