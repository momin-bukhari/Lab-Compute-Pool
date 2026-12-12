/**
 * Repeatable development seed.
 *
 * Creates or updates:
 *   - one development administrator,
 *   - one development student,
 *   - one approved development worker whose token matches what the existing Go
 *     worker is configured with,
 *   - at least one approved Docker image.
 *
 * Idempotency rules:
 *   - Rows are matched on their natural key (user email, worker id, image name).
 *   - `upsert` is used where the row should exist in a known state.
 *   - Passwords are only hashed when the account is first created.
 *   - A worker that was revoked by an operator is left revoked. Re-running a seed
 *     must never silently re-approve a machine that was deliberately disabled.
 *
 * Safety: the script refuses to run in production unless
 * `ALLOW_SEED_IN_PRODUCTION=true` is set, so it cannot be used to plant a known
 * development account on a real deployment.
 */
import { ImageStatus, Prisma, PrismaClient, UserRole } from '@prisma/client';
import { hash } from '@node-rs/argon2';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hashWorkerToken } from '../src/common/security/worker-token';

/**
 * Loads `.env` before Prisma reads DATABASE_URL.
 *
 * `prisma db seed` and a bare `ts-node prisma/seed.ts` do not load the environment
 * file, and Prisma only reads the URL it is given. Parsing the file here keeps the
 * seed runnable on its own without adding a dotenv dependency.
 *
 * Existing process environment values win, so a container or a CI job can still
 * override any entry.
 */
