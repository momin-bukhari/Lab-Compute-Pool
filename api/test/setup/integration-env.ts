/**
 * Environment for the integration-test project.
 *
 * The suites run against a dedicated PostgreSQL database supplied by
 * TEST_DATABASE_URL. Pointing DATABASE_URL at the same database is intentional:
 * the application under test constructs its Prisma client from DATABASE_URL, and
 * the tests must exercise exactly that client.
 *
 * A missing TEST_DATABASE_URL is not an error here; each suite checks for it and
 * skips itself with a clear message. That keeps `npm test` usable on a machine
 * without PostgreSQL while still failing loudly when a suite is expected to run.
 */
process.env.NODE_ENV = 'test';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (testDatabaseUrl) {
  process.env.DATABASE_URL = testDatabaseUrl;
} else {
  /**
   * A placeholder, so the module graph can be imported without a database.
   *
   * The application validates its environment when `AppModule` is imported, and
   * the suites import `AppModule` at the top of the file. Without a
   * `DATABASE_URL` the validation throws during that import, which kills the
   * whole Jest project before any suite has a chance to check whether it is
   * supposed to run.
   *
   * The placeholder is never connected to: every suite calls
   * `hasTestDatabase()` first and skips itself when `TEST_DATABASE_URL` is
   * absent, and the harness is only created after that check.
   */
  process.env.DATABASE_URL ??= 'postgresql://unused:unused@127.0.0.1:5432/unused';
}

// Deterministic secrets so a token minted by a test helper verifies under the
// same configuration the application reads.
process.env.JWT_SECRET ??= 'integration_test_secret_that_is_definitely_long_enough';
process.env.JWT_EXPIRES_IN ??= '15m';
process.env.WORKER_TOKEN_PEPPER ??= 'integration_test_worker_pepper';
process.env.CORS_ORIGIN ??= 'http://localhost:5173';

// The suites perform many logins (one per authenticated scenario), far more than
// the ten-per-minute login limit allows. Rate limiting is switched off for the
// run and re-enabled only inside the dedicated rate-limit test.
process.env.THROTTLE_DISABLED = 'true';

// PORT is deliberately not set: the suites call `app.init()` without a listener,
// and the environment validator requires a real port (1 to 65535), so leaving it
// to the application default avoids a validation failure.
