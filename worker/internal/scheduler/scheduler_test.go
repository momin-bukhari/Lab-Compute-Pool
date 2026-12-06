// Package scheduler unit tests cover the poll loop's decision logic in
// isolation: exponential backoff growth (5 -> 10 -> 20 -> 40 -> 60 s cap)
// and its reset on a successful claim, plus the 204/backoff/200 job-mode
// transitions of a tick. The API and Runner are faked behind interfaces so
// no network or Docker daemon is required.
// Run with: go test ./internal/scheduler/...
// See worker/README.md.
package scheduler

import (
	"bytes"
	"context"
	"errors"
	"log"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"labpool/worker/internal/api"
)

const testPoll = 50 * time.Millisecond

// claimResult is one scripted Claim response; the last entry repeats.
type claimResult struct {
	spec    api.JobSpec
	granted bool
	err     error
}

type heartbeat struct {
	load1      float64
	memFreeMB  int
	activeJobs int
	isIdle     bool
}

type fakeClient struct {
	mu      sync.Mutex
	claims  []claimResult
	nClaims int
	beats   []heartbeat
	push    api.PushResult
	hbErr   error
}

func (f *fakeClient) Claim() (api.JobSpec, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nClaims++
	if len(f.claims) == 0 {
		return api.JobSpec{}, false, nil
	}
	i := f.nClaims - 1
	if i >= len(f.claims) {
		i = len(f.claims) - 1
	}
	r := f.claims[i]
	return r.spec, r.granted, r.err
}

func (f *fakeClient) Heartbeat(load1 float64, memFreeMB, activeJobs int, isIdle bool) (api.PushResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.beats = append(f.beats, heartbeat{load1, memFreeMB, activeJobs, isIdle})
	return f.push, f.hbErr
}

func (f *fakeClient) snapshot() (claims, beats int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.nClaims, len(f.beats)
}

type fakeRunner struct {
	mu       sync.Mutex
	starts   []api.JobSpec
	startErr error
	exitCode int
	timedOut bool
	lines    []api.LogLine
}

func (f *fakeRunner) Start(ctx context.Context, spec api.JobSpec, emit func(api.LogLine)) (Process, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.starts = append(f.starts, spec)
	if f.startErr != nil {
		return nil, f.startErr
	}
	for _, line := range f.lines {
		emit(line)
	}
	return &fakeProcess{exitCode: f.exitCode, timedOut: f.timedOut}, nil
}

type fakeProcess struct {
	exitCode int
	timedOut bool
}

func (p *fakeProcess) Wait() (int, bool) { return p.exitCode, p.timedOut }

type completion struct {
	exitCode int
	timedOut bool
}

type fakeReporter struct {
	mu          sync.Mutex
	begins      []string
	lines       []api.LogLine
	completes   []completion
	completeErr error
}

func (f *fakeReporter) Begin(jobID string, attemptNo int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.begins = append(f.begins, jobID+"/"+strconv.Itoa(attemptNo))
}

func (f *fakeReporter) Emit(line api.LogLine) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lines = append(f.lines, line)
}

func (f *fakeReporter) Complete(exitCode int, timedOut bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.completes = append(f.completes, completion{exitCode, timedOut})
	return f.completeErr
}

type fakeIdle struct {
	idle    bool
	load1   float64
	loadErr error
}

func (f fakeIdle) Load1() (float64, error) { return f.load1, f.loadErr }
func (f fakeIdle) IsIdle() bool            { return f.idle }

func newTestScheduler(c Client, r Runner, rep Reporter, id IdleWatcher) *Scheduler {
	return New(c, r, rep, id, testPoll)
}

func TestBackoffDuration(t *testing.T) {
	cases := []struct {
		failures int
		want     time.Duration
	}{
		{0, 0},
		{1, 5 * time.Second},
		{2, 10 * time.Second},
		{3, 20 * time.Second},
		{4, 40 * time.Second},
		{5, 60 * time.Second},
		{6, 60 * time.Second},
		{50, 60 * time.Second},
	}
	for _, tc := range cases {
		if got := backoffDuration(tc.failures); got != tc.want {
			t.Errorf("backoffDuration(%d) = %s, want %s", tc.failures, got, tc.want)
		}
	}
}

