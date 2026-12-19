import { Injectable } from '@nestjs/common';
import { Image, Job, JobAttempt, JobStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { ResourceNotVisibleException } from '../common/exceptions/domain.exceptions';

/**
 * Database access for jobs.
 *
 * Every query that the jobs module needs lives here so the service contains
 * business rules and the repository contains SQL. That split matters most for the
 * queue-facing queries in the workers module; here it keeps the service readable.
 *
 * All methods take an explicit `PrismaClient`-compatible executor where a caller
 * may need to run them inside a transaction.
 */

/** Job row with the relations the API serialises. */
export type JobWithRelations = Job & {
  image: Image;
  user: { id: string; email: string; displayName: string };
  /** The most recent attempt, when the job has been dispatched at least once. */
  attempts: Array<{ workerId: string }>;
  archive: { id: string; sizeBytes: number; sha256: string } | null;
};

/**
 * Stable pagination cursor for the job event log.
 *
 * The triple mirrors the sort order exactly, so "rows after this cursor" is
 * well-defined even when timestamps collide. `id` is the final tie-break and is
 * unique, which makes the ordering total.
 */
export interface LogCursor {
  timestamp: Date;
  createdAt: Date;
  id: string;
}

/** Columns returned for a job detail response. Keep in sync with `toJobResponse`. */
const jobDetailInclude = {
  image: true,
  user: { select: { id: true, email: true, displayName: true } },
  // The most recent attempt only. A job list row shows the machine the job is
  // on, and loading every historical attempt would make the list proportional to
  // the number of retries rather than to the number of jobs.
  attempts: {
    orderBy: { attemptNo: 'desc' },
    take: 1,
    select: { workerId: true },
  },
  archive: { select: { id: true, sizeBytes: true, sha256: true } },
} satisfies Prisma.JobInclude;

@Injectable()
export class JobsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Looks up an allow-listed image by its human-readable reference.
   *
   * Returns blocked images too, so the service can produce a specific
   * "this image is blocked" message instead of a generic "not found".
   */
  async findImageByName(name: string): Promise<Image | null> {
    return this.prisma.image.findUnique({ where: { name } });
  }

  /**
   * Looks up an image by content digest.
   *
   * A digest is unique in practice, but the column is not unique because M0 rows
   * may be seeded by tag only. The first matching allow-listed row is returned.
   */
  async findImageByDigest(digest: string): Promise<Image | null> {
    return this.prisma.image.findFirst({
      where: { digest },
      orderBy: { addedAt: 'asc' },
    });
  }

  /**
   * Creates a job and its first state event in one transaction.
   *
   * The event gives the SSE stream something to show immediately after
   * submission, so a dashboard connected before any worker output still receives
   * a "queued" line rather than silence.
   */
  async createQueuedJob(input: {
    userId: string;
    imageId: string;
    command: string[];
    cpu: number;
    memoryMb: number;
    timeoutS: number;
    maxAttempts: number;
    archiveId?: string;
  }): Promise<Job> {
    return this.prisma.$transaction(async (tx) => {
      if (input.archiveId) {
        await tx.$queryRaw`SELECT id FROM job_archives WHERE id = ${input.archiveId}::uuid FOR UPDATE`;
        const archive = await tx.jobArchive.findFirst({
          where: { id: input.archiveId, ownerId: input.userId, status: 'READY', expiresAt: { gt: new Date() }, jobId: null },
          select: { id: true },
        });
        if (!archive) throw new ResourceNotVisibleException('Archive not found');
      }
      const job = await tx.job.create({
        data: {
          userId: input.userId,
          imageId: input.imageId,
          command: input.command,
          cpu: new Prisma.Decimal(input.cpu),
          memoryMb: input.memoryMb,
          timeoutS: input.timeoutS,
          maxAttempts: input.maxAttempts,
          status: JobStatus.QUEUED,
        },
      });

      if (input.archiveId) {
        const attached = await tx.jobArchive.updateMany({
          where: { id: input.archiveId, ownerId: input.userId, status: 'READY', expiresAt: { gt: new Date() }, jobId: null },
          data: { jobId: job.id },
        });
        if (attached.count !== 1) throw new ResourceNotVisibleException('Archive not found');
      }

      await tx.jobEvent.create({
        data: {
          jobId: job.id,
          attemptNo: null,
          timestamp: job.submittedAt,
          type: 'STATE',
          stream: null,
          message: 'Job accepted and queued',
        },
      });

      return job;
    });
  }

  /**
   * Lists jobs with an owner filter.
   *
   * Passing `ownerId: null` lists every job, which is the administrator view.
   * Both the rows and the total are read so the caller can paginate without a
   * second round trip.
   */
  async listJobs(options: {
    ownerId: string | null;
    status?: JobStatus;
    search?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: JobWithRelations[]; total: number }> {
    const where: Prisma.JobWhereInput = {
      ...(options.ownerId ? { userId: options.ownerId } : {}),
      ...(options.status ? { status: options.status } : {}),
    };
    const orderBy: Prisma.JobOrderByWithRelationInput[] = [{ submittedAt: 'desc' }, { id: 'desc' }];

    if (options.search) {
      const owner = options.ownerId ? Prisma.sql`AND user_id = ${options.ownerId}::uuid` : Prisma.empty;
      const status = options.status ? Prisma.sql`AND status = ${options.status}::"JobStatus"` : Prisma.empty;

      // Prisma's native UUID filter has no substring operator. Cast to text in
      // PostgreSQL and fetch only the page of IDs and the total from that match.
      return this.prisma.$transaction(async (tx) => {
        const [page] = await tx.$queryRaw<[{ ids: string[]; total: bigint }]>`
          WITH matches AS (
            SELECT id, submitted_at FROM jobs
            WHERE strpos(id::text, ${options.search}) > 0 ${owner} ${status}
          )
          SELECT
            (SELECT count(*) FROM matches) AS total,
            ARRAY(
              SELECT id::text FROM matches
              ORDER BY submitted_at DESC, id DESC
              LIMIT ${options.limit} OFFSET ${options.offset}
            ) AS ids
        `;
        const items = await tx.job.findMany({
          where: { ...where, id: { in: page.ids } },
          include: jobDetailInclude,
          orderBy,
        });
        return { items, total: Number(page.total) };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.job.findMany({
        where,
        include: jobDetailInclude,
        orderBy,
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.job.count({ where }),
    ]);

    return { items, total };
  }

  /**
   * Reads one job with its relations, optionally scoped to an owner.
   *
   * The owner scope is applied in SQL rather than by comparing after the read, so
   * there is no window in which a caller could forget the comparison.
   */
  async findJobById(jobId: string, ownerId: string | null): Promise<JobWithRelations | null> {
    return this.prisma.job.findFirst({
      where: {
        id: jobId,
        ...(ownerId ? { userId: ownerId } : {}),
      },
      include: jobDetailInclude,
    });
  }

  /** Minimal job row used for authorisation checks before heavier reads. */
  async findJobOwnership(
    jobId: string,
  ): Promise<{ id: string; userId: string; status: JobStatus } | null> {
    return this.prisma.job.findUnique({
      where: { id: jobId },
      select: { id: true, userId: true, status: true },
    });
  }

  async findImageById(imageId: string): Promise<Image | null> {
    return this.prisma.image.findUnique({ where: { id: imageId } });
  }

  /**
   * Lists a job's execution attempts, oldest first.
   *
   * Ordered by attempt number rather than by creation time so the history reads
   * naturally ("attempt 1, then attempt 2") even if clock skew made the insert
   * timestamps non-monotonic.
   */
  async listAttempts(jobId: string): Promise<JobAttempt[]> {
    return this.prisma.jobAttempt.findMany({
      where: { jobId },
      orderBy: { attemptNo: 'asc' },
    });
  }

  /**
   * Lists the events of a job in chronological order.
   *
   * Ordering: `timestamp`, then `created_at`, then `id`. Several log lines
   * frequently share a timestamp (the worker's clock has millisecond resolution, a
   * batch can be emitted at the same instant, and `clampTimestamp` rewrites an
   * implausible clock to a single value), so a timestamp alone is not a stable
   * sort key.
   *
   * Paging uses a **compound cursor** rather than a bare timestamp: the last row
   * is identified by the tuple (timestamp, createdAt, id), and the next page is the
   * rows whose tuple sorts strictly after it. A timestamp-only cursor would either
   * replay or skip every event that shared the boundary millisecond, which is
   * exactly the common case for a burst of log lines.
   */
  async listEvents(options: { jobId: string; cursor?: LogCursor; limit: number }): Promise<
    Array<{
      id: string;
      attemptNo: number | null;
      timestamp: Date;
      createdAt: Date;
      type: string;
      stream: string | null;
      message: string;
    }>
  > {
    const where: Prisma.JobEventWhereInput = { jobId: options.jobId };

    if (options.cursor) {
      // Row-value comparison: (timestamp, created_at, id) > (cursor...). This is
      // the key-set pagination form; it uses the (job_id, timestamp) index and
      // never has to count or offset.
      where.OR = [
        { timestamp: { gt: options.cursor.timestamp } },
        {
          timestamp: options.cursor.timestamp,
          createdAt: { gt: options.cursor.createdAt },
        },
        {
          timestamp: options.cursor.timestamp,
          createdAt: options.cursor.createdAt,
          id: { gt: options.cursor.id },
        },
      ];
    }

    return this.prisma.jobEvent.findMany({
      where,
      select: {
        id: true,
        attemptNo: true,
        timestamp: true,
        createdAt: true,
        type: true,
        stream: true,
        message: true,
      },
      orderBy: [{ timestamp: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: options.limit,
    });
  }

  /**
   * Cancels a queued job.
   *
   * `updateMany` with a `status = QUEUED` guard makes the transition atomic and
   * self-checking: the returned count is zero when the job was no longer queued,
   * which the service turns into a 409. Without the guard, two concurrent cancel
   * requests could both "succeed".
   */
  async cancelQueuedJob(jobId: string, userId: string | null): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const updated = await tx.job.updateMany({
        where: {
          id: jobId,
          status: JobStatus.QUEUED,
          ...(userId ? { userId } : {}),
        },
        data: {
          status: JobStatus.CANCELLED,
          cancelledAt: now,
          finishedAt: now,
          failureReason: 'cancelled_by_user',
        },
      });

      if (updated.count > 0) {
        await tx.jobArchive.updateMany({
          where: { jobId },
          data: { expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) },
        });
        await tx.jobEvent.create({
          data: {
            jobId,
            attemptNo: null,
            timestamp: now,
            type: 'STATE',
            stream: null,
            message: 'Job cancelled by the owner before execution',
          },
        });
      }

      return updated.count;
    });
  }
}
