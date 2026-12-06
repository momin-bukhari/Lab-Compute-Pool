# Lab Compute Pool — MVP Vertical Slice

**Status:** approved
**Scope:** one demoable end-to-end path, plus the roadmap that follows it
**Decision recorded:** MVP bar = "student loop + survives machine failure". Dashboard = student screens only.

---

## 1. Where the project actually stands

Verified by reading the code, not the plans.

| Component | State | Evidence |
|---|---|---|
| Job API (NestJS) | **Complete through Stage 2.** 22 contract endpoints plus two student-facing catalog endpoints. Supports lease renewal, lease expiry and retry, and worker offline detection. | `api/src/**`, `api/prisma/schema.prisma` (9 models, 5 migrations) |
| Worker agent (Go) | **Complete M0 skeleton.** Typed client matching all 5 worker endpoints exactly, poll loop with backoff, hardened `docker run` flag set pinned by a test, log streaming/batching, lease heartbeat, timeout kill, mock API. | `worker/internal/**`, `worker/README.md` |
| Tests | 5 API unit suites and 13 API integration suites. The integration suites require `TEST_DATABASE_URL`. Worker has `runner`, `scheduler`, `api`, `report` and `config` suites. The dashboard has 11 unit tests for the SSE parser. | `api/test/`, `worker/internal/*_test.go`, `dashboard/src/api/sse.test.ts` |
| **Dashboard** | **Exists as of Stage 1.** React 19 + Vite 6 SPA in `dashboard/`: sign in, submit, job list, job detail with a live log tail and an attempts table. Served by nginx behind Caddy. | `dashboard/src/**` |
| **Real API ↔ worker** | `worker-live` targets the real API under the `live` profile. The `worker` profile runs the mock API demonstration. | `deploy/compose.local.yml` |
| Deployment | `compose.local.yml` with the dashboard and Caddy added in Stage 1. No `compose.yml` for the free-tier VM, no `Caddyfile` for it, no CI. | `deploy/` |

### The gaps that matter for an MVP, in severity order

Stage 0 closed G1–G3. Stage 1 closed G5 and G6. Stage 2 closed G4.

| # | Gap | Consequence |
|---|---|---|
| **G1** | **Pepper mismatch in `deploy/compose.local.yml`.** The `api` service got `WORKER_TOKEN_PEPPER=local_development_worker_pepper_replace_in_production` (line 78); the `migrate`/seed service got `local_development_worker_pepper_change_me` (line 132). The pepper is the HMAC key (`api/src/common/security/worker-token.ts:36-38`), so the seeded token hash could never verify → **every worker request against the real API returned 401.** | **Hard blocker.** ✅ **Fixed (S0.1):** all four pepper sources now carry one value — the compose file defines it as a YAML anchor (`x-worker-token-pepper`) that both services reference, `api/prisma/seed.ts` falls back to it, and `api/.env.example` documents it. |
| **G2** | **Worker log batches are sized wrong.** `worker/internal/report/reporter.go` counts *text* bytes against a 64 KB cap; the API measures the *serialised body* (`api/src/workers/workers.service.ts:200`) and the worker also has no line cap against the API's `ArrayMaxSize(2048)`. | 413 / 400 → the whole batch is dropped. Logs silently vanish. ✅ **Fixed (S0.2):** the batch is sized by what it weighs on the wire — ≤512 lines and a 60 KB serialised body — and an oversized burst is split rather than dropped. |
| **G3** | **429 and 403 kill the worker.** `api.IsRetryable` treats only network errors and 5xx as retryable; the scheduler exits the process on any other 4xx. A 403 on `claim` is what a *pending, not-yet-approved* worker gets — so the worker dies before it can ever be approved. | Worker crash-loops. 429 is realistic: the global throttle is 300 req/min **per IP**, and lab machines share a campus NAT. ✅ **Fixed (S0.3):** `429` is retryable; a 403 on claim waits for approval (heartbeat kept alive, claim retried every 30 s); a 403 on heartbeat means revoked and ends the run. |
| **G4** | **No lease reaper.** A job whose machine died stayed `RUNNING` indefinitely. | ✅ **Fixed (S2.1):** the reaper marks expired attempts `LOST` and requeues jobs with attempts remaining (three total by default). |
| **G5** | **No student-facing image list.** `GET /images` is admin-only (`api/src/admin/admin.controller.ts:99`, class-level `@Roles(ADMIN)`), so a student UI cannot populate an image picker. | The submit form has nothing to show. ✅ **Fixed (S1.2):** `GET /catalog/images` returns the allow-listed images to any authenticated caller, and `GET /catalog/workers` does the same for the machines in the pool. |
| **G6** | **SSE needs a bearer token, so `EventSource` cannot be used.** The log stream is behind `JwtAuthGuard` (`api/src/jobs/jobs.controller.ts:113`) and `EventSource` cannot set an `Authorization` header. | A naive dashboard implementation silently never receives logs. Needs a `fetch` + `ReadableStream` SSE reader. ✅ **Fixed (S1.4):** `dashboard/src/api/sse.ts` reads the stream with `fetch` and a `ReadableStream`, with a tested frame parser. |

