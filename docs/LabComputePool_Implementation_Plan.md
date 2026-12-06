# Lab Compute Pool — Implementation Plan

**Course:** SE-315 Cloud Computing · **Track A: Solutions for Cloud**
**Basis:** `LabComputePool_Architecture.md` (decision records DR-1…DR-10) and the user-interaction walkthrough (`LabComputePool_User_Interaction_Plan.md`)
**Status:** Build plan — decisions finalized; milestones, module contracts, states, tests, and the $0 deployment.
**Companions:** the architecture report says *why* the system is shaped this way; the walkthrough says *what using it feels like*; this document says *how it gets built* — where to start, module inputs/outputs, responsibilities, states, and the tests that prove each step.

---

## 0. Decisions finalized for the build

| # | Fork | Decision |
|---|------|----------|
| I-DR1 | Build order | **Vertical slice first** (walking skeleton, then widen) |
| I-DR2 | Repository | **Monorepo** with per-component CI |
| I-DR3 | Retry semantics | **Retry only on machine failure** (lease lapse); exit ≠ 0 and timeout are terminal |
| I-DR4 | Hosting | **Oracle Always Free VM** (2 OCPU / 12 GB) — whole central stack self-hosted for $0; data-on-campus (NFR-4) consciously relaxed |
| — | Diagrams | Mermaid (renders on GitHub, stays editable as text) |

---

## 1. Where to start — build strategy

### I-DR1 — Build order

**Context:** Four builders, one term, and three risk concentrations: the worker's container control on real lab hardware, the API's queue/fair-share logic, and the dashboard. Whatever is built first defines what is *proven* first.

| Option | Pros | Cons |
|--------|------|------|
| **Vertical slice first (chosen)** | Integration risk (rootless Docker on real machines, outbound-only poll loop, lease timing) surfaces in week one; every later milestone plugs into a working pipeline; a demo exists from M0 onward | Early code is throwaway-quality; stubs must be replaced, not extended |
| Schema + API first | Clean contracts and easy parallel work early | The riskiest unknowns stay untested until late; mock-worker assumptions break on real Docker |
| Worker first | Maximum calendar time on container hardening and idle detection | API/UI land late; integration risk piles up at the end of the term |

**Decision: vertical slice first.** M0 is a *walking skeleton*: one real machine, one student, one pinned image, end to end with everything else stubbed. Width is added in slices (auth → hardening → fairness → supply chain → observability), never in layers.
**Residual risk:** some M0 scaffolding (hard-coded allow-list, single admin token) is rewritten in M1/M4 — accepted, it is deliberately small.

### 1.1 Milestone ladder

Each milestone is demo-able on its own and retires specific requirements. Mapping to architecture §5 phases is shown per milestone.

| M | Name | Scope | Exit criteria (demo) | Retires | Phase |
|---|------|-------|----------------------|---------|-------|
| **M0** | Walking skeleton | Monorepo scaffold; compose stack (Postgres + NestJS API + Caddy); schema v1; minimal `POST /jobs`, `claim`, `events`, `complete`; minimal Go worker (poll loop, idle gate hard-coded, basic `docker run`); dumb form + list page; allow-list = one pinned public image (registry comes in M4) | Submit hello-world from a browser → runs on the lab machine → exit code and logs visible | Proves FR-1 path and the outbound-only loop (NFR-6) works on real hardware | §5 Ph 1 |
| **M1** | Identity & enrollment | Local accounts + JWT (SSO behind an interface, DR-6); worker enroll with one-time tokens; admin approve/revoke; per-machine tokens; admin portal v1 | New machine enrolls by token, admin approves it, it starts claiming; a revoked machine stops | FR-7 (machine onboarding), DR-6 | §5 Ph 1 |
| **M2** | Isolation & failure semantics | Full container hardening flag set; rootless/userns fallback per machine; lease + reaper + retry ≤ 3; timeout kill; output manifest + **download relay**; archive upload with size cap; failure-injection tests | Kill the worker mid-job → job requeues and completes on another machine; `curl` inside job fails; non-root uid verified | FR-3, FR-6, output half of FR-1/FR-9, DR-9 | §5 Ph 2 |
| **M3** | Fair share & dashboard | Claim-time admission (≤ 2 jobs/user, ≤ 25 % pool CPU while others wait — DR-8); priority ordering; SSE live logs; cancel; fair-share queue reasons in UI | 3 students × 3 jobs → caps hold; live log tail visible; cancel kills a running job | FR-4, FR-8 full | §5 Ph 3 + 4 |
| **M4** | Image supply chain | Private registry on the server; admin allow-list CRUD pinned by digest; worker pre-pull on start/schedule; finalized multipart submission | Admin allow-lists an image by digest → student selects it → runs without internet anywhere | DR-5, FR-7 (images) | §5 Ph 4 |
| **M5** | Observability & validation | Pushgateway + Prometheus + Grafana; alerts (worker down, backlog, reaper activity); 30-day purge job; k6 load tests; final verification pass | Grafana panels populate; NFR-1/NFR-2 measured and passing; purge verified | NFR-7, FR-5 measurement, NFR-1/NFR-2 proof | §5 Ph 5 + 6 |

