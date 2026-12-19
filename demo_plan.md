# Lab Compute Pool demo implementation plan

**Delivery target:** An evaluator can use a public Vercel URL and a temporary student login to run a synthetic Alpine job on one team PC, watch output arrive during execution, and see a second job recover after the worker disappears. NestJS runs on Render Free, PostgreSQL runs on Supabase Free, and the PC makes outbound HTTPS requests. The local Compose stack is the presentation fallback. Use the provider hostnames and a Render workspace with no payment method. [Assignment 2, §3.4 and Appendix B.1](./Assignment2_Lab_Compute_Pool.pdf)

**Starting point:** The dashboard, JWT login, job submission, log streaming, Go runner and lease reaper exist. The recorded browser smoke test drove worker endpoints programmatically. The PostgreSQL integration suite exercised retry after lease expiry. Both real-worker rehearsals below are open until someone records the job IDs. Provider URLs and account access are unverified. [MVP verification record](./LabComputePool_MVP_Slice.md)

## Claim a milestone

Pick any **Open** row whose dependencies are Done. Replace the role with your name and set the row to **In progress**. Each milestone below identifies the work, its pass condition, and what the next developer needs. On completion, enter **Done** and the commit, job ID, endpoint, or test result in the evidence column. If blocked, record the failing check and its owner there. Record secret values only in the team’s secret store.