### Also present, but not MVP blockers

- No fair-share admission (≤2 jobs/student, ≤25% pool CPU) — assignment objective 4.
- No worker enrollment endpoint; workers exist only via `prisma/seed.ts`.
- `worker/internal/idle/idle.go` `IsIdle()` returns `true` unconditionally — the worker claims work even while a student is sitting at the lab machine.
- No cancel of a running job (409, honestly refused).
- No output artifact relay, no 30-day log purge, no Prometheus/Grafana, no registry, no digest pinning.
- `SubmitJobDto` has no `priority` field, so `Job.priority` is always 0 and the queue is pure FIFO.
- `worker/README.md` documents a `report.Reporter` API (`Batch`/`flush`/`HeartbeatLoop`) that does not exist; the real one is `Begin`/`Emit`/`Complete`. Worth fixing so the docs stop lying.

---

## 2. The vertical slice

> A student signs in to the dashboard, submits a script against an allow-listed image, and watches it get claimed by a real lab machine, run inside a hardened container, stream its logs live in the browser, and finish with an exit code. If that machine dies mid-job, the job requeues and finishes on another machine, up to three attempts.

### Exit criteria (all five must be demonstrable)

| # | Criterion | How it is shown |
|---|---|---|
| **E1** | One command starts the whole thing | `docker compose -f deploy/compose.local.yml --profile live up --build -d` → dashboard on one URL with the real worker running |
| **E2** | The happy path works end to end | Student logs in, submits the hello script, job goes `QUEUED → RUNNING → SUCCEEDED`, live logs appear in the browser, exit code 0 shown |
| **E3** | A machine failure is survivable | Stop the worker mid-job → within ~20 s the job returns to `QUEUED` → restart the worker → attempt 2 runs and succeeds. The detail page shows attempt 1 `LOST`, attempt 2 `SUCCEEDED` |
| **E4** | Isolation is real, not claimed | A script that tries `wget https://example.com` fails → proves `--network none`. A script printing `id -u` prints `1000` → proves non-root |
| **E5** | The tests prove it, not just the demo | New integration test for the reaper, new Go test for batch splitting, full existing suites green |

### How the slice is wired

```mermaid
flowchart LR
    subgraph Browser["Browser"]
        DASH["dashboard/ (React + Vite)"]
    end
    subgraph Server["One Docker host"]
        CADDY["caddy :8080<br/>SPA + /api proxy"]
        API["api :3000 (NestJS)"]
        DB[("postgres:16")]
    end
    subgraph Lab["Lab machine"]
        WRK["worker (Go binary)<br/>outbound only"]
        DOC["docker run --network none ..."]
    end

    DASH -->|"HTTPS + Bearer JWT"| CADDY
    CADDY -->|"/api/*"| API
    API --> DB
    WRK -->|"POST /workers/:id/claim<br/>heartbeat · events · complete"| API
    API -->|"job spec + lease"| WRK
    WRK --> DOC
    DOC -->|"stdout / stderr"| WRK
    WRK -->|"POST events (log batches)"| API
    API -->|"SSE log tail"| DASH

    REAP["LeaseReaperService<br/>@Interval 5s"] -.->|"expired lease → LOST → requeue"| DB
```

Two properties are preserved and must not be broken:

- **Workers only make outbound calls.** The lab machine opens no ports (assignment §5, NFR-6).
- **PostgreSQL is the queue.** Claim is the single serialisation point (`api/src/workers/workers.repository.ts` — `FOR UPDATE OF j SKIP LOCKED LIMIT 1`).

---

## 3. Development order

The order is by *what unblocks a real user*, not by milestone label. Stage 0 and Stage 1 are both prerequisites for the first demo; Stage 2 is what makes the product survive contact with reality.

```mermaid
flowchart TD
    S0["Stage 0 — Unbreak the loop<br/>pepper · batch sizing · 429/403 · UTF-8 · UUID"]
    S1["Stage 1 — The product surface<br/>dashboard + catalog endpoints"]
    S2["Stage 2 — The product survives<br/>lease reaper · retry · offline detection"]
    S3["Stage 3 — Prove it<br/>tests · demo script · demo-grade compose"]
    S0 --> S1 --> S2 --> S3
```

