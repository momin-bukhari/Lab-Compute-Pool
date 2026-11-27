// Package scheduler owns the worker's poll loop and job-mode lifecycle.
// On every POLL_INTERVAL tick it POSTs a claim (gated on the idle watcher):
// 204 sleeps until the next tick; network/5xx errors trigger exponential
// backoff (5s -> 10s -> 20s -> 40s -> 60s cap, reset on success); 200 enters
// job mode — it starts the Runner, drains log lines into the Reporter,
// renews the lease via 5s job heartbeats, awaits exit (timeout kill surfaced
// as timed_out), posts complete, then resumes polling.
// It dispatches server commands arriving on heartbeat/claim responses (M0:
// parsed and logged only — no commands exist before M3, which wires `cancel`),
// and treats a 409 on the job heartbeat as lease-lost: the attempt may have
// been requeued and re-claimed elsewhere, so reporting stops for it (DR-9).
// See worker/README.md for the claim-to-complete flow and backoff rules.
package scheduler
