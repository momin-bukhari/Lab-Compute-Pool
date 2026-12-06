# Lab Compute Pool: NestJS Backend Plan

## 1. Purpose of this document

This document is a map of the backend, not a specification of its API. It exists
so a developer who did not write the code can answer three questions quickly:

- What does each file do?
- Which files call which other files?
- Where do I make a change for a given kind of task?

The request and response shapes are in `docs/API_CONTRACT.md`. The tables,
constraints and queue design are in `docs/LabComputePool_Database_Schema.md`. Setup, testing and
the run commands are in `api/README.md`. This file connects those three views into
one picture of the code.

## 2. What the backend is

The backend is one NestJS process. It is the only component that talks to
PostgreSQL. It serves two very different clients from the same codebase:

- **The dashboard** (students and administrators), over `/auth`, `/jobs` and the
  administrative routes, authenticated with a short-lived JWT.
- **The Go worker agent**, over `/workers/:id/...`, authenticated with a worker
  bearer token. Those five routes are fixed by `worker/internal/api/client.go`
  and must not change, because the worker is a separate, already-written component.

PostgreSQL is both the datastore and the job queue (architecture DR-1). There is no
Redis, no RabbitMQ, and no separate scheduler service. The queue is a table plus
one carefully written transaction using `FOR UPDATE SKIP LOCKED`.

## 3. Architectural principles

These principles explain why the files are split the way they are.

1. **Controller / service / repository split.** A controller handles HTTP only
   (status codes, parameter parsing, guards). A service holds business rules
   (ownership, state transitions, limit checks). A repository holds SQL and Prisma
   calls. For example, `jobs.controller.ts` never touches Prisma, and
   `jobs.repository.ts` never throws an HTTP exception.
2. **One module per bounded context.** `auth`, `jobs`, `workers`, `admin` and
   `health` are separate Nest modules. `workers` owns the queue because its actor
   and failure semantics differ from the student-facing `jobs` module.
3. **Configuration and the database client are global.** `ConfigurationModule`
   and `DatabaseModule` are `@Global()`, so feature modules do not repeat them in
   their import lists. Everything else is imported explicitly.
4. **Contract first for the worker.** The worker-facing types, status codes and
   field names are treated as immutable. Any internal change is shaped around
   them, never the reverse.
5. **Invariants live in two places.** Request DTOs produce a readable 400; database
   CHECK constraints guarantee the same rule cannot be bypassed. See
   `prisma/migrations/*_add_integrity_constraints`.
6. **Errors pass through one filter.** Every thrown error, from a guard, a service
   or Prisma, becomes the same JSON envelope in `all-exceptions.filter.ts`.

## 4. Request lifecycle at a glance

Every HTTP request follows the same path through the framework. Knowing this order
is what makes the file map readable, because it explains when each common file
runs.

```mermaid
flowchart TD
    REQ["HTTP request"] --> HELMET["helmet + CORS + body limit<br/>(main.ts)"]
    HELMET --> THROTTLE["ThrottlerGuard (global)<br/>(app.module.ts)"]
    THROTTLE --> VALID["ValidationPipe (global)<br/>whitelist + forbidNonWhitelisted<br/>(main.ts + DTO in dto/*.ts)"]
    VALID --> ROUTE["Router picks controller method<br/>(*.controller.ts)"]
    ROUTE --> GUARD{"Route guard<br/>(common/guards)"}
    GUARD -- reject --> FILTER
    GUARD -- allow --> HANDLER["Controller handler<br/>parses params, calls service"]
    HANDLER --> SVC["Service<br/>business rules"]
    SVC --> REPO["Repository<br/>Prisma / raw SQL"]
    REPO --> DB[("PostgreSQL")]
    DB --> REPO
    REPO --> SVC
    SVC --> HANDLER
    HANDLER --> RESP["JSON / 204 / SSE body"]
    SVC -- throws --> FILTER["AllExceptionsFilter<br/>one error envelope"]
    GUARD -- throws --> FILTER
    FILTER --> ERESP["JSON error body"]
```

Two things are worth noting from this diagram:

- **Validation runs before the route handler.** A DTO in `src/*/dto/` is therefore
  the first line of defence for job resource limits, worker payload shape and
  login input.
- **The exception filter is last.** No controller builds an error body by hand.

## 5. The three layers

The same three roles repeat in every feature module. Once you understand one
module, you understand the shape of the others.

| Layer      | File suffix       | May do                                                                    | Must not do                                   |
| ---------- | ----------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| Controller | `*.controller.ts` | Parse route params, attach guards, choose the HTTP status, call a service | Contain business rules or query the database  |
| Service    | `*.service.ts`    | Enforce ownership, state transitions, limits; orchestrate repositories    | Know about `Request`/`Response`, or build SQL |
| Repository | `*.repository.ts` | Prisma calls, raw SQL, transactions                                       | Throw HTTP exceptions or read configuration   |

`job-log-stream.service.ts` is the one deliberate exception to "services do not
return Observable streams": it is a service because it encapsulates the SSE
strategy, and the controller stays a thin wrapper around it.

## 6. Complete file inventory

All paths are relative to the repository root.

### Backend source (`api/src/`), 49 files

| Group     | Files                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bootstrap | `api/src/main.ts`, `api/src/app.module.ts`                                                                                                                                                                                                                                                                                                                                                                  |
| Config    | `api/src/config/configuration.ts`, `configuration.module.ts`, `env.validation.ts`, `job-limits.ts`                                                                                                                                                                                                                                                                                                          |
| Database  | `api/src/database/prisma.service.ts`, `database.module.ts`                                                                                                                                                                                                                                                                                                                                                  |
| Common    | `api/src/common/decorators/{current-user,roles}.decorator.ts`, `common/guards/{jwt-auth,roles,worker-auth,approved-worker-auth}.guard.ts`, `common/filters/all-exceptions.filter.ts`, `common/interceptors/response-envelope.interceptor.ts`, `common/security/worker-token.ts`, `common/exceptions/domain.exceptions.ts`, `common/types/{authenticated-user,error-response,express-request,pagination}.ts` |
| Auth      | `api/src/auth/{auth.module,auth.controller,auth.service,password.service}.ts`, `auth/strategies/jwt.strategy.ts`, `auth/dto/login.dto.ts`, `auth/exceptions/auth.exceptions.ts`, `auth/types/auth.types.ts`                                                                                                                                                                                                 |
| Jobs      | `api/src/jobs/{jobs.module,jobs.controller,jobs.service,jobs.repository,job-log-stream.service}.ts`, `jobs/dto/submit-job.dto.ts`, `jobs/types/job.types.ts`                                                                                                                                                                                                                                                |
| Workers   | `api/src/workers/{workers.module,workers.controller,workers.service,workers.repository}.ts`, `workers/dto/worker.dto.ts`                                                                                                                                                                                                                                                                                    |
| Admin     | `api/src/admin/{admin.module,admin.controller,admin.service,admin.repository}.ts`, `admin/dto/admin.dto.ts`                                                                                                                                                                                                                                                                                                 |
| Health    | `api/src/health/{health.module,health.controller}.ts`                                                                                                                                                                                                                                                                                                                                                       |

