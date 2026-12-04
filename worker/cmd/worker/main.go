// Command worker is the entry point of the Lab Compute Pool worker agent —
// the only component running on each lab machine.
// It loads environment configuration (API_URL, WORKER_TOKEN, WORKER_ID,
// POLL_INTERVAL, IDLE_GATE, DOCKER_BIN), constructs and wires the internal
// packages (config -> api.Client + idle.IdleWatcher -> runner.Runner and
// report.Reporter -> scheduler.Scheduler), starts the poll/claim loop, and
// stops gracefully on SIGTERM/SIGINT: it ceases claiming and lets the
// in-flight job finish (or abandons its lease to the API-side reaper).
// See worker/README.md for the module map and claim-to-complete flow.
package main

import "log"

func main() {
	log.Fatal("worker: not implemented yet — see README.md (M0 walking skeleton)")
}
