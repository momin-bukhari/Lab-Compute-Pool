import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter';
import { PrismaService } from '../../src/database/prisma.service';
import { LEASE_REAPER_INTERVAL } from '../../src/workers/lease-reaper.service';

/**
 * Test harness for the PostgreSQL integration suites.
 *
 * Each suite gets a real Nest application wired exactly as `src/main.ts` wires
 * it (same global validation pipe, same exception filter), backed by the
 * dedicated test database. The harness deliberately does not mock the database:
 * the properties under test, notably `FOR UPDATE SKIP LOCKED`, only exist at the
 * PostgreSQL level and a fake would prove nothing.
 */

/** True when TEST_DATABASE_URL is configured, i.e. the suites can run. */
export function hasTestDatabase(): boolean {
  return Boolean(process.env.TEST_DATABASE_URL);
}

/** Message printed by a suite that is skipped for lack of a test database. */
export const SKIP_REASON =
  'TEST_DATABASE_URL is not set. Start PostgreSQL and set it in api/.env, then rerun ' +
  '`npm run test:integration`.';

export interface Harness {
  app: INestApplication;
  prisma: PrismaService;
}

/**
 * Boots a Nest application for an integration test.
 *
 * `bufferLogs` is left off so a failing test prints the API's own log, which is
 * usually the fastest path to the cause.
 */
export async function createHarness(): Promise<Harness> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
      validateCustomDecorators: true,
      stopAtFirstError: false,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter(true));
  await app.init();
  // Expired leases are fixtures in several suites. Sweep explicitly so a timer
  // cannot alter them between setup and the assertions.
  app.get(SchedulerRegistry).deleteInterval(LEASE_REAPER_INTERVAL);

  const prisma = app.get(PrismaService);
  return { app, prisma };
}

/**
 * Empties every table before a suite runs.
 *
 * TRUNCATE with CASCADE and RESTART IDENTITY is used instead of per-table
 * DELETEs because it is a single statement, it resets sequences, and it does not
 * care about foreign-key order. Only the test database is ever passed here; the
 * suite refuses to run otherwise.
 */
export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      job_events,
      job_leases,
      job_attempts,
      jobs,
      images,
      worker_heartbeats,
      workers,
      sessions,
      users
    RESTART IDENTITY CASCADE
  `);
}

/**
 * Fails fast if a suite is pointed at what looks like a real database.
 *
 * The reset function truncates everything, so an accidental DATABASE_URL
 * pointing at development or production data would be destructive. Requiring
 * the word "test" in the database name is a cheap, reliable guard.
 */
export function assertTestDatabase(): void {
  const url = process.env.TEST_DATABASE_URL ?? '';
  if (!/test/i.test(url)) {
    throw new Error(
      'Refusing to run destructive integration tests: TEST_DATABASE_URL must point at a ' +
        'database whose name contains "test".',
    );
  }
}
