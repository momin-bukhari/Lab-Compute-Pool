# API Contract

The Job API is a single NestJS application. It exposes four groups of endpoints:

- **Dashboard** (`/auth`, `/jobs`): used by the student and administrator web
  interface. Authenticated with a JWT bearer token.
- **Catalog** (`/catalog`): read-only reference data for the dashboard. The
  allow-listed images and the machines in the pool. Authenticated with a JWT
  bearer token.
- **Worker** (`/workers/:id/...`): used by the Go worker agent. Authenticated with
  a worker bearer token plus the worker id in the path. These five routes are
  fixed by `worker/internal/api/client.go` and must not change.
- **Administration** (`/workers` management, `/images`): used by an administrator
  session with the `ADMIN` role.

Base URL in local development: `http://localhost:3000`. There is no version
prefix, because adding one would break the existing Go client.

In the compose stack the dashboard is served from `http://localhost:8080` and
proxies `/api/*` to the API, so a browser sees one origin and needs no CORS
configuration. The API paths are the ones below, without the `/api` prefix.

## Conventions

### Error envelope

Every error uses one shape:

```json
{
  "statusCode": 400,
  "code": "VALIDATION_ERROR",
  "message": "Request validation failed",
  "details": [
    { "field": "memory_mb", "message": "memory_mb must not exceed 8192" }
  ]
}
```

`details` is present for validation failures. `stack` is present only outside
production.

| Status | Meaning |
|---|---|
| 400 | Invalid request (validation, malformed id). |
| 401 | Not authenticated, invalid token, or revoked session. |
| 403 | Authenticated but not permitted (wrong role, revoked worker). |
| 404 | Resource not found, including another student's job. |
| 409 | State or lease conflict (not cancellable, stale attempt, image blocked). |
| 413 | Request body too large (log batch above 64 KB). |
| 429 | Rate limit exceeded. |
| 500 | Unexpected server error. |

### Codes

`VALIDATION_ERROR`, `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `FORBIDDEN`,
`NOT_FOUND`, `CONFLICT`, `LEASE_LOST`, `ATTEMPT_MISMATCH`, `INVALID_STATE`,
`PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `IMAGE_NOT_ALLOWED`, `WORKER_NOT_APPROVED`,
`DATABASE_ERROR`, `INTERNAL_ERROR`.

---

## Authentication

### `POST /auth/login`

Exchange credentials for an access token. Rate limited to 10 attempts per minute.

Request:

```json
{ "email": "student@labpool.local", "password": "student_dev_password" }
```

Response `200`:

```json
{
  "access_token": "eyJhbGciOi...",
  "token_type": "Bearer",
  "expires_in": 900,
  "user": {
    "id": "uuid",
    "email": "student@labpool.local",
    "display_name": "Development Student",
    "role": "STUDENT"
  }
}
```

Errors: `401 INVALID_CREDENTIALS` for a wrong password, an unknown email, or a
disabled account (indistinguishable on purpose); `429` when the limit is exceeded.

```bash
curl -s -X POST http://localhost:3000/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"student@labpool.local","password":"student_dev_password"}'
```

### `GET /auth/me`

Returns the caller's profile. Requires a bearer token.

```bash
curl -s http://localhost:3000/auth/me -H "Authorization: Bearer $TOKEN"
```

Response `200`:

```json
{ "id": "uuid", "email": "student@labpool.local", "display_name": "Development Student", "role": "STUDENT" }
```

### `POST /auth/logout`

Revokes the session behind the presented token. Response `204` (also when already
revoked).

```bash
curl -s -X POST http://localhost:3000/auth/logout -H "Authorization: Bearer $TOKEN"
```

---

## Jobs (student)

All job routes require a bearer token. A student sees only their own jobs; an
administrator sees all of them.

### `POST /jobs`

Submit a job. Response `202 Accepted`.

Request:

```json
{
  "image": "alpine:3",
  "command": ["sh", "-c", "echo hello"],
  "cpu": 1,
  "memory_mb": 512,
  "timeout_s": 300
}
```

