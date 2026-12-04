import { ValidationPipe, Logger, VersioningType } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import configuration, { describeConfiguration } from './config/configuration';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
// Imported for its global Express request augmentation (request.user / request.worker).
import './common/types/express-request';

/**
 * Application bootstrap.
 *
 * Order matters here: configuration is read first so the rest of the setup can use
 * validated values, and the security middleware is installed before the router so
 * no route is ever reachable without it.
 */
async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Nest's default logger prints stack traces for anything unhandled; the global
    // exception filter already logs server errors in full, so this stays on for
    // local visibility but not for access logs.
    bufferLogs: false,
  });

  const config = app.get<ConfigType<typeof configuration>>(configuration.KEY);

  // ---------------------------------------------------------------------------
  // Security headers
  // ---------------------------------------------------------------------------
  // Helmet sets a conservative set of headers. `contentSecurityPolicy` is disabled
  // because this process serves JSON and Server-Sent Events only; the dashboard is
  // a separate static application served by Caddy, so a strict CSP here would have
  // nothing to protect and could break SSE buffering in some proxies.
  // `crossOriginResourcePolicy` is relaxed to allow the dashboard origin to read
  // responses when CORS is enabled below.
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // ---------------------------------------------------------------------------
  // CORS
  // ---------------------------------------------------------------------------
  // Origins come from configuration and are never a wildcard. An empty list means
  // "same-origin only", which is the production default because Caddy serves the
  // dashboard from the same host.
  app.enableCors({
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  });

  // ---------------------------------------------------------------------------
  // Request body limits
  // ---------------------------------------------------------------------------
  // A log batch is the largest legitimate request at 64 KB. The limit is set above
  // that so validation can return a precise 413 with a readable message rather than
  // the body parser cutting the connection. JSON is the only accepted content type.
  app.useBodyParser('json', { limit: '1mb' });

  // ---------------------------------------------------------------------------
  // Global validation
  // ---------------------------------------------------------------------------
  // `whitelist` strips unknown properties, `forbidNonWhitelisted` rejects them
  // outright. Rejecting rather than stripping is deliberate: a client that sends a
  // misspelled field should be told, not silently ignored.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
      // Route params are strings by nature; converting them here would strip the
      // ParseUUIDPipe's ability to report a clear error.
      validateCustomDecorators: true,
      stopAtFirstError: false,
    }),
  );

  // ---------------------------------------------------------------------------
  // Error envelope
  // ---------------------------------------------------------------------------
  // Stack traces are attached to 500 responses only outside production.
  app.useGlobalFilters(new AllExceptionsFilter(!config.isProduction));

  // ---------------------------------------------------------------------------
  // Proxy and shutdown
  // ---------------------------------------------------------------------------
  // Trust the reverse proxy (Caddy) so client addresses in logs and rate limiting
  // are the real ones rather than the proxy's.
  app.set('trust proxy', 1);

  // Enables `OnModuleDestroy`, which closes the Prisma pool on SIGTERM. Without
  // this a container stop leaves PostgreSQL connections open until they time out.
  app.enableShutdownHooks();

  // API versioning is not enabled yet. The worker contract has no version prefix,
  // and adding one would break the existing Go client, so routes stay as they are.
  void VersioningType;

  await app.listen(config.port, '0.0.0.0');

  logger.log(`Lab Compute Pool API listening on port ${config.port}`);
  logger.log(`Configuration: ${JSON.stringify(describeConfiguration(config))}`);
}

// A rejected bootstrap must terminate the process: continuing with a half-started
// application would leave a container running but unusable.
bootstrap().catch((error: unknown) => {
  const logger = new Logger('Bootstrap');
  logger.error('Application failed to start', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
