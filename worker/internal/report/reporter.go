// Package report owns all reporting from a running job back to the Job API.
// Per attempt it follows Begin → Emit* → Complete: Begin starts a flush loop
// (a batch goes out on the earlier of a 1-second timer or a full buffer), and
// a 5-second job-lease heartbeat; Emit buffers the Runner's stdout/stderr
// lines; Complete drains the buffer, stops both loops, and posts the final
// payload (attempt_no, exit_code, timed_out).
//
// A batch is sized by what it weighs on the wire, not by the text it carries:
// the API rejects a request whose serialised body exceeds 64 KB with a 413,
// and the JSON escaping of a log line can be several times its raw length.
// Lines over 8 KB are truncated to fit the server's per-line limit
// (implementation plan §3.3), a batch is capped at 512 lines — well under the
// server's 2048-line limit — and a batch that is still too heavy is split
// rather than truncated, so no output is lost because it was large.
//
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
	"unicode/utf8"

	"labpool/worker/internal/api"
)

const (
	flushInterval     = 1 * time.Second // deliver buffered output at least this often
	maxPayloadBytes   = 60_000          // serialised body cap; the API rejects anything above 64 KB
	maxBatchLines     = 512             // lines per batch; the API rejects anything above 2048
	maxLineBytes      = 8 << 10         // truncate lines beyond the server's per-line limit
	heartbeatInterval = 5 * time.Second // renew the lease this often while the job runs
	deliverAttempts   = 3               // delivery attempts per batch before it is dropped
	lineOverheadBytes = 64              // estimated JSON cost around one line: timestamp, stream name, punctuation

	defaultDeliverBackoff = 1 * time.Second // delay before the first retry; doubled for each attempt after
)

// ErrLeaseLost is returned by Complete when the attempt's lease was lost
// (409 on the job heartbeat, DR-9): the attempt was requeued and may have
// been re-claimed elsewhere, so this worker stopped reporting for it and
// posted no complete. The scheduler logs it and resumes polling — it is not
// an error to back off on.
var ErrLeaseLost = errors.New("report: lease lost — attempt requeued elsewhere (DR-9)")

// Client is the reporter's view of internal/api.Client: the events endpoint,
// the job lease heartbeat, and the terminal completion. main injects the
// concrete client; tests fake it.
type Client interface {
	PostEvents(jobID string, attemptNo int, batch []api.LogLine) error
	JobHeartbeat(jobID string, attemptNo int) (api.Lease, error)
	Complete(jobID string, result api.Result) error
}

// Reporter delivers one attempt's output and lease heartbeats to the Job
// API. Construct it once with New and drive each attempt with Begin, Emit
// (typically wired straight into the Runner's emit callback), and exactly
// one Complete — Begin/Complete pair per attempt, sequentially. The zero
// value is not usable.
type Reporter struct {
	client         Client
	flushEvery     time.Duration
	heartbeatEvery time.Duration
	deliverBackoff time.Duration

	stop chan struct{} // closed by Complete to end both loops
	wg   sync.WaitGroup

	mu        sync.Mutex
	buf       []api.LogLine
	bufBytes  int // estimated serialised size of the buffer; only used to trigger an early flush
	jobID     string
	attemptNo int
	running   bool
	lost      bool
	flushCh   chan struct{} // buffered(1): size cap reached, wake the flush loop
}

