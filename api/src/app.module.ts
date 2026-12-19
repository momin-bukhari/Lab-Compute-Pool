import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ConfigurationModule } from './config/configuration.module';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { JobsModule } from './jobs/jobs.module';
import { WorkersModule } from './workers/workers.module';
import { AdminModule } from './admin/admin.module';
import { CatalogModule } from './catalog/catalog.module';
import { HealthModule } from './health/health.module';
import { RequestsModule } from './requests/requests.module';
import { ArchivesModule } from './archives/archives.module';

/**
 * Application root.
 *
 * The backend is one NestJS process composed of six bounded contexts, matching the
 * implementation plan's module map:
 *
 *   auth     - dashboard sessions and roles
 *   jobs     - student submission, listing, logs, cancel
 *   workers  - the worker-facing plane and the transactional queue
 *   admin    - worker approval and the image allow-list
 *   catalog  - read-only reference data for the student dashboard
 *   health   - container probes
 *
 * Configuration and the Prisma client are global, so feature modules do not list
 * them. Nothing here is deployed separately: the split is by responsibility, not by
 * process, which is what keeps the Postgres-as-queue design honest (DR-1).
 */
@Module({
  imports: [
    ConfigurationModule,
    DatabaseModule,
    ScheduleModule.forRoot(),
    // A global default rate limit protects every route. Individual routes tighten
    // it (login) or would relax it if a high-frequency worker route needed that.
    // The default is generous enough for a dashboard polling job status.
    //
    // `skipIf` exists only for the integration suite: it performs far more logins
    // than a human ever would, and the ten-per-minute login limit would otherwise
    // turn later logins in the same run into 429s. The guard is that skipping is
    // honoured only when NODE_ENV is exactly "test", so a stray variable on a real
    // deployment can never switch rate limiting off.
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 300,
        skipIf: () => process.env.NODE_ENV === 'test' && process.env.THROTTLE_DISABLED === 'true',
      },
    ]),
    AuthModule,
    JobsModule,
    WorkersModule,
    AdminModule,
    CatalogModule,
    HealthModule,
    RequestsModule,
    ArchivesModule,
  ],
  providers: [
    // Applied globally so no route can accidentally omit rate limiting.
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