### Prisma (`api/prisma/`), 6 files

| File                                                                       | Purpose                                           |
| -------------------------------------------------------------------------- | ------------------------------------------------- |
| `prisma/schema.prisma`                                                     | Models, enums, relations, indexes, column mapping |
| `prisma/migrations/migration_lock.toml`                                    | Pins the migration provider to `postgresql`       |
| `prisma/migrations/20261202042002_init_schema/migration.sql`               | Tables, enums, indexes, foreign keys              |
| `prisma/migrations/20261202042042_add_integrity_constraints/migration.sql` | CHECK constraints and the partial queue index     |
| `prisma/migrations/20261202042716_add_event_timestamp_index/migration.sql` | Index for the log-retention purge                 |
| `prisma/seed.ts`                                                           | Idempotent development seed                       |

### Tests (`api/test/`), 15 files, 11 suites

| File                                                     | Kind        | Covers                                                                         |
| -------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------ |
| `test/setup/unit-env.ts`                                 | setup       | Environment for the unit project; imports `reflect-metadata`                   |
| `test/setup/integration-env.ts`                          | setup       | Points `DATABASE_URL` at `TEST_DATABASE_URL`; disables throttling for the run  |
| `test/integration/test-harness.ts`                       | helper      | Boots a real Nest app, truncates the test database, refuses non-test databases |
| `test/integration/fixtures.ts`                           | helper      | Builders for users, images, workers, queued jobs; real login helper            |
| `test/integration/claim-concurrency.integration.spec.ts` | integration | Two workers race for one job; `FOR UPDATE SKIP LOCKED`                         |
| `test/integration/smoke.integration.spec.ts`             | integration | The full submit-to-readable-result acceptance sequence                         |
| `test/integration/rate-limit.integration.spec.ts`        | integration | The login limit actually fires a 429                                           |
| `test/workers/worker-lifecycle.integration.spec.ts`      | integration | Auth, heartbeat, claim contract, lease renewal, events, completion             |
| `test/jobs/jobs.integration.spec.ts`                     | integration | Submission validation, listing, detail, ownership, cancellation                |
| `test/auth/auth.integration.spec.ts`                     | integration | Login, disabled accounts, logout revocation, role checks                       |
| `test/workers/worker-token.unit.spec.ts`                 | unit        | HMAC hashing, constant-time verify, bearer parsing                             |
| `test/workers/worker-helpers.unit.spec.ts`               | unit        | `truncateLine`, `clampTimestamp`                                               |
| `test/jobs/submit-job-validation.unit.spec.ts`           | unit        | DTO resource limits and unknown-field rejection                                |
| `test/domain/rules.unit.spec.ts`                         | unit        | Image reference, ownership rule, env validation, duration parsing              |
| `test/common/error-envelope.unit.spec.ts`                | unit        | Exception filter output for each exception family                              |

### Tooling and project files

| File                       | Purpose                                                  |
| -------------------------- | -------------------------------------------------------- |
| `api/package.json`         | Scripts, dependencies, pinned versions                   |
| `api/package-lock.json`    | Locked dependency tree; committed                        |
| `api/tsconfig.json`        | Strict compiler settings for editor, typecheck and tests |
| `api/tsconfig.build.json`  | Build-only config: `src` only, no tests                  |
| `api/jest.config.js`       | Two projects: `unit` and `integration`                   |
| `api/eslint.config.mjs`    | Flat ESLint config, type-aware rules                     |
| `api/.prettierrc`          | Formatting rules                                         |
| `api/.dockerignore`        | Keeps tests and tooling out of the image context         |
| `api/Dockerfile`           | Two-stage build image used by compose                    |
| `api/.env.example`         | Every variable, documented                               |
| `api/.gitignore`           | Ignores `node_modules`, `dist`, `coverage`, `.env`       |
| `deploy/compose.local.yml` | PostgreSQL + API, worker demo behind a profile           |

---

## 7. File-by-file reference

### 7.1 Bootstrap and wiring

#### `api/src/main.ts`

The process entry point. It does the ordering-sensitive setup that the tests do
not reproduce, which is why a separate end-to-end check against the real build was
run during verification.

Responsibility, in order:

1. Create the Nest application.
2. Read the typed configuration once.
3. Install `helmet` (CSP disabled because the API serves JSON and SSE only).
4. Enable CORS from `CORS_ORIGIN`, never a wildcard.
5. Apply a 1 MB JSON body limit, which is above the 64 KB log-batch cap so a
   slightly oversized batch gets a precise 413 rather than a cut connection.
6. Install the global `ValidationPipe` with `whitelist` and
   `forbidNonWhitelisted`, so an unknown field is an error, not a silent drop.
7. Install `AllExceptionsFilter`, with stack traces only outside production.
8. Trust the reverse proxy, enable shutdown hooks, and listen.

It also imports `common/types/express-request` for its side effect, so the
`request.worker` type augmentation is part of the program.

**Connects to:** `app.module.ts`, `config/configuration.ts`,
`common/filters/all-exceptions.filter.ts`, `common/types/express-request.ts`.

#### `api/src/app.module.ts`

The root module. It is the only file that knows the full set of feature modules.

It imports, in this order: `ConfigurationModule`, `DatabaseModule`,
`ThrottlerModule`, `AuthModule`, `JobsModule`, `WorkersModule`, `AdminModule`,
`HealthModule`. It registers `ThrottlerGuard` as a global `APP_GUARD` so no route
can accidentally skip rate limiting.

The throttler is configured with a 300 request per minute default, and a
test-only `skipIf` that is honoured only when `NODE_ENV` is exactly `test` and
`THROTTLE_DISABLED` is set. That guard exists so the escape hatch can never turn
off rate limiting on a real deployment.

**Connects to:** every feature module, `config/configuration.module.ts`,
`database/database.module.ts`.

### 7.2 Configuration

#### `api/src/config/env.validation.ts`

Defines `EnvironmentVariables` (a `class-validator` class) and
`validateEnvironment()`. It runs once at startup through `@nestjs/config`, so the
rest of the application can read typed values and never has to handle a missing
variable at request time.

It also contains the production guard: if `NODE_ENV` is `production` and any
placeholder secret from `.env.example` is still present, startup throws. That is
deliberate, because an accidentally deployed development secret removes the
security property the secret was meant to provide.

