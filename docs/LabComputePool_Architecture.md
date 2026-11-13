# Lab Compute Pool — Architecture, Requirements & Tradeoff Report

**Course:** SE-315 Cloud Computing · **Track A: Solutions for Cloud**
**Basis:** Assignment 1 proposal (*"Problem Identification, Cloud Architecture and Feasibility Analysis"*)
**Status:** Decisions finalized — this is the options/tradeoff report, not a single committed design.
**Scope locked:** Core functional system **plus required observability** (Prometheus/Grafana promoted from optional).

---

## 0. How to read this report

The Assignment 1 proposal already fixed the *problem*, the *feasibility case*, and a *reference architecture*: a private pool over 30 existing lab machines, with Caddy → Job API (NestJS) → PostgreSQL (queue) → Go worker agents → Docker, where workers make only outbound calls and Postgres doubles as the queue.

What was **not** fixed were the architectural forks that carry real tradeoffs. This report lays out those forks (Section 3, *Decision Records*), records the chosen option for each, and keeps the rejected alternatives visible so the choice can be revisited. Section 2 is the resulting reference architecture; Sections 1, 4–7 cover requirements, traceability, the course of action, risks, and verification.

Choices already made (all four resolved to the recommended option):

| # | Fork | Decision |
|---|------|----------|
| 1 | Dispatch & queue | **Postgres queue + polling** |
| 2 | Job isolation | **Docker rootless / user-namespace remap** |
| 3 | API stack | **NestJS API + Go worker** |
| 4 | Log & artifact storage | **Events in Postgres + outputs on worker disk, fetched via API** |

---

## 1. Requirements

### 1.1 Functional requirements (from proposal §2.1)

| ID | Requirement |
|----|-------------|
| FR-1 | Students submit a script/command with CPU and memory needs and track status and logs. |
| FR-2 | Jobs run **only** on idle machines — no interactive login **and** CPU quiet for **10 minutes**. |
| FR-3 | Each job runs on **one machine at a time**; retried up to **3 attempts** on machine failure. |
| FR-4 | Fair sharing: **≤ 2 concurrent jobs per student**, and **≤ 25% of pool CPU per student** while other students wait. |
| FR-5 | Reduce queue wait and raise lab utilization vs. a pre-launch one-week baseline. |
| FR-6 | Isolate jobs: CPU, memory and process limits, **no network**, run **non-root**. |
| FR-7 | Admin: approve/deny lab machines, issue per-machine keys, maintain the allow-list of images, monitor the pool. |
| FR-8 | Web dashboard for submission, status, logs, and output download. |
| FR-9 | Logs/outputs retained **30 days**, visible only to the job owner and admins. |

### 1.2 Non-functional requirements

| ID | Target |
|----|--------|
| NFR-1 | Job start **≤ 10 s** after submission when a matching machine is idle. |
| NFR-2 | Claim response **< 200 ms at p95**. |
| NFR-3 | Service available for **99% of lab hours** during evaluation. |
| NFR-4 | Data stays on campus; logs deleted after 30 days. |
| NFR-5 | Machine scale: 30 workers, each 4 vCPU / 16 GB. |
| NFR-6 | Lab machines expose **no inbound ports** (workers call out only). |
| NFR-7 | Observability: queue wait, utilization, worker health visible in dashboards (now **required**). |

### 1.3 Constraints & out-of-scope

**Constraints:** Linux lab machines running Docker; written admin approval to install the worker; every student has a department account; no GPU/isolation weaker than non-root.

**Out of scope:** GPU jobs · multi-machine/MPI jobs · interactive sessions · Windows machines · jobs running as root · internet access from inside jobs.

---

## 2. Reference architecture (with the chosen decisions applied)

