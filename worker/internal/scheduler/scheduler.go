// Package scheduler owns the worker's poll loop and job-mode lifecycle.
// On every POLL_INTERVAL tick it POSTs a claim (gated on the idle watcher):
// 204 sleeps until the next tick; network/5xx errors trigger exponential
// backoff (5s -> 10s -> 20s -> 40s -> 60s cap, reset on success); 200 enters
// job mode — it starts the Runner, drains log lines into the Reporter,
// renews the lease via 5s job heartbeats, awaits exit (timeout kill surfaced
// as timed_out), posts complete, then resumes polling.
// It also executes server commands arriving on heartbeat responses and
// performs a lease-ownership check before reporting (a requeued job may be
// owned by another machine; DR-9).
// See worker/README.md for the claim-to-complete flow and backoff rules.
package scheduler
