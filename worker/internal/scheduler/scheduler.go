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

import (
	"context"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"labpool/worker/internal/api"
)

const (
	baseBackoff   = 5 * time.Second  // delay after the first failed claim (plan §3.6)
	maxBackoff    = 60 * time.Second // cap on the exponential growth
	memInfoPath   = "/proc/meminfo"
	memFreePrefix = "MemFree:"

	// How often the claim is retried while the machine is known but not yet
	// approved. The API deliberately lets a pending worker heartbeat, so the
	// agent stays alive and keeps proving it is online until an administrator
	// approves it.
	approvalWaitInterval = 30 * time.Second
)

// Client is the scheduler's view of internal/api.Client: the claim poll and
// the worker heartbeat that carries server-pushed commands. main injects the
// concrete client; tests fake it.
type Client interface {
	Claim() (api.JobSpec, bool, error)
	Heartbeat(load1 float64, memFreeMB, activeJobs int, isIdle bool) (api.PushResult, error)
}

// Runner starts one claimed job as a hardened container. *runner.Runner
// satisfies every method except that Start returns the concrete
// *runner.Process, which cmd/worker/main.go adapts to Process; tests fake it.
type Runner interface {
	Start(ctx context.Context, spec api.JobSpec, emit func(api.LogLine)) (Process, error)
}

// Process is one started job container. Wait blocks until the container
// exits and reports the docker run exit code and whether the timeout kill
// fired.
type Process interface {
	Wait() (int, bool)
}

// Reporter is the per-attempt reporting lifecycle the scheduler drives:
// Begin before the job starts, Emit as its output sink, exactly one Complete
// at the end. *report.Reporter satisfies it; tests fake it.
type Reporter interface {
	Begin(jobID string, attemptNo int)
	Emit(line api.LogLine)
	Complete(exitCode int, timedOut bool) error
}

// IdleWatcher is the claim gate and the heartbeat's load source.
// idle.IdleWatcher satisfies it; tests fake it.
type IdleWatcher interface {
	Load1() (float64, error)
	IsIdle() bool
}

// Scheduler drives claim polling and job execution. It is constructed once
// in main from the injected dependencies and holds no per-job state beyond
// the active-job gauge read by the heartbeat.
type Scheduler struct {
	client   Client
	runner   Runner
	reporter Reporter
	idle     IdleWatcher
	poll     time.Duration

	active atomic.Int32 // 1 while a job runs, for the heartbeat payload
}

// New returns a Scheduler polling every poll interval (config POLL_INTERVAL)
// through the injected client, runner, reporter, and idle watcher.
func New(client Client, runner Runner, reporter Reporter, idle IdleWatcher, poll time.Duration) *Scheduler {
	return &Scheduler{
		client:   client,
		runner:   runner,
		reporter: reporter,
		idle:     idle,
		poll:     poll,
	}
}

// Run drives the worker until ctx is cancelled or the API refuses it for good —
// a rejected token on the claim, or a revoked machine on the heartbeat —
// returning nil only for the graceful path. The worker heartbeat runs on its
// own ticker throughout, so a long job or a backoff sleep never starves the
// API's 60 s liveness check.
func (s *Scheduler) Run(ctx context.Context) error {
	runCtx, cancel := context.WithCancel(ctx)
	hbDone := make(chan struct{})
	fatal := make(chan error, 1)
	go func() {
		defer close(hbDone)
		s.heartbeatLoop(runCtx, fatal)
	}()
	defer func() {
		cancel()
		<-hbDone
	}()

	timer := time.NewTimer(0) // the first claim goes out immediately
	defer timer.Stop()
	failures := 0
	for {
		select {
		case <-runCtx.Done():
			return nil
		case err := <-fatal:
			return err
		case <-timer.C:
		}
		// A shutdown racing the timer must still stop claiming.
		if runCtx.Err() != nil {
			return nil
		}
		next, delay, err := s.pollTick(runCtx, failures)
		if err != nil {
			return err
		}
		failures = next
		timer.Reset(delay)
	}
}

// pollTick performs one poll cycle — gate on the idle watcher, claim,
// classify — and returns the updated failure count, how long to sleep before
// the next tick, and an error only for a claim failure the API will not resolve
// by being asked again (a rejected token), which Run surfaces to main.
// Retryable failures (network, 429, 5xx) back off exponentially; every success
// (204 or a granted job) resets the backoff.
//
// A 403 on the claim is not a failure at all: the machine is registered but
// not yet approved, which is the state every worker starts in. The agent
// keeps heartbeating — the API allows a pending worker to do so — and retries
// the claim on a slow interval until an administrator approves it.
func (s *Scheduler) pollTick(ctx context.Context, failures int) (int, time.Duration, error) {
	if !s.idle.IsIdle() {
		return failures, s.poll, nil
	}
	spec, granted, err := s.client.Claim()
	switch {
	case err != nil && api.IsForbidden(err):
		log.Printf("scheduler: claim refused (403) — waiting for approval, retrying in %s",
			approvalWaitInterval)
		return failures, approvalWaitInterval, nil
	case err != nil && api.IsRetryable(err):
		failures++
		delay := backoffDuration(failures)
		log.Printf("scheduler: claim failed (%d consecutive): %v — backing off %s",
			failures, err, delay)
		return failures, delay, nil
	case err != nil:
		return failures, 0, fmt.Errorf("scheduler: claim: %w", err)
	case granted:
		s.executeJob(ctx, spec)
		return 0, s.poll, nil
	default: // 204 — no work available
		return 0, s.poll, nil
	}
}