**Phase 0 prerequisite (gates M0, runs in parallel):** written admin approval, one-week lab-usage baseline started, rootless Docker verified on each machine model (userns-remap fallback recorded).

### 1.2 Week one = M0, literally

1. Scaffold monorepo + CI (§2).
2. `deploy/compose.yml`: Postgres + API + Caddy on the server.
3. Schema v1 (§4.5) + one migration tool.
4. API: `POST /jobs`, `POST /workers/:id/claim`, `POST …/events`, `POST …/complete` — no auth beyond one shared dev token.
5. Worker: poll loop → `docker run hello-world`-class job → report exit code.
6. One static HTML page: submit form + job list.
7. Demo on one real lab machine; record what broke.

---

## 2. Repository layout & CI

### I-DR2 — Repository and CI shape

**Context:** Four people, two languages, shared deploy assets and docs.

| Option | Pros | Cons |
|--------|------|------|
| **Monorepo (chosen)** | One PR spans API + worker when a contract changes; shared compose/deploy; single CI config | CI must be path-filtered to stay fast |
| Two repos (api / worker) | Independent versioning | Cross-repo contract changes need two PRs and a release dance — wrong default for a course team |
| Everything in one package | Simplest | No boundary between contexts; CI runs everything always |

**Decision: monorepo, path-filtered CI.** The worker ships as a static `linux/amd64` binary artifact from CI (the only artifact ever copied onto lab machines).

```
lab-compute-pool/
├── api/                      # NestJS — one app, four bounded contexts
│   └── src/
│       ├── auth/             # sessions, JWT, SSO adapter interface
│       ├── jobs/             # submission, validation, job state machine, logs SSE, cancel
│       ├── workers/          # enroll, heartbeat, claim + admission, events, complete, file relay
│       ├── admin/            # image allow-list, worker approval, purge
│       ├── catalog/          # read-only student reference data (images, workers)
│       ├── db/               # schema, migrations, claim transaction, reaper
│       └── main.ts
├── worker/                   # Go agent — builds to one static binary
│   ├── cmd/worker/main.go
│   └── internal/
│       ├── idle/             # IdleWatcher: /proc/loadavg + loginctl
│       ├── scheduler/        # poll/backoff timers, lease ownership, command handling
│       ├── runner/           # docker run wrapper (owns the hardening flags)
│       └── report/           # log batching, heartbeats, uploads, push metrics
├── dashboard/                # React 19 + Vite 6 SPA — builds to a static dist/ served by Caddy/nginx
├── deploy/
│   ├── compose.yml           # postgres + api + caddy (+ registry, prom stack from M4/M5)
│   ├── Caddyfile
│   ├── labpool-worker.service
│   ├── install-worker.sh     # one-shot installer (walkthrough §3)
│   └── prometheus/           # prometheus.yml, alerts, Grafana dashboards (M5)
└── .github/workflows/        # ci-api.yml, ci-worker.yml, ci-dashboard.yml, integration.yml
```

**CI:** lint + unit tests per component on every PR; `integration.yml` boots the compose stack, registers a fake worker, and runs the M0 smoke plus whichever integration tests the touched paths own.

---

## 3. Module map

```mermaid
flowchart LR
    subgraph clients["Clients"]
        BR["Student browser"]
        AP["Admin portal"]
    end
    GW["Caddy - TLS + static dashboard"]
    BR --> GW
    AP --> GW
    GW --> API

    subgraph API["Job API - NestJS"]
        AUTH["auth"]
        JOBS["jobs"]
        WK["workers"]
        ADM["admin"]
    end

    DB[("PostgreSQL - state + queue")]
    API --> DB

    W["Worker agent - Go"]
    DCK["Docker rootless / userns"]
    REG["Private registry"]
    PUSH["Pushgateway"]
    PROM["Prometheus"]
    GRAF["Grafana"]

    W -->|"outbound only: enroll, heartbeat, claim, events, complete"| API
    W --> DCK
    W -->|"pre-pull by digest"| REG
    W -->|"push metrics"| PUSH
    PUSH --> PROM
    PROM --> GRAF
```

One NestJS process hosts the four API contexts; the split is by ownership, not by deployment. The worker holds **no** listening port — every arrow touching it is outbound.

### 3.1 API:AUTH

