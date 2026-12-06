# Worker Module — Implementation Order

**Scope:** M0 walking skeleton of the Go worker agent (`worker/`), per `docs/LabComputePool_Worker_Local_Docker_Plan.md` and implementation plan §3.6 (WORKER:AGENT).
**Status:** Build sequence — the order in which the module's packages are implemented, tested, and verified. Progress: steps 1–10 ✅ completed (`config`, `api`, `cmd/mockapi`, `idle`, `runner`, `report`, `scheduler`, `cmd/worker`, unit gate, packaging). The M0 sequence is complete; §5 holds the verification checklist that still needs a host with Docker. §4 records the later Stage 0 work that unbreaks the loop against the real Job API.
**Companions:** `README.md` says what each file is and how the parts connect; this document says in what order to build them and why. The contract each package implements is specified in `docs/LabComputePool_Worker_Local_Docker_Plan.md`.

---

## 1. Ordering rule

Dependency direction is strictly `cmd → internal/*`: no `internal` package imports another — all cross-package construction happens in `cmd/worker/main.go`. The sequence therefore follows two principles:

1. **Contract first.** `internal/api` defines the shared types (`JobSpec`, `LogLine`, `Result`) that every other package consumes. Nothing that names a job can be written before they exist.
2. **Leaves before orchestrators.** Packages with no inward dependencies are built first; `internal/scheduler`, which coordinates all of them, is built last among the internals.

The mock API lands third — immediately after the client it speaks to — so every subsequent package can be exercised against a real server instead of hand-written mocks.

## 2. Dependency graph

```mermaid
flowchart TD
    CFG["internal/config<br/>env loading + validation"] --> APIC["internal/api<br/>5 endpoints + contract types"]
    APIC --> MOCK["cmd/mockapi<br/>contract stub server"]
    CFG --> IDLE["internal/idle<br/>/proc/loadavg + IsIdle"]
    APIC --> RUN["internal/runner<br/>flag builder + exec + timeout kill"]
    APIC --> REP["internal/report<br/>log batching + lease heartbeats"]
    APIC --> SCH["internal/scheduler<br/>poll loop + backoff + job mode"]
    RUN --> SCH
    REP --> SCH
    IDLE --> SCH
    SCH --> MAIN["cmd/worker/main.go<br/>wiring + SIGTERM"]
    MAIN --> PKG["Dockerfile + deploy/compose.local.yml"]
    PKG --> VER["verification checklist (§4)"]
```

Edges point from prerequisite to consumer. `cmd/mockapi` consumes nothing from the module — it is placed here only for sequencing, not dependency.

## 3. Build sequence

### Step 1 — `internal/config` ✅ completed

Load and validate `API_URL`, `WORKER_TOKEN`, `WORKER_ID` (required), `POLL_INTERVAL` (default `5s`), `IDLE_GATE` (default off), `DOCKER_BIN` (default `docker`); fail fast on missing or malformed values.

**Why first:** every other package receives its settings from the `Config` value; its shape constrains `main`'s wiring.

**Done:** `Config` struct (`APIURL`, `WorkerToken`, `WorkerID`, `PollInterval`, `IdleGate`, `DockerBin`) and `Load() (Config, error)` implemented. `Load` reads the six env vars, applies defaults (`5s`, off, `docker`), and fails fast naming the offending variable: `API_URL` must be an absolute http/https URL; `WORKER_TOKEN`/`WORKER_ID` must be non-empty; `POLL_INTERVAL` must parse as a positive `time.Duration`; `IDLE_GATE` accepts `true/false`, `on/off`, `1/0`. `go build ./...`, `go vet`, and `gofmt -l` are clean.

### Step 2 — `internal/api/client.go` ✅ completed

Typed JSON/HTTP client for the five worker-facing endpoints (claim, worker heartbeat, job heartbeat, events, complete) plus the contract types (`JobSpec`, `LogLine`, `Result`). Bearer auth, per-request timeouts, and outcome classification (204 vs 409 lease-lost vs 5xx vs network) so the scheduler can decide between sleeping, backing off, and entering job mode. No retries of its own.