`parseDurationToSeconds()` lives here because three places must agree on token
lifetime: the signed token, the `expires_in` number in the login response, and the
session row's absolute expiry.

**Used by:** `configuration.module.ts`, `configuration.ts`, `prisma/seed.ts`
(indirectly), tests (`test/domain/rules.unit.spec.ts`).

#### `api/src/config/configuration.ts`

Registers a typed, read-only configuration object under the `app` token with
`registerAs`. Feature modules inject it with `@Inject(configuration.KEY)` and get a
typed object rather than a string path into `ConfigService`.

It also exports `describeConfiguration()`, a log-safe summary. That is the object
printed at startup, and it contains no secrets.

**Used by:** `main.ts`, `auth/auth.module.ts`, `auth/auth.service.ts`,
`auth/strategies/jwt.strategy.ts`, both worker guards.

#### `api/src/config/configuration.module.ts`

Wraps `ConfigModule.forRoot` with `isGlobal: true`, `cache: true` and the
`validateEnvironment` function, then loads the `configuration` factory. Putting
this in its own module keeps `app.module.ts` from knowing about `.env` file paths.

#### `api/src/config/job-limits.ts`

The single source of the numeric rules: CPU range, memory range, timeout range,
the retry budget, command length and argument count, the 15 s lease TTL, the
64 KB batch cap, the 8 KB line cap, the 5 MB per-job log cap, the truncation
marker text, the 30 day retention window, and the page-size bounds.

These numbers must match the CHECK constraints in the database and the tables in
`docs/API_CONTRACT.md`. Keeping them in one module is what stops them drifting.

**Used by:** `jobs/dto/submit-job.dto.ts`, `jobs/jobs.service.ts`,
`workers/dto/worker.dto.ts`, `workers/workers.service.ts`, `admin/admin.service.ts`.

### 7.3 Database

#### `api/src/database/prisma.service.ts`

A single `PrismaClient` subclass for the process, with `OnModuleInit` and
`OnModuleDestroy`. Nest providers are singletons, so this is the whole connection
pool. Creating a client per request would exhaust PostgreSQL connections under the
workers' polling load.

It connects explicitly at init so a wrong `DATABASE_URL` is a startup failure with
a clear message, not a confusing 500 on the first request. It also exposes
`isHealthy()` for the readiness probe.

**Used by:** `database.module.ts`, every repository, `health.controller.ts`,
`auth.service.ts`.

#### `api/src/database/database.module.ts`

A `@Global()` module that provides and exports `PrismaService`. Feature modules do
not need to import it, though they still keep their queries inside their own
repositories, so the schema is not reachable by accident from an unrelated
service.

### 7.4 Common

#### `api/src/common/guards/jwt-auth.guard.ts`

Extends `AuthGuard('jwt')`. It delegates to the `jwt` Passport strategy and
overrides `handleRequest` so every failure becomes the documented 401 envelope
rather than Passport's default body.

**Used by:** `jobs.controller.ts`, `auth.controller.ts`, `admin.controller.ts`.

#### `api/src/common/guards/roles.guard.ts`

Reads the roles declared with `@Roles(...)` via `Reflector` and rejects a caller
whose role is not in the list. Runs after `JwtAuthGuard`, so the request user is
guaranteed to exist. A handler with no `@Roles` metadata is allowed through, which
is the normal "any authenticated user" case.

**Used by:** `admin.controller.ts`.

#### `api/src/common/guards/worker-auth.guard.ts`

Implements the exact scheme the Go worker uses: the worker id is in the route, the
token is in `Authorization: Bearer`, the stored HMAC is compared in constant time,
and a revoked machine is refused. It does **not** require approval, because a newly
registered machine must be able to heartbeat so an administrator can see it and
approve it.

Every credential failure returns an identical 401, so the guard does not reveal
whether a worker id exists.

**Used by:** `workers.controller.ts` on heartbeat, job heartbeat, events, complete.

#### `api/src/common/guards/approved-worker-auth.guard.ts`

Extends `WorkerAuthGuard` and additionally requires `approvalStatus === 'APPROVED'`.
Used only on `claim`, the point where student code is handed to a machine. It has
an explicit constructor because Nest reads injection metadata from the concrete
class, and inherited metadata would silently lose the dependencies.

**Used by:** `workers.controller.ts` on `claim`.

#### `api/src/common/decorators/current-user.decorator.ts`

`@CurrentUser()` injects the authenticated dashboard user, or one property of it,
from what `JwtAuthGuard` placed on the request. Used in every dashboard handler.

#### `api/src/common/decorators/roles.decorator.ts`

Exports `ROLES_METADATA_KEY` and `@Roles(...)`. It is only metadata; enforcement is
in `RolesGuard`.

#### `api/src/common/filters/all-exceptions.filter.ts`

The only place an error body is built. It handles three groups: `HttpException`
(including this project's domain exceptions), Prisma known errors (unique
violation, missing record, constraint violation), and anything else, which becomes
a 500 with the detail removed. It never returns 200 for a failure and never leaks a
stack in production.

**Used by:** `main.ts` (global), `test/integration/test-harness.ts`.

#### `api/src/common/exceptions/domain.exceptions.ts`

Semantic helpers so a service can say "this is a lease conflict" instead of "this
is a 409": `ResourceNotFoundException`, `ResourceNotVisibleException` (returns 404
on purpose, to avoid confirming that another student's id exists),
`InsufficientRoleException`, `StateConflictException`, `AttemptMismatchException`,
`LeaseLostException`, `ImageNotAllowedException`, `WorkerNotApprovedException`.

**Used by:** `jobs.service.ts`, `workers.service.ts`, `admin.service.ts`.

#### `api/src/common/security/worker-token.ts`

Worker token handling: `generateWorkerToken`, `hashWorkerToken`
(HMAC-SHA256 with the server pepper), `verifyWorkerToken` (constant-time compare)
and `extractBearerToken`.

Why HMAC and not Argon2: a worker token is a machine-generated 256 bit secret, so
there is no dictionary to attack. The risk is a database dump handing over working
machine credentials, which a keyed hash removes. Argon2id stays for passwords.

**Used by:** both worker guards, `prisma/seed.ts`, tests.

#### `api/src/common/types/error-response.ts`

The `ErrorCode` enum and the `ErrorResponseBody` / `ValidationErrorDetail` shapes.
One enum keeps error codes stable across the codebase, and the Go worker can branch
on a `code` without parsing prose.

#### `api/src/common/types/authenticated-user.ts`

`AuthenticatedUser` (the dashboard user attached by the JWT strategy),
`AuthenticatedWorker`, `isAdmin`, and the `AccessTokenPayload` shape.
The password hash is deliberately absent from `AuthenticatedUser`, so it cannot
leak through a handler that returns the request user.

