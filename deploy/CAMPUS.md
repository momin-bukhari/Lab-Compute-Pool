# Campus gateway deployment

[Assignment 2, §§3.2–3.4](../Assignment2_Lab_Compute_Pool.pdf) specifies a campus Linux VM running Caddy, nginx, NestJS and PostgreSQL. The public demonstration uses Vercel, Render and Supabase. The campus stack has one API upstream. Add API replicas only after the [pilot checks](../docs/LabComputePool_Improvement_Backlog.md#pilot-exit-criteria) and the replica checks below.

| Client or service | Address |
| --- | --- |
| Student browser | `https://<campus-host>/` with dashboard API requests under `/api` |
| Worker agent | `API_URL=https://<campus-host>/api` |
| Gateway liveness and database readiness | `https://<campus-host>/api/health` and `https://<campus-host>/api/health/ready` |
| Internal API and dashboard upstreams | `api:3000` and `dashboard:80` |
| Internal database | `postgres:5432` on the private data network |

The gateway strips `/api` for both clients and forwards `/workers/*` through its worker handler. Caddy checks each API handler against upstream `/health/ready` and flushes SSE responses as they arrive. The site uses a campus-issued certificate and publishes only TCP 443. Enforce allowed source networks on the VM or upstream firewall, accounting for Docker's published-port forwarding rules. Allow campus users, the VPN and worker VLANs to reach 443, and restrict management access to the admin network. [Caddy proxy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

## Provision the VM

1. Allocate the specified VM with 4 vCPUs, 8 GiB RAM and 50 GiB SSD. Reserve the separate 100 GiB campus storage service and 100 GiB independent backup target for the full pilot. Configure a campus DNS record and issue a certificate for that name. Place `fullchain.pem` and `privkey.pem` in a restricted directory and install the issuer's trust chain on student and worker hosts when using a campus CA. If the worker runs in Docker, put the campus CA in the worker image's trust store too. [Caddy TLS documentation](https://caddyserver.com/docs/caddyfile/directives/tls)
2. Build and publish release images from the same tested revision. Use the API runtime target for the service, the API build target for migrations, and the dashboard runtime target with its default `/api` configuration. Use registry references pinned by digest. Enroll workers separately on lab hosts with unique credentials.
3. Create a restricted environment file at `/etc/labpool/campus.env` using the campus secret store. Keep it outside the repository. URL-encode database credentials when constructing PostgreSQL URLs.

| Variables | Site values |
| --- | --- |
| `CAMPUS_HOST`, `CAMPUS_BIND_IP`, `CAMPUS_TLS_DIR` | Bare DNS hostname, local campus-facing IPv4 address, absolute TLS directory path |
| `CAMPUS_CADDY_IMAGE`, `CAMPUS_POSTGRES_IMAGE` | Approved Caddy 2 and PostgreSQL 16 image references pinned by digest |
| `CAMPUS_API_IMAGE`, `CAMPUS_MIGRATION_IMAGE`, `CAMPUS_DASHBOARD_IMAGE` | Pinned API runtime, API build-stage and dashboard runtime images |
| `CAMPUS_POSTGRES_USER`, `CAMPUS_POSTGRES_PASSWORD` | PostgreSQL bootstrap credentials |
| `CAMPUS_MIGRATION_DATABASE_URL` | PostgreSQL URL for the schema owner using `postgres:5432/labpool` |
| `CAMPUS_DATABASE_URL` | PostgreSQL URL for a runtime role using `postgres:5432/labpool`. Grant the runtime role access to the required application tables after migration and configure default privileges for future migrations. Size the connection budget for the VM. |
| `CAMPUS_JWT_SECRET`, `CAMPUS_WORKER_TOKEN_PEPPER` | Independent random secrets held in the campus secret store |

## First deployment and updates

Run from the repository root on the VM. On a new database, provision the schema owner and runtime role after PostgreSQL starts. Run migrations before starting or replacing the API. For updates, rehearse migrations against a restored database and confirm compatibility with the running release.

```bash
campus_compose() {
  docker compose --env-file /etc/labpool/campus.env -f deploy/compose.campus.yml "$@"
}

campus_compose --profile ops config --quiet
campus_compose pull caddy dashboard api postgres
campus_compose --profile ops pull migrate
campus_compose up -d --wait postgres

# After provisioning database roles, apply the schema.
campus_compose run --rm migrate

# Apply runtime grants before bringing up the gateway.
campus_compose run --rm --no-deps caddy caddy validate \
  --config /etc/caddy/Caddyfile --adapter caddyfile
campus_compose up -d
campus_compose ps
```

The migration service only applies schema migrations. Use campus-approved account and worker provisioning for an authenticated rehearsal. The repository's development seed creates demo identities. When renewing the mounted certificate, validate the new files and restart Caddy in a maintenance window.

## Verify routing and job execution

1. From a campus client that trusts the certificate, check the dashboard, a direct SPA URL such as `/jobs`, and both health routes. Use `curl --fail-with-body` without disabling TLS verification. Confirm the API and database ports are unreachable from client networks.
2. Sign in and submit a bounded synthetic job through the campus dashboard. Confirm the worker heartbeat and claim use the gateway. In the browser Network panel, check `/api/jobs/<job-id>/logs` returns `text/event-stream`. Verify a log line arrives while the job is running and the final result and history remain after refresh.
3. Rehearse a worker interruption using dedicated test hosts and check the original attempt, requeue and final result. Confirm behavior when the API or database becomes unavailable. Readiness should fail during the outage, and requests should reach the upstream again once Caddy sees it pass readiness.
4. For the full pilot, finish the runtime and data controls in the [backlog](../docs/LabComputePool_Improvement_Backlog.md). Before adding distinct upstreams to both Caddy API handlers, verify shared database and secrets, aggregate connection limits, shared rate budgets, reaper coordination and SSE recovery during a rolling restart. A single VM or datastore failure still requires the spare-VM restore procedure.