### Stage 0 — Unbreak the loop (worker ↔ API)

Nothing in Stage 1 is worth building until the worker can talk to the real API without dropping logs or dying.

> **Status: implemented.** S0.1–S0.5 are done; the implementation is recorded in `worker/IMPLEMENTATION_ORDER.md` §4 and the `worker/README.md` file inventory. Two things could not be exercised on the machine the work was done on: the compose stack (no Docker daemon) and the API integration suites (no PostgreSQL). The G1 check in §3's manual verification still needs one run on a Docker host.

**S0.1 — Fix the pepper mismatch.** *(blocker, ~5 min)* ✅
`deploy/compose.local.yml:132` — change the `migrate` service's `WORKER_TOKEN_PEPPER` to `local_development_worker_pepper_replace_in_production`, matching line 78. The direction is not arbitrary: `assertNoDevelopmentSecrets` (`api/src/config/env.validation.ts:180`) rejects any pepper containing `change_me` in production, so the `_replace_in_production` value is the correct one to converge on. Consider extracting both into a YAML anchor so the two can never drift again.

*Done, and wider than the plan expected:* the two compose services had already converged, but `api/prisma/seed.ts` and `api/.env.example` each carried a third and fourth value. All four sources now carry one value, and the compose file defines it once as the YAML anchor `x-worker-token-pepper`.

