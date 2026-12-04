import { INestApplication } from '@nestjs/common';
import { PrismaClient, UserRole } from '@prisma/client';
import { hash } from '@node-rs/argon2';
import request from 'supertest';
import { PrismaService } from '../../src/database/prisma.service';
import { hashWorkerToken } from '../../src/common/security/worker-token';

/**
 * Fixture builders shared by the integration suites.
 *
 * They write rows directly with Prisma rather than going through the API, so a
 * suite can start from an exact state (for example "one approved worker and one
 * queued job") without depending on the behaviour being tested to create it.
 */

/** Argon2id parameters matching PasswordService, kept cheap for tests. */
const TEST_ARGON2_OPTIONS = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const TEST_WORKER_TOKEN = 'integration-worker-token';
export const TEST_PASSWORD = 'integration_test_password';

/** Creates a student or admin account and returns its id. */
export async function createUser(
  prisma: PrismaClient,
  options: {
    email: string;
    role?: UserRole;
    password?: string;
    disabledAt?: Date | null;
  },
): Promise<string> {
  const passwordHash = await hash(options.password ?? TEST_PASSWORD, TEST_ARGON2_OPTIONS);
  const user = await prisma.user.create({
    data: {
      email: options.email.trim().toLowerCase(),
      displayName: options.email,
      passwordHash,
      role: options.role ?? UserRole.STUDENT,
      disabledAt: options.disabledAt ?? null,
    },
    select: { id: true },
  });
  return user.id;
}

/** Creates an allow-listed image and returns its id. */
export async function createImage(
  prisma: PrismaClient,
  options: { name?: string; digest?: string | null } = {},
): Promise<string> {
  const image = await prisma.image.create({
    data: {
      name: options.name ?? 'alpine:3',
      digest: options.digest ?? null,
      status: 'ALLOWLISTED',
    },
    select: { id: true },
  });
  return image.id;
}

/** Creates a worker with a known id and token, returning both. */
export async function createWorker(
  prisma: PrismaClient,
  options: {
    id?: string;
    hostname?: string;
    token?: string;
    approvalStatus?: 'PENDING' | 'APPROVED' | 'REVOKED';
  } = {},
): Promise<{ id: string; token: string }> {
  const token = options.token ?? TEST_WORKER_TOKEN;
  const pepper = process.env.WORKER_TOKEN_PEPPER ?? '';
  const approvalStatus = options.approvalStatus ?? 'APPROVED';

  const worker = await prisma.worker.create({
    data: {
      ...(options.id ? { id: options.id } : {}),
      hostname: options.hostname ?? `worker-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      tokenHash: hashWorkerToken(token, pepper),
      approvalStatus,
      runtimeStatus: approvalStatus === 'APPROVED' ? 'IDLE' : 'OFFLINE',
      isIdle: approvalStatus !== 'REVOKED',
      cpuTotal: 4,
      memTotal: 16_384,
      ...(approvalStatus === 'REVOKED' ? { revokedAt: new Date() } : {}),
    },
    select: { id: true },
  });

  return { id: worker.id, token };
}

/** Creates a queued job owned by `userId` on `imageId`. */
export async function createQueuedJob(
  prisma: PrismaClient,
  options: {
    userId: string;
    imageId: string;
    command?: string[];
    cpu?: number;
    memoryMb?: number;
    timeoutS?: number;
    priority?: number;
  },
): Promise<string> {
  const job = await prisma.job.create({
    data: {
      userId: options.userId,
      imageId: options.imageId,
      command: options.command ?? ['sh', '-c', 'echo hello'],
      cpu: options.cpu ?? 1,
      memoryMb: options.memoryMb ?? 512,
      timeoutS: options.timeoutS ?? 300,
      priority: options.priority ?? 0,
      status: 'QUEUED',
    },
    select: { id: true },
  });
  return job.id;
}

/**
 * Logs a user in through the real endpoint and returns the access token.
 *
 * Using the endpoint rather than minting a token by hand means the suite
 * exercises the session row, the signing configuration and the strategy that
 * every later request depends on.
 */
export async function loginAs(
  app: INestApplication,
  email: string,
  password: string = TEST_PASSWORD,
): Promise<string> {
  const response = await request(app.getHttpServer()).post('/auth/login').send({ email, password });
  return response.body.access_token as string;
}

/** Re-exported so suites can import supertest and the fixtures from one place. */
export { request };

/** Reads a row's status with a fresh query, bypassing any cached entity. */
export async function jobStatusOf(prisma: PrismaService, jobId: string): Promise<string> {
  const job = await prisma.job.findUniqueOrThrow({
    where: { id: jobId },
    select: { status: true },
  });
  return job.status;
}