| Field | Validation |
|---|---|
| `image` | Must resolve to an `ALLOWLISTED` image. `image_digest` is accepted as an alternative. |
| `command` | Array of 1 to 64 non-empty strings, each at most 4096 characters. |
| `cpu` | Number, 0.5 to 4, in exact 0.5 increments (0.5, 1, 1.5, ...). |
| `memory_mb` | Integer, 1 to 8192. |
| `timeout_s` | Integer, 60 to 86400. |

**The inline-script convention.** Inline submissions carry their source in the
`command` array. The dashboard therefore sends
`["sh", "-c", "<script>"]`: the script is the third element and the container
runs it with the shell. This is the honest shape of the current contract, and
it is what bounds the script at **4096 characters** — the API's per-argument
limit (`MAX_COMMAND_ARG_LENGTH`), not a dashboard choice. A submission whose
script is longer is rejected with `400 VALIDATION_ERROR`.

Response `202`:

```json
{ "job_id": "uuid", "status": "QUEUED" }
```

Errors: `409 IMAGE_NOT_ALLOWED` for an unknown or blocked image; `400
VALIDATION_ERROR` for an out-of-range resource.

```bash
curl -s -X POST http://localhost:3000/jobs \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"image":"alpine:3","command":["sh","-c","echo hello"],"cpu":1,"memory_mb":512,"timeout_s":300}'
```

### ZIP input archives

ZIP input is a second submission mode alongside inline scripts. Exactly one mode
must be selected: omit `archive_id` and use the existing inline convention
(`command: ["sh", "-c", "<script>"]`), or provide `archive_id` and use
`command` as the entry command (for example `["python", "main.py"]`). The
archive must belong to the caller, be `READY`, be unexpired and not already
attached to another job. A rejected submission creates no job.

#### `POST /jobs/archives`

Upload one ZIP using `multipart/form-data` field `archive`. Requires a student
JWT. Limits are 10 MiB compressed, 500 entries, 50 MiB total declared expanded
size, and 20 MiB for any one file. The server validates the ZIP central
directory and rejects unsafe paths before marking the archive `READY`. SHA-256
is computed while reading the bounded upload stream.

Response `201`:

```json
{
  "archive_id": "550e8400-e29b-41d4-a716-446655440000",
  "size_bytes": 18432,
  "sha256": "<64 lowercase hex characters>",
  "expires_at": "2026-12-19T13:00:00.000Z"
}
```

Errors use the standard envelope: `413 PAYLOAD_TOO_LARGE` for compressed size
over 10 MiB; `400 VALIDATION_ERROR` with detail codes `ARCHIVE_TOO_MANY_ENTRIES`,
`ARCHIVE_UNSAFE_PATH`, `ARCHIVE_INVALID_ZIP` or `ARCHIVE_TOO_LARGE_EXPANDED` for
the corresponding validation failure. The upload limit applies while reading
the multipart body, not after buffering an unbounded request.

#### `POST /jobs` with an archive

Request JSON example for Member 1 (dashboard):

```json
{
  "image": "python:3.12-alpine",
  "command": ["python", "main.py"],
  "archive_id": "550e8400-e29b-41d4-a716-446655440000",
  "cpu": 1,
  "memory_mb": 512,
  "timeout_s": 300
}
```

Response remains `202`:

```json
{ "job_id": "660e8400-e29b-41d4-a716-446655440000", "status": "QUEUED" }
```

Missing, another user's, expired, non-READY or already-attached archives fail
with `404 NOT_FOUND` (ownership is concealed as for jobs). Supplying an
`archive_id` with the inline `sh -c` script form, or omitting it while using an
archive entry command, fails with `400 VALIDATION_ERROR`. The dashboard should
upload first, retain the returned `archive_id`, then submit this JSON; the
archive upload itself is multipart and has no JSON request body.

#### Worker claim and archive download

The existing `POST /workers/:id/claim` response adds `input_archive` only for
archive jobs. Inline jobs omit it. Member 3's Go worker claim shape is:

```json
{
  "job_id": "660e8400-e29b-41d4-a716-446655440000",
  "attempt_no": 1,
  "image": "python:3.12-alpine",
  "command": ["python", "main.py"],
  "cpu": 1,
  "memory_mb": 512,
  "timeout_s": 300,
  "lease_expires_at": "2026-12-19T12:05:00.000Z",
  "input_archive": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "size_bytes": 18432,
    "sha256": "<64 lowercase hex characters>"
  }
}
```

Download with worker bearer authentication:
`GET /workers/:id/jobs/:jobId/attempts/:attemptNo/archive`. This follows the
attempt-scoped worker route convention; the worker makes this outbound request
and opens no listener. It is authorized only while that worker holds the active
lease and the specified attempt is `RUNNING`. Response `200` streams
`application/octet-stream` and includes `X-Archive-Sha256`. The same attached
archive remains downloadable by the active worker on a later retry attempt.
Missing archive or mismatched job/attempt is `404 NOT_FOUND`; a stale, non-active
or non-RUNNING lease is `409 LEASE_LOST`.

#### Storage, execution and retention

Files live under private `ARCHIVE_STORAGE_DIR` (default `./storage/archives`),
which is never statically served. Set this environment variable to a writable,
persistent directory for deployment; the local Compose API uses
`/var/lib/labpool/archives` backed by the named `archive-data` volume.
`JobArchive` stores `owner_id`, `size_bytes`, `sha256`, `storage_key`, `status`
(`UPLOADING`, `READY`, `EXPIRED`), nullable `job_id` and `expires_at`.
The Go worker downloads and verifies the archive, extracts each attempt into a
private workspace, and removes that workspace after the run. When the worker
uses a Docker socket from a container, `WORKER_WORKSPACE_DIR` must be a host
bind mount at the same absolute path inside the worker and the Docker host; the
local Compose stack configures `/tmp/labpool-worker-workspaces` for this purpose.

The cleanup sweep runs every five minutes. It deletes stale `UPLOADING` rows
and their temporary files after one hour, expired unattached archives, and
expired archives attached to jobs in `SUCCEEDED`, `FAILED` or `CANCELLED`.
Archives attached to `QUEUED` or `RUNNING` jobs are retained even after their
expiry timestamp. Attached archives are retained through the job's terminal
state and for seven further days. Missing files count as already removed; the
row is still deleted. Cleanup logs the number of rows removed per sweep.

The worker validates the checksum and ZIP limits, extracts files into an isolated
attempt workspace, and runs with that workspace mounted read-only at `/workspace`
and used as the working directory. Existing hardened Docker flags remain in
force, including `--network none`; `/tmp` remains the writable tmpfs. PostgreSQL
remains the queue and the claim transaction the serialization point. Retries
occur only after lease loss.

Error-code summary for archive upload validation: `PAYLOAD_TOO_LARGE` (compressed
size), `ARCHIVE_TOO_MANY_ENTRIES`, `ARCHIVE_UNSAFE_PATH`, `ARCHIVE_INVALID_ZIP`,
and `ARCHIVE_TOO_LARGE_EXPANDED`. Not found or not owned is `404 NOT_FOUND`.

### `GET /jobs`

List the caller's jobs, newest first.

Query parameters include `limit` (1 to 100, default 20), `offset` (default 0),
`status` (`QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED`, or `CANCELLED`), and optional
`search` (a full or partial job ID). Search matches a literal substring anywhere
in the UUID, ignoring case and surrounding whitespace. An empty search lists
jobs as usual. Ownership, status, and search filters all apply before pagination,
and `total` counts every matching job across pages.

Response `200`:

```json
{
  "items": [
    {
      "job_id": "uuid",
      "status": "QUEUED",
      "image": "alpine:3",
      "command": ["sh", "-c", "echo hello"],
      "cpu": 1,
      "memory_mb": 512,
      "timeout_s": 300,
      "attempt_count": 0,
      "max_attempts": 3,
      "submitted_at": "2026-12-02T10:00:00.000Z",
      "started_at": null,
      "finished_at": null,
      "worker_id": null,
      "input_archive": null
    }
  ],
  "total": 1,
  "limit": 20,
  "offset": 0
}
```

