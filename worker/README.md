# Lab Compute Pool — Worker Agent

The worker agent is the Lab Compute Pool's only on-machine component. One instance runs on every lab machine under a dedicated service account. It has **no listening port** — every interaction with the rest of the system is outbound HTTPS to the Job API (architecture NFR-6). It decides when the machine is idle, polls for claimable jobs, runs them isolated in Docker, and reports honestly: logs, lease heartbeats, and the final exit code.

**Milestone:** M0 walking skeleton (implementation plan §1.1). **Reference:** implementation plan §3.6 (WORKER:AGENT, repository layout §2), architecture §2.1/§2.4 (reference architecture, job lifecycle), decision records DR-2 (isolation), DR-7 (idle detection), DR-9 (lease/at-least-once), DR-10 (push-based observability).

## Responsibilities

- **Idle detection** — in M0, a stub reporting idle unconditionally (the real gate: no interactive session *and* `load1` below threshold sustained for 10 minutes via `loginctl`/`who`, DR-7 — lands with `IDLE_GATE`).
- **Work acquisition** — poll `POST /workers/:id/claim` every `POLL_INTERVAL`; back off exponentially (5 → 60 s cap) when the API is unreachable or throttles the request; accept a job only when claiming is permitted. A machine that is not yet approved is not an error: the claim is retried every 30 s while the heartbeat keeps proving the machine is online.
- **Isolated execution** — build and run the hardened `docker run` invocation (architecture DR-2), stream stdout/stderr, enforce the job timeout.
- **Honest reporting** — batch logs by the size of the request they will make, renew the lease every 5 s, post `complete` with exit code and `timed_out`.
- **Resilience** — survive API outages without crashing; requeue semantics are owned by the API-side lease reaper (DR-9). A throttled or briefly unavailable API is waited out; a revoked machine or a rejected token stops the agent instead of looping.

## Module map

```mermaid
classDiagram
    direction LR

    class WorkerMain["cmd/worker/main.go"] {
        +main()
    }
    class MockAPI["cmd/mockapi/main.go"] {
        +main()
    }
    class Config["internal/config — Config"] {
        +APIURL string
        +WorkerToken string
        +WorkerID string
        +PollInterval time.Duration
        +IdleGate bool
        +DockerBin string
        +Load() (Config, error)
    }
    class APIClient["internal/api — Client"] {
        +Claim() (JobSpec, bool, error)
        +Heartbeat(load1 float64, ...) (PushResult, error)
        +JobHeartbeat(jobID string, attemptNo int) (Lease, error)
        +PostEvents(jobID string, attemptNo int, batch []LogLine) error
        +Complete(jobID string, result Result) error
        +IsRetryable(err) bool
    }
    class Scheduler["internal/scheduler — Scheduler"] {
        +Run(ctx) error
        -pollTick()
        -backoffDuration(failures int) time.Duration
        -executeJob(spec JobSpec)
    }
    class Runner["internal/runner — Runner"] {
        +BuildArgs(spec JobSpec) []string
        +Start(ctx, spec, emit) (Process, error)
        +Wait() (exitCode int, timedOut bool)
    }
    class Reporter["internal/report — Reporter"] {
        +Begin(jobID string, attemptNo int)
        +Emit(line LogLine)
        +Complete(exitCode int, timedOut bool) error
    }
    class IdleWatcher["internal/idle — IdleWatcher"] {
        +Load1() (float64, error)
        +IsIdle() bool
    }

    WorkerMain --> Config : loads
    WorkerMain --> Scheduler : wires (client, runner, reporter, idle)
    Scheduler --> IdleWatcher : is_idle gate
    Scheduler --> APIClient : claim / heartbeat / complete
    Scheduler --> Runner : start / kill
    Runner --> Reporter : log lines, exit result
    Reporter --> APIClient : events / job heartbeat / complete
    MockAPI ..> APIClient : served by the real API in production
```