#### `api/src/common/types/express-request.ts`

Augments Express's `Request` with an optional `worker` field. It is a module (it
has an import/export), which makes `declare global` a legal augmentation. Used for
its side effect only.

#### `api/src/common/types/pagination.ts`

`PaginatedResult<T>`, a shape used by the list endpoints. See section 11: the
controllers currently return an equivalent inline shape, so this interface is
declared but not yet referenced.

#### `api/src/common/interceptors/response-envelope.interceptor.ts`

A pass-through interceptor. It exists as the single place where a future response
envelope, request id or timing header would be added, without touching every
controller. It performs no transformation so the worker contract stays byte-for-byte
compatible. See section 11: it is defined but not currently registered.

### 7.5 Auth module

#### `api/src/auth/auth.module.ts`

Imports `PassportModule` and `JwtModule.registerAsync` (reading the validated
configuration), and provides `AuthService`, `PasswordService`, `JwtStrategy`. It
exports `AuthService` and `PasswordService` so other modules can verify identity
where a guard is not enough.

#### `api/src/auth/auth.controller.ts`

Three routes: `POST /auth/login` (rate limited to 10 per minute with `@Throttle`),
`GET /auth/me`, `POST /auth/logout` (204, idempotent). It is HTTP only; all logic is
in `AuthService`.

#### `api/src/auth/auth.service.ts`

Owns credentials and sessions.

- `login` normalises the email, looks the user up, and always performs a hash
  verification, using a dummy hash when the user does not exist. That prevents a
  timing difference from revealing which accounts exist.
- On success it writes a `sessions` row first, then signs the token with that
  session's `jti`. If the insert fails, no usable token exists.
- `findActiveSession` validates a token's `jti` against the row, so logout takes
  effect immediately.
- `findActiveUserRole` re-reads the role on every request, so a demotion or a
  disable applies on the next call.
- `normaliseEmail` is exported and used by the seed script.

**Connects to:** `PrismaService`, `PasswordService`, `JwtService`, `configuration`,
`InvalidCredentialsException`, `auth.types.ts`.

#### `api/src/auth/password.service.ts`

Argon2id hashing through `@node-rs/argon2`, tuned to 19 MiB, 2 iterations, 1 lane
(the OWASP interactive recommendation). `verifyPassword` returns false on a
malformed stored hash rather than throwing, so a corrupt row cannot crash a login.

#### `api/src/auth/strategies/jwt.strategy.ts`

The Passport strategy. It verifies signature and expiry, then performs the database
check: the session must exist, be unrevoked and unexpired, and the user must not be
disabled. It returns the `AuthenticatedUser` including the `sessionId`, which is
what makes logout target the exact session.

**Connects to:** `AuthService.findActiveSession`, `AuthService.findActiveUserRole`.

#### `api/src/auth/dto/login.dto.ts`

The login body. The email is trimmed with `@Transform` **before** validation, so a
value copied from an email client with surrounding whitespace is not rejected by
`@IsEmail`. The password has a maximum length to bound hashing cost.

#### `api/src/auth/exceptions/auth.exceptions.ts`

`InvalidCredentialsException`. Unknown email, wrong password, corrupt hash and
disabled account all produce this one exception with a generic message, so the
endpoint is not an account-enumeration oracle.

#### `api/src/auth/types/auth.types.ts`

`PublicUser`, `LoginResponse`, and `toPublicUser`. The mapper is an allow-list
rather than a spread, so a new column cannot leak by accident.

### 7.6 Jobs module

#### `api/src/jobs/jobs.module.ts`

Wires `JobsController`, `JobsService`, `JobsRepository`, `JobLogStreamService`, and
exports the service and repository. It owns student-initiated writes to `jobs` and
`job_events`; the workers module owns worker-initiated writes to the same tables,
which is why the queue transaction lives there.

#### `api/src/jobs/jobs.controller.ts`

Routes: `POST /jobs` (202), `GET /jobs`, `GET /jobs/:id`,
`GET /jobs/:id/logs` (SSE), `GET /jobs/:id/logs/history`, `POST /jobs/:id/cancel`
(204). Every route is behind `JwtAuthGuard`. It parses the `from` query parameter
into a `Date` and rejects a malformed one with a 400. It contains no ownership
logic; that is `JobsService.loadAccessibleJob`.

#### `api/src/jobs/jobs.service.ts`

Business rules for jobs:

- `submitJob` resolves the requested image to an `ALLOWLISTED` row and creates the
  job plus its initial state event.
- `resolveApprovedImage` accepts `image` or `image_digest`, prefers the digest,
  and returns a specific message for a blocked image.
- `listJobs` applies the ownership rule: administrators see everything, a student
  sees only their own rows, and the scope is pushed into the query.
- `getJob` adds owner, attempts, failure information and digest.
- `cancelJob` allows only a queued job; a running job gets a 409 explaining that
  worker cancellation is not implemented, rather than lying about the container.
- `listJobEvents` and `toSummary` shape output for the controller and the stream.

**Connects to:** `JobsRepository`, `job-limits.ts`, `domain.exceptions.ts`.

#### `api/src/jobs/jobs.repository.ts`

All job SQL. Notable methods:

- `findImageByName` / `findImageByDigest` return blocked rows too, so the service
  can produce a specific "this image is blocked" message.
- `createQueuedJob` writes the job and its first state event in one transaction.
- `listJobs` reads rows and the total in one `$transaction` so pagination needs no
  second round trip.
- `findJobById` applies the owner scope in SQL, so no caller can forget the check.
- `listEvents` orders by `timestamp`, then `created_at`, then `id`. The middle key
  was added because log lines frequently share a millisecond; ordering by a random
  UUID would shuffle them.
- `cancelQueuedJob` uses `updateMany` with a `status = QUEUED` guard so the
  transition is atomic and self-checking.

#### `api/src/jobs/job-log-stream.service.ts`

The SSE feed. On subscribe it replays stored events, then polls once per second for
new rows, and completes the stream once the job is terminal and nothing remains.
The Observable is cold and its teardown clears the timer, so a disconnected client
stops costing queries immediately. It holds no per-job buffer in memory, which is
what keeps memory flat for a long, chatty job. Polling rather than LISTEN/NOTIFY is
a deliberate M0 choice; the architecture notes LISTEN/NOTIFY as the latency upgrade
path.

#### `api/src/jobs/dto/submit-job.dto.ts`

`SubmitJobDto` (image or image_digest, command array, cpu, memory_mb, timeout_s),
`ListJobsQueryDto` (limit, offset, status), `StreamLogsQueryDto` (from). The limits
come from `job-limits.ts`. There is no archive field, because the current worker
cannot mount input; see the limitation note in the class comment.