```
                ┌───────────────── campus / department network ─────────────────┐
                │                                                                │
  Students      │   Caddy (HTTPS, static dashboard, reverse proxy)               │
  ┌────────┐    │        │                                                       │
  │Browser │───▶│        ▼                                                       │
  └────────┘    │   ┌──────────────┐   admission + fair-share + lease reaper     │
                │   │  Job API     │◀──────poll claim / heartbeat / events────┐   │
  Admins        │   │  (NestJS)    │                                           │   │
  ┌────────┐    │   └──────┬───────┘                                           │   │
  │Portal  │───▶│          │  SQL (claims, leases, events, outputs)            │   │
  └────────┘    │          ▼                                                    │   │
                │   ┌──────────────┐        ┌──────────────────────────┐       │   │
                │   │ PostgreSQL   │        │ Private image registry   │       │   │
                │   │ (queue + DB) │        │ (allow-listed by digest) │       │   │
                │   └──────────────┘        └───────────┬──────────────┘       │   │
                │          ▲  metrics (push)            │ docker pull (LAN)     │   │
                │   ┌──────┴───────┐                    ▼                       │   │
                │   │ Pushgateway  │◀── metrics ──┐                            │   │
                │   │ Prometheus   │              │                            │   │
                │   │ Grafana      │              │                            │   │
                │   └──────────────┘              │                            │   │
                │                                                   (outbound │   │
                │   ┌───────────────────────────── lab machine ──────── only) ─┘   │
                │   │  Worker agent (Go, dedicated service account)             │
                │   │    idle probe ──▶ claim ──▶ docker run ──▶ logs/heartbeat │
                │   │                    Docker Engine (rootless / userns)       │
                │   │                    job container: non-root, no net,       │
                │   │                    --cpus --memory --pids-limit --read-only│
                │   └──────────────────────────────────────────────────────────┘
                └────────────────────────────────────────────────────────────────┘
```

### 2.1 Components

| Component | Role |
|-----------|------|
| **Caddy** | TLS termination, reverse proxy to the API, serves the static dashboard. |
| **Job API (NestJS)** | Submission validation, allow-list checks, fair-share admission, lease management, lease reaper, log/event ingest, output serving, admin endpoints. |
| **PostgreSQL** | Stores users, jobs, attempts, leases, events/logs, workers, image allow-list. **Also the queue.** |
| **Worker agent (Go)** | Idle detection, claim polling, container lifecycle, log/heartbeat streaming, metric push. Runs under a dedicated service account. |
| **Docker Engine** | Runs each job non-root, no network, with CPU/memory/process limits. Rootless or userns-remap. |
| **Private registry** | Hosts allow-listed images by digest; workers pull over the campus LAN. |
| **Prometheus + Grafana + Pushgateway** | Collect and visualize queue wait, utilization, worker health, per-user share. Pushgateway exists because workers cannot be scraped (NFR-6). |

### 2.2 Data model (core tables)

- `users(id, dept_id, email, display_name, role, created_at)`
- `sessions / api_tokens`
- `images(id, name, digest, status[allowlisted|blocked], added_by, added_at)`
- `jobs(id, user_id, image_id, command[], cpu, memory_mb, timeout_s, priority, status, attempt_count, max_attempts=3, submitted_at, started_at, finished_at)`
- `job_attempts(id, job_id, attempt_no, worker_id, status, started_at, finished_at, exit_code, failure_reason)`
- `job_leases(job_id, worker_id, lease_expires_at, heartbeat_at)` — or lease columns on `jobs`
- `job_events(id, job_id, attempt_no, ts, type[log|state], message)` — 30-day TTL
- `workers(id, hostname, token_hash, status, agent_version, last_seen, cpu_total, mem_total, is_idle)`
- `worker_heartbeats(worker_id, ts, load1, mem_free_mb, active_jobs)`

### 2.3 API surface (REST)

**Student/dashboard:** `POST /auth/login` · `POST /jobs` → `202 {job_id}` · `GET /jobs` · `GET /jobs/:id` · `GET /jobs/:id/logs` (stream/SSE) · `GET /jobs/:id/output/:name` · `POST /jobs/:id/cancel`

**Worker (machine auth):** `POST /workers/enroll` · `POST /workers/:id/heartbeat` · `POST /workers/:id/claim` → job or `204` · `POST /workers/:id/jobs/:jobId/heartbeat` (lease renew) · `POST /workers/:id/jobs/:jobId/events` (log batch) · `POST /workers/:id/jobs/:jobId/complete` (exit code + output manifest)

**Admin:** `GET/POST /images` (allow-list) · `POST /workers/:id/approve|revoke` · `GET /workers` · `GET /metrics` (for Pushgateway relay)

### 2.4 Job lifecycle (pull + lease)