func TestPollTickNoWorkResetsBackoff(t *testing.T) {
	c := &fakeClient{claims: []claimResult{{granted: false}}} // 204
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true})

	next, delay, err := s.pollTick(context.Background(), 4)
	if err != nil {
		t.Fatalf("pollTick: %v", err)
	}
	if next != 0 {
		t.Errorf("failure count = %d, want 0 (reset on success)", next)
	}
	if delay != testPoll {
		t.Errorf("delay = %s, want %s", delay, testPoll)
	}
}

func TestPollTickBackoffGrowth(t *testing.T) {
	retryable := &api.StatusError{Method: "POST", Path: "/claim", Status: 503, Body: "unavailable"}
	c := &fakeClient{claims: []claimResult{{err: retryable}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true})

	failures := 0
	want := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}
	for _, wantDelay := range want {
		next, delay, err := s.pollTick(context.Background(), failures)
		if err != nil {
			t.Fatalf("pollTick: %v", err)
		}
		if next != failures+1 {
			t.Errorf("failure count = %d, want %d", next, failures+1)
		}
		if delay != wantDelay {
			t.Errorf("delay after %d failures = %s, want %s", next, delay, wantDelay)
		}
		failures = next
	}
}

func TestPollTickNonRetryableFailsRun(t *testing.T) {
	authErr := &api.StatusError{Method: "POST", Path: "/claim", Status: 401, Body: "unauthorized"}
	c := &fakeClient{claims: []claimResult{{err: authErr}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true})

	_, delay, err := s.pollTick(context.Background(), 0)
	if err == nil {
		t.Fatal("pollTick: want error for 401, got nil")
	}
	if !errors.Is(err, authErr) {
		t.Errorf("pollTick error = %v, want wrapped 401", err)
	}
	if delay != 0 {
		t.Errorf("delay = %s, want 0 (Run returns instead of sleeping)", delay)
	}
}

func TestPollTickIdleGateSkipsClaim(t *testing.T) {
	c := &fakeClient{claims: []claimResult{{granted: true}}}
	r := &fakeRunner{}
	rep := &fakeReporter{}
	s := newTestScheduler(c, r, rep, fakeIdle{idle: false})

	next, delay, err := s.pollTick(context.Background(), 3)
	if err != nil {
		t.Fatalf("pollTick: %v", err)
	}
	if next != 3 {
		t.Errorf("failure count = %d, want 3 (unchanged while gated)", next)
	}
	if delay != testPoll {
		t.Errorf("delay = %s, want %s", delay, testPoll)
	}
	if claims, _ := c.snapshot(); claims != 0 {
		t.Errorf("Claim called %d times while not idle, want 0", claims)
	}
	if len(r.starts) != 0 || len(rep.completes) != 0 {
		t.Errorf("job mode entered while not idle: starts=%d completes=%d", len(r.starts), len(rep.completes))
	}
}

func TestPollTickJobMode(t *testing.T) {
	spec := api.JobSpec{JobID: "job-7", AttemptNo: 2, Image: "alpine:3"}
	c := &fakeClient{claims: []claimResult{{spec: spec, granted: true}}}
	line := api.LogLine{Stream: "stdout", Text: "hello from the pool"}
	r := &fakeRunner{exitCode: 3, lines: []api.LogLine{line}}
	rep := &fakeReporter{}
	s := newTestScheduler(c, r, rep, fakeIdle{idle: true})

	next, delay, err := s.pollTick(context.Background(), 5)
	if err != nil {
		t.Fatalf("pollTick: %v", err)
	}
	if next != 0 {
		t.Errorf("failure count = %d, want 0 (reset after job)", next)
	}
	if delay != testPoll {
		t.Errorf("delay = %s, want %s", delay, testPoll)
	}
	if len(r.starts) != 1 || r.starts[0].JobID != spec.JobID || r.starts[0].AttemptNo != spec.AttemptNo {
		t.Errorf("runner starts = %+v, want one start of the claimed spec", r.starts)
	}
	if len(rep.begins) != 1 || rep.begins[0] != "job-7/2" {
		t.Errorf("reporter begins = %v, want [job-7/2]", rep.begins)
	}
	if len(rep.lines) != 1 || rep.lines[0] != line {
		t.Errorf("reporter lines = %+v, want the runner's output drained into it", rep.lines)
	}
	if len(rep.completes) != 1 || rep.completes[0] != (completion{3, false}) {
		t.Errorf("reporter completes = %+v, want [{3 false}]", rep.completes)
	}
}