#### `api/src/jobs/types/job.types.ts`

`SubmitJobResponse`, `JobSummary`, `JobAttemptSummary`, `JobDetailResponse`,
`JobEventDto`, `toAttemptSummary`, `canAccessJob`. See section 11:
`canAccessJob` encodes the ownership rule but the service currently expresses the
same rule as a query scope instead.

### 7.7 Workers module

This module is the integration point with the Go agent, so its comments explain
the contract in more detail than the rest of the codebase.

#### `api/src/workers/workers.module.ts`

Wires `WorkersController`, `WorkersService`, `WorkersRepository`, and registers both
worker guards as providers.

#### `api/src/workers/workers.controller.ts`

The five fixed routes. `claim` uses `ApprovedWorkerAuthGuard` and answers 200 with
the job, or 204 with no body. The other four use `WorkerAuthGuard`. `events`
answers 202 and `complete` answers 200. It never changes a field name, because the
Go client decodes these shapes directly.

#### `api/src/workers/workers.service.ts`

The worker-facing rules:

- `claimJob` returns `null` for three situations that must look identical to the Go
  client: empty queue, machine already running a job, machine not idle. They are
  unified because the Go scheduler treats an unexpected claim error as fatal and
  exits, so "busy" must look like "nothing available".
- `heartbeat` records the sample and returns `{ commands: [] }`. It fails with `403`
  only for a **revoked** machine: a pending machine heartbeats successfully, which
  is what lets the Go agent keep waiting for approval instead of exiting.
- `renewLease` checks ownership, attempt number and job state, then extends inside
  an UPDATE with the same predicates, so a worker cannot revive a lease it does not
  hold.
- `appendEvents` enforces the 64 KB batch cap against the **serialised** batch (the
  JSON escaping of a line can be several times its raw length, so the text size is
  not the request size), truncates each line to 8 KB, and
  caps the job's total log at 5 MB with a one-time truncation marker. It re-checks
  the lease inside the transaction, so a stale worker cannot write to a newer
  attempt.
- `completeJob` applies the outcome rules, and answers a duplicate report from the
  same worker as a 200 so a retried POST is not mistaken for a lease loss.
- `assertAttemptOwnership` is shared so the ownership rules cannot diverge between
  events and completion.
- It exports the pure helpers `truncateLine` and `clampTimestamp`, which are unit
  tested directly.

#### `api/src/workers/workers.repository.ts`

All worker SQL, including the queue. This is the most careful file in the codebase.

`claimJob` runs one transaction with four steps:

1. A compare-and-set `UPDATE workers ... WHERE approval_status = 'APPROVED' AND
runtime_status <> 'RUNNING' AND is_idle = true`. This makes "may this machine
   take work?" atomic and stops one machine holding two jobs.
2. `SELECT ... FOR UPDATE OF j SKIP LOCKED LIMIT 1` over queued jobs on
   allow-listed images, ordered by priority then submission time. The row lock is
   what prevents two workers being granted the same job; `SKIP LOCKED` lets the
   second worker take the next row instead of blocking.
3. Job to `RUNNING` with a status guard, an attempt row, a lease row, and a state
   event.
4. Return the typed result. A `WorkerNotEligibleError` thrown inside aborts the
   transaction, which also rolls back the worker update, and is caught to return
   `null`.

Other methods: `recordHeartbeat` (never touches approval), `findLeaseWithJob`,
`findAttempt`, `extendLease`, `insertLogEvents` (bulk `createMany`),
`currentLogBytes` (`octet_length` so the cap counts bytes), `hasTruncationMarker`,
`completeAttempt` (five writes in one transaction), `markWorkerIdle`. The exported
`resolveImageReference` folds a digest into the `image` field the worker reads.

#### `api/src/workers/dto/worker.dto.ts`

`WorkerHeartbeatDto`, `JobLeaseHeartbeatDto`, `LogLineDto`, `PostEventsDto`,
`CompleteJobDto`, plus the response interfaces `ClaimedJobSpec`,
`WorkerHeartbeatResponse`, `LeaseResponse`. Field names mirror
`worker/internal/api/client.go`; renaming any of them breaks the agent.

### 7.8 Admin module

#### `api/src/admin/admin.module.ts`

Wires `AdminController`, `AdminService`, `AdminRepository`. Separate from `workers`
because the actor is a human operator, not a machine.

#### `api/src/admin/admin.controller.ts`

`GET /workers`, `POST /workers/:id/approve`, `POST /workers/:id/revoke`,
`GET /images`, `POST /images`. The whole controller is behind
`@UseGuards(JwtAuthGuard, RolesGuard)` and `@Roles(ADMIN)`, in that order, so an
anonymous caller gets 401 and learns nothing about which routes are privileged.

#### `api/src/admin/admin.service.ts`

Worker listing, approval and revocation, and image management. It makes the state
rules explicit: a revoked worker cannot be re-approved (re-enrolment is required),
approving or revoking twice is idempotent, and a missing worker is a 404. All list
endpoints clamp the page size.

#### `api/src/admin/admin.repository.ts`

Operator-facing queries. The worker `select` is an allow-list that excludes
`tokenHash`, so a raw or hashed token cannot appear in an administrative response
even if a column is added later. `revokeWorker` also deletes the machine's leases
in the same transaction. It deliberately leaves the in-flight attempt alone: that
is the reaper's job in M2.

#### `api/src/admin/dto/admin.dto.ts`

`CreateImageDto` (name shape, optional `sha256:` digest, optional status),
`ListWorkersQueryDto`, `ListImagesQueryDto`.

### 7.9 Health module

#### `api/src/health/health.module.ts`

Registers `HealthController`. No imports, because `PrismaService` is global.

#### `api/src/health/health.controller.ts`

`GET /health` is liveness and never touches the database, so a database outage does
not cause an orchestrator to restart a healthy process. `GET /health/ready` runs
`SELECT 1` and returns 503 when the database is down. Both are unauthenticated.

### 7.10 Prisma

#### `api/prisma/schema.prisma`

The data model. Common conventions: UUID primary keys generated by PostgreSQL,
`timestamptz` everywhere, enums for closed sets, and column mapping to snake_case.
The enums are `UserRole`, `WorkerApprovalStatus`, `WorkerRuntimeStatus`,
`ImageStatus`, `JobStatus`, `AttemptStatus`, `JobEventType`, `LogStream`.
The models are `User`, `Session`, `Worker`, `WorkerHeartbeat`, `Image`, `Job`,
`JobAttempt`, `JobLease`, `JobEvent`. See `docs/LabComputePool_Database_Schema.md` for the full
explanation.

