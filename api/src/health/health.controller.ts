import { Controller, Get, HttpCode, HttpStatus, Res } from '@nestjs/common';
import { Response } from 'express';
import { PrismaService } from '../database/prisma.service';

/**
 * Liveness and readiness endpoints.
 *
 * Two separate probes are exposed because they answer different questions and a
 * container orchestrator needs both:
 *
 *   GET /health  - liveness: is the process running at all?
 *   GET /health/ready - readiness: can it actually serve requests (database up)?
 *
 * The liveness probe must not touch the database. If it did, a brief database
 * outage would make the orchestrator restart a perfectly healthy API, which would
 * make the outage worse. The readiness probe is the one that reports the database.
 *
 * These routes are intentionally unauthenticated: a probe should not need a
 * credential, and they disclose nothing beyond up/down.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  /** Liveness: the process is up and the event loop is responsive. */
  @Get()
  @HttpCode(HttpStatus.OK)
  liveness(): { status: string; timestamp: string } {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /**
   * Readiness: the database answers a trivial query.
   *
   * Returns 503 rather than 200 with `status: "degraded"` so a load balancer or
   * compose healthcheck reacts correctly without parsing the body.
   */
  @Get('ready')
  async readiness(@Res({ passthrough: true }) response: Response): Promise<{
    status: string;
    database: string;
    timestamp: string;
  }> {
    const databaseIsUp = await this.prisma.isHealthy();

    if (!databaseIsUp) {
      response.status(HttpStatus.SERVICE_UNAVAILABLE);
      return {
        status: 'unavailable',
        database: 'down',
        timestamp: new Date().toISOString(),
      };
    }

    return { status: 'ok', database: 'up', timestamp: new Date().toISOString() };
  }
}