// New returns a Reporter delivering through client (the api.Client from main).
func New(client Client) *Reporter {
	return &Reporter{
		client:         client,
		flushEvery:     flushInterval,
		heartbeatEvery: heartbeatInterval,
		deliverBackoff: defaultDeliverBackoff,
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
// per-line limit, on a rune boundary so a multi-byte character is never cut
// in half.
func (r *Reporter) Emit(line api.LogLine) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running || r.lost {
		return
	}
	if len(line.Text) > maxLineBytes {
		line.Text = truncateRunes(line.Text, maxLineBytes)
	}
	r.buf = append(r.buf, line)
	r.bufBytes += len(line.Text) + lineOverheadBytes
	if r.bufBytes >= maxPayloadBytes {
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
// never waits on the network. The buffer is split into batches the API will
// accept, and each batch is delivered with its own retry budget.
//
// A lost lease drops the batch (DR-9). A batch that still cannot be delivered
// after its retries is dropped, but loudly: silent loss is what made this
// failure invisible in the first place.
func (r *Reporter) flush() {
	r.mu.Lock()
	if r.lost || len(r.buf) == 0 {
		r.mu.Unlock()
		return
	}
	batch, jobID, attemptNo := r.buf, r.jobID, r.attemptNo
	r.buf, r.bufBytes = nil, 0
	r.mu.Unlock()

	for _, chunk := range splitBatch(attemptNo, batch) {
		if err := r.deliver(jobID, attemptNo, chunk); err != nil {
			log.Printf("report: DROPPED %d log lines for job %s attempt %d after %d delivery attempts: %v",
				len(chunk), jobID, attemptNo, deliverAttempts, err)
		}
	}
}

// deliver posts one batch, retrying a transient failure with a 1 s / 2 s / 4 s
// backoff before giving up.
//
// Only retryable failures are retried. A 409 means the lease was lost and the
// attempt was requeued elsewhere, so the lines are gone with it; a 413 means
// the batch is still too large, which retrying cannot fix. Neither is worth
// another request.
func (r *Reporter) deliver(jobID string, attemptNo int, batch []api.LogLine) error {
	delay := r.deliverBackoff
	var err error
	for attempt := 1; attempt <= deliverAttempts; attempt++ {
		if err = r.client.PostEvents(jobID, attemptNo, batch); err == nil {
			return nil
		}
		if !api.IsRetryable(err) {
			return err
		}
		if attempt == deliverAttempts {
			break
		}
		log.Printf("report: delivery of %d log lines for job %s attempt %d failed (%v) — retrying in %s",
			len(batch), jobID, attemptNo, err, delay)
		time.Sleep(delay)
		delay *= 2
	}
	return err
}

// splitBatch divides lines into batches the API will accept: at most
// maxBatchLines lines each, and a serialised body of at most maxPayloadBytes.
//
// The size is measured the same way the API measures it, because the JSON
// escaping of a line can be several times its raw length. A batch that is
// still too heavy is halved recursively rather than truncated: output is never
// dropped because it was large.
func splitBatch(attemptNo int, lines []api.LogLine) [][]api.LogLine {
	if len(lines) == 0 {
		return nil
	}

	if len(lines) > maxBatchLines {
		var batches [][]api.LogLine
		for start := 0; start < len(lines); start += maxBatchLines {
			end := min(start+maxBatchLines, len(lines))
			batches = append(batches, splitBatch(attemptNo, lines[start:end])...)
		}
		return batches
	}

	size, err := api.EventsPayloadBytes(attemptNo, lines)
	if err != nil || size <= maxPayloadBytes {
		return [][]api.LogLine{lines}
	}
	if len(lines) == 1 {
		// A single line cannot be halved any further. The per-line truncation
		// in Emit keeps one line far below the payload cap, so this is
		// unreachable in practice; the line is sent anyway rather than
		// discarded, and a rejection is reported loudly by the caller.
		return [][]api.LogLine{lines}
	}

	mid := len(lines) / 2
	return append(splitBatch(attemptNo, lines[:mid]), splitBatch(attemptNo, lines[mid:])...)
}

// truncateRunes cuts s to at most maxBytes bytes without splitting a UTF-8
// rune.
//
// A byte-wise cut can land in the middle of a multi-byte character, which
// decodes to a replacement character and permanently records a garbled line.
// The cut point is walked back until it falls on a character boundary, which
// is what the server does with the same rule (api/src/workers/workers.service.ts,
// truncateLine).
func truncateRunes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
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