- **Responsibility:** dashboard sessions; identity for every request; the SSO seam (DR-6).
- **Inputs:** `POST /auth/login` (local Argon2 credentials, or OIDC redirect when SSO exists).
- **Outputs:** JWT session; `req.user` for all other contexts; role (`student | admin`).
- **Owns:** `users`, `sessions` / `api_tokens`.
- **Depends on:** DB. **Built in:** M0 (single dev token) → M1 (real).

### 3.2 API:JOBS

- **Responsibility:** everything a student touches: submission validation, job state transitions, listing, log streaming, cancel.
- **Inputs:**
  - `POST /jobs` — multipart: `image_digest`, `command[]`, `cpu` (0.5–4 vCPU), `memory_mb` (≤ 8192 = half of a 16 GB machine, the contention-headroom cap), `timeout_s` (60–86 400), `archive` (tar/zip ≤ 200 MB).
  - `GET /jobs`, `GET /jobs/:id`, `GET /jobs/:id/logs` (SSE), `POST /jobs/:id/cancel`.
  - `GET /jobs/:id/output/:name` — ownership check, then creates the pending file request that API:WORKERS' relay fulfils (§5.2).
- **Outputs:** `202 {job_id}`; `jobs` row transitions; SSE stream fed from `job_events`; cancel either terminal (queued) or a **cancel command** queued for the worker (running).
- **Owns:** `jobs` (status field), validation rules, archive storage (server disk, 30-day TTL).
- **Depends on:** DB, API:AUTH, allow-list state from API:ADMIN. **Built in:** M0 → M3.

### 3.3 API:WORKERS

- **Responsibility:** the worker-facing plane: enrollment, heartbeats, the **claim transaction** (fair-share admission + atomic queue pop), event ingest, completion, and the download relay. This is the system's serialization point (DR-1, DR-8).
- **Inputs / outputs (exact contracts):**
  - `POST /workers/enroll` `{one_time_token, hostname, cpu_total, mem_total, agent_version}` → `201 {worker_id, machine_token}` — token stored hashed, shown once.
  - `POST /workers/:id/heartbeat` `{load1, mem_free_mb, active_jobs, is_idle}` → `200 {commands: []}` — pending server tasks ride the response: `cancel <jobId>`, `send_file <jobId> <name> <one_time_url>`.
  - `POST /workers/:id/claim` → `200 {job_id, attempt_no, image_digest, command, cpu, memory_mb, timeout_s, input_url, input_sha256, lease_expires_at}` or `204`. One transaction (§4.4).
  - `POST /workers/:id/jobs/:jobId/heartbeat` → `200 {lease_expires_at}` (renew; lease TTL = 15 s ≈ 3 missed 5 s heartbeats).
  - `POST /workers/:id/jobs/:jobId/events` `{attempt_no, batch: [{ts, stream, text}]}` → `202` (≤ 64 KB/batch; lines truncated > 8 KB; 5 MB per-job cap then drop-with-marker).
  - `POST /workers/:id/jobs/:jobId/complete` `{attempt_no, exit_code, timed_out, manifest: [{name, size, sha256}]}` → `200`.
  - `POST /workers/:id/jobs/:jobId/output/:name` — file bytes, one-time scoped URL (relay target; extends arch §2.3).
- **Owns:** `workers`, `worker_heartbeats`, `job_attempts`, `job_leases`, `pending_file_requests`; the claim transaction; the reaper.
- **Depends on:** DB. **Built in:** M0 → M2 (relay) → M3 (admission).

### 3.4 API:ADMIN

- **Responsibility:** image allow-list (add by digest, block), worker approval/revocation, metrics relay (`GET /metrics`), 30-day purge job.
- **Inputs:** `GET/POST /images`, `POST /workers/:id/approve|revoke`, `GET /workers`, purge trigger.
- **Outputs:** allow-list state consumed by API:JOBS validation and worker pre-pull; approval state consumed by claim.
- **Owns:** `images`, purge job. **Depends on:** DB. **Built in:** M1 (approve) → M4 (images) → M5 (purge).

### 3.5 API:CATALOG

- **Responsibility:** read-only reference data for the student dashboard: the images a job may be submitted against, and the machines that make up the pool.
- **Inputs:** `GET /catalog/images`, `GET /catalog/workers`.
- **Outputs:** `{ items, total }`. Images are `ALLOWLISTED` only; workers are `APPROVED` only.
- **Why it exists:** `GET /images` and `GET /workers` are ADMIN-only, and a student dashboard needs the same rows to populate an image picker and to name the machine that ran a job. The catalog is a narrow projection of the same tables rather than a weakening of the administrative routes.
- **Owns:** nothing. **Depends on:** DB. **Built in:** M0 (alongside the dashboard).

### 3.6 DB (PostgreSQL)

