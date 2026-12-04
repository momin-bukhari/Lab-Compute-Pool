# Database Schema

The Lab Compute Pool stores everything in PostgreSQL 16, which serves as both the
primary datastore and the job queue (architecture DR-1). There is no separate
message broker. This document describes every table, the relationships between
them, the constraints that protect their invariants, and the reasoning behind the
design.

Migration files live in `api/prisma/migrations/`. The schema is defined in
`api/prisma/schema.prisma`; constraints Prisma cannot express (CHECK constraints,
the partial queue index) are added by a dedicated migration.

## Design principles

1. **UUID primary keys.** Every table uses a database-generated UUID
   (`gen_random_uuid()`), so a row created by a migration, a seed script or a
   manual `psql` session still gets an identifier. UUIDs also make it safe to
   expose identifiers in URLs without leaking insertion order or row counts.
2. **UTC everywhere.** Every timestamp is `timestamptz`, which stores an absolute
   instant. Comparisons are therefore correct regardless of the writing client's
   session timezone.
3. **Enums for closed sets.** Roles, worker states, job states and attempt states
   are PostgreSQL enum types, so the database rejects an invalid value rather than
   relying on the application alone.
4. **Constraints close to the data.** Business limits (CPU range, memory range,
   the shape of a command array, the relationship between a status and its finish
   time) are enforced by CHECK constraints as well as by request validation. The
   application produces the readable error; the database guarantees the invariant.
5. **Separate axes stay separate.** Worker approval (an operator decision) is a
   different column from worker runtime status (an observation). Conflating them
   is the usual way an offline machine is accidentally re-approved.

## Entity relationships

```mermaid
erDiagram
    users ||--o{ sessions : "has"
    users ||--o{ jobs : "submits"
    users ||--o{ images : "added"

    images ||--o{ jobs : "is approved for"

    workers ||--o{ worker_heartbeats : "reports"
    workers ||--o{ job_attempts : "executes"
    workers ||--o{ job_leases : "holds"

    jobs ||--o{ job_attempts : "has attempts"
    jobs ||--o{ job_events : "logs"
    jobs ||--o| job_leases : "has at most one lease"

    users {
        uuid id PK
        text dept_id
        text email UK
        text display_name
        text password_hash
        UserRole role
        timestamptz created_at
        timestamptz updated_at
        timestamptz disabled_at
    }

    sessions {
        uuid id PK
        uuid user_id FK
        text token_jti UK
        timestamptz expires_at
        timestamptz revoked_at
        timestamptz created_at
    }

    workers {
        uuid id PK
        text hostname UK
        text token_hash
        WorkerApprovalStatus approval_status
        WorkerRuntimeStatus runtime_status
        text agent_version
        timestamptz last_seen
        int cpu_total
        int mem_total
        boolean is_idle
        timestamptz created_at
        timestamptz updated_at
        timestamptz revoked_at
    }

    worker_heartbeats {
        uuid id PK
        uuid worker_id FK
        timestamptz timestamp
        float load1
        int mem_free_mb
        int active_jobs
        boolean is_idle
    }

    images {
        uuid id PK
        text name UK
        text digest
        ImageStatus status
        uuid added_by
        timestamptz added_at
        timestamptz updated_at
    }

    jobs {
        uuid id PK
        uuid user_id FK
        uuid image_id FK
        jsonb command
        decimal cpu
        int memory_mb
        int timeout_s
        int priority
        JobStatus status
        int attempt_count
        int max_attempts
        timestamptz submitted_at
        timestamptz started_at
        timestamptz finished_at
        text failure_reason
        timestamptz created_at
        timestamptz updated_at
        timestamptz cancelled_at
    }

    job_attempts {
        uuid id PK
        uuid job_id FK
        int attempt_no
        uuid worker_id FK
        AttemptStatus status
        timestamptz started_at
        timestamptz finished_at
        int exit_code
        text failure_reason
        timestamptz created_at
    }

    job_leases {
        uuid job_id PK
        uuid worker_id FK
        int attempt_no
        timestamptz lease_expires_at
        timestamptz heartbeat_at
        timestamptz created_at
        timestamptz updated_at
    }

    job_events {
        uuid id PK
        uuid job_id FK
        int attempt_no
        timestamptz timestamp
        JobEventType type
        LogStream stream
        text message
        timestamptz created_at
    }
```

