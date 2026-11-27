# Go Worker + Local Docker Demo Stack (M0 slice)

## Goal
Scaffold the Go worker exactly per `LabComputePool_Implementation_Plan.md` (§2 repo layout, §3.6 WORKER:AGENT) and make it demoable on the PC today: the worker runs **in a Docker container**, polls a **throwaway mock API**, claims a job, runs it hardened via the **host Docker socket** (sibling container), streams logs, and reports completion. NestJS API work remains untouched.

Scope decisions (confirmed): worker + mock API stub; host socket mount (not DinD).

## Contract (mock API implements the exact M0 subset of plan §3.3)
- `POST /workers/:id/claim` → `200 {job_id, attempt_no, image, command[], cpu, memory_mb, timeout_s, lease_expires_at}` | `204`
- `POST /workers/:id/heartbeat` → `200 {commands: []}` (empty until M3)
- `POST /workers/:id/jobs/:jobId/heartbeat` → `200 {lease_expires_at}` | `409 lease lost` (attempt requeued elsewhere — worker stops reporting for it, DR-9; the M0 mock never emits 409, there is no reaper yet)
- `POST /workers/:id/jobs/:jobId/events` `{attempt_no, batch:[{ts, stream, text}]}` → `202`
- `POST /workers/:id/jobs/:jobId/complete` `{attempt_no, exit_code, timed_out}` → `200` (manifest deferred to M2)
- Auth: `Authorization: Bearer $WORKER_TOKEN` (plan §1.2: one shared dev token)
- Mock API state machine: first claim returns one canned job (env-configurable: `MOCK_IMAGE=alpine:3`, `MOCK_COMMAND=sh -c 'echo hello from the pool; uname -a'`), then `running`; after `complete` → `succeeded` → subsequent claims `204`. Logs all received events/heartbeats to stdout. Restarts reset it.

## Files to create
```
worker/
├── go.mod / go.sum              # module labpool/worker, go 1.25, stdlib only (zero deps)
├── Dockerfile                   # multi-stage: golang:1.25-alpine build → alpine:3 + docker-cli
├── .dockerignore
├── cmd/
│   ├── worker/main.go           # config → scheduler(wire runner, reporter, client); SIGTERM graceful stop
│   └── mockapi/main.go          # throwaway dev stub, ~150 lines net/http, single binary
└── internal/
    ├── config/config.go         # env: API_URL, WORKER_TOKEN, WORKER_ID, POLL_INTERVAL=5s, IDLE_GATE=off, DOCKER_BIN=docker
    ├── api/client.go            # JSON HTTP client for the 5 endpoints above
    ├── scheduler/scheduler.go   # poll tick → claim; on job: run+report lifecycle; backoff on API errors
    ├── scheduler/scheduler_test.go
    ├── runner/runner.go         # docker-run flag builder + os/exec + timeout kill + line streaming
    ├── runner/runner_test.go
    ├── report/reporter.go       # log batching (1 s / 64 KB flush, >8 KB lines truncated), job heartbeat 5 s, complete
    └── idle/idle.go             # M0 stub: reads /proc/loadavg for heartbeat payload; gate OFF via IDLE_GATE (real loginctl logic = DR-7, later)
deploy/compose.local.yml         # mock-api (:8080) + worker (socket mount, env above), one image, two commands
```

## Design
- **Scheduler** — tick every `POLL_INTERVAL`: `POST claim`. `204` → sleep; network/5xx error → exponential backoff 5→10→20→40→60 s (cap, plan §3.6), reset on success. `200` → job mode: start runner + reporter heartbeats, await exit, `POST complete`, resume polling. Heartbeat/claim `commands` are parsed and logged only — none exist before M3, which wires `cancel`. A `409` on the job heartbeat is lease-lost: stop reporting for that attempt (never occurs in M0).
- **Runner** — pure flag builder (unit-tested), then `os/exec`:
  `docker run --rm --network none --cpus <cpu> --memory <mem>m --pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --user 1000 --name labpool-job-<job>-<attempt> <image> <command…>`
  Streams stdout/stderr lines into the reporter. Context timeout → `docker kill`, `timed_out=true` (terminal — I-DR3). `--tmpfs /out` + archive mount `/work` arrive in M2.
- **Reporter** — batches stdout/stderr (flush 1 s or 64 KB), job heartbeat every 5 s while running, `complete` with exit code.
- **Idle** — hard-coded idle (M0 per plan §1.2); `/proc/loadavg` value still reported in heartbeats. Note: inside a container this reads host loadavg — acceptable for dev, real gate is a later milestone.
- **Image/compose** — one multi-stage Dockerfile builds both binaries; runtime alpine + `docker-cli` (worker shells out to `docker`, per plan the runner owns the CLI flags). `deploy/compose.local.yml` mounts `/var/run/docker.sock` into `worker`; job containers appear as siblings on the host `docker ps`.

## Explicitly out of scope (deferred)
Enrollment (M1) · real idle detection (DR-7) · output manifest/relay (M2) · cancel commands (M3) · admission/reaper/retry (API-side) · Pushgateway metrics (M5) · rootless-Docker specifics (Phase 0).

## Verification
1. `docker compose -f deploy/compose.local.yml up --build` → worker claims → sibling `labpool-job-*` container visible in host `docker ps` → mock-api stdout shows event batches → `complete exit 0` → next claim `204`, worker keeps polling.
2. No-network proof: set `MOCK_COMMAND=wget -qO- https://example.com` → job fails (`exit_nonzero`), confirming `--network none`.
3. Timeout proof: `MOCK_COMMAND=sleep 600`, `MOCK_TIMEOUT=10` → container killed, `complete {timed_out: true}`.
4. Resilience: stop mock-api → worker logs show backoff growth to 60 s; restart → recovers and claims.
5. `go test ./...` (flag builder, backoff), `go vet`/`gofmt` clean.