1. Student submits → API validates limits + allow-list → `jobs` row `status=queued`.
2. An **idle** worker calls `POST /workers/:id/claim` every **5 s**. The API runs **fair-share admission**, then claims atomically:
   `SELECT ... FROM jobs WHERE status='queued' AND <admissible> ORDER BY priority, submitted_at FOR UPDATE SKIP LOCKED LIMIT 1` → creates `job_attempt`, sets `lease_expires_at = now()+T`, `status=running`.
3. Worker runs `docker run --rm --network none --cpus=… --memory=… --pids-limit=… --read-only --user 1000` inside rootless/userns Docker.
4. While running, the worker posts **log batches + heartbeat every 5 s**, renewing the lease.
5. On exit, the worker reports `complete` with exit code and an output manifest; job → `succeeded`/`failed`.
6. A **lease reaper** (API background job) treats attempts whose lease lapsed as failed, requeues the job, and retries up to `max_attempts = 3`; then marks `failed`.

---

## 3. Decision records (the tradeoff report)

Each record: context → options → tradeoff → **decision** → residual risk.

### DR-1 — Dispatch & queue mechanism
**Context:** Jobs must be handed to one worker only, with the API as the single admission point so fair-share (FR-4) can be enforced centrally. NFR-6 forbids inbound ports on lab machines, so dispatch must be **worker-initiated**.

| Option | Pros | Cons |
|--------|------|------|
| **Postgres queue + polling** | One datastore; transactional claim via `FOR UPDATE SKIP LOCKED`; simplest ops; proposal-aligned | Up to 5 s claim latency; constant poll load |
| Postgres + `LISTEN/NOTIFY` | Lower latency; far less polling | More connection/session complexity; notify is best-effort |
| Dedicated broker (Redis/NATS/RabbitMQ) | Best throughput & decoupling | Extra service to run/secure; job state split between broker and DB |

**Decision: Postgres queue + polling.** The load (30 workers × every 5 s ≈ 6 claims/s) is trivial for one Postgres, and keeping job state and the queue in one transaction removes the broker/DB consistency problem. 5 s worst-case latency is compatible with NFR-1 (10 s start) because claim is only one step.
**Residual risk:** Poll load and 5 s latency if scale grows; mitigated by moving to `LISTEN/NOTIFY` later without changing the data model.

### DR-2 — Job isolation runtime
**Context:** Student code is untrusted; must run non-root with no network, and the host kernel is shared. Proposal commits to Docker but leaves rootless-vs-userns open.

| Option | Pros | Cons |
|--------|------|------|
| **Docker rootless / userns-remap** | Familiar tooling; cgroup limits; proven; matches proposal | Shares host kernel; rootless needs per-model testing |
| Podman rootless | Daemonless; strong rootless | Less ubiquitous tooling/images |
| gVisor (runsc) | Syscall isolation ≈ VM | Perf overhead; runtime install per machine |
| Kata / Firecracker | Strongest isolation | Heavy setup; needs KVM; may fight lab lockdown |

**Decision: Docker.** Prefer **rootless Docker**; fall back to **user-namespace remapping** on the system daemon where rootless fails. Enforce `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` rootfs + tmpfs, non-root user, and no Docker socket mount. Worker runs under a dedicated service account.
**Residual risk:** Shared-kernel escape and Docker daemon root-equivalence — must be stated as a residual limit (proposal §4.1) and validated per machine model.

### DR-3 — API & worker stack
**Context:** Team skills are course-level; two components (API + agent) with different workloads.

| Option | Pros | Cons |
|--------|------|------|
| **NestJS API + Go worker** | Batteries-included API (DI, validation, OpenAPI); lean, robust agent for container control | Two languages/toolchains |
| Go API + Go worker | One language; single static binary | More hand-rolled API scaffolding |
| NestJS API + NestJS worker | One language | Node weaker for container/process control |

**Decision: NestJS API + Go worker** (proposal-aligned). The API benefits from NestJS structure; the worker benefits from Go's process control and small static binary that must run on 30 mixed lab machines.
**Residual risk:** Polyglot CI/build complexity.

### DR-4 — Log & artifact storage
**Context:** Logs+events need 30-day retention and owner-only access (FR-9); outputs can be large and are produced on the worker's disk.