- **Responsibility:** single source of truth **and** the queue (DR-1). All multi-row transitions happen here, inside API transactions.
- **Owns:** schema of arch §2.2 plus `pending_file_requests`. Writer map: JOBS → `jobs` (status), WORKERS → `job_attempts`, `job_leases`, `pending_file_requests`, ADMIN → `images`; worker writes arrive *only* through API:WORKERS.
- **Built in:** M0 (v1) → M3 (admission columns) → M5 (TTL sweep).

### 3.7 WORKER:AGENT (Go)

- **Responsibility:** be the machine's only participant: decide idleness, pull work, run it isolated, report honestly, survive API outages.
- **Internal pipeline and dataflow:**

```mermaid
flowchart LR
    IW["IdleWatcher<br/>/proc/loadavg + loginctl"] -->|"is_idle edge"| SC["Scheduler<br/>poll + backoff, lease ownership"]
    SC -->|"start / kill"| RN["Runner<br/>docker run + hardening flags"]
    RN -->|"log lines, exit, /out files"| RP["Reporter<br/>batches, uploads, push metrics"]
    RP -->|"job heartbeat renews lease"| SC
    SC -->|"claim / heartbeat / events / complete"| API["Job API"]
```

  - **IdleWatcher** — in: `/proc/loadavg`, `loginctl`/`who`; out: `is_idle` edge events. Guard: **no interactive session AND load1 < threshold sustained 10 min** (DR-7). Any activity flips it off instantly (contention policy: a job that is already running keeps going, claiming stops; the agent applies no `nice`/`ionice`).
  - **Scheduler** — owns poll (5 s) and backoff (exponential to 60 s when the API is unreachable or throttles the request with `429`), command execution from heartbeat/claim responses, lease-ownership check before reporting (a job may have been requeued and re-claimed elsewhere after a network partition — DR-9). A `403` on claim means "not approved yet": the claim is retried every 30 s while the heartbeat keeps proving the machine is online; a `403` on the heartbeat means revoked, and the agent stops.
  - **Runner** — owns the hardening flag set: `--rm --network none --cpus … --memory … --pids-limit … --read-only` + tmpfs `/tmp`, `--cap-drop ALL --security-opt no-new-privileges --user 1000`, timeout kill; tmpfs `/out` and the read-only `/work` archive mount arrive with M2 (input/output relay).
  - **Reporter** — batches logs (1 s tick; each request ≤512 lines and ≤60 KB *serialised*, split rather than dropped when a burst exceeds either limit; lines >8 KB truncated on a rune boundary), job heartbeats (5 s), completion, output uploads on relay commands, pushgateway metrics on the heartbeat cycle (DR-10).
- **Owns:** local scratch (`/var/lib/labpool/outputs/<job-id>/`), its machine token file (root-only).
- **Built in:** M0 (skeleton) → M2 (hardening, relay, reaper-proofing).

### 3.8 DASHBOARD · GATEWAY · REGISTRY · OBS

| Module | Responsibility | Inputs → Outputs | Milestone |
|---|---|---|---|
| DASHBOARD | Student/admin SPA: submit form (§ walkthrough), job list, live logs, output download; admin: approvals, allow-list | REST + SSE → user actions | M0 dumb form → M3 full |
| GATEWAY (Caddy) | TLS, reverse proxy, static hosting | browser ↔ API | M0 |
| REGISTRY | `registry:2` on the server; allow-listed digests only | worker pulls by digest | M4 |
| OBS | Pushgateway + Prometheus + Grafana + alerts | worker pushes → panels/alerts | M5 |

**The dashboard's read paths.** The SPA is React 19 on Vite 6, built to a static
`dist/` that the gateway serves with a single-page fallback. Its data comes from
three groups of endpoints:

- `GET /catalog/images` and `GET /catalog/workers` — the reference data (§3.5):
  the image picker and the machine names.
- `GET /jobs`, `GET /jobs/:id`, `POST /jobs`, `POST /jobs/:id/cancel` — the job
  itself.
- `GET /jobs/:id/logs` — the live transcript, over Server-Sent Events.

The log stream sits behind the JWT guard and `EventSource` cannot send an
`Authorization` header, so the dashboard reads it with `fetch` and a
`ReadableStream` rather than with `EventSource`. The gateway must not buffer
that response either, or the transcript arrives in bursts instead of line by
line.

---

## 4. States

### 4.1 Job state machine

Fair-share holds are **not** states: a queued job that admission currently refuses is simply not claimable — it stays `queued` (the UI derives a "queued (fair-share)" label). Same for "retrying": derived from `status=queued ∧ attempt_count>1`.

