// Package report owns all reporting from a running job back to the Job API.
// Per attempt it follows Begin → Emit* → Complete: Begin starts a flush loop
// (a batch goes out on the earlier of a 1-second timer or a 64 KB buffer,
// with lines over 8 KB truncated to fit the server's per-line limit,
// implementation plan §3.3) and a 5-second job-lease heartbeat; Emit buffers
// the Runner's stdout/stderr lines; Complete drains the buffer, stops both
// loops, and posts the final payload (attempt_no, exit_code, timed_out).
// A 409 on the job heartbeat means the lease was lost (DR-9): buffering and
// heartbeating stop immediately and Complete returns ErrLeaseLost without
// posting. Later milestones extend it: output manifest + download relay
// uploads (M2) and Pushgateway metric push on the heartbeat cycle (M5, DR-10).
// It never talks to Docker; it posts to the API through internal/api.Client.
// See worker/README.md.
package report

import (
	"errors"
	"log"
	"sync"
	"time"

	"labpool/worker/internal/api"
)

const (
	flushInterval     = 1 * time.Second // deliver buffered output at least this often
	flushBytes        = 64 << 10        // ...or once this much output is buffered
	maxLineBytes      = 8 << 10         // truncate lines beyond the server's per-line limit
	heartbeatInterval = 5 * time.Second // renew the lease this often while the job runs
)

// ErrLeaseLost is returned by Complete when the attempt's lease was lost
// (409 on the job heartbeat, DR-9): the attempt was requeued and may have
// been re-claimed elsewhere, so this worker stopped reporting for it and
// posted no complete. The scheduler logs it and resumes polling — it is not
// an error to back off on.
var ErrLeaseLost = errors.New("report: lease lost — attempt requeued elsewhere (DR-9)")

// Reporter delivers one attempt's output and lease heartbeats to the Job
// API. Construct it once with New and drive each attempt with Begin, Emit
// (typically wired straight into the Runner's emit callback), and exactly
// one Complete — Begin/Complete pair per attempt, sequentially. The zero
// value is not usable.
type Reporter struct {
	client         *api.Client
	flushEvery     time.Duration
	heartbeatEvery time.Duration

	stop chan struct{} // closed by Complete to end both loops
	wg   sync.WaitGroup

	mu        sync.Mutex
	buf       []api.LogLine
	bufBytes  int // buffered text bytes; the JSON envelope is negligible
	jobID     string
	attemptNo int
	running   bool
	lost      bool
	flushCh   chan struct{} // buffered(1): size cap reached, wake the flush loop
}

// New returns a Reporter delivering through client (the api.Client from main).
func New(client *api.Client) *Reporter {
	return &Reporter{
		client:         client,
		flushEvery:     flushInterval,
		heartbeatEvery: heartbeatInterval,
	}
}

// Begin arms reporting for the attempt jobID/attemptNo: it resets the buffer
// and starts the flush and lease-heartbeat loops, which run until Complete.
// Any previous attempt must already be closed with Complete.
func (r *Reporter) Begin(jobID string, attemptNo int) {
	stop := make(chan struct{})
	flushCh := make(chan struct{}, 1)

	r.mu.Lock()
	r.jobID, r.attemptNo = jobID, attemptNo
	r.buf, r.bufBytes = nil, 0
	r.running, r.lost = true, false
	r.stop, r.flushCh = stop, flushCh
	r.mu.Unlock()

	r.wg.Add(2)
	go r.flushLoop(stop, flushCh)
	go r.heartbeatLoop(stop)
}

// Emit buffers one line of container output for the active attempt. It is
// safe for concurrent use and matches the Runner's emit callback
// (func(api.LogLine)). Lines are dropped when no attempt is running or the
// lease was lost (DR-9); lines over 8 KB are truncated to fit the server's
// per-line limit.
func (r *Reporter) Emit(line api.LogLine) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running || r.lost {
		return
	}
	if len(line.Text) > maxLineBytes {
		line.Text = line.Text[:maxLineBytes]
	}
	r.buf = append(r.buf, line)
	r.bufBytes += len(line.Text)
	if r.bufBytes >= flushBytes {
		select {
		case r.flushCh <- struct{}{}:
		default: // a wake is already pending
		}
	}
}

// Complete stops reporting: it ends both loops, flushes whatever they left
// buffered, and posts the terminal result. When the lease was lost it posts
// nothing and returns ErrLeaseLost. Any other error is the api client's,
// classified by api.IsRetryable.
func (r *Reporter) Complete(exitCode int, timedOut bool) error {
	r.mu.Lock()
	stop := r.stop
	r.running = false
	r.mu.Unlock()

	close(stop)
	r.wg.Wait()
	r.flush()

	r.mu.Lock()
	lost, jobID, attemptNo := r.lost, r.jobID, r.attemptNo
	r.mu.Unlock()
	if lost {
		return ErrLeaseLost
	}
	return r.client.Complete(jobID, api.Result{
		AttemptNo: attemptNo,
		ExitCode:  exitCode,
		TimedOut:  timedOut,
	})
}

// flushLoop delivers a batch every flushInterval, or sooner when Emit
// signals that the size cap was reached, until Complete closes stop.
func (r *Reporter) flushLoop(stop <-chan struct{}, flushCh <-chan struct{}) {
	defer r.wg.Done()
	ticker := time.NewTicker(r.flushEvery)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		case <-flushCh:
		}
		r.flush()
	}
}

// flush swaps the buffer out under the lock and POSTs outside it, so Emit
// never waits on the network. A lost lease drops the batch (DR-9); a
// delivery failure logs and drops it too — the lease heartbeat, not log
// delivery, is the liveness signal.
func (r *Reporter) flush() {
	r.mu.Lock()
	if r.lost || len(r.buf) == 0 {
		r.mu.Unlock()
		return
	}
	batch, jobID, attemptNo := r.buf, r.jobID, r.attemptNo
	r.buf, r.bufBytes = nil, 0
	r.mu.Unlock()

	if err := r.client.PostEvents(jobID, attemptNo, batch); err != nil {
		log.Printf("report: dropped %d log lines for job %s attempt %d: %v",
			len(batch), jobID, attemptNo, err)
	}
}

// heartbeatLoop renews the attempt lease every heartbeatInterval until
// Complete closes stop. A 409 marks the lease lost, discards the buffer,
// and ends reporting for the attempt (DR-); any other failure is logged
// and retried on the next tick.
func (r *Reporter) heartbeatLoop(stop <-chan struct{}) {
	defer r.wg.Done()
	ticker := time.NewTicker(r.heartbeatEvery)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		}

		r.mu.Lock()
		if !r.running || r.lost {
			r.mu.Unlock()
			return
		}
		jobID, attemptNo := r.jobID, r.attemptNo
		r.mu.Unlock()

		if _, err := r.client.JobHeartbeat(jobID, attemptNo); err != nil {
			if api.IsLeaseLost(err) {
				r.mu.Lock()
				r.lost = true
				r.buf, r.bufBytes = nil, 0
				r.mu.Unlock()
				log.Printf("report: lease lost for job %s attempt %d — stopped reporting (DR-9)",
					jobID, attemptNo)
				return
			}
			log.Printf("report: job heartbeat failed for job %s attempt %d: %v",
				jobID, attemptNo, err)
		}
	}
}