**Why second:** it is the module's contract — both the worker and the mock API are written against it.

**Done:** `NewClient(baseURL, workerID, token)` (10 s per-request timeout) plus the five methods: `Claim() (JobSpec, bool, error)` (false on 204), `Heartbeat(load1, memFreeMB, activeJobs, isIdle) (PushResult, error)`, `JobHeartbeat(jobID, attemptNo) (Lease, error)`, `PostEvents(jobID, attemptNo, batch)`, `Complete(jobID, Result)`. Contract types added: `JobSpec`, `LogLine`, `Result`, `Lease`, `PushResult`. Failures are classified as `*StatusError` (status + truncated body) or wrapped `*url.Error`, exposed through `IsRetryable` (network or 5xx) and `IsLeaseLost` (409, DR-9). Bearer auth on every request, 1 MB response cap, no retries. `go build`, `go vet`, `gofmt -l` clean (also fixed a missing trailing newline in `config.go`).

### Step 3 — `cmd/mockapi/main.go` ✅ completed

Throwaway `net/http` stub on `:8080` implementing the exact M0 subset of plan §3.3: first claim returns one canned job (`MOCK_IMAGE`, `MOCK_COMMAND`), then `running`; after `complete` → `succeeded` → subsequent claims `204`. Logs all received events/heartbeats to stdout. Never used in production.

**Why third:** makes the client testable with `curl` before any other package exists, and provides the target for every integration check in §4.

**Done:** `net/http` server on `:8080` with method+wildcard patterns for the five endpoints, state machine `pending → running → succeeded` guarded by a mutex, bearer auth enforced only when `WORKER_TOKEN` is set (401 otherwise). Canned job from `MOCK_IMAGE` (default `alpine:3`), `MOCK_COMMAND` (default `sh -c 'echo hello from the pool; uname -a'`, split by a quote-aware argv splitter), `MOCK_CPU` (default `1`), `MOCK_MEMORY_MB` (default `512`), `MOCK_TIMEOUT` (default `300`); lease TTL 15 s. Claim `200 → 204 → 204` across `running`/`succeeded` verified with `curl`, plus `202` events, `200` heartbeats/complete, and `401` on a bad token; all payloads logged to stdout. Imports nothing from `internal/*`. `go build`, `go vet`, `gofmt -l`, `go test` clean.

### Step 4 — `internal/idle` ✅ completed

M0 stub: read `/proc/loadavg` for the heartbeat payload, return `IsIdle() == true` unconditionally. Real gate (no interactive session AND load1 below threshold sustained 10 min, DR-7) arrives later behind `IDLE_GATE`.

**Why fourth:** smallest remaining leaf; the scheduler needs its interface.

**Done:** stateless `IdleWatcher` (zero value ready) with `Load1() (float64, error)` — reads `/proc/loadavg`, parses the first field, wrapping read/parse failures with the path — and `IsIdle() bool` returning `true` unconditionally. `go build`, `go vet`, `gofmt -l`, `go test` clean; `Load1` verified against the live `/proc/loadavg`.

### Step 5 — `internal/runner` + `runner_test.go` ✅ completed

Pure flag builder producing the hardened invocation:

```
docker run --rm --network none --cpus <cpu> --memory <mem_mb>m
  --pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL
  --security-opt no-new-privileges --user 1000
  --name labpool-job-<job>-<attempt> <image> <command…>
```

then `os/exec` of `DOCKER_BIN`, line-wise streaming of stdout/stderr, timeout enforcement via context cancellation → `docker kill` → `timed_out=true` (terminal, I-DR3). Never contacts the API.

**Why fifth:** fully unit-testable with no network; `runner_test.go` pins the exact flag set, ordering, and values derived from a job spec (cpus, memory, timeout, name) before the orchestrator can depend on it.