```mermaid
stateDiagram-v2
    [*] --> queued: submit validated
    queued --> running: claim granted (API, lease set)
    queued --> cancelled: cancel (API)
    running --> succeeded: complete, exit 0 (worker)
    running --> failed: complete, exit non-zero (worker)
    running --> failed: timeout kill (worker)
    running --> queued: lease expired, attempts < 3 (reaper)
    running --> failed: lease expired, attempts = 3 (reaper)
    running --> cancelled: cancel command executed (worker)
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
```

| From → To | Trigger | Actor | Side effects |
|---|---|---|---|
| – → queued | valid submission | API:JOBS | archive stored; job row |
| queued → running | claim granted | API:WORKERS | `job_attempt` created; lease set; input URL minted |
| running → succeeded | `complete`, exit 0 | worker | `finished_at`; outputs listed by manifest |
| running → failed | `complete`, exit ≠ 0 | worker | `failure_reason=exit_nonzero` — **no retry** (I-DR3) |
| running → failed | timeout fired | worker | `failure_reason=timed_out` — **no retry** |
| running → queued | lease expired, attempts < 3 | reaper (API) | attempt → `lost`; `attempt_count++` |
| running → failed | lease expired, attempts = 3 | reaper (API) | `failure_reason=attempts_exhausted` |
| queued → cancelled | cancel while queued | API:JOBS | terminal |
| running → cancelled | cancel command executed | worker + API | container killed; `failure_reason=cancelled` |

### 4.2 Attempt and lease

An **attempt** is one claim-to-exit unit on one machine; retries create new attempts (`attempt_no` 1…3).

```mermaid
stateDiagram-v2
    [*] --> attempt_running: claim
    attempt_running --> exited: complete or timeout or cancel
    attempt_running --> lost: lease expired (reaper)
    exited --> [*]
    lost --> [*]

    state lease {
        [*] --> held
        held --> held: job heartbeat every 5 s (TTL reset to 15 s)
        held --> expired: 3 missed heartbeats
        expired --> [*]: reaper sweep (every 5 s)
    }
```

### 4.3 Worker state machine

```mermaid
stateDiagram-v2
    [*] --> pending: enrolled, awaiting approval
    pending --> idle_polling: admin approves
    idle_polling --> running: claim granted
    running --> idle_polling: job complete (still idle)
    idle_polling --> revoked: admin revokes
    running --> revoked: admin revokes
    idle_polling --> offline: no heartbeat 30 s (API sweep)
    running --> offline: no heartbeat 30 s
    revoked --> [*]
    offline --> idle_polling: heartbeats resume
```

Guards: `idle_polling → running` only fires when the claim transaction admits a job. The worker leaves the idle pool **instantly** when a login appears or load rises (claim loop gated off; a running job continues niced — walkthrough §7). `offline` raises the DR-10 `last_seen` alert.

---

## 5. Key sequences

### 5.1 Happy path — submit → claim → run → complete

```mermaid
sequenceDiagram
    actor S as Student
    participant J as API
    participant DB as PostgreSQL
    participant W as Worker agent
    participant D as Docker

    S->>J: POST /jobs (image digest, command, cpu, mem, archive)
    J->>DB: validate caps + allow-list, INSERT job (queued)
    J-->>S: 202 {job_id}
    loop every 5 s while machine is idle
        W->>J: POST claim
        J->>DB: fair-share admission + FOR UPDATE SKIP LOCKED
        J-->>W: 200 job spec + input_url + lease (or 204)
    end
    W->>J: GET input_url (download archive)
    W->>D: docker run (hardened, /work read-only, /out writable)
    loop while container runs
        W->>J: POST events (log batch) + job heartbeat (lease renewed)
        J-->>S: SSE log tail
    end
    W->>J: POST complete {exit_code, manifest}
    J->>DB: job -> succeeded / failed
```

### 5.2 Download relay — outputs reach the student with zero inbound ports

```mermaid
sequenceDiagram
    actor S as Student
    participant J as API
    participant DB as PostgreSQL
    participant W as Worker agent

    S->>J: GET /jobs/:id/output/result.csv
    J->>DB: INSERT pending_file_request, hold HTTP request open
    Note over W: next poll, at most 5 s later
    W->>J: POST /workers/:id/heartbeat
    J-->>W: commands: send_file + one-time URL
    W->>J: POST file bytes to one-time URL
    J->>DB: mark request delivered
    J-->>S: stream file bytes
    Note over S,W: worker offline -> 503 (DR-4 residual risk, accepted)
```

### 5.3 Machine failure — lease expiry → reaper → retry

```mermaid
sequenceDiagram
    participant WA as Worker A (dies)
    participant J as API
    participant DB as PostgreSQL
    participant WB as Worker B

    WA->>J: job heartbeat (stops arriving)
    Note over DB: lease_expires_at passes (15 s)
    J->>DB: reaper sweep: attempt -> lost
    alt attempts < 3
        J->>DB: job -> queued (attempt_count incremented)
        WB->>J: claim -> same job, attempt 2
    else attempts = 3
        J->>DB: job -> failed (attempts_exhausted)
    end
```