**S0.2 — Size log batches by their serialised size.** ✅
`worker/internal/report/reporter.go` — replace the text-byte accumulator with a serialised-size check:
- Marshal the candidate batch with `encoding/json` and require `len(payload) <= 60_000` (4 KB of headroom under the API's 64 KB limit).
- Cap each batch at **512 lines**, well under the API's `ArrayMaxSize(2048)` (`api/src/workers/dto/worker.dto.ts`).
- If a batch is too large, split it (halve, recursively) rather than dropping lines.
- On delivery failure, retry up to 3 times with 1 s / 2 s / 4 s backoff before dropping, and log the drop loudly rather than silently.

*Done:* the measurement lives in `api.EventsPayloadBytes`, which measures exactly the body `PostEvents` sends, so the reporter's arithmetic cannot drift from the wire.

**S0.3 — Stop treating 429 and 403 as fatal.** ✅
- `worker/internal/api/client.go` — `IsRetryable` must include `429`.
- `worker/internal/scheduler/scheduler.go` — split the claim-error handling:
  - `401` → fatal (bad token; fail fast is correct).
  - `403` on **claim** → *waiting for approval*: keep the heartbeat loop alive, stop claiming, retry every 30 s. The API deliberately lets a pending worker heartbeat (`api/src/workers/workers.service.ts:113-127`).
  - `403` on **heartbeat** → revoked: exit non-zero with a clear message.

*Done:* the heartbeat's fatal verdict reaches `Run` through a buffered channel, so a revoked machine stops the agent instead of polling a pool it was removed from.

**S0.4 — Truncate on a rune boundary.** ✅ `worker/internal/report/reporter.go` — `line.Text[:maxLineBytes]` can split a UTF-8 rune. Walk back to a rune boundary, matching the server's `truncateLine` (`api/src/workers/workers.service.ts:448`).

**S0.5 — Validate `WORKER_ID` as a UUID v4.** ✅ `worker/internal/config/config.go` — the API requires `ParseUUIDPipe({ version: '4' })` on every worker route. A typo currently becomes a permanent silent 401. Fail fast with a clear message instead.

*Done, and widened by one:* the seed's own check accepted any version 1–5 UUID, so it could register a worker id the API would refuse. It now requires v4, like the API.

### Stage 1 — The product surface

> **Status — complete.** S1.1–S1.6 are implemented and reviewed. The API and dashboard builds and lint checks passed, along with 68 API unit tests, 107 API integration tests against a disposable PostgreSQL database, and 11 dashboard SSE parser tests.
>
> A Chrome smoke test used the built dashboard via Vite preview and the real API. It verified sign-in, session restoration, catalog selection, job submission, live stdout and stderr, a completed attempt with the machine hostname and exit code 0, queued cancellation, and sign-out. The smoke test drove claim, event reporting, and completion through the worker HTTP endpoints. The Compose launch and real Docker job execution in E1 and E2 still need a Docker host.

**S1.1 — Scaffold `dashboard/`.** ✅

Stack: **React 19 + Vite 6 + TypeScript 5 + Tailwind CSS v4 + React Router 7 + TanStack Query 5.**

`docs/LabComputePool_Implementation_Plan.md` §2 records React and Vite as the dashboard stack. The `dashboard/dist` build supports the SPA fallback in §9.2 and §9.6.

```
dashboard/
├── package.json  vite.config.ts  tsconfig.json  index.html
├── Dockerfile              # node build stage → nginx runtime stage
├── nginx.conf              # SPA fallback + /api proxy
└── src/
    ├── main.tsx  App.tsx  index.css
    ├── api/
    │   ├── client.ts       # fetch wrapper: bearer token, error-envelope parsing
    │   ├── types.ts        # mirrors api/src/jobs/types/job.types.ts + admin.repository.ts
    │   ├── auth.ts  jobs.ts  catalog.ts
    │   └── sse.ts          # fetch-based SSE reader (see S1.4)
    ├── state/auth.tsx      # AuthProvider, useAuth, token in localStorage
    ├── components/         # Layout.tsx, JobStatusChip.tsx, ResourceInputs.tsx,
    │                       # LogViewer.tsx, DataTable.tsx, EmptyState.tsx
    ├── pages/              # LoginPage, NewJobPage, JobsPage, JobDetailPage, NotFoundPage
    └── lib/format.ts
```

`vite.config.ts` proxies `/api` → `http://localhost:3000` so the browser sees one origin in dev. `CORS_ORIGIN` in `deploy/compose.local.yml` is already `http://localhost:5173`, matching the Vite dev port — no CORS change needed.

*Done:* the tree above is what was built, with three additions. `lib/` holds `format.ts` (every machine-readable value is formatted in one place), `constants.ts` (the API's own limits and the starter scripts) and `useNow.ts` (a ticking clock, so a relative timestamp is not read from the clock during a render). The design tokens live in `src/index.css` as Tailwind v4 `@theme` variables, so the palette, the type scale and the radii are defined once and cannot drift at a call site.

**S1.2 — New student-facing catalog endpoints.** ✅
`GET /images` is admin-only, so the image picker needs its own read path. Rather than making the admin route role-dependent (the admin controller is root-mounted with a class-level `@Roles(ADMIN)`), add a small module:

| Endpoint | Response | Notes |
|---|---|---|
| `GET /catalog/images` | `{ items: [{ id, name, digest }], total }` | `ALLOWLISTED` only. `JwtAuthGuard`. |
| `GET /catalog/workers` | `{ items: [{ id, hostname, runtime_status, is_idle, cpu_total, mem_total }], total }` | `APPROVED` only. Lets the UI show *which lab machine* ran a job. |

New files: `api/src/catalog/{catalog.module.ts, catalog.controller.ts, catalog.service.ts, catalog.repository.ts, dto/catalog.dto.ts}`; register in `api/src/app.module.ts`. Reuse the `ImagePublicRow` / `WorkerPublicRow` column lists already in `api/src/admin/admin.repository.ts` so no new shape is invented.

*Done:* the module exists with the documented paths and the documented responses, and `api/test/catalog/catalog.integration.spec.ts` covers the filters (a blocked image is absent, a pending and a revoked machine are absent), the response shape and the 401 for an unauthenticated caller.

The dashboard reads all catalog pages for the image picker, machine names, and pool counts.

*Done, and widened by one:* the job list now also carries `worker_id`, the machine holding the job's most recent attempt. Without it the jobs table cannot show the **MACHINE** column that the design calls for, and the only way to get it would have been a detail request per row. The id is returned rather than a hostname because a hostname belongs to the pool's membership, not to the job: the dashboard resolves it against `/catalog/workers`, which is the same source of truth the attempts table uses.

**S1.3 — Auth, list, submit, cancel.** ✅
- **Login** (`/login`): `POST /auth/login` → store `access_token` in `localStorage`; `GET /auth/me` on boot to validate; `POST /auth/logout` on sign-out. Any `401` clears the token and redirects to `/login`.
- **Jobs list** (`/jobs`): `GET /jobs?limit=50&offset=0&status=` → table with status chip, image, `cpu`/`memory_mb`, `submitted_at`, elapsed time, attempt count. Poll every 3 s while any job is `QUEUED` or `RUNNING` (TanStack Query `refetchInterval`). A job with `status=QUEUED && attempt_count>0` displays as **retrying** — derived, no schema change.
- **Submit** (`/jobs/new`): image `<select>` from `/catalog/images`; **script `<textarea>` → `command: ["sh", "-c", <script>]`**; `cpu` (0.5–4, step 0.5); `memory_mb`; `timeout_s`. Submit → `202 {job_id}` → navigate to `/jobs/:id`.
  - Guard the script length at 4096 characters (`MAX_COMMAND_ARG_LENGTH`, `api/src/config/job-limits.ts`) with a live counter. This is the honest limit of the MVP: no archive upload, so the script travels inline. Say so in the UI.
  - Ship three one-click starter scripts that actually work in `alpine:3`:
    - `echo "hello from the lab pool"; uname -a; id -u; nproc`
    - `for i in $(seq 1 5); do echo "step $i"; sleep 2; done` — shows the live tail streaming
    - `wget -qO- https://example.com || echo "no network — expected"` — proves `--network none`
- **Cancel**: `POST /jobs/:id/cancel` → 204 while `QUEUED`; on 409 render "running jobs cannot be cancelled yet" rather than a generic failure.

*Done:* all four are implemented. The 401 handling is in one place: the fetch wrapper clears the stored token and raises an event that the auth provider listens for, so a session the server has rejected stops looking signed in everywhere, not only on the page that happened to make the request.

*Done, with one honest departure:* the design also asks for a fair-share note under RESOURCES ("you can run 2 jobs at a time … capped at 25% of pool CPU"). Fair-share admission is deferred (§4) and is **not** enforced by the API, so the form does not claim a cap it does not enforce. It says what is true instead: the pool schedules whole jobs, so a large request waits longer than a small one.

**S1.4 — Live log tail over a `fetch`-based SSE reader.** ✅
`EventSource` cannot send an `Authorization` header, so it cannot authenticate against `GET /jobs/:id/logs`. Implement `api/sse.ts` as a `fetch` + `ReadableStream` reader:

```ts
export async function* streamJobEvents(
  jobId: string, token: string, signal: AbortSignal,
): AsyncGenerator<{ type: string; data: unknown }> {
  const res = await fetch(`/api/jobs/${jobId}/logs`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    signal,
  });
  // parse SSE frames on `\n\n`; read `event:` and `data:` fields (data may be multi-line)
}
```

The API emits `event: job-event` with a `JobEventDto` payload, and `event: job-finished` when the job reaches a terminal state (`api/src/jobs/job-log-stream.service.ts:79,125`). Because the stream replays from the beginning when no cursor is supplied, the SSE connection alone gives full history — no separate backfill call is needed.

`LogViewer.tsx` renders `type=LOG` lines coloured by `stream` (`STDOUT`/`STDERR`) and `type=STATE` lines as system markers, auto-scrolling with a "pause on scroll" affordance.

*Done:* `src/api/sse.ts` implements the reader exactly as sketched. The frame parser is a separate class (`SseParser`) rather than a function buried in the reader, because the boundaries a network read produces are the part that is easy to get wrong: a frame split across chunks, a multi-line `data:` field, a comment line, CRLF endings. `src/api/sse.test.ts` covers those cases — 11 tests.

*Done, and one addition:* a dropped connection is retried with a backoff. The server replays the whole history when no cursor is supplied, so a reconnect re-delivers everything; the client therefore recognises events it has already seen by their identifier and shows them once. The client cannot build the compound cursor the API's resume parameter needs, because the event payload does not carry `created_at`.

**S1.5 — Job detail.** ✅ `GET /jobs/:id` → status, image, resources, `failure_reason`, and an **attempts table** (`attempt_no`, worker hostname resolved via `/catalog/workers`, `status`, `exit_code`, `failure_reason`). The attempts table is what makes E3 legible.

*Done:* the page puts the transcript in the left two thirds and the run metadata in the right third, with the attempts table full width below both. `LOST` and `FAILED` are separate chips and `LOST` gets a dashed border, because they look alike in a list and mean opposite things: one means the machine disappeared and the job will run again, the other means the script ran and did not succeed.

**S1.6 — Serve it.** ✅ Add `dashboard` and `caddy` services to `deploy/compose.local.yml`:
- `dashboard`: multi-stage Dockerfile (`node:22` build → `nginx:alpine`), `nginx.conf` with SPA fallback and `/api` → `http://api:3000`.
- `caddy`: binds `:8080`, serves the built dashboard, proxies `/api/*` → `api:3000`, with SSE buffering disabled so the log tail is not delayed.

One origin → no CORS in the demo. `deploy/compose.yml` + `Caddyfile` for the free-tier VM stays deferred (see §6).

*Done.* The dashboard serves the built application on `:8081` with its own `/api` proxy. Caddy binds `:8080`, strips `/api` before forwarding API requests to `api:3000`, and sends dashboard routes to nginx. Both proxies flush log events as they arrive.

*Done, and one consequence:* Caddy now owns host port 8080, which the worker profile's mock API used. The mock API is published on host port **8082** instead. Nothing inside the compose network changed — the worker still reaches it as `mock-api:8080` — so only the host mapping and the three documents that named it changed.

### Stage 2 — The product survives failure

> **Status — complete.** S2.1–S2.3 are implemented. API build, typecheck and lint passed, along with 68 API unit tests and 113 integration tests against a disposable PostgreSQL database. The integration suite verifies that a second worker claims and finishes a job after the first worker's lease expires. A smoke test verified that the scheduled reaper recovers a job stranded by the previous revocation behavior after the migration restores its lease. The Docker Compose failure demo remains part of Stage 3.

**S2.1 — Lease reaper.** ✅ `api/src/workers/lease-reaper.service.ts` runs every 5 s through `@nestjs/schedule`, enabled by `ScheduleModule.forRoot()` in `api/src/app.module.ts`.

Each sweep, in one transaction per expired lease:

1. Select an expired lease and lock it with its job using `FOR UPDATE SKIP LOCKED`.
2. Mark the attempt `RUNNING → LOST`, `finishedAt = now`, `failureReason = 'lease_expired'`. Required by `job_attempts_finished_at_matches_status_check` (a closed attempt must carry a finish time).
3. Decide the job's fate from `attempt_count` vs `max_attempts`:
   - **attempts left** → job `RUNNING → QUEUED`, `finishedAt = null`, `startedAt = null`, `failureReason = null`. Required by `jobs_finished_at_matches_status_check` (a non-terminal job must not carry a finish time).
   - **no attempts left** → job `RUNNING → FAILED`, `finishedAt = now`, `failureReason = 'lease_expired_retries_exhausted'`.
4. Delete the lease row.
5. Return the worker to `IDLE` when its last-seen timestamp is fresh and its approval status allows it. Stale and revoked workers stay out of the pool.
6. Write a `STATE` `JobEvent` explaining what happened ("attempt 1 lost: worker lease expired; requeued for attempt 2").

The next claim then picks the job up with `attemptNo = attempt_count + 1` (`api/src/workers/workers.repository.ts`), which is already how the claim query computes it.

**Retry semantics, stated explicitly:** a job is retried **only on machine failure (lease expiry)**. A job that exits non-zero is a legitimate failure and stays terminal — `completeAttempt` already maps `exit_code !== 0` → `FAILED`. This matches the assignment ("retry it up to three times *if the machine fails*") and avoids re-running a script that fails on its own merits.

Revocation blocks new worker requests and preserves the lease until expiry. A data migration restores expired leases for attempts stranded by older versions that deleted a lease on revocation.

**S2.2 — Worker offline detection.** ✅ The same sweep marks workers `OFFLINE` with `is_idle = false` when `last_seen` is older than 60 s. A subsequent heartbeat restores availability from the reported activity and any lease the worker still holds.

**S2.3 — Make the reaper testable.** ✅ `sweep()` is public. PostgreSQL integration tests call it directly to cover requeue, retry exhaustion, cancelled jobs, nonzero exits, revoked workers and heartbeat recovery.

### Stage 3 — Prove it

**New tests**

| Test | File | Asserts |
|---|---|---|
| ✅ Reaper requeues | `api/test/workers/lease-reaper.integration.spec.ts` | expired lease → attempt `LOST`, job `QUEUED`, `attempt_count` 1, lease deleted, worker `IDLE` |
| ✅ Reaper exhausts retries | same file | three expiries → job `FAILED`, `failure_reason = 'lease_expired_retries_exhausted'` |
| ✅ Reaper respects terminal jobs | same file | a `CANCELLED` job remains terminal |
| Batch splitting | `worker/internal/report/reporter_test.go` | a 200 KB / 5000-line burst is delivered as multiple valid batches, none over the API's limits |
| Retry classification | `worker/internal/api/client_test.go` | `IsRetryable(429) == true`, `IsRetryable(403) == false`, `IsRetryable(401) == false` |
| SSE parsing | `dashboard/src/api/sse.test.ts` | frames split on `\n\n`, multi-line `data:` handled, `job-finished` detected |

**Commands**

```bash
# API
cd api && npm run typecheck && npm run lint && npm run test:unit
createdb labpool_test
DATABASE_URL=postgresql://labpool:labpool_dev@localhost:5432/labpool_test npm run prisma:deploy
TEST_DATABASE_URL=postgresql://labpool:labpool_dev@localhost:5432/labpool_test npm run test:integration

# Worker
cd worker && go build ./... && go vet ./... && gofmt -l . && go test ./... && go test -race ./...
```

**Manual verification** (run from the repository root, in your own terminal)

```bash
# 1. Start the stack with the real worker
docker compose -f deploy/compose.local.yml --profile live up --build -d

# 2. Confirm the worker can authenticate against the real API (this is the G1 check)
docker compose -f deploy/compose.local.yml logs -f worker-live
#    expect: no 401 in the worker log, and a heartbeat row in Postgres

# 3. Open the dashboard
#    http://localhost:8080   →   student@labpool.local / student_dev_password

# 4. API-level smoke (no browser needed)
TOKEN=$(curl -s -X POST http://localhost:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"student@labpool.local","password":"student_dev_password"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')

curl -s -X POST http://localhost:8080/api/jobs \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"image":"alpine:3","command":["sh","-c","echo hello from the pool; id -u"],"cpu":0.5,"memory_mb":256,"timeout_s":60}'
#    expect: {"job_id":"...","status":"QUEUED"}

curl -s -H "Authorization: Bearer $TOKEN" http://localhost:8080/api/jobs
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:8080/api/jobs/<job_id>
```

**The failure demo (E3)**

```bash
# 1. Submit a long job:  sh -c 'sleep 300'
# 2. While it is RUNNING, kill the worker container to simulate an abrupt failure:
docker compose -f deploy/compose.local.yml --profile live kill worker-live
# 3. Wait ~20 s (lease TTL 15 s + reaper interval 5 s).
#    The dashboard shows the job fall back to QUEUED, attempt 1 marked LOST.
# 4. Bring the machine back:
docker compose -f deploy/compose.local.yml --profile live up -d
# 5. The worker claims it again: attempt 2 starts. The detail page shows
#    attempt 1 LOST / attempt 2 RUNNING.
```

---

## 4. What this slice deliberately does not include

Listed so the boundary is explicit and so it is clear these are decisions, not oversights.

| Deferred | Why not now | When |
|---|---|---|
| Fair-share admission (≤2 jobs/student, ≤25% pool CPU) | Assignment objective 4, but it is invisible until there is more than one student competing, and it touches the claim transaction — the system's serialisation point. Getting it wrong is worse than not having it. | After the slice, before real users |
| Worker enrollment + one-time tokens | The seeded worker is enough for a one-machine demo. Enrolment is M1 scope and needs a new endpoint plus an admin flow. | After the slice |
| Real idle detection (DR-7) | `IsIdle()` returning `true` means the worker will claim work on a machine a student is using. **This is a demo-honesty problem**: it must be stated plainly in the demo, not hidden. | After the slice, before a real lab |
| Output artifacts + download relay | Needs a new table, a manifest on `complete`, a pending-request mechanism, and worker-side upload. Large. | After the slice |
| Cancel a running job | The API honestly refuses with 409 today. Implementing it means a command channel plus worker-side container kill. | After the slice |
| 30-day log purge | `LOG_RETENTION_DAYS` exists but is unused. Cheap to add, but nothing accumulates yet. | With observability |
| Prometheus / Grafana / alerts | Needs a metrics endpoint that does not exist. | Observability stage |
| Private registry + digest pinning | The seed allow-lists `alpine:3` by tag. Fine for the demo. | Supply-chain stage |
| Job priority in the submit DTO | `Job.priority` exists but is unreachable from the API. | With fair share |
| Student self-registration | Seeded accounts are enough for a demo; SSO is the real provisioning path. | With identity |
| Source archive upload | The MVP carries the script inline via `sh -c`, capped at 4096 characters. | With the relay |
| `deploy/compose.yml` + `Caddyfile` for the free-tier VM | The local stack already demonstrates the whole path. | Immediately after the slice |

---

## 5. Risks in this slice

| Risk | Likelihood | Mitigation |
|---|---|---|
| The API's global throttle is **per IP** (300 req/min, `api/src/app.module.ts`). 30 lab machines behind one campus NAT produce ~720 req/min → 429 storm. | High at scale, zero at demo scale | Fix S0.3 so 429 is survivable. Note the structural fix (key the worker throttle by token, not IP) as a follow-up. |
| Docker socket access on the lab machine means the agent is host-root-equivalent | Certain | Already accepted in `worker/README.md` (the socket already implies host control). Rootless Docker stays an open Phase 0 question. |
| The image must exist or be pullable on the lab machine. `--network none` applies to the *job* container, not the daemon, so `docker run` can pull — but only if the host has egress. | Medium | `docker pull alpine:3` on the lab machine beforehand. Image pre-pull on worker start is M4. |
| SSE holds one DB query per second per open tab | Low at demo scale | Bounded by the stream's teardown on disconnect. |
| The worker currently claims work on an occupied machine | Certain | Stated explicitly in the demo. Real idle detection is deferred and flagged. |
| `@nestjs/schedule` is a new runtime dependency | Low | One dependency, standard, one `forRoot()` call. |

---

## 6. Recommended order after the slice

Once the five exit criteria are met, the order by *what unblocks the next real user*:

1. **Fair-share admission** — the pool's fairness claim is an explicit assignment objective and is meaningless with one student.
2. **Worker enrollment** — onboarding machine 2 is what turns this from a demo into a pool. This is the product's actual value.
3. **Real idle detection** — required before a single student in a real lab is affected.
4. **Source archive + output relay** — the difference between "run a one-liner" and "run my coursework".
5. **Free-tier deployment** (`deploy/compose.yml` + `Caddyfile`, Oracle Always Free tier or equivalent — $0 is a hard constraint) with HTTPS.
6. **Cancel a running job**, then **priority ordering**.
7. **Observability**: `GET /metrics`, Prometheus, Grafana, the `last_seen` alert, the 30-day purge, and a k6 load test against the 10 s start / 200 ms p95 targets.

---

## 7. Documentation changes that accompany the work

| Document | Change |
|---|---|
| `docs/LabComputePool_Implementation_Plan.md` §2 | ✅ Updated for Stage 1: "plain JS or Vue — no build ceremony" → React 19 + Vite 6, so it agrees with §9.2/§9.6 and with the code that was written. |
| `docs/LabComputePool_Implementation_Plan.md` | ✅ Updated for Stage 1: §3.5 API:CATALOG added, §3.8's dashboard read paths documented, and the module tree and the repo layout now list `catalog/` and the dashboard's real stack. |
| `docs/LabComputePool_Implementation_Plan.md` §3.7 | ✅ Updated for Stage 0: the Reporter's batch policy (1 s tick, ≤512 lines, ≤60 KB serialised, split rather than dropped) and the Scheduler's `429`/`403` handling; the "running jobs keep going niced" claim corrected — the agent applies no `nice`/`ionice`. |
| `docs/API_CONTRACT.md` | ✅ Updated for Stage 1: the two catalog endpoints added with their response shapes and filters, the `sh -c` inline-script convention and the 4096-character limit stated, and the job list/detail responses now show `worker_id`. |
| `docs/API_CONTRACT.md` | ✅ Updated for Stage 0: the claim endpoint no longer treats *every* non-retryable error as fatal (`403` now means "waiting for approval"), the heartbeat endpoint documents that `403` means revoked, and the events endpoint states that the 64 KB limit is measured against the serialised request. |
| `docs/LabComputePool_NestJS_Backend_Plan.md` | ✅ Updated for Stage 0: the same claim-error rationale, the heartbeat's revoked-only `403`, and the fact that the batch cap is measured against the serialised batch. |
| `docs/LabComputePool_Worker_Local_Docker_Plan.md` | ✅ Updated for Stage 0: the file tree (new test suites), the events contract, and the Scheduler/Reporter design now match the implementation. ✅ Updated for Stage 1: the mock API's host port moved to 8082, and the §3.7 cross-reference now matches the renumbered plan. |
| `docs/LabComputePool_User_Interaction_Plan.md` | ✅ Updated for Stage 0: the worker's listening loop states the real batch limits instead of "~1 s/N KB". |
| `api/README.md` | ✅ Updated for Stage 0: the pepper must match the seed's (the silent-`401` failure mode), and `WORKER_ID` must be a UUID v4. ✅ Updated for Stage 1: the catalog endpoints and module added, and the compose section now mentions the dashboard. |
| `dashboard/README.md` | New. The dashboard's stack, how to run it, the three things worth knowing (the SSE reader, the proxy buffering, the design tokens) and what it deliberately does not do. |
| `worker/README.md` | Fix the `report.Reporter` API description (`Batch`/`flush`/`HeartbeatLoop` → `Begin`/`Emit`/`Complete`), the `Start` signature, the `Heartbeat` return type, the "no `internal` package imports another" claim (`runner` and `report` both import `internal/api`), and the "running jobs continue niced" claim (no nice/ionice exists). ✅ Updated for Stage 1: the mock API's host port is 8082. |
| `worker/IMPLEMENTATION_ORDER.md` | Add a Stage-2 section for the lease-reaper/client-fixes work, and mark the §4 verification checklist as satisfied once a Docker host is available. *(The client-fixes half is done: §4 of that document now records the Stage 0 client fixes; the verification checklist moved to §5 and is still unsatisfied — it needs a Docker host.)* ✅ Updated for Stage 1: the mock API's host port. |
| `LabComputePool_MVP_Slice.md` | This document. It lives in the repository root so it is visible next to `Assignment1_Lab_Compute_Pool.docx` and the `docs/` folder. |