`worker_id` is the machine holding the job's most recent attempt, or `null`
while the job has never been dispatched. It is an id rather than a hostname
because a hostname is a property of the pool's membership: a client resolves it
against `GET /catalog/workers`, which is the same source of truth the attempts
table uses.

`input_archive` is `null` for inline jobs. For archive jobs it is
`{ "id": "uuid", "size_bytes": 18432, "sha256": "<64 lowercase hex characters>" }`.

### `GET /jobs/:id`

One job with its owner, failure information and attempt history.

Response `200`:

```json
{
  "job_id": "uuid",
  "status": "SUCCEEDED",
  "image": "alpine:3",
  "command": ["sh", "-c", "echo hello"],
  "cpu": 1,
  "memory_mb": 512,
  "timeout_s": 300,
  "attempt_count": 1,
  "max_attempts": 3,
  "submitted_at": "2026-12-02T10:00:00.000Z",
  "started_at": "2026-12-02T10:00:02.000Z",
  "finished_at": "2026-12-02T10:00:04.000Z",
  "worker_id": "uuid",
  "input_archive": null,
  "owner": { "id": "uuid", "email": "student@labpool.local", "display_name": "Development Student" },
  "failure_reason": null,
  "cancelled_at": null,
  "image_digest": null,
  "attempts": [
    { "attempt_no": 1, "worker_id": "uuid", "status": "SUCCEEDED", "started_at": "...", "finished_at": "...", "exit_code": 0, "failure_reason": null }
  ]
}
```

`404 NOT_FOUND` for another student's job (not 403, so the API does not confirm
that the id exists).

### `GET /jobs/:id/logs` (Server-Sent Events)

Streams events in chronological order, then pushes new ones as they arrive, and
ends once the job is terminal. Optional `from` (ISO 8601) resumes after a
timestamp.

Each message is an SSE event of type `job-event`:

```
event: job-event
data: {"id":"uuid","ts":"2026-12-02T10:00:05.000Z","attempt_no":1,"type":"LOG","stream":"STDOUT","text":"hello from the pool"}
```

A terminal `job-finished` event precedes the close. Only the owner and
administrators may subscribe; an unauthorised request receives a normal 404 JSON
response before any stream starts.

```bash
curl -N http://localhost:3000/jobs/$JOB_ID/logs -H "Authorization: Bearer $TOKEN"
```

### `GET /jobs/:id/logs/history`

The non-streaming counterpart, returning stored events as JSON. Useful for tests
and for a client that reconnects.

Query parameters: an optional compound cursor (`after_ts`, `after_created_at`,
`after_id`, all three together) and `limit` (1 to 1000, default 1000).

```json
{
  "events": [
    {
      "id": "uuid",
      "ts": "2026-12-02T10:00:00.000Z",
      "attempt_no": null,
      "type": "STATE",
      "stream": null,
      "text": "Job accepted and queued"
    },
    {
      "id": "uuid",
      "ts": "2026-12-02T10:00:05.000Z",
      "attempt_no": 1,
      "type": "LOG",
      "stream": "STDOUT",
      "text": "hello from the pool"
    }
  ],
  "next_cursor": {
    "after_ts": "2026-12-02T10:00:05.000Z",
    "after_created_at": "2026-12-02T10:00:05.123Z",
    "after_id": "uuid"
  }
}
```

Paging uses a **compound cursor** rather than a timestamp alone. Log lines from
one worker batch routinely share a millisecond, so a timestamp-only cursor would
drop or repeat them. Feed `next_cursor` straight back as the three query
parameters to fetch the next page; a partial cursor is rejected with `400`.

```bash
curl -s "http://localhost:3000/jobs/$JOB_ID/logs/history?limit=2" -H "Authorization: Bearer $TOKEN"
curl -s "http://localhost:3000/jobs/$JOB_ID/logs/history?after_ts=$TS&after_created_at=$CREATED&after_id=$ID" -H "Authorization: Bearer $TOKEN"
```

### `POST /jobs/:id/cancel`