## Tables

### `users`

Dashboard accounts: students and administrators. There are deliberately only two
roles; everything else (ownership of a job, permission to read a log) is derived
from job ownership rather than from additional roles.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `dept_id` | TEXT | Nullable department identifier, for reporting and future SSO mapping. |
| `email` | TEXT | Unique. Stored already normalised (trimmed, lowercased) so the unique constraint is meaningful and login is case-insensitive. |
| `display_name` | TEXT | Shown in the dashboard. |
| `password_hash` | TEXT | Argon2id PHC string. The plaintext is never stored. |
| `role` | `UserRole` | `STUDENT` or `ADMIN`. |
| `created_at`, `updated_at` | TIMESTAMPTZ | |
| `disabled_at` | TIMESTAMPTZ | Nullable. A non-null value blocks login. |

**Constraints and indexes:** unique `email`; index on `role`.

**Why an Argon2id hash and not a reversible value:** passwords are
human-chosen and low-entropy, so the defence is a deliberately slow, salted hash.
A stuck database therefore does not yield password guesses.

### `sessions`

One authenticated dashboard session per successful login. The access token
carries the session id as its `jti` claim, so validating a token is a signature
check **and** a lookup here. That is what makes logout and administrative
revocation take effect immediately rather than when the token expires.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `user_id` | UUID | FK to `users`, `ON DELETE CASCADE`. |
| `token_jti` | TEXT | Unique. The JWT identifier that maps a token back to this row. |
| `expires_at` | TIMESTAMPTZ | Absolute expiry, matching the token lifetime. |
| `revoked_at` | TIMESTAMPTZ | Nullable. Set by logout. |
| `created_at` | TIMESTAMPTZ | |

**Constraints and indexes:** unique `token_jti`; indexes on `user_id` and
`expires_at` (the latter for a future expired-session purge).

### `workers`

Registered lab machines. Two status columns describe two independent axes:

- `approval_status` (`PENDING` / `APPROVED` / `REVOKED`) is an **operator
  decision**. Only an approved machine may claim work.
- `runtime_status` (`OFFLINE` / `IDLE` / `RUNNING` / `BUSY`) is an
  **observation**, written by heartbeats and by claim/completion transitions.
  `RUNNING` means this API has leased a job to the machine. `BUSY` means the
  machine reports that it is occupied without holding one of our leases, for
  example a stray container or local work; it is claimable by neither state.
  A heartbeat never downgrades `RUNNING`, because that would let an already
  leased machine claim a second job.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. The Go worker's `WORKER_ID`. |
| `hostname` | TEXT | Unique, so a re-enrolling machine is recognised. |
| `token_hash` | TEXT | HMAC-SHA256 of the worker token under a server-side pepper. |
| `approval_status` | `WorkerApprovalStatus` | Defaults to `PENDING`. |
| `runtime_status` | `WorkerRuntimeStatus` | Defaults to `OFFLINE`. |
| `agent_version` | TEXT | Nullable. |
| `last_seen` | TIMESTAMPTZ | Updated on every heartbeat. |
| `cpu_total`, `mem_total` | INTEGER | Reported capacity. |
| `is_idle` | BOOLEAN | Whether the machine may claim. |
| `created_at`, `updated_at` | TIMESTAMPTZ | |
| `revoked_at` | TIMESTAMPTZ | Nullable; required when revoked. |

**Constraints and indexes:** unique `hostname`; index on
`(approval_status, runtime_status)`; CHECK constraints that a revoked worker
carries `revoked_at` and is never left looking idle.

**Why HMAC and not Argon2 for the token:** a worker token is a machine-generated
256-bit secret, so there is no dictionary to attack. The risk is a database dump
handing over working machine credentials, which a keyed hash removes: without the
pepper the stored hash is useless. The comparison is constant-time.