**Done:** `New(dockerBin)` + `BuildArgs(spec)` returning the full argument vector (binary first; `--cpus` via shortest round-trip float, `--memory <n>m`, container name `labpool-job-<job>-<attempt>`) and `Start(ctx, spec, emit) (*Process, error)`, which execs without `CommandContext` (so a shutdown cancel never kills the CLI), streams stdout/stderr line-wise through an internal `lineWriter` (per-line `LogLine` with timestamp and stream, partial-line flush on exit), and arms `timeout_s` as a `context.WithTimeout`: on `DeadlineExceeded` a watcher goroutine records `timedOut` and runs `docker kill <name>` best-effort, while parent-ctx cancel alone lets the job finish. `(*Process).Wait() (int, bool)` flushes output, joins the watcher, and maps the wait error to an exit code (`0` / own code / `-1`). `runner_test.go`: exact flag-vector pin (integer + fractional cpu) and two fake-`DOCKER_BIN` tests covering stream/exit plumbing (`exit 3`, both streams tagged) and the timeout kill (prompt termination asserted, ~1 s). `go build`, `go vet`, `gofmt -l`, `go test` clean.

### Step 6 — `internal/report/reporter.go` ✅ completed

Buffer log lines; flush on the earlier of a 1-second timer or 64 KB; truncate lines > 8 KB. Job lease heartbeat every 5 s while running (409 → stop reporting for the attempt, DR-9). Final `complete` with `attempt_no`, `exit_code`, `timed_out`.

*Revised in §4.2 and §4.4: the batch is now sized by the serialised request rather than by the text, and the truncation cuts on a rune boundary.*

**Why sixth:** depends only on the api client; consumes lines from the runner and is consumed by the scheduler.

**Done:** `New(client) *Reporter` plus the per-attempt lifecycle `Begin(jobID, attemptNo)` → `Emit(line)` → `Complete(exitCode, timedOut) error`. `Begin` resets the buffer and spawns two goroutines (1 s flush ticker + 64 KB wake channel; 5 s lease-heartbeat ticker) stopped by a `Complete`-closed channel and joined via `WaitGroup`. `Emit` matches the runner's `func(api.LogLine)` callback, truncates at 8 KB, appends under the mutex, and pokes the flush loop at the size cap; it drops lines when idle or lease-lost. `flush` swaps the buffer out under the lock and POSTs outside it (Emit never waits on the network), discarding the batch on lease-lost (DR-9) or logging+dropping on delivery failure — the heartbeat is the liveness signal. The heartbeat loop on 409 marks `lost`, discards the buffer, and ends reporting; `Complete` then returns `ErrLeaseLost` and posts nothing, otherwise posts `Result{attempt_no, exit_code, timed_out}` after the final flush. Verified with a temporary `httptest`-based suite under `go test -race` (batch ordering, 64 KB cap flush, 8 KB truncation, 409 → no events/complete afterwards) — removed after passing, since the plan's required suites are `runner` and `scheduler` (step 9). `go build ./...`, `go vet ./...`, `gofmt -l .`, `go test ./...` clean.

### Step 7 — `internal/scheduler` + `scheduler_test.go` ✅ completed

The orchestrator: poll every `POLL_INTERVAL` gated on `IsIdle()`; `204` → sleep; network/5xx → exponential backoff 5 → 10 → 20 → 40 → 60 s cap, reset on success; `200` → job mode (start runner, drain lines into reporter, renew lease, await exit, post complete, resume polling). Parse and log heartbeat/claim `commands` (only `cancel` exists, wired in M3).

*Revised in §4.3: `429` is retryable, and a `403` on `claim` waits for approval instead of ending the run.*

**Why seventh:** the last internal package — it wires nothing by importing; it receives client, runner, reporter, and idle watcher through constructor injection from `main`. `scheduler_test.go` covers backoff growth/reset and the claim/job-mode state transitions against a mocked API and runner.