---

## 6. Responsibilities — who builds what

Roles map to the four group members (fill names); "P" = primary owner, "s" = secondary.

| Module | API lead | Worker lead | Infra & OBS | Dashboard |
|---|---|---|---|---|
| API:AUTH / API:ADMIN | P | | | s |
| API:JOBS | P | | | s |
| API:WORKERS (claim, admission, reaper) | P | s | | |
| DB schema + migrations + claim tx | P | s | | |
| WORKER:AGENT (idle, scheduler, runner, report) | s | P | | |
| install script + systemd unit | | s | P | |
| deploy (compose, Caddy, registry) | | | P | |
| OBS stack + dashboards + alerts | | | P | s |
| DASHBOARD | | | | P |
| Load tests (k6) + final verification | s | | P | s |

FR ownership follows the milestone table (§1.1): the module that retires an FR's milestone exit criteria owns it.

---

## 7. Test map (mirrors architecture §7)

| Test | Type | Module(s) | Milestone |
|---|---|---|---|
| Submit → claim → run → complete smoke on one machine | E2E | all | M0 |
| Concurrent claims: N workers claim 1 job → exactly 1 winner | Integration | API:WORKERS, DB | M0 |
| Enroll → pending → approve → claiming; revoke stops it | Integration | API:WORKERS, API:ADMIN | M1 |
| Hardening proof: non-root uid, `curl` fails, `--pids-limit`/`--memory` enforce, rootfs read-only, timeout kills | Integration | Runner | M2 |
| Kill worker mid-job → requeue → completes elsewhere; capped at 3 attempts | Failure injection | reaper, AGENT | M2 |
| Download relay: file arrives; offline worker → clean 503 | Integration | API:WORKERS | M2 |
| Admission: N students × >2 jobs → ≤ 2 concurrent, ≤ 25 % pool CPU each; waiting-user precedence | Unit + Integration | API:WORKERS | M3 |
| SSE log tail and cancel | Integration | API:JOBS | M3 |
| Allow-list pins digest; blocked image refused at submit | Unit | API:ADMIN, API:JOBS | M4 |
| Pre-pull: fresh machine pulls allow-listed images before first claim | Integration | AGENT, REGISTRY | M4 |
| 30-day purge removes events, archives, outputs | Unit | API:ADMIN | M5 |
| k6: claim p95 < 200 ms (NFR-2); measured start ≤ 10 s (NFR-1) | Performance | API, DB | M5 |
| Grafana panels populate; `last_seen` alert fires on killed worker | Manual | OBS | M5 |

---

## 8. Risk watchlist — ordered by when it bites

| When | Risk | Mitigation / fallback |
|---|---|---|
| before M0 | Admin approval refused or delayed | Phase 0 first; demo fallback on team laptops/VMs (proposal §4.4) |
| M0 | Rootless Docker fails on a machine model | userns-remap fallback; record residual limit (DR-2) |
| M0 | Outbound poll loop blocked by lab network policy | verify egress in week one; it is the system's founding assumption (NFR-6) |
| M2 | Lease TTL mis-tuned (false requeues vs slow detection) | 15 s default = 3 misses; tune against failure-injection results |
| M3 | Admission races under claim churn | admission inside the claim transaction (DR-8); fairness tests |
| M4 | Registry storage/bandwidth on the server | digest-pinned allow-list keeps image set small; prune untagged |
| M5 | NFR-1/NFR-2 miss under load | k6 early in M5, not the last week; DR-1 notes LISTEN/NOTIFY as the latency upgrade |
| M5 | Pushgateway staleness masks a dead worker | `last_seen` alert rule (DR-10) |
| M0 | Oracle reclaims the idle free-tier VM (sustained low CPU/net/mem ≈ 7 days) | healthchecks.io ping on `/health` + `last_seen` alert; restart drill; measured keepalive only if reclaim actually threatens |
| M0 | Campus egress to the VM blocked or proxied | verify in week one; worker honors `HTTPS_PROXY`; fallback: campus host + Cloudflare Tunnel (I-DR4 alternative) |
| any | Free-tier terms change again (halved once, June 2026) | compose stays portable to any Docker host; campus-host + tunnel is the standing plan B |
| any | Single-VM SPOF (API + DB + registry together) | unchanged from the one-server design; nightly `pg_dump` + weekly offsite copy; VM rebuild scripted |

---

## 9. Deployment & hosting — the $0 plan

### I-DR4 — Where the central stack lives

**Context:** The assignment budgeted ~USD 25/month for the server; the build must now run on **absolutely free tiers**. The central stack needs: always-on operation (NFR-3: 99 % of lab hours), inbound HTTPS for students and workers, and headroom for API + queue + registry + monitoring. Workers stay on the lab PCs — those machines already exist and need nothing new.