| Option | Pros | Cons |
|--------|------|------|
| **Events in Postgres + outputs on worker disk** | Fewest moving parts; transactional with job state; simple auth in API | Worker-disk lifetime/size risk; fetch path depends on worker up |
| MinIO object store | Durable, scalable central store | Extra service to run/secure |
| Shared NFS | Simple file model | NFS fragility/perf on flaky machines |

**Decision: events/logs in Postgres; outputs on worker disk, streamed to the client via the API.** Cap log volume with batching + truncation and enforce output size/time limits. Add a 30-day purge job.
**Residual risk:** Outputs lost if the worker's disk dies or the machine is reimaged — acceptable for v1; documented, with MinIO as the upgrade path.

### DR-5 — Container image distribution
**Context:** Jobs have no network, so images must be present on the worker before `docker run`.

| Option | Pros | Cons |
|--------|------|------|
| **Private registry on the API server** | Controlled allow-list by digest; LAN-fast; offline-friendly | Server storage/bandwidth; single point |
| Public registry pull (Docker Hub) | Zero setup | External bandwidth; offline/rate-limit risk |
| Pre-pull per machine | No pull latency | Manual sync; stale images |

**Decision: private registry** (`registry:2`/Harbor) with admin allow-listing by digest; workers pre-pull allow-listed images on startup/schedule.

### DR-6 — Identity & authentication
**Context:** Students need dashboard access; each lab machine needs its own credential.

| Option | Pros | Cons |
|--------|------|------|
| **Dept SSO (LDAP/OIDC) if available, else local accounts + JWT** | Integrates with existing accounts; fallback keeps project unblocked | SSO integration effort/uncertainty |
| Local accounts only | Simple, self-contained | Separate credentials to manage |
| API keys only | Simplest | Poor dashboard UX |

**Decision:** Dashboard users authenticate via **department SSO where available, else Argon2-hashed local accounts + JWT sessions**. Each worker **enrolls with a one-time token** issued by an admin and receives a long-lived machine token (mTLS optional). This directly supports FR-7 (per-machine key issuance).

### DR-7 — Idle detection
**Context:** FR-2 requires "no login AND CPU quiet 10 min" without adding a heavyweight daemon.

| Option | Pros | Cons |
|--------|------|------|
| **`/proc/loadavg` + session check (`who`/`loginctl`)** | No dependencies; cheap; accurate enough | Threshold tuning; brief false positives |
| systemd-logind + custom daemon | Robust eventing | Packaging per machine |
| Interactive-input detection | Precise idleness | Overkill; fragile |

**Decision:** agent computes `load1 < threshold` continuously for 10 min **and** no interactive sessions; only then does it call `/claim`. Busy machines simply stop polling — an elegant fit for the pull model.
**Residual risk:** background system tasks could falsely hold a machine "busy"; tune threshold from the one-week baseline.

### DR-8 — Fair-share enforcement
**Context:** FR-4 (≤2 jobs/user, ≤25% pool CPU/user while others wait) must be correct under concurrent claims.

| Option | Pros | Cons |
|--------|------|------|
| **Claim-time SQL admission in the API** | Central, transactional, no race with the pull model | More complex claim query |
| Separate scheduler service | More control/preemption | Extra component |
| Worker-side self-limiting | Simple | Cannot enforce global caps |

**Decision: claim-time admission.** The claim transaction first computes per-user running-job count and running-CPU sum; it only admits a job whose user is under both caps, and only lets a capped user run when no other user is waiting. Because workers pull, the API remains the single serialization point.
**Residual risk:** brief unfairness under fast claim churn; revisit if the baseline shows starvation.

### DR-9 — Retry & failure semantics
**Context:** FR-3 (retry ≤3 on machine failure); machine may die mid-job.

**Decision:** lease + heartbeat, **at-least-once** execution. Reaper requeues on lapsed lease up to 3 attempts; jobs are documented as needing to tolerate a possible re-run.
**Residual risk:** duplicate side effects for non-idempotent jobs — documented, out of scope to fully solve.

### DR-10 — Observability (now required)
**Context:** NFR-7 makes monitoring required, but NFR-6 forbids inbound ports on workers — the opposite of Prometheus's pull model.

| Option | Pros | Cons |
|--------|------|------|
| **Prometheus + Grafana + Pushgateway, worker metrics pushed** | Works without opening ports; standard stack | Pushgateway adds staleness/cardinality care |
| Open a scrape port on lab machines | Standard pull | Violates NFR-6 |
| App-relayed metrics (API re-exposes worker metrics) | One consistent endpoint | Reinvents Pushgateway |

