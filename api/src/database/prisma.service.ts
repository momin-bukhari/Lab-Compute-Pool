import { PrismaClient } from '@prisma/client';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

/**
 * Single Prisma client for the whole application.
 *
 * NestJS instantiates providers as singletons, so there is exactly one
 * connection pool for the process. Creating a client per request would exhaust
 * PostgreSQL connections under the workers' five-second polling load.
 *
 * The service connects explicitly at module init rather than lazily on first
 * query. That turns a wrong DATABASE_URL into a startup failure with a clear
 * message instead of a confusing 500 on the first request.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('Connected to PostgreSQL');
  }

  /**
   * Closes the pool on shutdown so `docker stop` and test teardown do not leave
   * connections behind. Prisma's `$disconnect` is idempotent.
   */
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.logger.log('Disconnected from PostgreSQL');
  }

  /**
   * Lightweight liveness probe used by the health endpoint.
   *
   * A bare `SELECT 1` verifies that the pool can still hand out a working
   * connection, which is stricter than checking a cached flag.
   */
  async isHealthy(): Promise<boolean> {
    try {
      await this.$queryRaw`SELECT 1`;
      return true;
    } catch (error) {
      this.logger.error('Database health check failed', error as Error);
      return false;
    }
  }
}