### `worker_heartbeats`

A historical health sample per heartbeat. This table grows with
(machines x heartbeat rate) and is read only by operational tooling.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `worker_id` | UUID | FK to `workers`, `ON DELETE CASCADE`. |
| `timestamp` | TIMESTAMPTZ | Defaults to insertion time; a client-supplied time is not trusted here. |
| `load1` | DOUBLE PRECISION | 1-minute load average. |
| `mem_free_mb` | INTEGER | |
| `active_jobs` | INTEGER | |
| `is_idle` | BOOLEAN | |

**Indexes:** `(worker_id, timestamp)` serves "recent samples for this worker".
CHECK constraints keep `load1` and `active_jobs` non-negative.

### `images`

The Docker image allow-list. Students never name a repository directly; they
submit a reference that must resolve to an `ALLOWLISTED` row here.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `name` | TEXT | Unique Docker reference, for example `alpine:3`. |
| `digest` | TEXT | Nullable during M0; when present, claims return a digest-pinned reference. |
| `status` | `ImageStatus` | `ALLOWLISTED` or `BLOCKED`. |
| `added_by` | UUID | Nullable. FK to `users`, `ON DELETE SET NULL`. Administrator who added it. |
| `added_at`, `updated_at` | TIMESTAMPTZ | |

**Constraints and indexes:** unique `name`; index on `status`.

**Why keep `BLOCKED` rows rather than delete:** historical jobs keep a resolvable
image reference, and re-approving an image does not require re-creating the row.

### `jobs`

A student-submitted computational job.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `user_id` | UUID | FK to `users`, `ON DELETE CASCADE`. |
| `image_id` | UUID | FK to `images`, `ON DELETE RESTRICT` (an image in use cannot vanish). |
| `command` | JSONB | Container argv, a non-empty array of strings. |
| `cpu` | DECIMAL(4,2) | vCPU, so 0.5 increments are exact. |
| `memory_mb` | INTEGER | |
| `timeout_s` | INTEGER | |
| `priority` | INTEGER | Higher runs first. Kept plain so future fair-share admission can vary it. |
| `status` | `JobStatus` | `QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED`, `CANCELLED`. |
| `attempt_count` | INTEGER | Attempts dispatched so far. |
| `max_attempts` | INTEGER | Default 3. |
| `submitted_at` | TIMESTAMPTZ | Queue ordering key. |
| `started_at` | TIMESTAMPTZ | Nullable. Set on first claim. |
| `finished_at` | TIMESTAMPTZ | Nullable; required for a terminal status. |
| `failure_reason` | TEXT | Nullable. Stable identifier such as `exit_nonzero`, `timed_out`, `cancelled_by_user`. |
| `created_at`, `updated_at` | TIMESTAMPTZ | |
| `cancelled_at` | TIMESTAMPTZ | Nullable. Set when the owner cancels. |

**Constraints and indexes:**

- CHECK: CPU between 0.5 and 4, memory between 1 and 8192 MB, timeout between 60
  and 86400 seconds, `max_attempts` between 1 and 3, `attempt_count` between 0 and
  `max_attempts`.
- CHECK: `mod(cpu * 2, 1) = 0`, so a CPU request is an exact 0.5 vCPU multiple. The
  DTO enforces the same rule; the constraint stops a path that bypasses validation
  from storing a value like 0.7, which the worker would pass to `--cpus` and which
  no other job could share.
- CHECK: `command` is a non-empty JSON array whose elements are all strings.
- CHECK: a terminal status has a `finished_at` and a non-terminal status does not.
- CHECK: `started_at <= finished_at` when both are present.
- Index `(status, priority, submitted_at)` for the queue read.
- Index `(user_id, submitted_at)` for "my jobs".
- **Partial index** `jobs_claim_queue_idx` on `(priority DESC, submitted_at ASC)
  WHERE status = 'QUEUED'`. See "The claim query" below.

### `job_attempts`

