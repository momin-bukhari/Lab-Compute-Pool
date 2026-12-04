/**
 * Environment for the unit-test project.
 *
 * The unit suites never touch a database, but several modules read configuration
 * at import time, so the process needs a valid environment or the module
 * validator would reject the import. These values are deliberately fake: no
 * connection is ever opened.
 *
 * Existing values win, so running the suite inside an environment that already
 * defines these variables (CI) is not overwritten.
 */
// class-validator and class-transformer read design-time metadata that the
// decorators emit, and that metadata is only available once reflect-metadata
// has been imported. The Nest bootstrap imports it in production; tests must do
// the same before any DTO module is loaded.
import 'reflect-metadata';

process.env.NODE_ENV ??= 'test';
process.env.PORT ??= '3000';
process.env.DATABASE_URL ??= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.JWT_SECRET ??= 'unit_test_secret_that_is_definitely_long_enough';
process.env.JWT_EXPIRES_IN ??= '15m';
process.env.CORS_ORIGIN ??= 'http://localhost:5173';
process.env.WORKER_TOKEN_PEPPER ??= 'unit_test_worker_pepper_value';