// backoffDuration is the exponential retry delay for failures consecutive
// claim failures: 5s, 10s, 20s, 40s, then the 60s cap (plan §3.6). Zero
// failures means no backoff.
func backoffDuration(failures int) time.Duration {
	if failures < 1 {
		return 0
	}
	delay := baseBackoff
	for i := 1; i < failures && delay < maxBackoff; i++ {
		delay *= 2
	}
	if delay > maxBackoff {
		return maxBackoff
	}
	return delay
}

// executeJob runs one claimed attempt to completion: arm reporting, start
// the hardened container streaming into it, wait for exit, post the terminal
// result. A start failure is reported as exit -1 so the Begin/Complete pair
// closes and the API releases the lease immediately.
func (s *Scheduler) executeJob(ctx context.Context, spec api.JobSpec) {
	s.active.Store(1)
	defer s.active.Store(0)

	log.Printf("scheduler: claimed job %s attempt %d (image %s)",
		spec.JobID, spec.AttemptNo, spec.Image)
	s.reporter.Begin(spec.JobID, spec.AttemptNo)
	if spec.InputArchive != nil {
		downloader, ok := s.client.(interface { DownloadArchive(api.JobSpec) (string, error) })
		if !ok {
			log.Printf("scheduler: archive download unavailable")
			s.complete(spec, -1, false)
			return
		}
		archivePath, err := downloader.DownloadArchive(spec)
		if err != nil {
			log.Printf("scheduler: archive download failed: %v", err)
			s.complete(spec, -1, false)
			return
		}
		spec.ArchivePath = archivePath
		defer os.Remove(archivePath)
	}

	proc, err := s.runner.Start(ctx, spec, s.reporter.Emit)
	if err != nil {
		log.Printf("scheduler: job %s attempt %d: start failed: %v",
			spec.JobID, spec.AttemptNo, err)
		s.complete(spec, -1, false)
		return
	}
	exitCode, timedOut := proc.Wait()
	log.Printf("scheduler: job %s attempt %d: exit code=%d timed_out=%v",
		spec.JobID, spec.AttemptNo, exitCode, timedOut)
	s.complete(spec, exitCode, timedOut)
}

// complete posts the attempt's terminal result. Any error — including the
// reporter's ErrLeaseLost (DR-9) — is logged and swallowed: the attempt is
// over either way, so polling resumes with a reset backoff.
func (s *Scheduler) complete(spec api.JobSpec, exitCode int, timedOut bool) {
	if err := s.reporter.Complete(exitCode, timedOut); err != nil {
		log.Printf("scheduler: job %s attempt %d: complete: %v",
			spec.JobID, spec.AttemptNo, err)
	}
}

// heartbeatLoop pushes the worker heartbeat every poll interval until ctx is
// cancelled, independently of the claim loop so job mode and backoff sleeps
// never stop the liveness signal (API sweep: offline after 60 s).
//
// A 403 means the machine was revoked and a 401 means its token is no longer
// accepted. Both are final — the machine is no longer part of the pool — so
// they are reported as fatal and end the run instead of being retried forever.
func (s *Scheduler) heartbeatLoop(ctx context.Context, fatal chan<- error) {
	ticker := time.NewTicker(s.poll)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		err := s.sendHeartbeat()
		switch {
		case err == nil:
		case api.IsForbidden(err):
			s.reportFatal(fatal, fmt.Errorf(
				"scheduler: worker heartbeat refused (403) — this worker has been revoked: %w", err))
			return
		case api.IsUnauthorized(err):
			s.reportFatal(fatal, fmt.Errorf(
				"scheduler: worker heartbeat rejected (401) — the worker token is not accepted: %w", err))
			return
		default:
			log.Printf("scheduler: worker heartbeat failed: %v", err)
		}
	}
}

// reportFatal hands a fatal error to Run without blocking: the channel is
// buffered, and the send is skipped if Run has already returned.
func (s *Scheduler) reportFatal(fatal chan<- error, err error) {
	select {
	case fatal <- err:
	default:
	}
}

// sendHeartbeat reports load/occupancy and logs any server-pushed commands.
// M0 logs them raw: only `cancel` exists in the contract and it is wired in
// M3. A failed metric read skips the push rather than reporting a
// fabricated value. The API's rejection, if any, is returned to the caller so
// it can decide whether the machine is still a member of the pool.
func (s *Scheduler) sendHeartbeat() error {
	load1, err := s.idle.Load1()
	if err != nil {
		log.Printf("scheduler: heartbeat skipped: %v", err)
		return nil
	}
	memFree, err := memFreeMB()
	if err != nil {
		log.Printf("scheduler: heartbeat skipped: %v", err)
		return nil
	}
	res, err := s.client.Heartbeat(load1, memFree, int(s.active.Load()), s.idle.IsIdle())
	if err != nil {
		return err
	}
	for _, cmd := range res.Commands {
		log.Printf("scheduler: command %q received — not implemented until M3", cmd)
	}
	return nil
}

// memFreeMB reads the MemFree field of /proc/meminfo in MB for the heartbeat
// payload. Read and parse failures are passed back to the caller rather than
// replaced with a fabricated value.
func memFreeMB() (int, error) {
	data, err := os.ReadFile(memInfoPath)
	if err != nil {
		return 0, fmt.Errorf("scheduler: read %s: %w", memInfoPath, err)
	}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.HasPrefix(line, memFreePrefix) {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			break
		}
		kb, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			return 0, fmt.Errorf("scheduler: %s: %q: %w", memInfoPath, fields[1], err)
		}
		return int(kb / 1024), nil
	}
	return 0, fmt.Errorf("scheduler: %s: %s field not found", memInfoPath, memFreePrefix)
}