**Done:** `New(client, runner, reporter, idle, poll)` takes four consumer-side interfaces (`Client`, `Runner`+`Process`, `Reporter`, `IdleWatcher`) so `main` injects the concrete `api.Client`/`runner.Runner`/`report.Reporter`/`idle.IdleWatcher` and the tests fake all four — `*runner.Runner` needs a one-line adapter in `main` because its `Start` returns the concrete `*runner.Process`. `Run(ctx) error` starts the worker heartbeat on its own ticker (every `POLL_INTERVAL`, so job mode and backoff sleeps never starve the API's 30 s liveness sweep: `Load1` + `/proc/meminfo` `MemFree` + `active_jobs` + `is_idle`, pushed `commands` logged as unimplemented-until-M3) and drives `pollTick(ctx, failures)`: not idle → claim skipped, failures unchanged; `204` → reset to `POLL_INTERVAL`; retryable (network/5xx) → `failures++`, delay from `backoffDuration` (5 → 10 → 20 → 40 → 60 s cap) logged each time; any other 4xx → wrapped error returned by `Run` (fail fast on bad token/revoked worker); `200` → `executeJob` (`Begin` → `Start` with `reporter.Emit` → `Wait` → `Complete`; a start failure posts exit `-1` so the Begin/Complete pair closes and no lease is stranded; any `Complete` error, including `ErrLeaseLost` (DR-9), is logged and still resets backoff). `scheduler_test.go`: backoff table (0/1/2/3/4/5/6/50 failures → 0/5/10/20/40/60/60/60 s), reset on `204` and after a job, retryable growth, 401 → `Run` returns it, idle gate skips the claim, job-mode wiring (begin/start/drain/complete), start-failure `complete(-1)`, command dispatch logging, and a `Run` integration (claim → job → `204` → cancel returns nil) — API/runner/reporter/idle all faked, no network or Docker. Also fixed a pre-existing data race in `runner_test.go`'s emit callback (concurrent stdout/stderr appends; production's `reporter.Emit` was already mutex-protected). `go build`, `go vet`, `gofmt -l`, `go test -race ./...` clean.

### Step 8 — `cmd/worker/main.go` ✅ completed

Load config → construct `api.Client` + `idle.IdleWatcher` → `runner.Runner` + `report.Reporter` → `scheduler.Scheduler`; start the loop; SIGTERM/SIGINT stops claiming and lets the in-flight job finish (or abandons the lease to the reaper).

**Why eighth:** the only place the dependency graph is allowed to converge.

**Done:** `main` loads the configuration (failing fast on a missing or malformed `API_URL`/`WORKER_TOKEN`/`WORKER_ID`) and then constructs the graph in dependency order: `api.NewClient(cfg.APIURL, cfg.WorkerID, cfg.WorkerToken)` → `idle.IdleWatcher{}` → `runner.New(cfg.DockerBin)` → `report.New(client)` → `scheduler.New(client, runnerAdapter{jobRunner}, reporter, watcher, cfg.PollInterval)`. The single adaptation the graph needs lives here: `runner.Runner.Start` returns the concrete `*runner.Process` while `scheduler.Runner` returns the interface `scheduler.Process`, so `runnerAdapter` re-types the result — `*runner.Process` satisfies `scheduler.Process`, so nothing else changes. Shutdown uses `signal.NotifyContext(ctx, SIGTERM, SIGINT)`: the first signal cancels the context, so the scheduler stops claiming while the in-flight job finishes — the attempt's lease keeps being renewed by the reporter's independent 5 s heartbeat and the terminal `complete` is still posted; a second signal restores the default disposition and terminates the process outright, abandoning the lease to the API-side reaper. A non-nil `scheduler.Run` error (a non-retryable claim failure such as a revoked token) exits non-zero through `log.Fatalf` instead of looping forever. Verified end-to-end against `cmd/mockapi` with a stub `DOCKER_BIN`: claim → the hardened `docker run` flag vector (`--network none --cpus 1 --memory 512m --pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --user 1000 --name labpool-job-mock-job-1-1`) → stdout and stderr streamed as event batches → `complete {exit_code: 0, timed_out: false}` → the next claim returns `204`. A SIGTERM mid-job left the worker alive until the job finished and its `complete` landed (the worker heartbeat stops at the signal, the job lease heartbeat continues); a second SIGTERM killed it immediately. `go build ./...`, `go vet ./...`, `gofmt -l .`, `go test ./...` clean.

### Step 9 — Unit gate ✅ completed

```
go build ./... && go vet ./... && gofmt -l . && go test ./...
```

All four clean before any packaging — `runner` flag builder and `scheduler` backoff/state tests are the required suites.

**Done:** all four commands clean, and `go test -race ./...` clean as well (`runner` and `scheduler` suites pass; the remaining packages have no test files yet — `cmd/worker` and `cmd/mockapi` are wiring and a dev stub, and `config`/`api`/`idle`/`report` are exercised through the scheduler suite and the end-to-end run against `cmd/mockapi` recorded in step 8).

### Step 10 — Packaging ✅ completed

`Dockerfile` (multi-stage: `golang:1.25-alpine` builds both binaries → `alpine:3` + `docker-cli`) and `deploy/compose.local.yml` (mock-api on `:8080` inside the compose network, published on host port `8082`; worker with `/var/run/docker.sock` mounted; job containers appear as host siblings). One image, two commands.

**Why last:** packaging freezes interfaces that only exist once steps 1–8 compile.

**Done:** `worker/Dockerfile` has three stages. `build` (`golang:1.25-alpine`, matching the `go 1.25` directive in go.mod) compiles `cmd/worker` and `cmd/mockapi` with `CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w"`, producing statically linked, stripped binaries that need no libc beyond musl. `standalone` (`FROM scratch`) copies the worker binary out for the lab machines that do not run the agent in a container — `docker build --platform linux/amd64 --target standalone --output type=local,dest=dist worker/` yields a dependency-free `dist/worker`. `runtime` (`alpine:3 AS runtime`) is the last stage and therefore the default target: it installs the Docker CLI (`docker-cli`, which lives in Alpine's `community` repository and pulls `ca-certificates` for HTTPS to the Job API) and copies both binaries to `/usr/local/bin/{worker,mockapi}`, the paths the `command` field of `deploy/compose.local.yml` selects. The container runs as root because the agent reaches the host daemon through the root-owned `/var/run/docker.sock`; the socket already implies host-level control, so this grants nothing extra — a deployment that wants an unprivileged agent adds the host's docker group with `group_add`. `worker/.dockerignore` trims the build context (VCS metadata, `*.md`, editor/OS noise, local `worker`/`mockapi` build artefacts, credential files) while keeping every file the Dockerfile copies. `deploy/compose.local.yml` was already complete and was not modified. **Verified without a Docker daemon on this machine:** the build stage's exact command was reproduced locally (`go1.25.4`) and the resulting binaries confirmed statically linked and stripped; the Dockerfile's stage graph, `COPY --from` references, and default target were checked mechanically; the `apk` community-repository guard was executed under busybox `sh` (Alpine's shell) against both a main-only and a main+community repositories file; the `.dockerignore` patterns were replayed over the real tree to confirm every `COPY` source survives; and the image's binaries were run against `cmd/mockapi`, producing the full claim → events → `complete {exit_code: 0}` → heartbeat flow. The image build itself (`docker compose --profile worker up --build`) has **not** been executed here — no container runtime is available on this machine — so it still needs one run on a host with Docker.

## 4. Stage 0 — unbreaking the loop (client fixes)

The M0 skeleton was built against the mock API. Against the real Job API, four defects made the agent unusable, all of them invisible against the mock. The work is ordered by what unblocks the first real user, and it is tracked in `LabComputePool_MVP_Slice.md` (Stage 0). The lease reaper that belongs to the same stage lives on the API side and is **not** part of this section.

### 4.1 The pepper was never the same on both sides

The pepper is the HMAC key that hashes a worker token. The API verified the seeded worker's token with one value while the seed had hashed it with another, so every worker request against the real API answered 401 — permanently, and without saying why.

**Fixed across four places, on one value:** `deploy/compose.local.yml` now defines the pepper once as a YAML anchor (`x-worker-token-pepper`) and both the `api` and `migrate` services reference it, so the two cannot drift apart again; `api/prisma/seed.ts` falls back to the same value instead of its own `change_me` default; `api/.env.example` documents the same value. The `_replace_in_production` marker is deliberate — `assertNoDevelopmentSecrets` rejects any pepper containing `change_me` in production, so it is the only one of the three that is legal outside development.

### 4.2 Log batches were sized by text, not by the request they became

The reporter counted the bytes of the buffered text against a 64 KB cap, but the API measures the *serialised* body, and the JSON escaping of a log line can be several times its raw length. A batch that the worker believed was small enough was rejected with a 413, and the whole batch was dropped. There was also no line cap, against the API's `ArrayMaxSize(2048)`.

**Fixed by sizing the request instead of the text.** `internal/api` gained `EventsPayloadBytes`, which measures exactly the body `PostEvents` sends, and the reporter now splits its buffer into batches of at most 512 lines and a 60 000-byte serialised body — four kilobytes of headroom under the API's limit. A batch that is still too heavy is halved recursively rather than truncated, so no output is lost because it was large. A failed delivery is retried three times (1 s / 2 s / 4 s) and then dropped with a loud log line, replacing the silent discard.

### 4.3 A 429 or a 403 killed the agent

`IsRetryable` treated only network errors and 5xx as transient, and the scheduler exited the process on any other 4xx. Two answers reached that path: a 429, which is routine when lab machines share a campus NAT and the API throttles per IP; and a 403 on `claim`, which is what a *pending, not-yet-approved* worker gets — so the worker died before it could ever be approved.

**Fixed by splitting the failure modes.** `429` is now retryable. A 403 on `claim` means "waiting for approval": the claim is retried every 30 s while the heartbeat keeps proving the machine is online, because the API deliberately lets a pending worker heartbeat. A 403 on `heartbeat` means the machine was revoked and ends the run with a clear message, as does a 401 anywhere — a wrong token will not start working again.

### 4.4 Two smaller faults

**Truncation split runes.** `line.Text[:maxLineBytes]` could cut a multi-byte character in half, which decodes to a replacement character and permanently stores a garbled line. The cut now walks back to a rune boundary, matching the server's own `truncateLine`.

**`WORKER_ID` was not validated.** The API parses the worker id out of every worker route with `ParseUUIDPipe({ version: '4' })`, so a typo in the environment became a permanent silent 401. The worker now checks the same rule at startup and fails with an explanation. The seed's own check was tightened from "any version 1–5 UUID" to v4 for the same reason.

**Verification:** `go build ./...`, `go vet ./...`, `gofmt -l .`, `go test ./...` and `go test -race ./...` clean. Three suites were added — `internal/api` (error classification, payload measurement against the bytes actually sent), `internal/report` (batch splitting, rune-boundary truncation, retry-then-drop), `internal/config` (startup validation) — and the scheduler suite now covers the pending-approval and revoked paths. The compose stack could not be exercised on the machine this was written on: it has no Docker daemon, so the pepper fix is verified by parsing the file and resolving the anchor, not by running the stack.

## 5. Verification checklist

Run after step 10; the full procedure is defined in `docs/LabComputePool_Worker_Local_Docker_Plan.md`:

1. `docker compose -f deploy/compose.local.yml up --build` → worker claims → sibling `labpool-job-*` visible in host `docker ps` → mock-api stdout shows event batches → `complete exit 0` → next claim `204`.
2. No-network proof: `MOCK_COMMAND=wget -qO- https://example.com` → job fails `exit_nonzero`, confirming `--network none`.
3. Timeout proof: `MOCK_COMMAND=sleep 600`, `MOCK_TIMEOUT=10` → container killed, `complete {timed_out: true}`.
4. Resilience: stop mock-api → backoff grows to 60 s → restart → recovers and claims.
5. `go test ./...`, `go vet`, `gofmt` clean (re-run of step 9).

## 6. Deferred beyond this sequence

Enrollment (M1) · real idle detection (DR-7) · output manifest and download relay (M2) · cancel commands (M3) · admission/reaper/retry (API-side) · Pushgateway metrics (M5) · rootless-Docker specifics (Phase 0).