Dependency direction is strictly `cmd → internal/*`. The `internal/api` package is the exception: `internal/report` and `internal/runner` import it for the shared wire types and the typed HTTP client, and nothing else crosses a package boundary. `Runner` never talks to the API directly — all network I/O flows through `Reporter` and `Scheduler`.

## Claim-to-complete flow

```mermaid
sequenceDiagram
    autonumber
    participant SC as Scheduler
    participant ID as IdleWatcher
    participant API as Job API
    participant RN as Runner
    participant DF as Docker Engine
    participant RP as Reporter

    loop every POLL_INTERVAL (default 5 s) while idle
        SC->>ID: IsIdle()
        ID-->>SC: true (M0: always)
        SC->>API: POST /workers/:id/claim (Bearer WORKER_TOKEN)
        alt no job available
            API-->>SC: 204 — sleep until next tick
        else API error / unreachable / throttled
            API-->>SC: 429 / 5xx / network error — exponential backoff 5→10→20→40→60 s, reset on success
        else not approved yet
            API-->>SC: 403 — wait 30 s and retry the claim; the heartbeat keeps flowing
        else job granted
            API-->>SC: 200 {job_id, attempt_no, image, command[], cpu, memory_mb, timeout_s, lease_expires_at}
        end
    end

    SC->>RN: Start(spec) — hardened docker run
    RN->>DF: docker run --rm --network none --cpus <cpu> --memory <mem_mb>m<br/>--pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL<br/>--security-opt no-new-privileges --user 1000 labpool-job-<job>-<attempt> <image> <command…>
    loop while container runs
        RN->>RP: stdout/stderr lines
        RP->>API: POST …/events {attempt_no, batch:[{ts, stream, text}]} (flush ≤1 s; ≤512 lines and ≤60 KB per request, split if needed)
        RP->>API: POST …/jobs/:jobId/heartbeat (5 s) → lease_expires_at renewed (TTL 15 s)
        alt lease renewed
            API-->>RP: 200 {lease_expires_at}
        else lease lost (requeued & re-claimed elsewhere)
            API-->>RP: 409 — RP stops reporting this attempt (DR-9)
        end
    end
    opt timeout exceeded
        SC->>RN: context deadline → docker kill — timed_out = true (terminal, I-DR3)
    end
    RN-->>SC: exit code, timed_out
    SC->>RP: Complete(exitCode, timedOut)
    RP->>API: POST …/complete {attempt_no, exit_code, timed_out}
    SC->>SC: resume claim polling
```

## Worker lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: enrolled, awaiting approval (M1+)
    pending --> idle_polling: admin approves
    idle_polling --> running: claim granted (API admission)
    running --> idle_polling: job complete (machine still idle)
    idle_polling --> offline: no heartbeat received (API sweep, 30 s)
    running --> offline: no heartbeat received (API sweep, 30 s)
    offline --> idle_polling: heartbeats resume
    idle_polling --> revoked: admin revokes
    running --> revoked: admin revokes
    revoked --> [*]
```

Guards: `idle_polling → running` fires only when the claim transaction admits the job. The worker leaves the idle pool instantly on user activity or load (DR-7). A job that is already running is not re-prioritised — the agent applies no `nice`/`ionice` to it. In M0 there is no enrollment or admin approval — the worker starts straight into `idle_polling` with a shared dev token.

## Job attempt lifecycle (as seen by this agent)

```mermaid
stateDiagram-v2
    [*] --> attempt_running: claim 200
    attempt_running --> exited: complete sent (exit 0 / exit ≠ 0 / timed_out / killed)
    attempt_running --> lost: lease lapsed (reaper on the API side)
    exited --> [*]
    lost --> [*]