function loadEnvironmentFile(): void {
  const candidatePaths = [resolve(process.cwd(), '.env'), resolve(process.cwd(), 'api/.env')];
  const envPath = candidatePaths.find((path) => existsSync(path));
  if (!envPath) {
    return;
  }

  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    // Values are taken verbatim, which is correct for the file's own syntax: the
    // example file deliberately contains no quoting or interpolation.
    const value = line.slice(separator + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvironmentFile();

const prisma = new PrismaClient();

/** Development fallbacks. They are obviously not production credentials. */
const DEFAULTS = {
  adminEmail: 'admin@labpool.local',
  adminPassword: 'admin_dev_password',
  studentEmail: 'student@labpool.local',
  studentPassword: 'student_dev_password',
  workerId: '11111111-1111-4111-8111-111111111111',
  workerToken: 'dev-worker-token-change-me',
  workerHostname: 'local-worker',
  workerCpuTotal: 4,
  workerMemTotal: 16384,
  /**
   * Fallback pepper for the worker-token HMAC.
   *
   * It must be the same value the API verifies with, or the seeded worker's
   * token hash can never be verified and every worker request is rejected with
   * 401. The API's own development value is therefore used here rather than a
   * private one: see deploy/compose.local.yml (the `x-worker-token-pepper`
   * anchor) and api/.env.example. It carries the `_replace_in_production`
   * marker on purpose, because the application refuses to start in production
   * with any pepper containing `change_me`.
   */
  pepper: 'local_development_worker_pepper_replace_in_production',
  /** Matches the canned job in worker/cmd/mockapi/main.go. */
  imageName: 'alpine:3',
} as const;

/** Argon2id parameters matching PasswordService. */
const ARGON2_OPTIONS = {
  algorithm: 2, // Algorithm.Argon2id
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

class SeedConfigurationError extends Error {}

async function main(): Promise<void> {
  const isProduction = process.env.NODE_ENV === 'production';

  if (isProduction && process.env.ALLOW_SEED_IN_PRODUCTION !== 'true') {
    throw new SeedConfigurationError(
      'Refusing to seed a production database. Set ALLOW_SEED_IN_PRODUCTION=true to override.',
    );
  }

  // In production the override is not enough on its own: the fallback values
  // below are published in the repository, so seeding with them would create a
  // known administrator and worker on a real deployment. Every credential must be
  // supplied explicitly instead of silently inheriting a development default.
  if (isProduction) {
    assertProductionCredentialsProvided();
  }

  const adminEmail = normalise(process.env.SEED_ADMIN_EMAIL ?? DEFAULTS.adminEmail);
  const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? DEFAULTS.adminPassword;
  const studentEmail = normalise(process.env.SEED_STUDENT_EMAIL ?? DEFAULTS.studentEmail);
  const studentPassword = process.env.SEED_STUDENT_PASSWORD ?? DEFAULTS.studentPassword;
  const workerId = process.env.DEV_WORKER_ID ?? DEFAULTS.workerId;
  const workerToken = process.env.DEV_WORKER_TOKEN ?? DEFAULTS.workerToken;
  const workerHostname = process.env.DEV_WORKER_HOSTNAME ?? DEFAULTS.workerHostname;
  const workerCpuTotal = Number(process.env.DEV_WORKER_CPU_TOTAL ?? DEFAULTS.workerCpuTotal);
  const workerMemTotal = Number(process.env.DEV_WORKER_MEM_TOTAL ?? DEFAULTS.workerMemTotal);
  const pepper = process.env.WORKER_TOKEN_PEPPER ?? DEFAULTS.pepper;

  // The API parses the worker id out of every worker route with
  // ParseUUIDPipe({ version: '4' }), so only a version 4 UUID is usable. The
  // check here is the same rule, and it is case-insensitive like the API's.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workerId)) {
    throw new SeedConfigurationError('DEV_WORKER_ID must be a UUID v4.');
  }

  if (adminEmail === studentEmail) {
    throw new SeedConfigurationError('SEED_ADMIN_EMAIL and SEED_STUDENT_EMAIL must be distinct.');
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------
  const admin = await upsertUser({
    email: adminEmail,
    password: adminPassword,
    displayName: 'Development Administrator',
    role: UserRole.ADMIN,
  });

  const student = await upsertUser({
    email: studentEmail,
    password: studentPassword,
    displayName: 'Development Student',
    role: UserRole.STUDENT,
  });

  // -------------------------------------------------------------------------
  // Worker
  // -------------------------------------------------------------------------
  // The token is hashed with the same HMAC the guard uses, so the existing Go
  // worker authenticates with its plain WORKER_TOKEN value unchanged.
  const tokenHash = hashWorkerToken(workerToken, pepper);

  const existingWorker = await prisma.worker.findUnique({ where: { id: workerId } });

  if (!existingWorker) {
    await prisma.worker.create({
      data: {
        id: workerId,
        hostname: workerHostname,
        tokenHash,
        approvalStatus: 'APPROVED',
        runtimeStatus: 'IDLE',
        agentVersion: 'dev-seed',
        cpuTotal: workerCpuTotal,
        memTotal: workerMemTotal,
        isIdle: true,
      },
    });
    console.log(`  created worker ${workerId} as APPROVED`);
  } else {
    // Refresh the token hash so a rotated DEV_WORKER_TOKEN or pepper takes effect,
    // but never change the approval status: an operator's revocation must survive
    // a re-seed.
    await prisma.worker.update({
      where: { id: workerId },
      data: {
        hostname: workerHostname,
        tokenHash,
        cpuTotal: workerCpuTotal,
        memTotal: workerMemTotal,
      },
    });
    console.log(
      `  refreshed worker ${workerId}; approval status left as ${existingWorker.approvalStatus}`,
    );
  }

  // -------------------------------------------------------------------------
  // Images
  // -------------------------------------------------------------------------
  // `upsert` on the unique name keeps this idempotent. A blocked image stays
  // blocked: the seed does not un-block anything an operator disabled.
  const existingImage = await prisma.image.findUnique({ where: { name: DEFAULTS.imageName } });
  if (existingImage) {
    console.log(`  image ${DEFAULTS.imageName} already present (${existingImage.status})`);
  } else {
    await prisma.image.create({
      data: {
        name: DEFAULTS.imageName,
        digest: null,
        status: ImageStatus.ALLOWLISTED,
        addedBy: admin.id,
      },
    });
    console.log(`  created image ${DEFAULTS.imageName} as ALLOWLISTED`);
  }

  // A second image so tests and demos can distinguish "approved" from "blocked".
  const blockedName = 'busybox:1.36';
  const existingBlocked = await prisma.image.findUnique({ where: { name: blockedName } });
  if (!existingBlocked) {
    await prisma.image.create({
      data: {
        name: blockedName,
        digest: null,
        status: ImageStatus.BLOCKED,
        addedBy: admin.id,
      },
    });
    console.log(`  created image ${blockedName} as BLOCKED`);
  }

  console.log(
    [
      '',
      'Seed complete.',
      `  admin:   ${admin.email}`,
      `  student: ${student.email} (${student.id})`,
      `  worker:  ${workerId}`,
      '',
      'Connect the Go worker using the configured worker credentials and API URL.',
      '',
    ].join('\n'),
  );
}

/**
 * Requires every seeded credential to be a real value in production.
 *
 * The development fallbacks exist so a fresh clone can seed immediately, but they
 * are committed to the repository and therefore not secrets. Allowing them to
 * stand in for production values, even behind `ALLOW_SEED_IN_PRODUCTION`, would
 * create an administrator account and a worker token that anyone with the
 * repository already knows. This check fails fast instead.
 *
 * Two failures are caught per variable: it is missing entirely, or it is present
 * but equal to the published development default (which is what a copied
 * `.env.example` produces).
 *
 * Only variable names are ever printed, never the values, so a secret cannot leak
 * into a build log.
 */
function assertProductionCredentialsProvided(): void {
  const productionValues: Record<string, string> = {
    SEED_ADMIN_EMAIL: DEFAULTS.adminEmail,
    SEED_ADMIN_PASSWORD: DEFAULTS.adminPassword,
    SEED_STUDENT_EMAIL: DEFAULTS.studentEmail,
    SEED_STUDENT_PASSWORD: DEFAULTS.studentPassword,
    DEV_WORKER_ID: DEFAULTS.workerId,
    DEV_WORKER_TOKEN: DEFAULTS.workerToken,
    WORKER_TOKEN_PEPPER: DEFAULTS.pepper,
  };

  const problems: string[] = [];

  for (const [name, developmentDefault] of Object.entries(productionValues)) {
    const value = process.env[name];
    if (value === undefined || value.trim().length === 0) {
      problems.push(`${name} is not set`);
      continue;
    }
    // Compare only the credential-like values that have a published default. An
    // email address is not a secret, but seeding production with the development
    // mailbox is still almost certainly a mistake, so it is checked too.
    const configuredValue = value.trim();
    const checkedValue = name.endsWith('_EMAIL') ? normalise(value) : configuredValue;
    if (
      checkedValue === developmentDefault ||
      (name.endsWith('_PASSWORD') &&
        (checkedValue === DEFAULTS.adminPassword || checkedValue === DEFAULTS.studentPassword))
    ) {
      problems.push(`${name} is still the development default`);
    } else if (name === 'WORKER_TOKEN_PEPPER') {
      if (configuredValue.length < 16) {
        problems.push(`${name} must be at least 16 characters long`);
      } else if (configuredValue.includes('change_me')) {
        problems.push(`${name} is still a development placeholder`);
      }
    }
  }

  if (problems.length > 0) {
    throw new SeedConfigurationError(
      `Refusing to seed a production database with development fallback credentials:\n  - ${problems.join(
        '\n  - ',
      )}`,
    );
  }
}

/**
 * Creates a user when missing. For an existing user, refreshes the profile and
 * preserves the stored password and enabled status.
 */
async function upsertUser(input: {
  email: string;
  password: string;
  displayName: string;
  role: UserRole;
}): Promise<{ id: string; email: string }> {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });

  if (!existing) {
    const passwordHash = await hash(input.password, ARGON2_OPTIONS);
    const created = await prisma.user.create({
      data: {
        email: input.email,
        displayName: input.displayName,
        passwordHash,
        role: input.role,
      },
      select: { id: true, email: true },
    });
    console.log(`  created ${input.role.toLowerCase()} ${input.email}`);
    return created;
  }

  // A disabled account is not re-enabled by seeding: that is an operator decision.
  const updated = await prisma.user.update({
    where: { id: existing.id },
    data: {
      displayName: input.displayName,
      role: input.role,
    },
    select: { id: true, email: true },
  });

  console.log(`  user ${input.email} already exists; profile refreshed`);
  return updated;
}

function normalise(email: string): string {
  return email.trim().toLowerCase();
}

main()
  .finally(() => prisma.$disconnect())
  .catch((error: unknown) => {
    if (error instanceof SeedConfigurationError) {
      console.error('Seed failed:', error.message);
    } else if (error instanceof Prisma.PrismaClientKnownRequestError) {
      console.error(`Seed failed with Prisma error ${error.code}.`);
    } else if (error instanceof Prisma.PrismaClientInitializationError) {
      console.error(
        `Seed could not initialize the database (${error.errorCode ?? 'unknown error'}).`,
      );
    } else {
      console.error('Seed failed while preparing or writing the seed data.');
    }
    process.exitCode = 1;
  });