func TestPollTickRunnerStartFailureCompletes(t *testing.T) {
	spec := api.JobSpec{JobID: "job-7", AttemptNo: 1, Image: "alpine:3"}
	c := &fakeClient{claims: []claimResult{{spec: spec, granted: true}}}
	r := &fakeRunner{startErr: errors.New(`docker: "docker" not found`)}
	rep := &fakeReporter{}
	s := newTestScheduler(c, r, rep, fakeIdle{idle: true})

	next, delay, err := s.pollTick(context.Background(), 2)
	if err != nil {
		t.Fatalf("pollTick: %v", err)
	}
	if next != 0 || delay != testPoll {
		t.Errorf("pollTick = (%d, %s), want (0, %s) — a start failure must not back off", next, delay, testPoll)
	}
	if len(rep.begins) != 1 {
		t.Errorf("reporter begins = %v, want exactly one", rep.begins)
	}
	if len(rep.completes) != 1 || rep.completes[0] != (completion{-1, false}) {
		t.Errorf("reporter completes = %+v, want [{-1 false}] to close the Begin/Complete pair", rep.completes)
	}
}

func TestPollTickCompleteErrorStillResets(t *testing.T) {
	spec := api.JobSpec{JobID: "job-7", AttemptNo: 1, Image: "alpine:3"}
	c := &fakeClient{claims: []claimResult{{spec: spec, granted: true}}}
	rep := &fakeReporter{completeErr: errors.New("report: lease lost (DR-9)")}
	s := newTestScheduler(c, &fakeRunner{}, rep, fakeIdle{idle: true})

	next, delay, err := s.pollTick(context.Background(), 3)
	if err != nil {
		t.Fatalf("pollTick: %v", err)
	}
	if next != 0 || delay != testPoll {
		t.Errorf("pollTick = (%d, %s), want (0, %s) — complete failure is not a claim failure", next, delay, testPoll)
	}
}

func TestSendHeartbeatLogsCommands(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)

	c := &fakeClient{push: api.PushResult{Commands: []string{"cancel job-7"}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true, load1: 0.5})

	s.sendHeartbeat()

	claims, beats := c.snapshot()
	if claims != 0 {
		t.Errorf("Claim called %d times from the heartbeat, want 0", claims)
	}
	if beats != 1 {
		t.Fatalf("heartbeats = %d, want 1", beats)
	}
	got := c.beats[0]
	if got.load1 != 0.5 || !got.isIdle || got.activeJobs != 0 {
		t.Errorf("heartbeat payload = %+v, want load1 0.5, is_idle true, active_jobs 0", got)
	}
	if got.memFreeMB < 0 {
		t.Errorf("mem_free_mb = %d, want >= 0", got.memFreeMB)
	}
	if out := buf.String(); !bytes.Contains(buf.Bytes(), []byte("cancel job-7")) {
		t.Errorf("log output %q does not dispatch the pushed command", out)
	}
}

func TestRunClaimsJobThenStops(t *testing.T) {
	spec := api.JobSpec{JobID: "job-1", AttemptNo: 1, Image: "alpine:3"}
	c := &fakeClient{claims: []claimResult{
		{spec: spec, granted: true},
		{granted: false}, // 204 from here on
	}}
	r := &fakeRunner{exitCode: 0, lines: []api.LogLine{{Stream: "stdout", Text: "hi"}}}
	rep := &fakeReporter{}
	s := newTestScheduler(c, r, rep, fakeIdle{idle: true, load1: 0.2})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()

	deadline := time.After(2 * time.Second)
	for {
		claims, beats := c.snapshot()
		if claims >= 2 && beats >= 1 {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("timed out waiting for poll+heartbeat (claims=%d beats=%d)", claims, beats)
		case <-time.After(time.Millisecond):
		}
	}
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after cancel")
	}

	if len(r.starts) != 1 {
		t.Errorf("runner starts = %d, want exactly one job", len(r.starts))
	}
	if len(rep.completes) != 1 || rep.completes[0] != (completion{0, false}) {
		t.Errorf("reporter completes = %+v, want [{0 false}]", rep.completes)
	}
}