```

Retry semantics are **machine failure only** (implementation plan I-DR3): exit ≠ 0 and timeout are terminal; only lease lapse requeues, capped at 3 attempts. The agent detects `lost` through the API: a job heartbeat answered `409 lease lost` (the attempt was requeued and re-claimed elsewhere) makes it stop reporting for that attempt (DR-9 lease-ownership check).

## File inventory

| File | Kind | Intends to do |
|---|---|---|
| `cmd/worker/main.go` | `package main` | Entry point of the agent binary. Loads env config, constructs and wires `config → api.Client + idle.IdleWatcher → runner.Runner + report.Reporter → scheduler.Scheduler`, starts the poll loop, and shuts down gracefully on SIGTERM/SIGINT (stop claiming; let the in-flight job finish or abandon the lease to the reaper). |
| `cmd/mockapi/main.go` | `package main` | Throwaway local dev stub of the NestJS Job API (M0 only, plan §3.3 contract subset). Single `net/http` binary on `:8080`; serves one canned job (`MOCK_IMAGE`, `MOCK_COMMAND`) then `204` after completion; logs all received events/heartbeats. Never used in production. |
| `internal/config/config.go` | `package config` | Loads and validates environment configuration: `API_URL`, `WORKER_TOKEN`, `WORKER_ID`, `POLL_INTERVAL` (default `5s`), `IDLE_GATE` (default off), `DOCKER_BIN` (default `docker`). Fails fast on missing required values. `WORKER_ID` must be a UUID v4 — the same rule the API applies to the worker id in every route — so a typo is reported at startup instead of as a permanent silent 401. |
| `internal/api/client.go` | `package api` | Typed JSON/HTTP client for the five worker-facing endpoints: `claim`, worker `heartbeat`, job `heartbeat` (lease renew), `events` (log batch ingest), `complete`. Bearer auth; timeouts; error classification (204 vs 409 lease-lost vs 429 vs 403 vs 401 vs 5xx vs network) exposed so the scheduler can back off or stop. `EventsPayloadBytes` measures the body the client actually sends, so the reporter can size a batch against the API's 64 KB limit. |
| `internal/scheduler/scheduler.go` | `package scheduler` | Owns the poll loop: tick every `POLL_INTERVAL`, POST claim; `204` → sleep; network/`429`/`5xx` → exponential backoff 5→10→20→40→60 s cap, reset on success; `403` on claim → the machine is not approved yet, so the claim is retried every 30 s while the heartbeat keeps proving it is online; `401` → the token is wrong, so the agent stops; `200` → job mode (runner + reporter + heartbeats, await exit, POST complete) → resume polling. Gates claiming on the idle watcher; dispatches commands arriving in heartbeat/claim responses (parsed and logged in M0 — only `cancel` is defined, wired in M3); treats `409` on the job heartbeat as lease-lost and stops reporting for the attempt. A `403` on the heartbeat means the machine was revoked, and ends the run. |
| `internal/scheduler/scheduler_test.go` | `package scheduler` | Unit tests for backoff growth/reset and the claim/job-mode state transitions against a mocked API and runner, including the `403`-while-pending and `403`-after-revocation paths. |
| `internal/runner/runner.go` | `package runner` | Builds the hardened `docker run` flag set as a pure, unit-testable function, then `os/exec`s it with `DOCKER_BIN`. Streams stdout/stderr line-wise to the reporter; enforces `timeout_s` via context cancellation → `docker kill`, surfacing `timed_out=true`. Owns container naming `labpool-job-<job>-<attempt>`. |
| `internal/runner/runner_test.go` | `package runner` | Unit tests for the flag builder: exact flag set, ordering, and values derived from a job spec (cpus, memory, timeout, name). |
| `internal/report/reporter.go` | `package report` | Log batching and delivery: buffer lines, flush every 1 s, and size each request by what it weighs on the wire — at most 512 lines and a 60 KB serialised body, split rather than dropped when a burst exceeds it. Lines > 8 KB are truncated on a rune boundary. A failed delivery is retried three times (1 s / 2 s / 4 s) before the batch is dropped, and the drop is logged loudly. Job lease heartbeat every 5 s while running. `complete` with `exit_code`/`timed_out`. Later milestones: output manifest upload (download relay) and Pushgateway metric push (DR-10). |
| `internal/report/reporter_test.go` | `package report` | Unit tests for the batching arithmetic (a 5 000-line burst arrives as several batches inside the API's limits, with nothing lost), the rune-boundary truncation, and the retry-then-drop delivery path. |
| `internal/api/client_test.go` | `package api` | Unit tests for the error classification (`429` is retryable, `401`/`403`/`409` are not) and for the payload measurement matching the bytes actually sent. |
| `internal/config/config_test.go` | `package config` | Unit tests for the startup validation, including the UUID v4 requirement on `WORKER_ID`. |
| `internal/idle/idle.go` | `package idle` | Idle detection. M0 stub: reads `/proc/loadavg` for the heartbeat payload and reports idle unconditionally. Real gate (no interactive session **and** `load1` sustained < threshold for 10 min) arrives with DR-7 behind `IDLE_GATE`. |
| `go.mod` | module `labpool/worker` | Module definition: `go 1.25`, standard library only — zero external dependencies by design (the worker ships as a static binary to lab machines). |
| `go.sum` | checksums | Empty: the module currently has no external dependencies. Maintained exclusively by the `go` tool; supports no comments and must not be hand-edited. |
| `Dockerfile` | OCI image | Multi-stage build with three targets. `build` (`golang:1.25-alpine`) compiles both binaries (`cmd/worker`, `cmd/mockapi`) with `CGO_ENABLED=0 -trimpath -ldflags="-s -w"` into static, stripped binaries. `standalone` (`FROM scratch`) emits the bare `worker` binary for lab machines that do not run the agent in a container. `runtime` (`alpine:3 AS runtime`, the default target) adds `docker-cli` — the agent shells out to the Docker CLI, `internal/runner` owns the flags — and places both binaries in `/usr/local/bin`. One image, two commands, selected by the `command` in `deploy/compose.local.yml`. |
| `.dockerignore` | build context | Trims the image build context (which is the worker module itself): VCS metadata, `*.md` documentation, editor/OS noise, local `worker`/`mockapi` build artefacts, and credential files. Every file the Dockerfile copies survives the filter. |

## Packaging & local demo

`go build ./...` produces two binaries (`cmd/worker`, `cmd/mockapi`). For local demonstration, `deploy/compose.local.yml` at the repository root runs both from the single image: the mock API published on host port `8082` (it still listens on `:8080` inside the container, and the worker reaches it as `mock-api:8080` over the compose network), and the worker with `/var/run/docker.sock` mounted so job containers appear as siblings on the host (`docker ps` shows `labpool-job-*`). Required environment for the worker: `API_URL`, `WORKER_TOKEN`, `WORKER_ID`, optional `POLL_INTERVAL`, `IDLE_GATE`, `DOCKER_BIN`.

The lab machines that do not run the agent in a container take the standalone binary instead:

```sh
docker build --platform linux/amd64 --target standalone \
  --output type=local,dest=dist worker/
# -> dist/worker, a static linux/amd64 binary with no runtime dependencies
```

## Testing

`go test ./...` runs the unit suites: flag builder (`internal/runner`), backoff/claim logic (`internal/scheduler`), error classification and payload sizing (`internal/api`), log batching and truncation (`internal/report`), and startup validation (`internal/config`). `go test -race ./...` runs the same suites under the race detector. Full verification procedures (no-network proof, timeout kill, backoff resilience, kill-mid-job requeue) are defined in the M0 verification checklist in `docs/LabComputePool_Worker_Local_Docker_Plan.md`.

## Deferred (out of scope for M0)

Enrollment and per-machine tokens (M1) · real idle detection (DR-7) · hardening verification on hardware, lease reaper proofing and output manifest/download relay (M2) · fair-share admission, SSE cancel (M3) · image allow-list and pre-pull by digest (M4) · Pushgateway metrics (M5) · rootless-Docker specifics (Phase 0). See implementation plan §3.6 and `docs/LabComputePool_Worker_Local_Docker_Plan.md` for the milestone ladder.