#### `api/prisma/migrations/20261202042002_init_schema/migration.sql`

Creates the enums, tables, indexes and foreign keys.

#### `api/prisma/migrations/20261202042042_add_integrity_constraints/migration.sql`

Adds what Prisma cannot express: the job resource CHECK constraints, the command
array shape check, the status/finish-time consistency checks, the attempt and lease
checks, the worker revocation checks, and the partial index
`jobs_claim_queue_idx` that the claim query relies on.

#### `api/prisma/migrations/20261202042716_add_event_timestamp_index/migration.sql`

The `job_events(timestamp)` index for the 30-day retention purge.

#### `api/prisma/migrations/migration_lock.toml`

Pins the provider to `postgresql`. Do not edit.

#### `api/prisma/seed.ts`

Idempotent development seed: one administrator, one student, one approved worker
whose token matches the Go worker's configuration, one allow-listed image and one
blocked image. It loads `.env` itself because `ts-node prisma/seed.ts` does not.
It refuses to run in production unless explicitly allowed, never re-enables a
disabled account, never re-approves a revoked worker, and only re-hashes a password
when the configured one no longer verifies.

### 7.11 Tests

The two Jest projects are defined in `api/jest.config.js`:

- **unit**: `*.unit.spec.ts`, no database, environment from `test/setup/unit-env.ts`.
- **integration**: `*.integration.spec.ts`, real PostgreSQL, environment from
  `test/setup/integration-env.ts`.

`test/integration/test-harness.ts` builds a real Nest application with the same
global pipe and filter as `main.ts`, truncates the test database between cases, and
refuses to run unless `TEST_DATABASE_URL` contains `test`. That last check protects
against a destructive run pointed at a real database.

`test/integration/fixtures.ts` writes rows directly so a suite can start from an
exact state, and provides `loginAs`, which uses the real login endpoint so the
session row and strategy are exercised.

The single most important suite is
`test/integration/claim-concurrency.integration.spec.ts`. It fires simultaneous
claims and asserts that exactly one worker receives the job. That property exists
only at the database level, so a mocked repository would prove nothing.

### 7.12 Tooling files

- `api/jest.config.js` defines the two projects and a shared 30 s timeout (the
  timeout must be at the root, because Jest rejects per-project timeouts).
- `api/eslint.config.mjs` is a type-aware flat config. It enables
  `no-floating-promises` and bans explicit `any`.
- `api/tsconfig.json` turns on `strict`, `noUncheckedIndexedAccess`,
  `noImplicitReturns`, `noUnusedLocals` and `noUnusedParameters`.
- `api/tsconfig.build.json` narrows the build to `src` and excludes tests.
- `api/Dockerfile` is a two-stage build. The runtime stage omits dev dependencies,
  which is why the compose `migrate` service builds the earlier stage: the seed
  needs `ts-node`.
- `deploy/compose.local.yml` runs PostgreSQL 16 and the API, with the worker demo
  behind `--profile worker` so the worker team's configuration is untouched.

---

## 8. How the files correlate

The next two diagrams are the dependency view and the data view. Read them
together: the first shows who imports whom, the second shows what actually moves
between them at runtime.

### 8.1 Import and wiring graph

```mermaid
flowchart TD
    MAIN["main.ts"] --> APP["app.module.ts"]
    MAIN --> CFG["config/configuration.ts"]
    MAIN --> FILTER["common/filters/all-exceptions.filter.ts"]

    APP --> CFGMOD["config/configuration.module.ts"]
    APP --> DBMOD["database/database.module.ts"]
    APP --> AUTHMOD["auth/auth.module.ts"]
    APP --> JOBSMOD["jobs/jobs.module.ts"]
    APP --> WORKMOD["workers/workers.module.ts"]
    APP --> ADMINMOD["admin/admin.module.ts"]
    APP --> HEALTHMOD["health/health.module.ts"]

    CFGMOD --> ENV["config/env.validation.ts"]
    CFGMOD --> CFG
    DBMOD --> PRISMA["database/prisma.service.ts"]

    AUTHMOD --> AUTHCTRL["auth/auth.controller.ts"]
    AUTHMOD --> AUTHSVC["auth/auth.service.ts"]
    AUTHMOD --> PWD["auth/password.service.ts"]
    AUTHMOD --> JWTSTRAT["auth/strategies/jwt.strategy.ts"]
    AUTHCTRL --> AUTHSVC
    AUTHSVC --> PWD
    AUTHSVC --> PRISMA
    JWTSTRAT --> AUTHSVC

    JOBSMOD --> JOBSCTRL["jobs/jobs.controller.ts"]
    JOBSMOD --> JOBSSVC["jobs/jobs.service.ts"]
    JOBSMOD --> JOBSREPO["jobs/jobs.repository.ts"]
    JOBSMOD --> STREAM["jobs/job-log-stream.service.ts"]
    JOBSCTRL --> JOBSSVC
    JOBSCTRL --> STREAM
    JOBSSVC --> JOBSREPO
    JOBSREPO --> PRISMA
    STREAM --> JOBSREPO

    WORKMOD --> WORKCTRL["workers/workers.controller.ts"]
    WORKMOD --> WORKSVC["workers/workers.service.ts"]
    WORKMOD --> WORKREPO["workers/workers.repository.ts"]
    WORKCTRL --> WORKSVC
    WORKSVC --> WORKREPO
    WORKSVC --> PRISMA
    WORKREPO --> PRISMA

    ADMINMOD --> ADMINCTRL["admin/admin.controller.ts"]
    ADMINMOD --> ADMINSVC["admin/admin.service.ts"]
    ADMINMOD --> ADMINREPO["admin/admin.repository.ts"]
    ADMINCTRL --> ADMINSVC
    ADMINSVC --> ADMINREPO
    ADMINREPO --> PRISMA

    HEALTHMOD --> HEALTHCTRL["health/health.controller.ts"]
    HEALTHCTRL --> PRISMA

    JOBSCTRL -. uses .-> JWTGUARD["common/guards/jwt-auth.guard.ts"]
    AUTHCTRL -. uses .-> JWTGUARD
    ADMINCTRL -. uses .-> JWTGUARD
    ADMINCTRL -. uses .-> ROLESGUARD["common/guards/roles.guard.ts"]
    WORKCTRL -. uses .-> WGUARD["common/guards/worker-auth.guard.ts"]
    WORKCTRL -. uses .-> AWGUARD["common/guards/approved-worker-auth.guard.ts"]
    WGUARD --> TOK["common/security/worker-token.ts"]
    AWGUARD --> WGUARD

    JOBSSVC -. throws .-> DOMEX["common/exceptions/domain.exceptions.ts"]
    WORKSVC -. throws .-> DOMEX
    ADMINSVC -. throws .-> DOMEX

    JOBSSVC -. reads .-> LIMITS["config/job-limits.ts"]
    WORKREPO -. reads .-> LIMITS
    JOBSCTRL --> DECOR["common/decorators/current-user.decorator.ts"]
```

