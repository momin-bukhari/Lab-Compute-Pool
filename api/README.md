# Lab Compute Pool: Job API

The central backend of the Lab Compute Pool. It accepts student job submissions,
hands them to distributed Go worker agents running on idle lab machines, and
stores their logs and results. PostgreSQL serves as both the primary datastore
and the job queue; there is no separate message broker.

The backend is one NestJS process composed of five modules:

| Module    | Responsibility                                                    |
| --------- | ----------------------------------------------------------------- |
| `auth`    | Dashboard sessions, JWT issuance, role checks.                    |
| `jobs`    | Student submission, listing, detail, log streaming, cancellation. |
| `workers` | The worker-facing plane and the transactional queue.              |
| `admin`   | Worker approval and revocation, image allow-list.                 |
| `health`  | Liveness and readiness probes.                                    |

The full request and response contract is in
[`docs/API_CONTRACT.md`](../docs/API_CONTRACT.md). The schema is described in
[`docs/LabComputePool_Database_Schema.md`](../docs/LabComputePool_Database_Schema.md).

## Prerequisites

- Node.js 22 LTS or newer.
- PostgreSQL 16 (locally, or through the Docker Compose stack below).
- npm.

## Installation

```bash
cd api
npm install
```

If your shell exports `NODE_ENV=production`, `npm install` omits dev
dependencies. Use `npm install --include=dev` in that case, or the test and lint
tooling will be missing.

## Environment configuration

Copy the example file and adjust it if needed:

```bash
cp .env.example .env
```

| Variable                                            | Purpose                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `NODE_ENV`                                          | `development`, `test` or `production`. Production rejects placeholder secrets.       |
| `PORT`                                              | Listening port (default 3000).                                                       |
| `DATABASE_URL`                                      | PostgreSQL connection string.                                                        |
| `TEST_DATABASE_URL`                                 | Separate database for integration tests. Its name must contain `test`.               |
| `JWT_SECRET`                                        | Signing secret, at least 32 characters.                                              |
| `JWT_EXPIRES_IN`                                    | Access token lifetime, for example `15m`.                                            |
| `CORS_ORIGIN`                                       | Comma-separated allowed browser origins.                                             |
| `WORKER_TOKEN_PEPPER`                               | Server-side secret mixed into every worker token hash.                               |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`           | Development administrator.                                                           |
| `SEED_STUDENT_EMAIL`, `SEED_STUDENT_PASSWORD`       | Development student.                                                                 |
| `DEV_WORKER_ID`, `DEV_WORKER_TOKEN`, `DEV_WORKER_*` | The development worker the seed registers. The Go worker connects with these values. |

`.env` is git-ignored. The example file contains development placeholders only;
the application refuses to start in production if they are still present.

## Database setup

With a local PostgreSQL 16:

```bash
createdb labpool
npm run prisma:migrate      # apply migrations (development)
npm run prisma:generate     # generate the Prisma client
npm run db:seed             # create development accounts, worker and images
```

`db:seed` is idempotent: running it repeatedly refreshes the development rows
without duplicating them, and it never re-approves a worker an operator revoked.

### Migration commands

| Command                  | Effect                                                              |
| ------------------------ | ------------------------------------------------------------------- |
| `npm run prisma:migrate` | Create and apply a migration from the current schema (development). |
| `npm run prisma:deploy`  | Apply existing migrations only (deployment, CI).                    |
| `npm run prisma:status`  | Show applied and pending migrations.                                |
| `npm run prisma:studio`  | Open Prisma Studio.                                                 |

The migrations apply cleanly to an empty database.

## Running the server

```bash
npm run start:dev     # ts-node, reloads on change
npm run build         # compile to dist/
npm start             # run the compiled build
```

The API listens on `http://localhost:3000`. `GET /health/ready` reports readiness,
including the database connection.

## Testing

```bash
npm run typecheck          # tsc --noEmit
npm run lint               # ESLint
npm run format:check       # Prettier check
npm test                   # unit + integration
npm run test:unit          # unit only, no database needed
npm run test:integration   # requires TEST_DATABASE_URL
```

The unit suites cover pure logic: job resource validation, worker token hashing,
log-line truncation and timestamp clamping, image reference resolution, ownership
rules, environment validation, and the error envelope.

The integration suites run against a real PostgreSQL database and cover the
behaviours that cannot be faked:

- authentication, including disabled accounts and immediate session revocation;
- the worker lifecycle (heartbeat, claim, lease renewal, log ingestion, completion);
- **concurrent claiming**: two workers race for one job and exactly one wins,
  which exercises `FOR UPDATE SKIP LOCKED` against real row locks;
- the end-to-end smoke sequence: submit, claim, log, complete, read back, and deny
  a second student.

To run the integration suites, create a test database and set `TEST_DATABASE_URL`:

```bash
createdb labpool_test
DATABASE_URL=postgresql://labpool:labpool_dev@localhost:5432/labpool_test \
  npm run prisma:deploy
TEST_DATABASE_URL=postgresql://labpool:labpool_dev@localhost:5432/labpool_test \
  npm run test:integration
```

The suites truncate the test database between cases, so `TEST_DATABASE_URL` must
point at a disposable database. The harness refuses to run unless the database
name contains `test`.

## Endpoints

See [`docs/API_CONTRACT.md`](../docs/API_CONTRACT.md) for full request and
response bodies.

| Group   | Endpoints                                                                                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth    | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`                                                                                                                               |
| Jobs    | `POST /jobs`, `GET /jobs`, `GET /jobs/:id`, `GET /jobs/:id/logs` (SSE), `GET /jobs/:id/logs/history`, `POST /jobs/:id/cancel`                                                         |
| Workers | `POST /workers/:id/claim`, `POST /workers/:id/heartbeat`, `POST /workers/:id/jobs/:jobId/heartbeat`, `POST /workers/:id/jobs/:jobId/events`, `POST /workers/:id/jobs/:jobId/complete` |
| Admin   | `GET /workers`, `POST /workers/:id/approve`, `POST /workers/:id/revoke`, `GET /images`, `POST /images`, `PATCH /images/:id`                                                           |
| Health  | `GET /health`, `GET /health/ready`                                                                                                                                                    |

## Connecting the existing Go worker

The seed registers an approved worker with a known id and token. Start the worker
with matching environment variables; no change to the worker is required:

```bash
API_URL=http://localhost:3000 \
WORKER_ID=11111111-1111-4111-8111-111111111111 \
WORKER_TOKEN=dev-worker-token-change-me \
go run ./cmd/worker
```

The worker polls for a job every five seconds, streams container output,
renews its lease every five seconds, and reports completion. Against the seeded
database it will claim any queued job you submit.

## Docker Compose

The repository's `deploy/compose.local.yml` runs PostgreSQL 16 and this API:

```bash
docker compose -f deploy/compose.local.yml up --build
```

It applies migrations and seeds through a one-off `migrate` service, then starts
the API once the database is healthy. The worker team's mock-API demonstration is
available behind a profile:

```bash
docker compose -f deploy/compose.local.yml --profile worker up --build
```

PostgreSQL is bound to the loopback interface only.

## Project layout

```
api/
  prisma/
    schema.prisma          # tables, enums, indexes
    migrations/            # applied in order; includes CHECK constraints and the partial queue index
    seed.ts                # idempotent development seed
  src/
    main.ts                # bootstrap: helmet, CORS, body limits, validation, error filter
    app.module.ts          # module wiring
    config/                # typed configuration and environment validation
    database/              # Prisma service
    common/                # guards, decorators, filters, security helpers, types
    auth/                  # login, sessions, JWT strategy, Argon2id
    jobs/                  # submission, listing, logs, SSE, cancellation
    workers/               # claim, heartbeat, lease, events, completion
    admin/                 # worker approval/revocation, images
    health/                # probes
  test/
    setup/                 # per-project Jest environment
    integration/           # harness, fixtures, concurrency and smoke suites
    auth/ jobs/ workers/   # integration and unit suites
```

## Notes and limitations

- There is no input archive and no output relay yet. The current Go worker
  contract supports neither, so submission is command-only. Both are deferred to
  M2.
- A running job cannot be cancelled. Cancellation of running work needs a
  cancellation command delivered through the worker heartbeat, which lands in M3.
  The API returns `409` rather than pretending a container stopped.
- The lease reaper, retry-on-lease-lapse, fair-share admission, digest-pinned
  enforcement, and the 30-day log purge are deferred to later milestones; the
  schema and the centralised claim logic are already structured for them.