| ID | Deliverable | Suggested owner | Depends on | Status | Evidence / handoff |
|---|---|---|---|---|---|
| [M01](#m01) | Browser configuration and Vercel routing | Codex | — | Done | Both builds and 14 dashboard tests passed. Chrome verified local sign-in, the `/api` catalog request, and a signed-in job detail refresh. M07 sets `VITE_API_BASE_URL`. |
| [M02](#m02) | Production seed and bootstrap image | Codex | — | In progress | API build, 68 unit tests and 113 integration tests passed. Host PostgreSQL 16 passed migration status and repeat-seed checks, including credential-free output. Backend owner to verify the build-stage image and container commands on a Docker-enabled host because the local Docker socket denied access. |
| [M03](#m03) | Presentation PC and local fallback | Worker | — | Open | — |
| [M04](#m04) | Free projects, stable origins and access | Deployment | — | Open | — |
| [M05](#m05) | Migrated and seeded demo database | Codex | M02, M04 | Done | All seven migrations applied, including the request and archive tables on 2026-12-19. After the owner confirmed the Data API was disabled, the host Prisma and seed commands verified the enabled admin and student, allowlisted `alpine:3` and `python:3.12-alpine` with pinned digests, and approved `demo-pc` (`ed36d659-6662-4f42-b09e-b20415ed271a`, 4 cores, 16,384 MiB). Handoff credentials are in the private `api/.env.demo-seed` file. |
| [M06](#m06) | Render API with working database and auth | Codex | [M05](#m05) | Done | `https://lab-compute-pool.onrender.com` passed liveness and database readiness. Student login, `/auth/me` and `/catalog/images` returned 200, and the catalog included `alpine:3`. The Render deployment revision is pending confirmation from the service dashboard. |
| [M07](#m07) | Public student submission from Vercel | Frontend | M01, M06 | In progress | On 2026-12-19 Render returned 204 for the Vercel origin on the POST /jobs preflight and reported its database up. Verify browser submission on the release revision. |
| [M08](#m08) | Public worker connectivity on the PC | Worker | M03, M06 | Open | — |
| [M09](#m09) | Public Docker job and live logs | Integration | M07, M08 | Open | — |
| [M10](#m10) | Public worker-loss recovery | Integration | [M09](#m09) | Open | — |
| [M11](#m11) | Presenter handoff and fallback on release revision | Presenter | [M10](#m10) | Open | — |

**Deployment point:** M01–M08 put the public services and PC in place. **Presentation point:** M09–M11 prove execution, recovery and fallback on the release revision. M07 and M08 can proceed in parallel. Keep the public queue empty during M08’s heartbeat check. M07 cancels its temporary submission so it cannot consume the first rehearsal claim.

## How a job crosses the current system

| Boundary | Implemented contract | What can look healthy while the next boundary is broken |
|---|---|---|
| Browser → API | Login returns a student bearer token. The form sends the selected image, `['sh', '-c', script]`, CPU, memory and timeout to `POST /jobs`. A successful submission returns **202** and a job ID. | A loaded dashboard only proves static hosting. Confirm login, catalog and submission requests reach the Render origin. [Submit form](./dashboard/src/pages/NewJobPage.tsx) · [Job routes](./api/src/jobs/jobs.controller.ts) |
| API → PostgreSQL | The claim transaction checks approval, idle status, registered CPU/memory and retry budget, then locks a queued job, creates an attempt and lease, and marks it running. | A 200 readiness probe proves database connectivity. A seed row proves registration. Neither proves a worker can claim. [Claim transaction](./api/src/workers/workers.repository.ts) |
| PC → API → Docker | The Go agent sends machine heartbeats and polls for jobs. Claim returns **204** when there is no eligible work and a job specification on success. The runner executes it with Docker limits and UID 1000. | A heartbeat proves connectivity; a running attempt plus live stdout from Docker proves execution. [Go client](./worker/internal/api/client.go) · [Runner](./worker/internal/runner/runner.go) |
| Worker → API → browser | The reporter posts log batches against the attempt. The API stores events in PostgreSQL and streams them via authenticated fetch/SSE. The dashboard polls active job detail about every three seconds. | Final job status and live output travel separately. A completed job with replayed output can conceal a broken live stream. [Reporter](./worker/internal/report/reporter.go) · [SSE service](./api/src/jobs/job-log-stream.service.ts) · [Dashboard polling](./dashboard/src/api/jobs.ts) |
| Job lease → retry | An active attempt renews its 15-second lease about every five seconds. The API sweeps every five seconds. Machine offline detection has a separate 60-second threshold. | Watch the attempt and job state for recovery. The worker badge can still appear online when an attempt is already lost. [Lease limits](./api/src/config/job-limits.ts) · [Reaper](./api/src/workers/lease-reaper.service.ts) · [UI labels](./dashboard/src/components/JobStatusChip.tsx) |

<a id="m01"></a>

## M01 · Configure the dashboard for both origins

**Inputs:** Node 22 and the dashboard checkout. **Handoff to M07:** merged revision, build results and the exact Vercel variable name.

1. **Configure the browser API origin.** In `dashboard/src/api/client.ts`, replace the fixed `API_BASE = '/api'` with the expression below. REST and the authenticated fetch-based log stream already import the same base. The Render value is an HTTPS origin with routes mounted at its root. The local Vite/Caddy proxies strip the local `/api` prefix. [REST client](./dashboard/src/api/client.ts) · [SSE client](./dashboard/src/api/sse.ts)

   ```ts
   const configuredBase = import.meta.env.VITE_API_BASE_URL?.trim();
   export const API_BASE = configuredBase?.replace(/\/+$/, '') || '/api';
   ```

2. **Support direct links on Vercel.** Add `dashboard/vercel.json` with the rewrite below. Set the Vercel project root to `dashboard` so it reads this file. Verify a signed-in refresh of a real `/jobs/<id>` URL and check that JavaScript and CSS assets load correctly. [Dashboard routes](./dashboard/src/App.tsx) · [Vercel Vite guide](https://vercel.com/docs/frameworks/frontend/vite)

   ```json
   {
     "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
   }
   ```

3. From `dashboard/`, run `npm ci`, `npm test` and `npm run build`. Also build once with `VITE_API_BASE_URL=https://demo-api.example.invalid/` and verify the built JavaScript references that origin. Use the actual Render URL for the production build.
4. With the variable unset, start Vite against the local API and sign in. Inspect a catalog request to confirm it uses the local `/api` proxy. M03 can supply the local API, or use the existing backend development stack.

**Pass:** both builds succeed, the default path still signs in locally, and the change covers both the shared REST client and the SSE reader. Public deep-link and streaming checks belong to M07 and M09.

<a id="m02"></a>

## M02 · Make production initialization repeatable

**Inputs:** Docker, a disposable local PostgreSQL database and the API checkout. **Handoff to M05:** reviewed revision with the seed change and verified build-stage command.

1. **Remove the worker credential from seed output.** In the final success message in `api/prisma/seed.ts`, remove the line that prints the raw worker token and the hardcoded localhost instructions. Keep the worker ID and a message telling the operator to use the configured credentials. Preserve the production seed guard and token hashing. Verify with a disposable local seed that successful output contains the worker ID and omits the token value. [Seed implementation](./api/prisma/seed.ts)
2. From `api/`, run `npm ci`, `npm run prisma:generate`, `npm run build` and `npm run test:unit`. From the root, build the bootstrap image with `docker build --target build -t labpool-demo-bootstrap ./api`. Render uses the separate runtime stage.
3. Use the M05 bootstrap commands and environment contract against the disposable database. Use a Docker-accessible database address. Run the seed twice with identical test settings. Verify one student, one worker for that ID, the allowlisted Alpine image, and successful second execution. Check the worker token is absent from both seed outputs. Keep the production opt-in and development-default rejection in place.
4. If running the PostgreSQL integration suite, give `TEST_DATABASE_URL` its own migrated disposable test database. The test harness truncates tables and disables the reaper timer for controlled fixtures. Verify runtime recovery separately in M10. [Integration harness](./api/test/integration/test-harness.ts)

**Pass:** compiled API and unit suite pass, and a developer can initialize the disposable database with the same build stage and variable names the deployment owner will use.

<a id="m03"></a>

## M03 · Prove the local worker and fallback

**Inputs:** presentation PC, Docker socket access and browser. **Handoff to M08 and presenter:** host identifier, local revision, local run A/B job IDs and cached images.

From the repository root, with Docker Engine and the Compose plugin available, run:

```bash
docker pull alpine:3@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
docker pull python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc
docker compose -f deploy/compose.local.yml --profile live up --build -d
docker compose -f deploy/compose.local.yml --profile live ps -a
curl -fsS http://localhost:8080/api/health/ready
```

Expect the migration service to exit successfully, the API to become healthy, and the readiness response to report the database up. Open `http://localhost:8080`. Use the development student login from the Compose file. Perform both runs in the rehearsal script at the end of this plan using its local controls. Keep the built images and database volume on the presentation PC so the fallback can start without downloading an image. [Local services and credentials](./deploy/compose.local.yml)

**Pass:** the actual PC claims both jobs through the real API; run A shows live output and run B shows two attempts. Stop the local agent while idle after testing. The fallback database and images should remain available for M11.

<a id="m04"></a>

## M04 · Reserve the three free projects

**Inputs:** team access to Vercel Hobby, Render Free and Supabase Free. **Handoff to M05–M07:** project owners, regions, production origins and source branch.

1. Inspect the team's provider accounts for existing demo projects. Record the projects being reused or create dedicated ones. Select the provider hostnames and record the stable Vercel production origin. Preview URLs change and have a different browser origin.
2. Select one Render Free Docker web service and a nearby Supabase Free project. Confirm the Render workspace has no payment method, per Assignment 2. If Render allocates its hostname at first deployment, let M06 fill it in before M07 builds.
3. Record the source repository, deploy branch and intended revision. Give the backend owner access to configure Render secrets and the database owner access to the connection settings. Exchange only public origins and project references on the board.

**Pass:** each project has a named operator; M05 can obtain the session-pooler URI, and M06 knows the exact browser origin to allow.

<a id="m05"></a>

## M05 · Apply migrations and seed the demo identities

**Inputs:** M02 bootstrap revision and M04 database access. **Handoff to M06 and M08:** migration status, worker UUID/hostname, and secret-store locations for the API, student and worker settings.

Open the dedicated Free project selected in M04. Disable the Supabase Data API in project settings. Copy the PostgreSQL **session pooler** connection URI on port **5432**, insert the URL-encoded database password, and require TLS. Confirm the project reference in the connection URI belongs to the demo project before applying migrations. [Supabase Prisma connection guide](https://supabase.com/docs/guides/database/prisma)

Use three separate sets of configuration. These names match the existing seed, API and worker. The Vercel build receives only the public API origin.

| Destination | Values |
|---|---|
| One-off seed environment | `NODE_ENV=production`, `ALLOW_SEED_IN_PRODUCTION=true`, `DATABASE_URL`, `WORKER_TOKEN_PEPPER`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_STUDENT_EMAIL`, `SEED_STUDENT_PASSWORD`, `DEV_WORKER_ID`, `DEV_WORKER_TOKEN`, `DEV_WORKER_HOSTNAME=demo-pc`, `DEV_WORKER_CPU_TOTAL` (cores), `DEV_WORKER_MEM_TOTAL` (MiB). Set capacities to the resources available on the demo PC. |
| Render runtime | `NODE_ENV=production`, the same `DATABASE_URL` and `WORKER_TOKEN_PEPPER`, fresh `JWT_SECRET`, and `CORS_ORIGIN` set to the exact production Vercel origin. The API reads Render's `PORT`. |
| Worker PC | `API_URL` = Render HTTPS origin, `WORKER_ID` = seed's `DEV_WORKER_ID`, `WORKER_TOKEN` = seed's `DEV_WORKER_TOKEN`. |

Generate a UUID v4 for the worker. Use independent random values for the worker token, JWT secret, pepper and account passwords. A 32-byte random value encoded as hex meets the API's secret length checks. Give the evaluator only the student login. Store the seed settings locally in `api/.env.demo-seed` as Docker-compatible `KEY=value` lines, with owner-only file permissions. This filename is ignored by Git. [Production credential checks](./api/src/config/env.validation.ts) · [Seed requirements](./api/prisma/seed.ts)

After M02 and M04, run the following from the project root. The API Dockerfile's build stage includes the pinned Prisma CLI and ts-node. Using that stage avoids a dependency on a provider shell or a paid migration job.

```bash
docker build --target build -t labpool-demo-bootstrap ./api
docker run --rm --env-file api/.env.demo-seed labpool-demo-bootstrap npm run prisma:deploy
docker run --rm --env-file api/.env.demo-seed labpool-demo-bootstrap npm run prisma:status
docker run --rm --env-file api/.env.demo-seed labpool-demo-bootstrap npm run db:seed
```

Proceed after every command exits successfully, Prisma reports the schema up to date, and the seed reports the temporary users, approved worker and allowed `alpine:3`. Use the same worker ID and token if retrying the bootstrap. The seed preserves an existing worker's approval status. [API Dockerfile](./api/Dockerfile) · [Migrations](./api/prisma/migrations)

Verify seed results in the demo project's SQL editor. Match the account emails to the temporary accounts in the secret store, confirm the role on each, and record the worker ID for M08.

```sql
SELECT email, role FROM users ORDER BY email;
SELECT id, hostname, approval_status, cpu_total, mem_total FROM workers;
SELECT name, status FROM images WHERE name = 'alpine:3';
```

- [x] Apply the five checked-in Prisma migrations to Supabase and verify migration status.
- [x] Prepare the owner-only `api/.env.demo-seed` file with fresh demo credentials.
- [x] Confirm the Supabase Data API is disabled. The project owner confirmed the Dashboard toggle is off.
- [x] Run the production seed and verify the demo users, worker capacity and allowlisted image.

**Pass:** schema is current; the demo student and admin have their intended roles; the worker is approved and can accommodate 0.5 vCPU and 256 MiB; Alpine is allowlisted.

<a id="m06"></a>

## M06 · Deploy and verify the Render API

**Inputs:** M05 database and secrets; M04 stable Vercel origin. **Handoff to M07 and M08:** Render HTTPS origin, deployed revision and successful auth/readiness results.

1. Deploy one Render Free Docker web service. Set the repo root directory to `api`, Dockerfile to `./Dockerfile`, and health check to `/health/ready`. Use the default final stage. Enter the Render runtime settings from M05. The server binds to `0.0.0.0` on the configured port.
2. Set the local shell variable `RENDER_ORIGIN` to the allocated origin. Run `curl -fsS "$RENDER_ORIGIN/health"` and `curl -fsS "$RENDER_ORIGIN/health/ready"`. Require both to return 200 and readiness to report the database up.
3. From an HTTP client, send the temporary student email and password as JSON to `POST /auth/login`. Expect 200. Use the returned access token as a bearer token for `GET /auth/me` and `GET /catalog/images`. Confirm the student identity and Alpine image. Keep tokens and credentials out of evidence.

**Pass:** public API, schema and student auth work together. Record the origin with no trailing slash or route prefix. [API bootstrap](./api/src/main.ts) · [Auth routes](./api/src/auth/auth.controller.ts) · [Readiness](./api/src/health/health.controller.ts)

<a id="m07"></a>

## M07 · Deploy Vercel and verify submission

**Inputs:** M01 dashboard revision and M06 origin. **Handoff to M09:** stable dashboard URL, deployed revision and a checked job-detail deep link.

1. Configure project root `dashboard`, Vite preset, Node 22, build command `npm run build`, output directory `dist`. Set the Production variable `VITE_API_BASE_URL` to the Render origin and deploy. Rebuild if it changes.
2. In a fresh browser session open the production URL and sign in. In Network, inspect `POST /auth/login` and `GET /catalog/images`. Both should reach Render. To isolate a preflight failure, set `VERCEL_ORIGIN` to the address-bar origin and run:

```bash
curl -isS -X OPTIONS "$RENDER_ORIGIN/jobs" \
  -H "Origin: $VERCEL_ORIGIN" \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization,content-type'
```

3. Coordinate with M08 to leave the public agent stopped for this check. Submit an Alpine job with script `echo browser-smoke` and the assignment's resource limits. Observe HTTP 202 and **Queued**. Refresh the resulting job-detail URL, confirm it opens the same job, then cancel this queued smoke job from the UI.

**Pass:** the CORS response allows the exact origin and required headers; login, submission and refresh work; the probe job is cancelled before M09.

<a id="m08"></a>

## M08 · Pair the presentation PC with Render

**Inputs:** M03 working Docker host, M05 credentials and M06 API origin. **Handoff to M09:** approved UUID, hostname, heartbeat times and the agent's start/stop commands.

On the dedicated Linux demo PC, save the three worker settings from M05 to an owner-readable `worker/.env.demo` file. To enroll a new PC, an admin selects **Authorize worker** under **Administration → Enroll a machine**. Run the setup command shown there from the repo root on the PC and paste the code when prompted. The script requires Docker, curl and jq on Linux. It saves credentials and starts Docker. When the worker reports its first heartbeat, it can claim jobs. To restart with saved credentials, run `bash worker/setup.sh --start`. From the project root, run:

```bash
docker pull alpine:3@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
docker pull python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc
docker build -t labpool-demo-worker ./worker
docker create --name labpool-demo-agent --restart=no \
  --env WORKER_WORKSPACE_DIR=/tmp/labpool-worker-workspaces \
  --volume /tmp/labpool-worker-workspaces:/tmp/labpool-worker-workspaces \
  --env-file worker/.env.demo \
  --volume /var/run/docker.sock:/var/run/docker.sock \
  labpool-demo-worker
docker start labpool-demo-agent
docker logs --tail 30 labpool-demo-agent
```

Create the agent once and reuse the named container for each run. The worker needs outbound HTTPS and access to the host Docker daemon. The Compose `worker-live` service targets the local API. The standalone agent above targets Render. The idle gate is a prototype stub, so reserve the PC for the demo. [Worker configuration](./worker/internal/config/config.go) · [Worker image](./worker/Dockerfile)

In the Supabase SQL editor, run the query below twice, at least ten seconds apart. Require `last_seen` to advance for the registered worker and `approval_status` to be `APPROVED`. The seed can create an idle worker row before a real heartbeat arrives.

```sql
SELECT id, hostname, approval_status, runtime_status, last_seen
FROM workers
WHERE hostname = 'demo-pc';
```

Use `worker_heartbeats` for independent evidence if needed:

```sql
SELECT w.hostname, h.timestamp, h.active_jobs, h.is_idle
FROM worker_heartbeats h JOIN workers w ON w.id = h.worker_id
WHERE w.hostname = 'demo-pc'
ORDER BY h.timestamp DESC LIMIT 2;
```

**Pass:** two recent samples for the intended UUID advance while the queue is empty. Stop the agent while idle for M09. Changes to its env file require recreating the named container with the updated settings; restarting an existing container reuses its original environment.

<a id="m09"></a>

## M09 · Prove public execution and live output

**Inputs:** M07 public dashboard and M08 paired worker. **Handoff to M10:** successful public job ID and the observed live first line.

1. Follow **Run A** below on the public dashboard. Keep the PC terminal beside the browser. While the script sleeps, `docker ps --filter name=labpool-job-` on the PC shows the sibling job container. Its name includes the job ID and attempt number.
2. Check the browser's `GET /jobs/<id>/logs` request to Render returns an SSE response. Observe the first stdout line while the job is still active. After completion, refresh and check the stored transcript, attempt hostname, UID and exit code.
3. If the job runs but the UI lacks output, inspect the authenticated `GET /jobs/<id>/logs/history` response. Missing stdout there points to the worker reporter or event writes. Stored stdout with a blank live view points to the SSE request, browser authorization or rendering.

**Pass:** the presenter can identify the same job on the PC and in the browser, see live output before completion, and reopen the successful attempt. [Worker routes](./api/src/workers/workers.controller.ts) · [Stored and streaming log routes](./api/src/jobs/jobs.controller.ts)

<a id="m10"></a>

## M10 · Prove lease recovery on the public deployment

**Inputs:** M09 proved normal execution on this release. **Handoff to M11:** one public job ID containing both the lost attempt and successful retry.

1. Perform **Run B** below. Watch the job detail page and record the time the agent was interrupted. For precise timing, while it is still running read `heartbeat_at` and `lease_expires_at` from `job_leases` for the job ID. The reaper deletes the lease when it processes expiry.
2. Wait for **Lost** on attempt 1 and **Retrying** on the job before restarting. Measure the recovery interval from the last lease renewal. A normal test includes the five-second sweep and up to one UI polling interval.
3. Restart only the same demo agent. Refresh after attempt 2 finishes. Verify the original job URL now shows both attempts, the worker identity, stored output and a successful final exit. If the worker returned a script failure or timeout, repeat with the bounded Run B script and interrupt the agent while the attempt is active.

**Pass:** a single public job ID shows attempt 1 Lost and attempt 2 Succeeded; the presenter observed the intermediate requeue. [Reaper](./api/src/workers/lease-reaper.service.ts) · [Attempt history UI](./dashboard/src/pages/JobDetailPage.tsx)

<a id="m11"></a>

## M11 · Hand the release to the presenter

**Inputs:** completed milestone board and four rehearsal job IDs. **Output:** a release the presenter has opened and can operate on the presentation PC.

1. Record the final commit and confirm Render, Vercel and the worker image use the rehearsed code. If M03 used an earlier revision, rebuild the local Compose stack on the final revision and repeat both local runs. After any integration fix, rerun the affected public scenario against the deployed revision.
2. Have the presenter open the public URL in a fresh session, sign in with the evaluator account, reopen both public job IDs and operate the named agent using the table below. Verify the fallback opens `http://localhost:8080` with its separate local student and job history.
3. Before presenting, check Supabase availability, wake Render with `/health/ready`, verify a fresh PC heartbeat and pre-pulled Alpine, then stop the idle agent to stage Run A. If public hosting is unavailable, use the local dashboard and its worker controls. Once the presentation jobs finish, stop the agents. [Render Free service behavior](https://render.com/docs/free)

**Pass:** the presenter can deliver A and B from the script, explain where execution occurs, and switch to the local fallback. Fill in the release record below.

## Presenter script and worker controls

Use one worker connected to the target environment so the presenter controls when the job is claimed. The commands below target the demo agent. For the local rehearsal substitute the local commands in the table. Use a gracefully stopped, idle agent at the start of run A.

| Action | Public rehearsal on demo PC | Local rehearsal from repo root |
|---|---|---|
| Stop idle agent before queuing | `docker stop labpool-demo-agent` | `docker compose -f deploy/compose.local.yml stop worker-live` |
| Start or restart agent | `docker start labpool-demo-agent` | `docker compose -f deploy/compose.local.yml start worker-live` |
| Interrupt agent during run B | `docker kill --signal=KILL labpool-demo-agent` | `docker compose -f deploy/compose.local.yml kill -s SIGKILL worker-live` |

**Run A — observe a job while it executes.** Sign in as the student. On `/jobs/new`, select `alpine:3`, **0.5 vCPU**, **256 MiB**, and **60 seconds**. Paste the following into the script field. The form wraps it in `sh -c`.

```sh
echo "demo started"
sleep 10
id -u
```

Submit with the agent stopped and show `QUEUED`. Start the agent and show `RUNNING` and the first log line while the job is still active. Expect UID `1000`, exit code `0`, `SUCCEEDED`, and the worker hostname on attempt 1. Refresh the job-detail URL and verify both log lines and the attempt persist. If the first line arrives only after completion, the live-stream acceptance check failed.

**Run B — recover a lost attempt.** Use the same image and resource limits. Submit this short, self-terminating script:

```sh
echo "attempt started"
sleep 35
echo "attempt finished"
```

Once the job shows `RUNNING` and the first line appears, use the **interrupt** command in the table. The agent's SIGTERM handler drains an active job, so the abrupt interruption matters. Keep the agent down until the same job shows attempt 1 as **Lost** and the job as **Retrying** (API status `QUEUED`). Expect roughly 15–20 seconds from the last accepted lease heartbeat, plus dashboard refresh time. Restart the agent. Require attempt 2 on the same job ID to reach `SUCCEEDED` with exit code `0`. Show both attempts and the stored logs. An interrupted agent can leave its sibling job container running until the short script exits. [Shutdown handling](./worker/cmd/worker/main.go) · [Lease recovery](./api/src/workers/lease-reaper.service.ts)

**Run C — ZIP submission.** Create a ZIP containing `main.py` and `message.txt` at its root. Put a short message in the text file and use the script below. Select `python:3.12-alpine`, upload the ZIP and set the entry command to `["python", "-u", "main.py"]`. Verify the message appears before completion, then refresh and check the stored logs. Repeat with a plain text file renamed to `invalid.zip` and verify rejection before a job is queued.

```python
from pathlib import Path
from time import sleep

print(Path("message.txt").read_text())
sleep(5)
print("done")
```

The API container writes to `/var/lib/labpool/archives`. Verify a private writable mount there or configure `ARCHIVE_STORAGE_DIR` on the release host. Check that the same ZIP survives a worker retry. Local Compose uses the `archive-data` volume. A container filesystem alone loses files on replacement.

### Release record

| Evidence | Value |
|---|---|
| Application revision and browser check | `0cdfd1f` deployed to Vercel on 2026-12-19. Render revision, presenter and demo PC still require confirmation. |
| Public Vercel URL and Render readiness URL | https://lab-compute-pool.vercel.app and https://lab-compute-pool.onrender.com/health/ready |
| Public A job ID, live first line, UID and exit code | Pending |
| Public B job ID, observed requeue interval and both attempt outcomes | Pending |
| Local A and B job IDs on the release revision | Pending |
| Public and local run C job IDs and invalid ZIP rejection | Public Chrome submission of invalid.zip returned HTTP 400 from POST /jobs/archives. Valid ZIP runs pending. |
| Live API checks on 2026-12-19 | Both demo roles confirmed. Admin requests and machine inventory returned 200 for the admin and 403 for the student. Both catalog images returned digests. No recent worker heartbeat. |
| Desktop and mobile checks | Public Chrome sign-in at 1280 pixels loaded admin requests, images and workers. At 375 pixels the student opened Submit Job and uploaded the invalid ZIP. Both sessions signed out. Mock API checks also covered the student redirect from /admin and request forms. |
| Evaluator login handoff location (reference only) | Private `api/.env.demo-seed` on the deployment host. Presenter receipt pending. |

### Failure diagnosis



| Symptom | First check |
|---|---|
| Login returns HTML or a job-detail refresh gives a hosting 404 | Check the Vercel build-time origin and SPA rewrite. Verify the production build includes both. |
| Browser reports CORS but readiness works in curl | Compare the address-bar origin to Render's exact `CORS_ORIGIN`. Run the preflight in M07. |
| Readiness returns 503 | Check project availability, session-pooler URI, database password encoding and TLS settings. |
| Worker gets 401 or 403 | For 401, compare worker UUID/token with the seed and compare the seed pepper with Render. For 403 on claim, check worker approval. |
| Job stays queued | Check advancing `last_seen`, approval, available capacity and the API origin in the agent startup log. |
| Job finishes but no live output appeared | Inspect the authenticated Render request to `GET /jobs/<id>/logs` for HTTP 200 and `text/event-stream`. Rehearse with the ten-second gap in run A. |
| Interrupted job finishes on the first attempt | Verify the named agent was killed while the job was running. Leave the agent stopped until the requeue is visible. |

**Campus pilot backlog:** real idle detection, fair-share admission, worker enrollment, artifact export, retention, monitoring and a restore drill. Revisit these after the public and fallback rehearsals pass. [Assignment 2, Appendix B.2](./Assignment2_Lab_Compute_Pool.pdf)