### 8.2 Who writes which table

This table answers "which file touches this table", which is the usual first
question when a row looks wrong. Repositories are the only files that write.

| Table               | Written by                                                                                      | Read by                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `users`             | `auth/password.service` via `prisma/seed.ts`; `auth.service` (read only)                        | `auth.service`, `admin`                                                  |
| `sessions`          | `auth.service`                                                                                  | `auth.service` (strategy path)                                           |
| `workers`           | `workers.repository` (claim, heartbeat), `admin.repository` (approve, revoke), `prisma/seed.ts` | both worker guards, `workers.service`, `admin.repository`                |
| `worker_heartbeats` | `workers.repository.recordHeartbeat`                                                            | operational tooling only                                                 |
| `images`            | `admin.repository.createImage`, `prisma/seed.ts`                                                | `jobs.repository`, `workers.repository` (claim join), `admin.repository` |
| `jobs`              | `jobs.repository` (create, cancel), `workers.repository` (claim, complete)                      | `jobs.repository`, `workers.repository`, `job-log-stream.service`        |
| `job_attempts`      | `workers.repository` (claim, complete)                                                          | `jobs.repository.listAttempts`, `workers.repository.findAttempt`         |
| `job_leases`        | `workers.repository` (claim, extend, complete), `admin.repository` (revoke)                     | `workers.repository` (find, complete)                                    |
| `job_events`        | `jobs.repository` (queued, cancelled), `workers.repository` (start, complete, logs)             | `jobs.repository.listEvents`, `job-log-stream.service`                   |

### 8.3 Guard and decorator usage by route

| Route                                                                                                                   | Guard                         | Extra check                |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------- |
| `POST /auth/login`                                                                                                      | none                          | `@Throttle(10/min)`        |
| `GET /auth/me`, `POST /auth/logout`                                                                                     | `JwtAuthGuard`                |                            |
| `POST /jobs`, `GET /jobs`, `GET /jobs/:id`, `GET /jobs/:id/logs`, `GET /jobs/:id/logs/history`, `POST /jobs/:id/cancel` | `JwtAuthGuard`                | ownership in `JobsService` |
| `POST /workers/:id/claim`                                                                                               | `ApprovedWorkerAuthGuard`     | approval required          |
| `POST /workers/:id/heartbeat`                                                                                           | `WorkerAuthGuard`             | approval not required      |
| `POST /workers/:id/jobs/:jobId/heartbeat`                                                                               | `WorkerAuthGuard`             | lease ownership in service |
| `POST /workers/:id/jobs/:jobId/events`                                                                                  | `WorkerAuthGuard`             | lease ownership in service |
| `POST /workers/:id/jobs/:jobId/complete`                                                                                | `WorkerAuthGuard`             | lease ownership in service |
| `GET /workers`, `POST /workers/:id/approve`, `POST /workers/:id/revoke`, `GET /images`, `POST /images`                  | `JwtAuthGuard` + `RolesGuard` | `@Roles(ADMIN)`            |
| `GET /health`, `GET /health/ready`                                                                                      | none                          |                            |

---

## 9. End-to-end flows with file involvement

These are the sequences that matter. Each one names the files that participate, in
order, so you can trace a bug from an HTTP response back to a query.

### 9.1 Login

```mermaid
sequenceDiagram
    participant C as Client
    participant Ctl as auth.controller
    participant Svc as auth.service
    participant Pwd as password.service
    participant DB as PrismaService
    participant Jwt as JwtStrategy setup

    C->>Ctl: POST /auth/login
    Ctl->>Svc: login(email, password)
    Svc->>DB: find user by normalised email
    Svc->>Pwd: verifyPassword (dummy hash if no user)
    Pwd-->>Svc: true/false
    Svc->>DB: insert session (jti, expires_at)
    Svc->>Jwt: sign token with jti
    Svc-->>Ctl: LoginResponse
    Ctl-->>C: 200 access_token
```

On any later request, `JwtAuthGuard` runs `JwtStrategy.validate`, which calls
`AuthService.findActiveSession` and `AuthService.findActiveUserRole`. That is why
logout needs no token blocklist: the session row is the blocklist.

### 9.2 Submit a job

1. `jobs.controller.submit` receives the validated `SubmitJobDto`.
2. `JobsService.submitJob` calls `resolveApprovedImage`, which uses
   `JobsRepository.findImageByName` or `findImageByDigest`.
3. `JobsRepository.createQueuedJob` writes the job and the initial state event in
   one transaction.
4. The controller returns 202 with `{ job_id, status: 'QUEUED' }`.

### 9.3 Claim a job (the queue)

```mermaid
sequenceDiagram
    participant W as Go worker
    participant Ctl as workers.controller
    participant G as ApprovedWorkerAuthGuard
    participant Svc as workers.service
    participant Repo as workers.repository
    participant DB as PostgreSQL

    W->>Ctl: POST /workers/:id/claim
    Ctl->>G: verify token + approval
    G->>DB: load worker, HMAC compare
    G-->>Ctl: ok
    Ctl->>Svc: claimJob(workerId)
    Svc->>Repo: claimJob(workerId, 15)
    Repo->>DB: BEGIN
    Repo->>DB: UPDATE workers ... WHERE not running AND idle
    Repo->>DB: SELECT jobs ... FOR UPDATE SKIP LOCKED LIMIT 1
    Repo->>DB: job -> RUNNING, insert attempt, lease, event
    Repo->>DB: COMMIT
    Repo-->>Svc: ClaimResult or null
    Svc-->>Ctl: JobSpec or null
    Ctl-->>W: 200 spec (or 204 when null)
```

The 204 path covers empty queue, busy machine and non-idle machine. See
`workers.service.ts` for why those three are unified.

### 9.4 Running a job and reporting the result

1. `workers.controller.heartbeat` calls `WorkersService.heartbeat`, which updates
   `workers` and inserts a `worker_heartbeats` row.
2. `workers.controller.jobHeartbeat` calls `renewLease`, which re-checks ownership
   and extends the lease in a guarded UPDATE. A mismatch returns 409
   `LEASE_LOST` or `ATTEMPT_MISMATCH`, which the Go reporter reads as "stop
   reporting".
3. `workers.controller.postEvents` calls `appendEvents`, which enforces the size
   limits inside a transaction that re-reads the lease and locks the job row for
   byte accounting.