Cancels a **queued** job. Response `204`.

- Already cancelled: `204` (idempotent).
- Running: `409 INVALID_STATE`, because stopping a running container needs a
  worker cancellation command that is not implemented (M3). The API does not
  claim a container stopped when it did not.
- Already finished: `409 INVALID_STATE`.

```bash
curl -s -X POST http://localhost:3000/jobs/$JOB_ID/cancel -H "Authorization: Bearer $TOKEN"
```

---

## Catalog (student)

Read-only reference data for the dashboard. Both routes require a valid session
but no particular role.

They exist because the administrative list endpoints are role-gated: `GET /images`
and `GET /workers` sit behind an ADMIN-only controller, and a student dashboard
needs the same information to populate an image picker and to name the machine
that ran a job. Rather than weakening the administrative routes, the catalog
exposes a narrow projection of the same rows.

Query parameters (both routes): `limit` (1 to 100, default 20), `offset` (default 0).

### `GET /catalog/images`

The images a student may submit against. Only `ALLOWLISTED` rows are returned;
a blocked image is absent rather than present and disabled.

Response `200`:

```json
{
  "items": [
    { "id": "uuid", "name": "alpine:3", "digest": "sha256:2c9e1b..." }
  ],
  "total": 1
}
```

`digest` is `null` for an allow-list entry that has not been pinned to a content
digest yet.

### `GET /catalog/workers`

The machines in the pool. Only `APPROVED` workers are returned: a pending
machine has never run a job and a revoked one has been removed from the pool.

Response `200`:

```json
{
  "items": [
    {
      "id": "uuid",
      "hostname": "lab-pc-07",
      "runtime_status": "IDLE",
      "is_idle": true,
      "cpu_total": 4,
      "mem_total": 16384
    }
  ],
  "total": 1
}
```

`runtime_status` is one of `OFFLINE`, `IDLE`, `RUNNING` or `BUSY`.

```bash
curl -s http://localhost:3000/catalog/images -H "Authorization: Bearer $TOKEN"
curl -s http://localhost:3000/catalog/workers -H "Authorization: Bearer $TOKEN"
```

---

## Workers (the Go agent)

These endpoints implement exactly `worker/internal/api/client.go`. Every request
carries `Authorization: Bearer <WORKER_TOKEN>`; the worker id is in the path. The
token is verified against its stored HMAC in constant time, and the worker id in
the path is cross-checked, so a token can only act as its own machine.

### `POST /workers/:id/claim`

Request: no body.

Response `200` (a job is available):

```json
{
  "job_id": "uuid",
  "attempt_no": 1,
  "image": "alpine:3",
  "command": ["sh", "-c", "echo hello"],
  "cpu": 1,
  "memory_mb": 512,
  "timeout_s": 300,
  "lease_expires_at": "2026-12-02T10:00:15.000Z"
}
```

Response `204` (nothing to do **right now**): no body. This covers an empty queue,
a machine already running a job, a machine that is not idle, and a machine whose
registered CPU or memory is smaller than the next queued job requires. They are
deliberately indistinguishable because the Go scheduler treats an unexpected claim
error as fatal: returning `409` for "busy" would make the agent exit instead of
polling again, so "busy" or "too small" must look like "nothing available" rather
than an error.

Errors: `401` for a bad token — fatal, the agent stops. `403 WORKER_NOT_APPROVED`
for a pending or revoked machine that tries to claim: the agent treats this as
"waiting for approval", so it keeps heartbeating (which a pending machine is
allowed to do) and retries the claim every 30 s instead of exiting.

**Contract note:** the field is `image`, not `image_digest`. When the allow-list
row has a digest, the value returned is the digest-pinned reference
(`alpine:3@sha256:...`), because the worker passes `image` straight to
`docker run`. Returning a separate `image_digest` field would be ignored by the
current worker, so the digest is folded into `image` instead.

### `POST /workers/:id/heartbeat`

Records machine health. A registered but not-yet-approved machine may heartbeat,
so an administrator can see it come online.

Request:

```json
{ "load1": 0.45, "mem_free_mb": 8000, "active_jobs": 1, "is_idle": false }
```

Response `200`:

```json
{ "commands": [] }
```

`commands` is always empty until cancellation lands in M3; it is returned rather
than omitted because the worker decodes it unconditionally.

Errors: `401` for a bad token; `403 WORKER_NOT_APPROVED` for a revoked machine.
This is the one endpoint that distinguishes the two worker states, and the
worker relies on that distinction: a `403` here means the machine was revoked,
so it stops with a clear message instead of polling a pool it is no longer part
of. A machine that is merely *pending* still heartbeats successfully.

### `POST /workers/:id/jobs/:jobId/heartbeat`

Renews the lease on a running attempt.

Request:

```json
{ "attempt_no": 1 }
```

Response `200`:

```json
{ "lease_expires_at": "2026-12-02T10:00:30.000Z" }
```

Errors: `409 LEASE_LOST` when the worker does not own the lease, the lease
expired, or the job is no longer running; `409 ATTEMPT_MISMATCH` for a wrong
attempt number. The worker treats `409` as "lease lost, stop reporting" (DR-9).

### `POST /workers/:id/jobs/:jobId/events`

Stores a batch of container output. Response `202`.

Request:

```json
{
  "attempt_no": 1,
  "batch": [
    { "ts": "2026-12-02T10:00:05Z", "stream": "stdout", "text": "Hello from Docker" },
    { "ts": "2026-12-02T10:00:06Z", "stream": "stderr", "text": "Example error output" }
  ]
}
```

Response `202`:

```json
{ "accepted": 2 }
```

Limits: a batch above 64 KB returns `413`; a batch above 2048 lines returns `400`;
a single line is truncated to 8 KB rather than rejected so one long line does not
fail a whole batch; a job's total log storage is capped at 5 MB, after which one
truncation marker is written and later batches are dropped. A stale attempt
returns `409`; only `stdout` and `stderr` are accepted.

The 64 KB limit is measured against the **serialised** request, not against the
text it carries: the JSON escaping of a line can be several times its raw length.
The worker therefore sizes a batch by what it will weigh on the wire — at most
512 lines and a 60 KB serialised body — and splits a larger burst into several
requests rather than dropping it.

Completion is refused when the lease has already expired (`409 LEASE_LOST`), so a
late report cannot overwrite a newer attempt.

### `POST /workers/:id/jobs/:jobId/complete`

Reports the terminal result. Response `200`.

Request:

```json
{ "attempt_no": 1, "exit_code": 0, "timed_out": false }
```

Outcome rules: `exit_code = 0` and `timed_out = false` means `SUCCEEDED`; a
non-zero exit code or `timed_out = true` means `FAILED`, which is terminal (no
retry, per implementation plan I-DR3). Only a lease lapse is retryable.

A duplicate report of an already-finished attempt by the same worker is answered
`200` (idempotent), so a retried POST is not mistaken for a lease loss. A
different worker receives `409 LEASE_LOST`.

The current worker sends no output manifest; none is required. A future version
may add one without breaking this contract.

---

## Administration

All routes require a session with the `ADMIN` role.

### Student requests and machine enrollment

All `/requests/*` routes require an authenticated user. Students may create image
requests and read their own request history. An image request body is
`{ "image": "python:3.12" }`. Only admins can create machine enrollment requests.
`POST /requests/machines` takes `{ "hostname": "lab-pc-07" }` and returns the
request, a one-time enrollment code shown only in this response, and its
expiry (30 minutes). Issuing the code records the admin’s approval. The machine can
redeem the code while the issuer is an admin.
Unused codes from legacy student requests cannot enroll a worker.
Only a SHA-256 hash of the code is stored. The code is bound to the requested
hostname and is single use.

