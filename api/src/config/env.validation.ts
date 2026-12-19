import { plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

/**
 * Values that the development templates ship with. They make `npm run start:dev`
 * work out of the box, and they are exactly the values a production deployment
 * must replace. Startup refuses to continue in production if any of them is
 * still present, so a development secret can never silently become a production
 * secret.
 */
const DEVELOPMENT_JWT_SECRET_PREFIX = 'replace_with_a_secure_random_secret';
const DEVELOPMENT_JWT_SECRET_FALLBACK = 'local_development_jwt_secret';
const DEVELOPMENT_PEPPER_FALLBACK = 'change_me';
const DEVELOPMENT_PASSWORD_MARKERS = ['dev_password', 'change-me', 'changeme'];

export enum NodeEnvironment {
  Development = 'development',
  Test = 'test',
  Production = 'production',
}

/**
 * Validated shape of the process environment.
 *
 * Every field is required unless explicitly marked optional. The validation
 * runs once at startup, so the rest of the application can read typed values and
 * never has to ask "what if DATABASE_URL is missing?" at request time.
 */
export class EnvironmentVariables {
  @IsEnum(NodeEnvironment, {
    message: 'NODE_ENV must be one of: development, test, production',
  })
  NODE_ENV: NodeEnvironment = NodeEnvironment.Development;

  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3000;

  @IsString()
  @IsNotEmpty({ message: 'DATABASE_URL is required' })
  @Matches(/^postgres(ql)?:\/\//, {
    message: 'DATABASE_URL must be a postgresql:// connection string',
  })
  DATABASE_URL!: string;

  @IsString()
  @MinLength(32, { message: 'JWT_SECRET must be at least 32 characters long' })
  JWT_SECRET!: string;

  /**
   * Lifetime of an access token. Accepts the jsonwebtoken duration format
   * ("15m", "900s", "1h"). Read back as a number of seconds by configuration.ts.
   */
  @IsString()
  @Matches(/^\d+[smhd]?$/, {
    message: 'JWT_EXPIRES_IN must be a duration such as 15m, 900s or 1h',
  })
  JWT_EXPIRES_IN: string = '15m';

  /**
   * Comma-separated browser origins allowed to call the API. An empty value
   * disables cross-origin access, which is the safe default for an API that is
   * normally reached through the same origin via Caddy.
   */
  @IsString()
  @IsOptional()
  CORS_ORIGIN?: string;

  /**
   * Pepper mixed into the HMAC used to hash worker tokens. Required because a
   * worker token is a high-value credential: without a server-side secret, a
   * stolen database would let an attacker replay the stored hashes directly if
   * a naive hash such as SHA-256 were used.
   */
  @IsString()
  @MinLength(16, { message: 'WORKER_TOKEN_PEPPER must be at least 16 characters long' })
  WORKER_TOKEN_PEPPER!: string;

  @IsString()
  @IsOptional()
  SEED_ADMIN_EMAIL?: string;

  @IsString()
  @IsOptional()
  SEED_ADMIN_PASSWORD?: string;

  @IsString()
  @IsOptional()
  SEED_STUDENT_EMAIL?: string;

  @IsString()
  @IsOptional()
  SEED_STUDENT_PASSWORD?: string;

  @IsString()
  @IsOptional()
  DEV_WORKER_ID?: string;

  @IsString()
  @IsOptional()
  DEV_WORKER_TOKEN?: string;

  @IsString()
  @IsOptional()
  DEV_WORKER_HOSTNAME?: string;

  @IsString()
  @IsOptional()
  DEV_WORKER_CPU_TOTAL?: string;

  @IsString()
  @IsOptional()
  DEV_WORKER_MEM_TOTAL?: string;

  @IsString()
  @IsNotEmpty({ message: 'ARCHIVE_STORAGE_DIR must not be empty' })
  ARCHIVE_STORAGE_DIR: string = './storage/archives';
}

/**
 * Parses and validates the raw process environment.
 *
 * The function throws with a readable summary instead of returning a partially
 * filled object: a misconfigured process should stop at startup, not fail later
 * on the first request that happens to need the missing value.
 */
export function validateEnvironment(config: Record<string, unknown>): EnvironmentVariables {
  // `plainToInstance` applies the default values declared on the class before
  // validation, so an unset PORT becomes 3000 rather than an error.
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
    exposeDefaultValues: true,
  });

  const errors = validateSync(validated, {
    skipMissingProperties: false,
    whitelist: false,
  });

  if (errors.length > 0) {
    const details = errors
      .map((error) => Object.values(error.constraints ?? {}).join('; '))
      .filter((message) => message.length > 0)
      .join('\n  - ');
    throw new Error(`Invalid environment configuration:\n  - ${details}`);
  }

  if (validated.NODE_ENV === NodeEnvironment.Production) {
    assertNoDevelopmentSecrets(validated);
  }

  return validated;
}

/**
 * Rejects placeholder secrets when running in production.
 *
 * This is a deliberate hard stop. An accidentally deployed development secret is
 * worse than a failed deployment: it silently removes the security property the
 * secret was meant to provide.
 */
function assertNoDevelopmentSecrets(env: EnvironmentVariables): void {
  const problems: string[] = [];

  if (
    env.JWT_SECRET.startsWith(DEVELOPMENT_JWT_SECRET_PREFIX) ||
    env.JWT_SECRET.includes(DEVELOPMENT_JWT_SECRET_FALLBACK)
  ) {
    problems.push('JWT_SECRET is still the development placeholder');
  }

  if (env.WORKER_TOKEN_PEPPER.includes(DEVELOPMENT_PEPPER_FALLBACK)) {
    problems.push('WORKER_TOKEN_PEPPER is still a development placeholder');
  }

  for (const marker of DEVELOPMENT_PASSWORD_MARKERS) {
    if (env.SEED_ADMIN_PASSWORD?.includes(marker) || env.SEED_STUDENT_PASSWORD?.includes(marker)) {
      problems.push('A seed account password is still a development placeholder');
      break;
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Refusing to start in production with development credentials:\n  - ${problems.join('\n  - ')}`,
    );
  }
}

/**
 * Converts a duration string such as "15m" into seconds.
 *
 * jsonwebtoken accepts these strings directly, but the login response has to
 * report `expires_in` as a number of seconds, and the session row needs an
 * absolute expiry, so one canonical conversion keeps all three in agreement.
 */
export function parseDurationToSeconds(value: string): number {
  const match = /^(\d+)([smhd])?$/.exec(value.trim());
  if (!match) {
    throw new Error(`Cannot parse duration: ${value}`);
  }

  const amount = Number(match[1]);
  const unit = match[2] ?? 's';

  switch (unit) {
    case 's':
      return amount;
    case 'm':
      return amount * 60;
    case 'h':
      return amount * 60 * 60;
    case 'd':
      return amount * 24 * 60 * 60;
    default:
      throw new Error(`Cannot parse duration: ${value}`);
  }
}