4. `workers.controller.complete` calls `completeJob`, which computes the outcome
   and calls `completeAttempt`: attempt terminal, job terminal, lease deleted,
   worker idle, state event, all in one transaction.

### 9.5 Watching logs

`jobs.controller.streamLogs` first calls `JobsService.loadAccessibleJob`, so an
unauthorised caller gets a normal 404 before any stream opens. It then returns
`JobLogStreamService.streamJobEvents`, which replays from `listEvents`, polls once a
second, and completes when the job is terminal and drained.

### 9.6 Administration

`admin.controller` routes call `AdminService`, which applies the state rules and
delegates to `AdminRepository`. Approval flips `approval_status`; revocation also
deletes leases in the same transaction. Image creation relies on the unique `name`
constraint, so a duplicate becomes a 409 through the exception filter rather than a
check-then-insert race.

---

## 10. Cross-cutting decisions and where they live

| Concern               | Decision                                                                | File                                                                    |
| --------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Validation            | Global pipe, unknown fields rejected                                    | `main.ts`, `*/dto/*.ts`                                                 |
| Error shape           | One envelope for every failure                                          | `common/filters/all-exceptions.filter.ts`                               |
| Auth (dashboard)      | JWT plus a session row, so revocation is immediate                      | `auth/auth.service.ts`, `auth/strategies/jwt.strategy.ts`               |
| Auth (worker)         | HMAC token plus id in the path, constant-time compare                   | `common/guards/worker-auth.guard.ts`, `common/security/worker-token.ts` |
| Ownership             | Scope pushed into the SQL, 404 rather than 403                          | `jobs/jobs.repository.ts`, `jobs/jobs.service.ts`                       |
| Queue safety          | `FOR UPDATE SKIP LOCKED` plus a worker compare-and-set                  | `workers/workers.repository.ts`                                         |
| Lease authority       | Every worker write requires an unexpired lease for the matching attempt | `workers/workers.service.ts`                                            |
| Idempotency           | Duplicate completion returns 200; cancel and logout are repeatable      | `workers.service.ts`, `jobs.service.ts`, `auth.service.ts`              |
| Limits                | Defined once, enforced in validation and again by CHECK constraints     | `config/job-limits.ts`, integrity migration                             |
| Secrets in production | Startup refuses placeholder values                                      | `config/env.validation.ts`                                              |
| Log safety            | Never log passwords, tokens or the JWT secret                           | `config/configuration.ts` (safe summary), all services                  |

## 11. Defined but not yet wired

These files exist and are correct, but nothing currently calls them. They are
recorded here so a reader does not assume they are broken, and so the next person
knows they are available.

| Symbol                                                    | File                                                   | Current status                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `ResponseEnvelopeInterceptor`                             | `common/interceptors/response-envelope.interceptor.ts` | Pass-through by design; not registered. Registering it would change the worker contract, so it is intentionally dormant. |
| `PaginatedResult<T>`                                      | `common/types/pagination.ts`                           | List controllers return an equivalent inline shape; the interface is available when the responses are unified.           |
| `AuthenticatedWorker`                                     | `common/types/authenticated-user.ts`                   | The worker guards attach a `WorkerRequestContext` (in `express-request.ts`) instead.                                     |
| `WorkerNotApprovedException`, `InsufficientRoleException` | `common/exceptions/domain.exceptions.ts`               | The guards construct their exceptions inline with the same code and status. Both helpers are safe to adopt.              |
| `canAccessJob`                                            | `jobs/types/job.types.ts`                              | The service expresses the same rule as a query scope, which is stricter. Keep it if a non-query check is ever needed.    |

## 12. Deferred to later milestones

Each of these is mentioned where it belongs in the code, and none is faked.

- **M2: lease reaper.** Expired leases are detected by the `lease_expires_at`
  index, but no process turns them into a `LOST` attempt and a retry yet.
- **M2: retry on machine failure.** The schema and `AttemptStatus.LOST` are ready;
  only `FAILED` and `SUCCEEDED` are produced today.
- **M2: output manifest and download relay.** `complete` does not require a
  manifest, so a future worker version can add one.
- **M2: 30-day log purge.** The supporting index exists.
- **M3: cancellation commands.** The heartbeat response already carries
  `commands: []`; cancelling a running job is refused rather than faked.
- **M3: fair-share admission.** Two jobs per student and a CPU share are planned in
  the centralised claim logic, not in the worker.
- **M4: digest enforcement.** Digests are stored and returned when present.
- **Worker offline detection.** `last_seen` is maintained; the 30 s sweep is an
  API-side follow-up.

## 13. Suggested reading order

For a developer joining the backend, this order builds the mental model quickly:

1. `docs/API_CONTRACT.md` sections 1 and 2, to see the external surface.
2. `api/src/main.ts`, to see the request pipeline.
3. `api/src/app.module.ts`, to see the module list.
4. `api/src/jobs/jobs.controller.ts` then `jobs.service.ts` then
   `jobs.repository.ts`, as a complete example of the three layers.
5. `api/src/workers/workers.repository.ts` `claimJob`, the single most important
   piece of logic.
6. `api/src/workers/workers.service.ts`, to see the ownership rules.
7. `docs/LabComputePool_Database_Schema.md`, to see the tables those files read and write.
8. `test/integration/claim-concurrency.integration.spec.ts`, to see the safety
   property proved against a real database.

## 14. Quick reference: where do I change X?

| Task                                   | Start here                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Add a job field                        | `prisma/schema.prisma`, a migration, `jobs/dto/submit-job.dto.ts`, `jobs/jobs.repository.ts`, `jobs/types/job.types.ts` |
| Change a resource limit                | `config/job-limits.ts`, then the matching CHECK constraint migration                                                    |
| Change the claim ordering or admission | `workers/workers.repository.ts` `claimJob`, plus the partial index                                                      |
| Change a worker response field         | Do not, unless the Go worker changes too; the shape is fixed by `worker/internal/api/client.go`                         |
| Add an administrative endpoint         | `admin/admin.controller.ts`, `admin.service.ts`, `admin.repository.ts`                                                  |
| Change the error envelope              | `common/filters/all-exceptions.filter.ts` and `common/types/error-response.ts`                                          |
| Change authentication                  | `auth/auth.service.ts` and `auth/strategies/jwt.strategy.ts`                                                            |
| Change log size limits                 | `config/job-limits.ts` and `workers/workers.service.ts`                                                                 |
| Add a new module                       | Create the folder with module, controller, service, repository; register it in `app.module.ts`                          |
| Add a test                             | Put `*.unit.spec.ts` or `*.integration.spec.ts` under `test/`; the Jest project is chosen by the filename               |
| Change local infrastructure            | `deploy/compose.local.yml`; keep the `worker` profile so the Go demo still runs                                         |