| Option | Pros | Cons |
|--------|------|------|
| **Oracle Cloud Always Free VM (chosen)** | Genuinely always-free; even after the June 2026 cut it gives **2 ARM cores / 12 GB / 200 GB** — the only free VM that fits the *entire* stack in one place; real public IP with 443 inbound | Credit card required at signup (verification only, never charged); idle instances may be reclaimed; free-tier terms can change; **student data leaves campus** (NFR-4 relaxed) |
| Campus host + Cloudflare Tunnel | $0, data stays on campus, zero inbound ports opened | Needs a department-approved always-on machine; Cloudflare becomes critical ingress; tunnel latency + third-party dependency |
| GCP e2-micro + split services | Always-free compute | 1 shared vCPU / 1 GB cannot hold the stack → forced split (Neon DB, Grafana Cloud, ghcr.io); scale-to-zero can pause the queue DB; cramped for the API |

**Decision: one Oracle Cloud Always Free Ampere A1 VM**, everything central self-hosted on it via compose.
**Residual risk:** idle reclaim, ToS changes, data off campus — accepted consciously, logged in §8 and §9.5.

### 9.1 The VM

| Item | Value |
|---|---|
| Shape | `VM.Standard.A1.Flex` — **2 OCPU / 12 GB** (post-June-2026 Always Free allowance; the widely cited 4 OCPU / 24 GB is outdated) |
| OS / arch | Ubuntu 24.04 LTS, **aarch64** — all base images below are multi-arch; the Go worker still ships as amd64 for lab PCs |
| Disk | 200 GB Always Free block storage (boot volume) |
| Region | Nearest to campus (e.g. Dubai / Mumbai) |
| Signup cautions | Choose Free Tier; never enable the paid upgrade path; the card is verification only |
| Lifetime risk | Idle reclaim — mitigated in §9.5 |

### 9.2 What runs on it (one `deploy/compose.yml`)

| Service | Image (arm64 ok) | Exposure | Volume / notes |
|---|---|---|---|
| `caddy` | `caddy:2` | **public 80/443 — the only open surface** | serves `dashboard/dist` (React build) with SPA fallback; `/api/*` → `api:3000`; `/registry/*` (basic auth) → `registry:5000`; `/grafana` (admin only); automatic Let's Encrypt |
| `api` | built from `api/` (node:22-alpine) | internal:3000 | runs migrations on boot; secrets via `.env` |
| `postgres` | `postgres:16-alpine` | internal:5432 | `pgdata` named volume; credentials via `.env` |
| `registry` | `registry:2` | internal:5000, reached via Caddy | image storage volume; digest-pinned by API:ADMIN (M4) |
| `pushgateway` | `prom/pushgateway` | internal:9091 | M5 |
| `prometheus` | `prom/prometheus` | internal:9090 | M5; scrapes pushgateway + api `/metrics` |
| `grafana` | `grafana/grafana` | internal:3000 via Caddy | M5; dashboards from `deploy/prometheus/` |

**Resource budget:** api ≈ 0.4 GB · postgres ≈ 1 GB · caddy ≈ 0.05 GB · registry ≈ 0.1 GB · prometheus ≈ 0.75 GB · grafana ≈ 0.3 GB · pushgateway + OS ≈ 0.6 GB — roughly **3 GB of 12 GB used**. The 2 ARM cores handle 30 workers × ~6 claims/s (NFR-2) with order-of-magnitude headroom; nothing here needs a second VM.

```mermaid
flowchart LR
    BR["Student browser"]
    ADM["Admin browser"]
    W["Worker agents - lab PCs x30<br/>outbound 443 only"]
    subgraph vm["Oracle Always Free VM - 2 OCPU / 12 GB"]
        CAD["Caddy - public 80/443"]
        subgraph priv["compose network - internal only"]
            API["api :3000"]
            PG[("postgres :5432")]
            REG["registry :5000"]
            PUSH["pushgateway :9091"]
            PROM["prometheus :9090"]
            GRAF["grafana :3000"]
        end
    end
    BR -->|"HTTPS"| CAD
    ADM -->|"HTTPS"| CAD
    CAD -->|"static dashboard"| BR
    CAD -->|"/api"| API
    CAD -->|"/registry basic auth"| REG
    CAD -->|"/grafana admin only"| GRAF
    W -->|"claim, heartbeat, events, complete"| CAD
    W -->|"docker pull by digest"| CAD
    W -->|"push metrics"| CAD
    CAD -->|"/metrics-push"| PUSH
    API --> PG
    PUSH --> PROM
    PROM --> GRAF
```

### 9.3 Networking, DNS, TLS