func TestRunReturnsNonRetryableClaimError(t *testing.T) {
	authErr := &api.StatusError{Method: "POST", Path: "/claim", Status: 401, Body: "unauthorized"}
	c := &fakeClient{claims: []claimResult{{err: authErr}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true})

	done := make(chan error, 1)
	go func() { done <- s.Run(context.Background()) }()

	select {
	case err := <-done:
		if !errors.Is(err, authErr) {
			t.Fatalf("Run: %v, want wrapped 401", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return on a non-retryable claim error")
	}
}

// TestPollTickForbiddenClaimWaitsForApproval: a worker that is registered but
// not yet approved is refused with a 403. That is not a failure — it is the
// state every machine starts in — so the agent must keep running and retry.
func TestPollTickForbiddenClaimWaitsForApproval(t *testing.T) {
	forbidden := &api.StatusError{Method: "POST", Path: "/claim", Status: 403, Body: "not approved"}
	c := &fakeClient{claims: []claimResult{{err: forbidden}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true})

	next, delay, err := s.pollTick(context.Background(), 0)
	if err != nil {
		t.Fatalf("pollTick: %v — a pending approval must not stop the worker", err)
	}
	if delay != approvalWaitInterval {
		t.Errorf("delay = %s, want %s", delay, approvalWaitInterval)
	}
	if next != 0 {
		t.Errorf("failure count = %d, want 0 — a refusal is not a failed claim", next)
	}
}

// TestRunKeepsRunningWhileAwaitingApproval is the crash-loop this replaces:
// before, the 403 on claim was fatal and the worker died before it could ever
// be approved.
func TestRunKeepsRunningWhileAwaitingApproval(t *testing.T) {
	forbidden := &api.StatusError{Method: "POST", Path: "/claim", Status: 403, Body: "not approved"}
	c := &fakeClient{claims: []claimResult{{err: forbidden}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true, load1: 0.2})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()

	// The heartbeat must keep flowing while the machine waits for approval:
	// the API lets a pending worker heartbeat so an administrator can see it
	// come online.
	deadline := time.After(2 * time.Second)
	for {
		_, beats := c.snapshot()
		if beats >= 2 {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("Run returned %v, want the worker to stay alive while pending approval", err)
		case <-deadline:
			t.Fatalf("no heartbeats while pending approval (beats=%d)", beats)
		case <-time.After(time.Millisecond):
		}
	}
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
}

// TestRunReturnsErrorWhenWorkerIsRevoked: a 403 on the heartbeat means the
// machine was revoked, which is final — the agent must stop rather than poll
// a pool it is no longer part of.
func TestRunReturnsErrorWhenWorkerIsRevoked(t *testing.T) {
	revoked := &api.StatusError{Method: "POST", Path: "/workers/x/heartbeat", Status: 403, Body: "revoked"}
	c := &fakeClient{
		claims: []claimResult{{granted: false}}, // 204 — no work
		hbErr:  revoked,
	}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true, load1: 0.2})

	done := make(chan error, 1)
	go func() { done <- s.Run(context.Background()) }()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("Run returned nil, want an error for a revoked worker")
		}
		if !errors.Is(err, revoked) {
			t.Errorf("Run: %v, want the wrapped 403", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after the worker was revoked")
	}
}

// TestRunReturnsErrorWhenHeartbeatIsUnauthorized: a rejected token will not
// start working again, so the agent must stop.
func TestRunReturnsErrorWhenHeartbeatIsUnauthorized(t *testing.T) {
	rejected := &api.StatusError{Method: "POST", Path: "/workers/x/heartbeat", Status: 401, Body: "unauthorized"}
	c := &fakeClient{
		claims: []claimResult{{granted: false}},
		hbErr:  rejected,
	}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true, load1: 0.2})

	done := make(chan error, 1)
	go func() { done <- s.Run(context.Background()) }()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("Run returned nil, want an error for a rejected token")
		}
		if !errors.Is(err, rejected) {
			t.Errorf("Run: %v, want the wrapped 401", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after the token was rejected")
	}
}

// TestPollTickTooManyRequestsBacksOff: the API throttles per IP, and lab
// machines behind one campus NAT share an address, so a 429 is expected and
// must be survived rather than treated as fatal.
func TestPollTickTooManyRequestsBacksOff(t *testing.T) {
	throttled := &api.StatusError{Method: "POST", Path: "/claim", Status: 429, Body: "slow down"}
	c := &fakeClient{claims: []claimResult{{err: throttled}}}
	s := newTestScheduler(c, &fakeRunner{}, &fakeReporter{}, fakeIdle{idle: true})

	next, delay, err := s.pollTick(context.Background(), 0)
	if err != nil {
		t.Fatalf("pollTick: %v — a throttled claim must not stop the worker", err)
	}
	if next != 1 {
		t.Errorf("failure count = %d, want 1", next)
	}
	if delay != baseBackoff {
		t.Errorf("delay = %s, want %s", delay, baseBackoff)
	}
}
