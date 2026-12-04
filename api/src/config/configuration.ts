import { registerAs } from '@nestjs/config';
import { NodeEnvironment, parseDurationToSeconds } from './env.validation';

/**
 * Typed, read-only view of the configuration the application uses.
 *
 * Controllers and services depend on this shape rather than on `process.env`, so
 * that configuration parsing happens exactly once and every consumer reads the
 * same parsed value. Nothing here is a secret that must be logged: the JWT
 * secret, the database URL and the worker pepper are deliberately kept out of
 * the parts of the object that get printed (see `describeConfiguration`).
 */
export interface AppConfiguration {
  nodeEnv: NodeEnvironment;
  isProduction: boolean;
  isTest: boolean;
  port: number;
  databaseUrl: string;
  jwt: {
    secret: string;
    /** Access token lifetime in seconds, used for `expires_in` and session rows. */
    expiresInSeconds: number;
  };
  corsOrigins: string[];
  workerTokenPepper: string;
}

/**
 * Token under which the typed configuration is registered.
 *
 * Using `registerAs` gives the module a well-known token, so feature modules write
 * `@Inject(configuration.KEY)` and receive the typed object rather than a loosely
 * typed `ConfigService.get('jwt.secret')` string path that the compiler cannot
 * check.
 *
 * The factory receives the validated environment, so it can assume every required
 * value is present and well formed.
 */
const configuration = registerAs('app', (): AppConfiguration => {
  const env = process.env;
  const nodeEnv = (env.NODE_ENV as NodeEnvironment | undefined) ?? NodeEnvironment.Development;
  const corsOrigin = env.CORS_ORIGIN?.trim() ?? '';

  return {
    nodeEnv,
    isProduction: nodeEnv === NodeEnvironment.Production,
    isTest: nodeEnv === NodeEnvironment.Test,
    port: Number(env.PORT ?? 3000),
    databaseUrl: env.DATABASE_URL ?? '',
    jwt: {
      secret: env.JWT_SECRET ?? '',
      expiresInSeconds: parseDurationToSeconds(env.JWT_EXPIRES_IN ?? '15m'),
    },
    // An empty CORS_ORIGIN yields an empty list, which the bootstrap translates
    // into "no cross-origin requests allowed". That is the safe default: the
    // dashboard is served from the same origin through Caddy in production.
    corsOrigins: corsOrigin
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    workerTokenPepper: env.WORKER_TOKEN_PEPPER ?? '',
  };
});

/**
 * Produces a log-safe summary of the active configuration.
 *
 * Only non-secret values are included. This is what the API prints at startup
 * so an operator can confirm which database and token lifetime are in use
 * without ever writing a credential to the log.
 */
export function describeConfiguration(config: AppConfiguration): Record<string, unknown> {
  return {
    nodeEnv: config.nodeEnv,
    port: config.port,
    jwtExpiresInSeconds: config.jwt.expiresInSeconds,
    corsOrigins: config.corsOrigins,
    databaseConfigured: config.databaseUrl.length > 0,
    workerPepperConfigured: config.workerTokenPepper.length > 0,
  };
}

export default configuration;