One execution of a job on one machine. Created by the claim transaction and
closed by completion (or, in a later milestone, by the lease reaper).

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `job_id` | UUID | FK to `jobs`, `ON DELETE CASCADE`. |
| `attempt_no` | INTEGER | Sequential per job, starting at 1. |
| `worker_id` | UUID | FK to `workers`, `ON DELETE RESTRICT`. |
| `status` | `AttemptStatus` | `RUNNING`, `SUCCEEDED`, `FAILED`, `LOST`. |
| `started_at` | TIMESTAMPTZ | |
| `finished_at` | TIMESTAMPTZ | Nullable; required once the attempt is not `RUNNING`. |
| `exit_code` | INTEGER | Nullable. |
| `failure_reason` | TEXT | Nullable. |
| `created_at` | TIMESTAMPTZ | |

**Constraints and indexes:** unique `(job_id, attempt_no)` (the database-level
guarantee behind every "is this the current attempt?" check); index on `job_id`
and on `(worker_id, status)`; CHECK that `attempt_no >= 1` and that
`finished_at` is present exactly when the status is not `RUNNING`.

**Why `LOST` is distinct from `FAILED`:** `FAILED` means the container ran and
exited non-zero or timed out, which is terminal. `LOST` means the machine stopped
renewing the lease, which is the only case eligible for a retry (implementation
plan I-DR3).

### `job_leases`

The temporary ownership record that makes duplicate execution detectable.
`job_id` is the primary key, so a job can hold at most one lease.

| Column | Type | Notes |
|---|---|---|
| `job_id` | UUID | Primary key, FK to `jobs`, `ON DELETE CASCADE`. |
| `worker_id` | UUID | FK to `workers`, `ON DELETE RESTRICT`. |
| `attempt_no` | INTEGER | The attempt this lease authorises. |
| `lease_expires_at` | TIMESTAMPTZ | 15-second TTL; the worker renews every 5 s. |
| `heartbeat_at` | TIMESTAMPTZ | Last successful renewal. |
| `created_at`, `updated_at` | TIMESTAMPTZ | |

