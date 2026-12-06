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

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"

	"labpool/worker/internal/api"
	"labpool/worker/internal/config"
	"labpool/worker/internal/idle"
	"labpool/worker/internal/report"
	"labpool/worker/internal/runner"
	"labpool/worker/internal/scheduler"
)

// runnerAdapter narrows *runner.Runner to the scheduler's Runner interface.
// The runner returns its concrete *runner.Process, while the interface
// returns the scheduler's own Process abstraction — a type that concrete
// process satisfies. The adapter therefore only re-types the result and
// forwards everything else untouched.
type runnerAdapter struct {
	runner *runner.Runner
}

// Start launches one claimed job as a hardened container, streaming its
// stdout/stderr line-wise into emit.
func (a runnerAdapter) Start(ctx context.Context, spec api.JobSpec, emit func(api.LogLine)) (scheduler.Process, error) {
	return a.runner.Start(ctx, spec, emit)
}

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("worker: %v", err)
	}

	client := api.NewClient(cfg.APIURL, cfg.WorkerID, cfg.WorkerToken)
	watcher := idle.IdleWatcher{}
	jobRunner := runner.New(cfg.DockerBin)
	reporter := report.New(client)
	sched := scheduler.New(client, runnerAdapter{jobRunner}, reporter, watcher, cfg.PollInterval)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	go func() {
		<-ctx.Done()
		// Restore the default disposition for these signals: the first one
		// stops the claim loop gracefully, and a second one terminates the
		// process outright, so an operator can force-quit a job that never
		// ends. The job's lease is then abandoned to the API-side reaper.
		stop()
		log.Printf("worker: signal received — ceasing claims, waiting for the in-flight job")
	}()

	log.Printf("worker: starting — id=%s api=%s poll=%s docker=%s",
		cfg.WorkerID, cfg.APIURL, cfg.PollInterval, cfg.DockerBin)
	if cfg.IdleGate {
		log.Printf("worker: IDLE_GATE is set, but the M0 idle watcher always reports idle — the real gate lands with DR-7")
	}

	// Run returns nil on the graceful path (signal). A non-nil error is a
	// failure the API will not resolve by being asked again — a rejected token,
	// or a machine that has been revoked — which must stop the agent rather
	// than be retried forever. A machine that is merely pending approval is
	// not one of these: the scheduler waits for it and keeps heartbeating.
	if err := sched.Run(ctx); err != nil {
		log.Fatalf("worker: stopped: %v", err)
	}
	log.Printf("worker: stopped")
}