- **Domain:** free DuckDNS subdomain (e.g. `labpool.duckdns.org`) → the VM's public IP; Caddy obtains and renews Let's Encrypt certificates automatically. No paid domain, no manual certs.
- **Oracle security list / NSG:** ingress **80, 443** (Caddy) and **22** (SSH, key-only, restricted to team IPs); everything else dropped. The compose network is internal — postgres, registry and api have no published ports.
- **Lab PCs:** outbound 443 only — NFR-6 unchanged. If the campus routes egress through a proxy, the Go worker honors `HTTPS_PROXY`; verifying unrestricted egress to the VM is on the M0 checklist (§1.2).
- No VPN, no NAT-traversal product, no tunnel: the VM has a real public IP.

### 9.4 Backups on a free tier

- Nightly `pg_dump` (cron) to a second path on the boot volume.
- Weekly offsite copy (dump + outputs index) pulled to a team member's machine via restic/rclone over SSH — free-tier storage is same-VM only, so VM loss means restore from that copy.
- 30-day retention (FR-9) bounds disk use; 200 GB comfortably holds job archives (≤ 200 MB each), allow-listed images, and 30 days of logs.

### 9.5 Keeping the free instance alive

- Oracle may reclaim Always Free instances whose CPU/network/memory stay near zero for about a week. The stack's baseline (Prometheus scrapes, 30 workers heartbeating every 5 s, Grafana) is continuous but light.
- Drill: free **healthchecks.io** ping from the API `/health` path plus the DR-10 `last_seen` alert — the team knows within minutes if the VM stops; restart/recreate via console or the rebuild script.
- Add an artificial keepalive load only if reclaim is *observed* to threaten, never preemptively.

### 9.6 Deliberately not paid for

| Temptation | Instead | Why rejected |
|---|---|---|
| Vercel / Netlify for React | Caddy serves `dashboard/dist` | Static files need no platform; one less provider, no egress limits |
| Neon / Supabase managed Postgres | Local `postgres:16` on the VM | Free tiers scale-to-zero / pause after inactivity — a paused queue database breaks claim latency (NFR-2); DR-1 wants queue and state in one store |
| Grafana Cloud free tier | Self-hosted Prometheus + Grafana | The same-VM stack fits in RAM; Grafana Cloud remains the fallback if the VM ever grows cramped |
| ghcr.io / Docker Hub | Self-hosted `registry:2` | Digest allow-listing and LAN-speed pulls without external bandwidth or rate limits |
| Rented VM (~USD 25/month, the original budget) | Oracle Always Free | USD 0 — the entire point; risks shift from cash to availability (§8) |

### 9.7 Cost reconciliation

The assignment priced the pool at ~USD 125/term (server ~USD 100 + electricity ~USD 25). Under this plan the cash cost is **USD 0**: the server is a free-tier VM, lab machines and their power already exist, and all software is self-hosted open source. What is traded away: data residency (NFR-4 relaxed, I-DR4) and a dependency on Oracle's free-tier terms — both carried as risks in §8.

---

## 10. Decision records

### I-DR1 — Build order
Context, options, tradeoff, decision: see §1. **Residual risk:** M0 scaffolding (hard-coded allow-list, dev token) is rewritten in M1/M4 — bounded by keeping it small.

### I-DR2 — Repository and CI
Context, options, tradeoff, decision: see §2. **Residual risk:** CI runtime growth as integration tests accumulate — mitigated by path filters and one integration job.

### I-DR3 — Retry semantics
**Context:** FR-3 promises retries "on machine failure"; the queue is at-least-once (DR-9). What exactly may re-run a student's job?

| Option | Pros | Cons |
|--------|------|------|
| Retry on any non-zero exit | Hides flaky first runs | Wastes pool capacity on buggy code; masks student errors; re-runs side effects for nothing |
| **Machine failure only (chosen)** | Matches FR-3 wording; failures are honest; bounded retries (≤ 3) cover the real failure class (dead/reaped machines) | A job killed by a *lab-wide* event (power cut) mid-exit is indistinguishable from user failure — rare, accepted |
| Checkpoint-based resume | Best for long ML jobs | Out of scope (v1 has no job checkpoint protocol) |

**Decision:** exit ≠ 0 and timeout are terminal; only lease lapse / worker death requeues, up to `max_attempts = 3`. **Residual risk:** non-idempotent jobs may still re-run after a requeue — documented in the walkthrough (DR-9).

### I-DR4 — Hosting on a free tier
Context, options, tradeoff, decision: see §9. **Residual risk:** idle reclaim and free-tier ToS changes — mitigated by the healthchecks.io drill and a compose stack portable to any Docker host; campus host + Cloudflare Tunnel is the standing fallback and also restores NFR-4 if the department approves an always-on machine.