**Decision:** **Prometheus + Grafana**, with worker/host/job metrics **pushed via Pushgateway** (workers push on the heartbeat cycle). API exposes `/metrics` for its own and aggregated counters. Dashboards: queue length, wait-time distribution, utilization, worker health, per-user share. Alerts: worker down, backlog growth, reaper activity.
**Residual risk:** Pushgateway staleness (a dead worker's last value lingers) — mitigate with a `last_seen` alert rule.

---

## 4. Requirements traceability

| Objective/FR | Realized by |
|---|---|
| FR-1 submit/track | API `POST /jobs`, `GET /jobs/:id`, dashboard |
| FR-2 idle-only | DR-7 idle probe gating `/claim` |
| FR-3 retries | DR-9 lease + reaper, `max_attempts=3` |
| FR-4 fair-share | DR-8 claim-time admission |
| FR-5 queue wait/util | DR-1 queue + DR-10 dashboards |
| FR-6 isolation | DR-2 Docker hardening + `--network none` |
| FR-7 admin | DR-5 allow-list, DR-6 enrollment, admin endpoints |
| FR-8 dashboard | Caddy + static UI |
| FR-9 logs/retention | DR-4 events table + 30-day purge |
| NFR-1 start ≤10s | DR-5 pre-pull + DR-1 claim |
| NFR-2 claim <200ms p95 | indexed claim query; load test |
| NFR-7 observability | DR-10 stack |

---

## 5. Course of action (phased)

**Phase 0 — De-risk (parallel, start immediately).** Record the one-week lab-usage baseline (FR-5). Obtain written admin approval. Test rootless Docker (fallback userns) on **each** machine model.

**Phase 1 — Core pipeline.** Repo scaffold; DB schema; API skeleton + auth; worker enroll + claim + `docker run` + complete; submit/status. Minimal UI.

**Phase 2 — Isolation & failure.** Full container hardening; lease + reaper; retry ≤3; failure-injection tests.

**Phase 3 — Fair-share.** Claim-time admission; priority/ordering; fairness tests.

**Phase 4 — Dashboard & artifacts.** Log streaming, output download, 30-day purge, admin image allow-list.

**Phase 5 — Observability.** Pushgateway, Prometheus, Grafana dashboards, alerts.

**Phase 6 — Validate & demo.** Load tests (NFR-1/NFR-2), isolation verification, demo dry run, fallback (laptops/VMs) recheck.

---

## 6. Risks & mitigations

| Risk | Severity | Mitigation |
|------|----------|------------|
| Admin approval delayed/refused | High | Phase 0 first; fallback to laptops/VMs (proposal §4.4) |
| Rootless Docker fails on a machine model | Medium | userns-remap fallback; document residual limit |
| Perf targets unproven | Medium | Load tests in Phase 6 |
| Worker disk failure loses outputs | Medium | Size caps; MinIO upgrade path |
| Fairness/preemption edge cases | Low | Revisit after baseline |
| Pushgateway stale metrics | Low | `last_seen` alert rule |

---

## 7. Verification & testing

- **Unit:** admission/fair-share logic, lease reaper, allow-list validation.
- **Integration:** 2-node test cluster — submit → claim → run → complete; image pre-pull.
- **Failure injection:** kill worker mid-job → assert requeue and retry, capped at 3.
- **Fairness:** N users × >2 jobs → assert ≤2 concurrent and ≤25% CPU share each.
- **Isolation:** `curl` fails (no network); process runs non-root; `--pids-limit` and `--memory` enforce; timeout kills container.
- **Performance:** k6/Locust → claim **p95 < 200 ms** (NFR-2); measured start latency **≤ 10 s** (NFR-1).
- **Observability:** confirm queue/utilization/health panels populate in Grafana.

---

## 8. Open questions (need input before/while building)

1. Is **department SSO (LDAP/OIDC)** actually available, or do we rely on local accounts (DR-6)?
2. Rootless Docker vs. userns-remap **per machine model** — results of Phase 0 testing.
3. Output size cap and whether outputs share the 30-day retention.
4. Whether jobs need **priority/preemption** beyond FIFO-within-user.
5. Server hosting: department server vs. rented VM (cost model dependency).
