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

## Contents

- [Architecture at a glance](#architecture-at-a-glance)
  - [Module map](#module-map)
  - [Request pipeline](#request-pipeline)
  - [Data model](#data-model)
- [State diagrams](#state-diagrams)
  - [Job lifecycle](#job-lifecycle)
  - [Attempt lifecycle](#attempt-lifecycle)
  - [Worker approval](#worker-approval)
  - [Worker runtime availability](#worker-runtime-availability)
  - [Session lifecycle](#session-lifecycle)
  - [Image allow-list](#image-allow-list)
- [Sequence diagrams](#sequence-diagrams)
  - [Student submits a job](#student-submits-a-job)
  - [Worker claims, runs and completes a job](#worker-claims-runs-and-completes-a-job)
  - [Two workers race for one job](#two-workers-race-for-one-job)
  - [A stale worker loses its lease](#a-stale-worker-loses-its-lease)
  - [Administrator approves and revokes a worker](#administrator-approves-and-revokes-a-worker)
  - [Following a log stream](#following-a-log-stream)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Environment configuration](#environment-configuration)
- [Database setup](#database-setup)
- [Running the server](#running-the-server)
- [Testing](#testing)
- [Endpoints](#endpoints)
- [Connecting the existing Go worker](#connecting-the-existing-go-worker)
- [Docker Compose](#docker-compose)
- [Project layout](#project-layout)
- [Notes and limitations](#notes-and-limitations)

---

## Architecture at a glance

### Module map

The split is by responsibility, not by process: everything below runs in a single
NestJS process. Controllers own the HTTP contract, services own the rules, and
repositories own the SQL.

```mermaid
flowchart TB
    subgraph clients["Clients"]
        DASH["Dashboard<br/>students and administrators"]
        AGENT["Go worker agent<br/>lab machines"]
    end

    subgraph api["NestJS process — one deployable"]
        direction TB
        subgraph http["HTTP layer"]
            C_AUTH["AuthController"]
            C_JOBS["JobsController"]
            C_CAT["CatalogController"]
            C_WORK["WorkersController"]
            C_ADMIN["AdminController"]
            C_HEALTH["HealthController"]
        end
        subgraph domain["Domain layer"]
            S_AUTH["AuthService"]
            S_JOBS["JobsService"]
            S_STREAM["JobLogStreamService"]
            S_CAT["CatalogService"]
            S_WORK["WorkersService"]
            S_ADMIN["AdminService"]
        end
        subgraph persist["Persistence layer"]
            R_JOBS["JobsRepository"]
            R_CAT["CatalogRepository"]
            R_WORK["WorkersRepository"]
            R_ADMIN["AdminRepository"]
            PRISMA["PrismaService"]
        end
    end

    DB[("PostgreSQL 16<br/>datastore and job queue")]

    DASH -->|"JSON and SSE"| C_AUTH
    DASH --> C_JOBS
    DASH --> C_CAT
    DASH --> C_ADMIN
    AGENT -->|"bearer token"| C_WORK

    C_AUTH --> S_AUTH
    C_JOBS --> S_JOBS
    C_JOBS --> S_STREAM
    C_CAT --> S_CAT
    C_WORK --> S_WORK
    C_ADMIN --> S_ADMIN
    C_HEALTH --> PRISMA

    S_AUTH --> PRISMA
    S_JOBS --> R_JOBS
    S_STREAM --> R_JOBS
    S_CAT --> R_CAT
    S_WORK --> R_WORK
    S_ADMIN --> R_ADMIN

    R_JOBS --> PRISMA
    R_CAT --> PRISMA
    R_WORK --> PRISMA
    R_ADMIN --> PRISMA
    PRISMA --> DB
```

Two request planes meet in this diagram and they authenticate differently. The
dashboard plane uses a JWT whose `jti` points at a live session row; the worker
plane uses a bearer token compared against a server-peppered HMAC of the worker's
own token, with the worker id in the path.

### Request pipeline

Every request passes through the same middleware and guard stack before reaching
a controller. The order matters: security headers and CORS are installed before
the router, so no route is reachable without them.

```mermaid
flowchart LR
    IN["HTTP request"] --> MW["helmet headers<br/>CORS allow-list<br/>1 MB body limit"]
    MW --> TH["ThrottlerGuard<br/>300 per minute global<br/>10 per minute on login"]
    TH --> GUARD{"Which credential?"}
    GUARD -->|"dashboard route"| JWT["JwtAuthGuard<br/>signature plus live session lookup"]
    GUARD -->|"worker route"| WGUARD["WorkerAuthGuard<br/>bearer token plus HMAC<br/>ApprovedWorkerAuthGuard for claims"]
    GUARD -->|"health probe"| PASS["no credential required"]
    JWT --> PIPE["ValidationPipe<br/>whitelist and forbidNonWhitelisted"]
    WGUARD --> PIPE
    PASS --> PIPE
    PIPE --> CTRL["Controller"]
    CTRL --> SVC["Service"]
    SVC --> REPO["Repository"]
    REPO --> PG[("PostgreSQL")]
    PG --> SVC
    SVC --> OUT{"Outcome"}
    OUT -->|"success"| OK["200, 202 or 204"]
    OUT -->|"failure"| ERR["AllExceptionsFilter<br/>one error envelope"]
```

The error envelope is the same shape for every failure, so a client needs one
error-handling path: `statusCode`, a stable machine-readable `code`, a `message`,
optional per-field `details`, and a `stack` outside production only.

### Data model

PostgreSQL carries two kinds of load: ordinary relational reads and writes, and a
high-contention queue pop executed by up to thirty workers polling every five
seconds. The schema serves both, which is why the queue index and the
`FOR UPDATE SKIP LOCKED` claim query matter so much.

```mermaid
erDiagram
    User ||--o{ Session : owns
    User ||--o{ Job : submits
    User ||--o{ Image : adds
    Image ||--o{ Job : "is used by"
    Job ||--o{ JobAttempt : "is executed as"
    Job ||--o| JobLease : "is held under"
    Worker ||--o{ JobAttempt : "executes"
    Worker ||--o{ JobLease : "holds"
    Worker ||--o{ WorkerHeartbeat : "emits"
    Job ||--o{ JobEvent : "produces"

    User {
        uuid id PK
        string email UK
        enum role "STUDENT ADMIN"
        string password_hash "argon2id"
        timestamptz disabled_at "nullable"
    }
    Session {
        uuid id PK
        uuid user_id FK
        string token_jti UK
        timestamptz expires_at
        timestamptz revoked_at "nullable"
    }
    Worker {
        uuid id PK
        string hostname UK
        enum approval_status "PENDING APPROVED REVOKED"
        enum runtime_status "OFFLINE IDLE RUNNING BUSY"
        bool is_idle
        int cpu_total
        int mem_total
    }
    Job {
        uuid id PK
        uuid user_id FK
        uuid image_id FK
        jsonb command
        decimal cpu
        int memory_mb
        int timeout_s
        enum status "QUEUED RUNNING SUCCEEDED FAILED CANCELLED"
        int attempt_count
        int max_attempts
    }
    JobAttempt {
        uuid id PK
        uuid job_id FK
        uuid worker_id FK
        int attempt_no
        enum status "RUNNING SUCCEEDED FAILED LOST"
        int exit_code "nullable"
    }
    JobLease {
        uuid job_id PK
        uuid worker_id FK
        int attempt_no
        timestamptz lease_expires_at
    }
    JobEvent {
        uuid id PK
        uuid job_id FK
        int attempt_no "nullable"
        timestamptz timestamp
        enum type "LOG STATE"
        enum stream "STDOUT STDERR"
        text message
    }
    Image {
        uuid id PK
        string name UK
        string digest "nullable"
        enum status "ALLOWLISTED BLOCKED"
        uuid added_by FK
    }
    WorkerHeartbeat {
        uuid id PK
        uuid worker_id FK
        timestamptz timestamp
        float load1
        int mem_free_mb
        int active_jobs
        bool is_idle
    }
```

`JobLease` is keyed by `job_id`, so at most one lease can exist per job. That
single design choice is what makes duplicate execution detectable: a second
worker cannot take a job that already has a live lease.

---

## State diagrams

### Job lifecycle

A job is the unit a student submits and watches. It has exactly one owner, one
image, and a lifecycle that ends in one of three terminal states.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> QUEUED : POST /jobs accepts the job
    QUEUED --> RUNNING : claim transaction commits
    QUEUED --> CANCELLED : owner cancels before dispatch
    RUNNING --> SUCCEEDED : exit code 0
    RUNNING --> FAILED : non-zero exit or timed out
    SUCCEEDED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]

    note right of RUNNING
        RUNNING to QUEUED, the lease reaper
        requeue, is implemented in M2 and
        is not reachable in this build.
    end note

    note right of CANCELLED
        Only a QUEUED job can be cancelled.
        A RUNNING job returns 409 because
        worker cancellation commands do not
        exist yet.
    end note
```

The `QUEUED` to `RUNNING` transition is the only place a job becomes work. It
happens inside the claim transaction, which is the only place that can decide
atomically whether a job and a machine belong together.

### Attempt lifecycle

An attempt is one execution of a job on one machine. The job status and the
attempt status are deliberately separate: a job can be retried, so the outcome
of one attempt is not the outcome of the job.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> RUNNING : claim creates attempt N
    RUNNING --> SUCCEEDED : exit code 0
    RUNNING --> FAILED : non-zero exit or timed out
    RUNNING --> LOST : worker stopped renewing the lease
    SUCCEEDED --> [*]
    FAILED --> [*]
    LOST --> [*]

    note right of LOST
        LOST means the worker vanished, not
        that the program failed. Only LOST is
        eligible for a retry. The reaper that
        marks it is deferred to M2.
    end note
```

The distinction between `FAILED` and `LOST` is what keeps the retry policy
honest. A container that exits non-zero has produced an answer, and re-running
it would hide a real bug. A machine that stopped reporting has produced no
answer at all.

### Worker approval

Approval is an operator decision, recorded separately from anything the machine
reports about itself.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> PENDING : worker registers
    PENDING --> APPROVED : administrator approves
    PENDING --> REVOKED : administrator revokes
    APPROVED --> REVOKED : administrator revokes
    REVOKED --> [*]

    note right of REVOKED
        Revocation is terminal through this API.
        Re-enrolling the machine is required,
        because revocation is a decision, not
        an undo button.
    end note

    note right of APPROVED
        Only an APPROVED worker may claim a job.
        A PENDING worker may still heartbeat so
        an administrator can see it come online.
    end note
```

### Worker runtime availability

Runtime availability is an observation, never an operator action. It is derived
from heartbeats and from the claim and completion transitions.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> OFFLINE : worker registered
    OFFLINE --> IDLE : heartbeat, idle, no active jobs
    OFFLINE --> BUSY : heartbeat, not idle
    IDLE --> RUNNING : claim transaction takes the machine
    BUSY --> RUNNING : heartbeat reports active jobs
    RUNNING --> IDLE : attempt completes
    RUNNING --> RUNNING : heartbeat is preserved while a job runs

    note right of RUNNING
        RUNNING means this API has leased a job
        to the machine. BUSY means the machine
        reports itself occupied without holding
        one of our leases. Conflating the two
        would let a busy machine claim again.
    end note

    note right of OFFLINE
        Approval and availability are separate
        axes, so revocation is not a transition
        here. Revoking a worker forces its
        runtime status to OFFLINE in the same
        transaction that deletes its leases.
    end note
```

The `RUNNING` state is sticky while a job is in flight: a heartbeat never
downgrades it, because that would make the machine claimable in the middle of a
job.

### Session lifecycle

A dashboard session lives in PostgreSQL, and the access token carries its `jti`.
Verifying a token is therefore a database lookup as well as a signature check.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> ACTIVE : login creates the session, then signs the token
    ACTIVE --> REVOKED : logout
    ACTIVE --> EXPIRED : expires_at passes
    REVOKED --> [*]
    EXPIRED --> [*]

    note right of ACTIVE
        A valid signature is necessary but not
        sufficient: the session row must exist,
        be unrevoked and be unexpired. Logout
        therefore takes effect on the next
        request rather than at token expiry.
    end note
```

### Image allow-list

Students never name a container registry directly. They submit a reference that
must resolve to a row in this allow-list.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> ALLOWLISTED : administrator adds the image
    ALLOWLISTED --> BLOCKED : administrator blocks the image
    BLOCKED --> ALLOWLISTED : administrator unblocks the image
    ALLOWLISTED --> [*]
    BLOCKED --> [*]

    note right of BLOCKED
        The row is kept rather than deleted so
        historical jobs keep a resolvable image
        reference. Queued jobs using a blocked
        image are skipped by the claim query.
    end note
```

---

## Sequence diagrams

### Student submits a job

```mermaid
sequenceDiagram
    autonumber
    actor S as Student
    participant D as Dashboard
    participant AC as AuthController
    participant JC as JobsController
    participant AS as AuthService
    participant JS as JobsService
    participant JR as JobsRepository
    participant DB as PostgreSQL

    S->>D: enter email and password
    D->>AC: POST /auth/login
    AC->>AS: login(email, password)
    AS->>AS: verify Argon2id hash, constant work for unknown accounts too
    AS->>DB: INSERT session (jti, expires_at)
    AS-->>AC: access token, user profile
    AC-->>D: 200 access_token

    D->>JC: POST /jobs (image, command, cpu, memory_mb, timeout_s)
    JC->>JS: submitJob(userId, dto)
    JS->>JR: findImageByName or findImageByDigest
    JR->>DB: SELECT image WHERE name = ...
    DB-->>JR: image row
    JS->>JS: reject unless status is ALLOWLISTED
    JS->>JR: createQueuedJob
    JR->>DB: BEGIN, INSERT job (QUEUED), INSERT job_event (STATE), COMMIT
    JR-->>JS: job
    JS-->>JC: job_id, status QUEUED
    JC-->>D: 202 Accepted
```

The submission is accepted, not created-and-finished, which is why the endpoint
answers `202` rather than `201`. The `QUEUED` state event is written in the same
transaction as the job, so a dashboard that connects before any worker output
still receives a "queued" line instead of silence.

### Worker claims, runs and completes a job

This is the core path of the system. Everything that touches a running job
enforces the same three invariants: the worker holds an active, unexpired lease,
the attempt number in the request is the attempt the lease covers, and the job
is still `RUNNING`.

```mermaid
sequenceDiagram
    autonumber
    participant W as Go worker
    participant WC as WorkersController
    participant WS as WorkersService
    participant WR as WorkersRepository
    participant DB as PostgreSQL

    W->>WC: POST /workers/:id/claim (bearer token)
    WC->>WC: ApprovedWorkerAuthGuard, HMAC check and approval required
    WC->>WS: claimJob(workerId)
    WS->>WR: claimJob(workerId, lease 15s)
    WR->>DB: BEGIN
    WR->>DB: UPDATE workers SET RUNNING WHERE id AND APPROVED AND is_idle AND NOT IN (RUNNING, BUSY)
    WR->>DB: SELECT queued job JOIN images JOIN workers, cpu and memory within capacity, ORDER BY priority DESC then submitted_at ASC, FOR UPDATE SKIP LOCKED LIMIT 1
    WR->>DB: UPDATE job SET RUNNING, INSERT attempt, INSERT lease, INSERT state event
    WR->>DB: COMMIT
    WR-->>WS: job spec and lease_expires_at
    WS-->>WC: job spec
    WC-->>W: 200 job_id, attempt_no, image, command, cpu, memory_mb, timeout_s

    W->>W: docker run with the pinned image reference

    loop about once per second
        W->>WC: POST /workers/:id/jobs/:jobId/events (batch of lines)
        WC->>WS: appendEvents
        WS->>DB: re-check lease inside the transaction, then insert job_events
        WC-->>W: 202 accepted
    end

    loop every 5 seconds
        W->>WC: POST /workers/:id/jobs/:jobId/heartbeat
        WC->>WS: renewLease
        WS->>DB: UPDATE lease SET lease_expires_at = now + 15s
        WC-->>W: 200 lease_expires_at
    end

    W->>WC: POST /workers/:id/jobs/:jobId/complete (exit_code, timed_out)
    WC->>WS: completeJob
    WS->>WR: completeAttempt
    WR->>DB: BEGIN, lock lease and job, close attempt, close job, delete lease, set worker IDLE, INSERT state event, COMMIT
    WR-->>WS: applied
    WS-->>WC: accepted
    WC-->>W: 200 job_id, attempt_no, status
```

The lease is renewed every five seconds against a fifteen second TTL, so two
consecutive missed renewals expire it and the machine is considered gone.

### Two workers race for one job

The claim is the system's serialisation point. `FOR UPDATE SKIP LOCKED` is what
makes it safe under thirty concurrent pollers.

```mermaid
sequenceDiagram
    autonumber
    participant W1 as Worker A
    participant W2 as Worker B
    participant API as Claim transaction
    participant DB as PostgreSQL

    par Both poll in the same instant
        W1->>API: POST /workers/A/claim
    and
        W2->>API: POST /workers/B/claim
    end
    API->>DB: Worker A takes its own row, compare-and-set on is_idle
    API->>DB: Worker B takes its own row, compare-and-set on is_idle
    Note over DB: One machine can never be handed two jobs
    API->>DB: Worker A selects the queued job FOR UPDATE SKIP LOCKED LIMIT 1
    DB-->>API: Worker A gets job J
    API->>DB: Worker B selects the queued job FOR UPDATE SKIP LOCKED LIMIT 1
    DB-->>API: Worker B skips the locked row and takes the next job
    Note over DB: SKIP LOCKED never blocks, so no double dispatch and no wait
    API-->>W1: 200 job spec for job J
    API-->>W2: 200 job spec, or 204 when nothing else is admissible
```

Two details make the queue fair under contention. The capacity check runs inside
the `LIMIT 1` selection, so a job too large for this machine is skipped instead of
occupying the single slot and starving smaller jobs behind it. And when nothing
is admissible the transaction is rolled back, which also undoes the machine
claim, so the machine stays idle and polls again on its next tick.

### A stale worker loses its lease

```mermaid
sequenceDiagram
    autonumber
    participant W as Stale worker
    participant WC as WorkersController
    participant WS as WorkersService
    participant DB as PostgreSQL

    Note over W,DB: The lease expired, or the job was requeued and claimed elsewhere
    W->>WC: POST /workers/:id/jobs/:jobId/events
    WC->>WS: appendEvents
    WS->>DB: load the lease for the job
    DB-->>WS: no lease, a different worker, or a different attempt number
    WS-->>WC: 409 LEASE_LOST or ATTEMPT_MISMATCH
    WC-->>W: 409
    Note over W: The agent treats 409 as lease lost and stops reporting the attempt
```

Any non-retryable failure on a running job produces `409`, never a `200`.
Answering success for a stale write would let a machine that lost its lease
overwrite a newer attempt's result. A duplicate completion report from the same
worker is the one exception: it answers `200`, because the transition already
happened exactly once and a retried POST must not look like a lease loss.

### Administrator approves and revokes a worker

```mermaid
sequenceDiagram
    autonumber
    actor A as Administrator
    participant AC as AdminController
    participant AS as AdminService
    participant AR as AdminRepository
    participant DB as PostgreSQL
    participant W as Worker agent

    A->>AC: GET /workers
    AC->>AS: listWorkers
    AS->>AR: listWorkers
    AR->>DB: SELECT workers, token_hash is never selected
    DB-->>A: 200 worker list with approval and runtime state
    A->>AC: POST /workers/:id/approve
    AC->>AS: approveWorker
    AS->>AR: approveWorker
    AR->>DB: UPDATE workers SET APPROVED WHERE approval_status is PENDING
    AC-->>A: 204
    W->>AC: POST /workers/:id/claim
    AC-->>W: 200 job spec

    Note over A,DB: Revocation runs the other way and is not reversible through this API
    A->>AC: POST /workers/:id/revoke
    AC->>AS: revokeWorker
    AS->>AR: revokeWorker
    AR->>DB: BEGIN, UPDATE workers SET REVOKED and OFFLINE, DELETE leases of this worker, COMMIT
    AC-->>A: 204
    W->>AC: POST /workers/:id/heartbeat
    AC-->>W: 403 WORKER_NOT_APPROVED
```

Revoking a worker deletes its leases in the same transaction, so it stops being
the authoritative holder of a running attempt immediately. The attempt and job
rows are deliberately left alone: reconciling an in-flight attempt belongs to the
lease reaper, and recording an outcome that never happened would be a lie.

### Following a log stream

```mermaid
sequenceDiagram
    autonumber
    actor D as Dashboard
    participant JC as JobsController
    participant LS as JobLogStreamService
    participant JR as JobsRepository
    participant DB as PostgreSQL

    D->>JC: GET /jobs/:id/logs
    JC->>JC: ownership check, another student's job is a 404
    JC->>LS: streamJobEvents(jobId, cursor)
    LS->>JR: listEvents(after cursor, limit 500)
    JR->>DB: SELECT job_events WHERE the tuple (timestamp, created_at, id) sorts after the cursor
    DB-->>LS: stored events
    LS-->>D: SSE job-event frames, the replay
    loop every 1 second
        LS->>JR: listEvents(after the last cursor)
        JR->>DB: SELECT job_events ...
        DB-->>LS: new events
        LS-->>D: SSE job-event frames
    end
    LS->>JR: findJobOwnership(jobId)
    JR->>DB: SELECT status FROM jobs
    DB-->>LS: status is SUCCEEDED
    LS->>LS: one final drain, so the completion event is never lost
    LS-->>D: SSE job-finished, then the stream closes
```

The stream replays stored events before going live, so a client that connects
late still sees the beginning of the job. It keeps no per-job buffer in memory:
each tick asks the database for rows after the last cursor, which keeps memory
flat regardless of job length. The cursor is the compound tuple
`(timestamp, created_at, id)` rather than a bare timestamp, because a burst of
log lines routinely shares a millisecond and a timestamp-only cursor would either
replay or skip them.

---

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
| `WORKER_TOKEN_PEPPER`                               | Server-side secret mixed into every worker token hash. Must be the same value the seed uses, or the seeded worker's token can never be verified and every worker request answers `401`. |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`           | Development administrator.                                                           |
| `SEED_STUDENT_EMAIL`, `SEED_STUDENT_PASSWORD`       | Development student.                                                                 |
| `DEV_WORKER_ID`, `DEV_WORKER_TOKEN`, `DEV_WORKER_*` | The development worker the seed registers. The Go worker connects with these values. |

`.env` is git-ignored. The example file contains development placeholders only;
the application refuses to start in production if they are still present.

`WORKER_TOKEN_PEPPER` is the one value that has to agree across two processes:
the seed hashes the development worker's token with it, and the API verifies
that token with it. A mismatch is silent — the API simply answers `401` to every
worker request — so the compose file defines it once (`x-worker-token-pepper`)
and both the `api` and `migrate` services reference it. `api/prisma/seed.ts`
falls back to the same value when the variable is not set, which is what keeps a
bare `npm run db:seed` consistent with the compose stack.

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
| Catalog | `GET /catalog/images`, `GET /catalog/workers`                                                                                                                                         |
| Workers | `POST /workers/:id/claim`, `POST /workers/:id/heartbeat`, `POST /workers/:id/jobs/:jobId/heartbeat`, `POST /workers/:id/jobs/:jobId/events`, `POST /workers/:id/jobs/:jobId/complete` |
| Admin   | `GET /workers`, `POST /workers/:id/approve`, `POST /workers/:id/revoke`, `GET /images`, `POST /images`, `PATCH /images/:id`                                                           |
| Health  | `GET /health`, `GET /health/ready`                                                                                                                                                    |

The catalog routes are read-only reference data for the student dashboard: the
allow-listed images a job may be submitted against, and the machines that make
up the pool. They exist because `GET /images` and `GET /workers` are ADMIN-only
and a student dashboard needs the same rows to populate an image picker and to
name the machine that ran a job.

## Connecting the existing Go worker

The seed registers an approved worker with a known id and token. Start the worker
with matching environment variables; no change to the worker is required:

```bash
API_URL=http://localhost:3000 \
WORKER_ID=11111111-1111-4111-8111-111111111111 \
WORKER_TOKEN=dev-worker-token-change-me \
go run ./cmd/worker
```

`WORKER_ID` must be a UUID **version 4**: every worker route parses it with
`ParseUUIDPipe({ version: '4' })`, and the agent now checks the same rule at
startup, so a typo is reported immediately instead of as a permanent `401`.

The worker polls for a job every five seconds, streams container output,
renews its lease every five seconds, and reports completion. Against the seeded
database it will claim any queued job you submit.

## Docker Compose

The repository's `deploy/compose.local.yml` runs PostgreSQL 16, this API and the
student dashboard:

```bash
docker compose -f deploy/compose.local.yml up --build
```

It applies migrations and seeds through a one-off `migrate` service, then starts
the API once the database is healthy, and serves the dashboard on
`http://localhost:8080` behind Caddy. The worker team's mock-API demonstration is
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
    catalog/               # read-only student reference data (images, workers)
    health/                # probes
  test/
    setup/                 # per-project Jest environment
    integration/           # harness, fixtures, concurrency and smoke suites
    auth/ jobs/ workers/   # integration and unit suites
    catalog/               # catalog integration suite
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
  schema and the centralised claim logic are already structured for them. The
  corresponding states (`LOST`, the `RUNNING` to `QUEUED` requeue) exist in the
  enums but are not yet reachable.