**Constraints and indexes:** index on `lease_expires_at` (the reaper's scan) and
on `worker_id`; CHECK that `attempt_no >= 1` and that
`lease_expires_at > created_at`.

**Why a lease at all:** the lease is what lets the API distinguish "this machine
is still reporting" from "this machine went away". Renewal, log ingestion and
completion all require the caller to own an unexpired lease for the matching
attempt, so a machine that lost its lease cannot overwrite a newer attempt's
result.

### `job_events`

Log lines and state-change records. Both live in one table so the log stream is a
single chronologically ordered read.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | Primary key. |
| `job_id` | UUID | FK to `jobs`, `ON DELETE CASCADE`. |
| `attempt_no` | INTEGER | Nullable for job-level state events. |
| `timestamp` | TIMESTAMPTZ | Event time; a skewed client clock is clamped server-side. |
| `type` | `JobEventType` | `LOG` or `STATE`. |
| `stream` | `LogStream` | `STDOUT` or `STDERR`; present exactly for `LOG`. |
| `message` | TEXT | Non-empty. |
| `created_at` | TIMESTAMPTZ | Insertion time; used as the ordering tie-break. |

**Constraints and indexes:** index `(job_id, timestamp)` for chronological reads;
index on `timestamp` for the age-based retention purge (30 days). CHECK that a
`LOG` row has a stream and a `STATE` row does not, and that `message` is not
empty.

**Size limits** are enforced by the API: a batch is capped at 64 KB, a single line
at 8 KB, and a job's total log storage at 5 MB, after which a single truncation
marker (`[labpool] Log storage for this job reached...`) is written and further
batches are dropped.

## The claim query

The queue is the hard part of this schema. The claim runs inside a transaction:

```sql
-- 1. Take the worker atomically, so one machine never holds two jobs.
UPDATE workers
   SET runtime_status = 'RUNNING', is_idle = false, last_seen = now(), updated_at = now()
 WHERE id = $1 AND approval_status = 'APPROVED'
   AND runtime_status NOT IN ('RUNNING', 'BUSY') AND is_idle = true;

-- 2. Lock the next admissible job the machine can actually run, skipping rows
--    other workers already locked. The worker join supplies its capacity, and a
--    job larger than the machine is skipped rather than selected.
SELECT ... FROM jobs j
  JOIN images i ON i.id = j.image_id
  JOIN workers w ON w.id = $1
 WHERE j.status = 'QUEUED' AND j.attempt_count < j.max_attempts
   AND i.status = 'ALLOWLISTED'
   AND j.cpu <= w.cpu_total
   AND j.memory_mb <= w.mem_total
 ORDER BY j.priority DESC, j.submitted_at ASC
 FOR UPDATE OF j SKIP LOCKED
 LIMIT 1;

-- 3..5. In the same transaction: job -> RUNNING, insert the attempt, insert the
-- lease, record a state event.
```

**Why the capacity filter is in the query, not after it:** a job that requests more
than the machine has must be skipped so the next eligible job can be considered.
Filtering after `LIMIT 1` would let one oversized job occupy the only slot and
starve every smaller job behind it in the queue.

**Why `FOR UPDATE SKIP LOCKED`:** without the row lock, two workers could select
the same row and both create an attempt, so the job would execute twice. With the
lock, the second worker's query skips the row the first worker has locked and
takes the next one. That is what makes "two workers cannot claim the same job"
true at the database level rather than by convention, and it is what lets
PostgreSQL be the queue without a broker.

**Why the partial index:** the queue read only ever wants `QUEUED` rows. A partial
index keeps that structure small no matter how much finished job history
accumulates, and its column order matches the `ORDER BY`, so PostgreSQL can walk
it in order and stop at the first unlocked row.

**Why the worker update comes first:** it turns "is this machine allowed another
job?" into a compare-and-set on a row, so even two simultaneous claim requests for
the same machine cannot both proceed.

## State transitions

### Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> QUEUED: student submits
    QUEUED --> RUNNING: worker claims (attempt created, lease created)
    QUEUED --> CANCELLED: owner cancels before a claim
    RUNNING --> SUCCEEDED: complete exit_code = 0, timed_out = false
    RUNNING --> FAILED: complete exit_code != 0
    RUNNING --> FAILED: complete timed_out = true
    SUCCEEDED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

Application-level rules:

- A non-zero exit code and a timeout are **terminal** failures and are not retried
  (implementation plan I-DR3). Only a lease lapse (`LOST`) is retryable.
- A running job cannot be cancelled yet, because stopping the container requires a
  cancellation command the worker does not implement (M3). The API returns 409
  rather than marking the job cancelled while the container keeps running.
- Cancelling an already-cancelled job is idempotent (204).

### Attempt lifecycle

```mermaid
stateDiagram-v2
    [*] --> RUNNING: claim creates the attempt
    RUNNING --> SUCCEEDED: complete, exit 0
    RUNNING --> FAILED: complete, exit != 0 or timed out
    RUNNING --> LOST: lease expires (reaper, M2)
    SUCCEEDED --> [*]
    FAILED --> [*]
    LOST --> [*]
```

### Lease lifecycle

A lease exists only while an attempt runs. It is created by the claim, extended by
each successful renewal (every ~5 s), and deleted by completion or by the
administrator revoking the machine. An expired lease is evidence that the machine
stopped reporting; the reaper that turns it into a `LOST` attempt and a retry is
deferred to M2.

## Deferred schema work

The schema is designed to support, without restructuring, the following later
milestones. None of them is implemented in this pass:

- **Lease reaper and retry recovery (M2):** the `lease_expires_at` index and the
  `LOST` attempt status already exist; a scheduled job will use them.
- **Output manifest and download relay (M2):** will add a table or columns; the
  `complete` request does not require it today.
- **Log retention purge (M2):** the `job_events(timestamp)` index is in place for
  deleting rows older than 30 days.
- **Cancellation commands (M3):** the heartbeat response already carries a
  `commands` array, currently always empty.
- **Fair-share admission (M3):** the `priority` column and the centralised claim
  logic are where a per-student cap and CPU share will be applied.
- **Image digest allow-listing (M4):** the `digest` column already exists and is
  returned to the worker when present.