`GET /requests/mine` returns `image_requests` and
`machine_association_requests`; each includes status, decision note, decider and
decision time when decided. `GET /admin/requests/pending` returns both pending
lists with the requester identity, including active machine authorizations awaiting
enrollment. Admin decision routes are
`POST /admin/requests/images/:id/decision` and
`POST /admin/requests/machines/:id/decision`, with
`{ "decision": "APPROVED" | "REJECTED", "decision_note": "optional" }`.
They reject repeat decisions with `409 INVALID_STATE`. Approving an image request
adds or re-allows that image in the image catalog. An unused authorization can
be canceled with a rejected decision. Older pending requests still require a
separate decision after enrollment. Every decision is recorded in `admin_actions`.

`POST /workers/enroll` is the machine-facing enrollment exchange. It accepts
`{ "enrollment_code": "...", "hostname": "lab-pc-07", "agent_version": "...",
"cpu_total": 4, "mem_total": 16384 }` and returns `worker_id` and
`worker_token`. The worker is linked to the request and inherits its approval
status. The API stores only the worker token's HMAC hash using `WORKER_TOKEN_PEPPER`. Invalid,
expired, already-used, or hostname-mismatched codes return `404 NOT_FOUND`.
A worker using a new authorization can claim once it reports a heartbeat. Older pending workers
may heartbeat while they wait for approval. Revoked workers remain unable to
claim, and revocation does not delete their active lease; the lease reaper preserves the existing recovery behavior.

`GET /admin/machines` returns the inventory projection `{ hostname, worker_id,
capacity: { cpu, mem_mb }, last_heartbeat }`. Admin worker approval, revocation,
image creation, and image status changes are also written to `admin_actions`.

### `GET /workers`

Lists registered workers. Paginated (`limit`, `offset`), optional
`approval_status`. Token hashes are never included.

```json
{
  "items": [
    {
      "id": "uuid",
      "hostname": "local-worker",
      "approvalStatus": "APPROVED",
      "runtimeStatus": "IDLE",
      "agentVersion": "dev-seed",
      "lastSeen": "2026-12-02T10:00:00.000Z",
      "cpuTotal": 4,
      "memTotal": 16384,
      "isIdle": true,
      "createdAt": "...",
      "updatedAt": "...",
      "revokedAt": null
    }
  ],
  "total": 1,
  "limit": 20,
  "offset": 0
}
```

### `POST /workers/:id/approve`

Approves a pending worker. `204` on success and when already approved. `409` for a
revoked worker (re-enrolment is required) or an unknown id (`404`).

### `POST /workers/:id/revoke`

Revokes a worker. `204` on success and when already revoked. New worker
requests receive `403`. The lease reaper marks any in-flight attempt `LOST`
at lease expiry and requeues the job if it has attempts remaining.

### `GET /images`

Lists the image allow-list, including blocked entries. Paginated, optional
`status`.

### `POST /images`

Adds an approved image. Response `201` with the created row; `409` if the name
already exists.

```json
{ "name": "alpine:3", "digest": "sha256:...", "status": "ALLOWLISTED" }
```

`digest` and `status` are optional.

### `PATCH /images/:id`

Changes an existing image's allow-list status. Response `200` with the updated row.

```json
{ "status": "BLOCKED" }
```

`status` is one of `ALLOWLISTED` or `BLOCKED`. Blocking an image stops new
submissions that use it, and it also makes the claim query skip jobs that were
already queued against it, so an operator can withdraw a bad image without
deleting history. Only `status` is mutable here: the name and digest identify the
image and changing them would re-point historical jobs. `404` for an unknown id,
`400` for an invalid status, `403` for a non-administrator.

---

## Health

- `GET /health`: liveness, does not touch the database.
- `GET /health/ready`: readiness, runs `SELECT 1`; returns `503` when the database
  is unreachable.

Both are unauthenticated.

---

## Connecting the existing Go worker

The seed script registers a worker whose credentials match the worker's
environment. Start the worker with:

```bash
API_URL=http://localhost:3000 \
WORKER_ID=11111111-1111-4111-8111-111111111111 \
WORKER_TOKEN=dev-worker-token-change-me \
go run ./cmd/worker
```

The worker then polls `POST /workers/:id/claim` every `POLL_INTERVAL` (5 s by
default), streams logs, renews its lease every 5 s, and reports completion. No
change to the worker is required.
