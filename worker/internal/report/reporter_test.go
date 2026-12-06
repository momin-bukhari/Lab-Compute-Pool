// Package report unit tests cover the two ways output used to be lost.
//
// A batch that was too heavy was rejected by the API with a 413, and a line
// cut mid-character was stored garbled. Both are checked here against the
// limits the API enforces: a 64 KB serialised body and 2048 lines per batch.
// Run with: go test ./internal/report/...
// See worker/README.md.
package report

import (
	"bytes"
	"log"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"labpool/worker/internal/api"
)

// fakeClient records the batches the reporter delivers and can be told to
// fail, so the retry and drop behaviour is observable.
type fakeClient struct {
	mu           sync.Mutex
	batches      [][]api.LogLine
	postCalls    int
	postErr      error
	completeErr  error
	completedJob string
}

func (f *fakeClient) PostEvents(jobID string, attemptNo int, batch []api.LogLine) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.postCalls++
	f.batches = append(f.batches, batch)
	return f.postErr
}

func (f *fakeClient) JobHeartbeat(jobID string, attemptNo int) (api.Lease, error) {
	return api.Lease{}, nil
}

func (f *fakeClient) Complete(jobID string, result api.Result) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.completedJob = jobID
	return f.completeErr
}

func (f *fakeClient) snapshot() (calls int, batches [][]api.LogLine) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.postCalls, append([][]api.LogLine(nil), f.batches...)
}

// newTestReporter returns a reporter whose timers are pushed out of the way,
// so a test drives the flush explicitly instead of racing the one-second tick.
func newTestReporter(client Client) *Reporter {
	r := New(client)
	r.flushEvery = time.Hour
	r.heartbeatEvery = time.Hour
	r.deliverBackoff = time.Millisecond
	return r
}

func line(text string) api.LogLine {
	return api.LogLine{TS: time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC), Stream: "stdout", Text: text}
}

// TestSplitBatchSplitsALargeBurst is the regression test for the batch that
// was dropped whole: a burst far larger than the API's limits must arrive as
// several batches, each inside the limits, with every line delivered exactly
// once.
func TestSplitBatchSplitsALargeBurst(t *testing.T) {
	client := &fakeClient{}
	r := newTestReporter(client)
	// The reporter is armed without its background loops. This test is about
	// the batch arithmetic, and it must not race the flush tick: the burst is
	// flushed once, here, and the result is checked.
	r.running = true
	r.jobID, r.attemptNo = "job-1", 1

	const lineCount = 5000
	for i := 0; i < lineCount; i++ {
		r.Emit(line(string(bytes.Repeat([]byte("x"), 40))))
	}
	r.flush()

	calls, batches := client.snapshot()
	if calls < 2 {
		t.Fatalf("PostEvents called %d times, want several — the burst does not fit in one batch", calls)
	}

	delivered := 0
	for i, batch := range batches {
		if len(batch) > maxBatchLines {
			t.Errorf("batch %d holds %d lines, want at most %d", i, len(batch), maxBatchLines)
		}
		size, err := api.EventsPayloadBytes(1, batch)
		if err != nil {
			t.Fatalf("EventsPayloadBytes: %v", err)
		}
		if size > maxPayloadBytes {
			t.Errorf("batch %d serialises to %d bytes, want at most %d", i, size, maxPayloadBytes)
		}
		delivered += len(batch)
	}
	if delivered != lineCount {
		t.Errorf("delivered %d lines, want %d — splitting must not lose output", delivered, lineCount)
	}
}

// TestSplitBatchKeepsALargeLine checks the recursion's floor: a single line
// that is too heavy on its own is still sent, because the server truncates
// and stores it rather than losing it.
func TestSplitBatchKeepsALargeLine(t *testing.T) {
	lines := []api.LogLine{line(strings.Repeat("y", 100_000))}
	batches := splitBatch(1, lines)
	if len(batches) != 1 || len(batches[0]) != 1 {
		t.Fatalf("splitBatch returned %d batches, want the one line kept intact", len(batches))
	}
}

func TestSplitBatchOfNothingIsNothing(t *testing.T) {
	if got := splitBatch(1, nil); got != nil {
		t.Errorf("splitBatch(nil) = %v, want nil", got)
	}
}

// TestTruncateRunesDoesNotSplitARune is the regression test for the garbled
// line: the cut must land on a character boundary.
func TestTruncateRunesDoesNotSplitARune(t *testing.T) {
	// Each arrow is three bytes, so a cut at eight bytes falls inside one.
	text := strings.Repeat("→", 10)

	got := truncateRunes(text, 8)
	if !utf8.ValidString(got) {
		t.Errorf("truncateRunes produced invalid UTF-8: %q", got)
	}
	if len(got) > 8 {
		t.Errorf("truncateRunes returned %d bytes, want at most 8", len(got))
	}
	if want := strings.Repeat("→", 2); got != want {
		t.Errorf("truncateRunes = %q, want %q — the cut must fall on a rune boundary", got, want)
	}
}

func TestTruncateRunesKeepsTextWithinTheLimit(t *testing.T) {
	text := strings.Repeat("→", 10)

	// A limit of nine bytes lands exactly on a character boundary, so nothing
	// has to be walked back.
	if got, want := truncateRunes(text, 9), strings.Repeat("→", 3); got != want {
		t.Errorf("truncateRunes(%q, 9) = %q, want %q", text, got, want)
	}
	if got := truncateRunes(text, 100); got != text {
		t.Errorf("truncateRunes(%q, 100) = %q, want the text unchanged", text, got)
	}
	if got := truncateRunes("ascii", 100); got != "ascii" {
		t.Errorf("truncateRunes(%q, 100) = %q, want the text unchanged", "ascii", got)
	}
}

// TestEmitTruncatesOnARuneBoundary checks the same rule on the path the
// runner actually uses.
func TestEmitTruncatesOnARuneBoundary(t *testing.T) {
	client := &fakeClient{}
	r := newTestReporter(client)
	r.Begin("job-1", 1)
	defer func() { _ = r.Complete(0, false) }()

	// 12 000 bytes of three-byte characters: the cut lands mid-character.
	r.Emit(line(strings.Repeat("→", 4000)))

	r.mu.Lock()
	buffered := r.buf
	r.mu.Unlock()

	if len(buffered) != 1 {
		t.Fatalf("buffered %d lines, want 1", len(buffered))
	}
	if len(buffered[0].Text) > maxLineBytes {
		t.Errorf("buffered line is %d bytes, want at most %d", len(buffered[0].Text), maxLineBytes)
	}
	if !utf8.ValidString(buffered[0].Text) {
		t.Errorf("buffered line is not valid UTF-8: %q", buffered[0].Text)
	}
	if want := strings.Repeat("→", 2730); buffered[0].Text != want {
		t.Errorf("buffered line = %d arrows, want %d", len([]rune(buffered[0].Text)), len([]rune(want)))
	}
}

// TestDeliveryRetriesThenDrops: a transient failure is retried, and a batch
// that never arrives is dropped loudly rather than silently.
func TestDeliveryRetriesThenDrops(t *testing.T) {
	client := &fakeClient{
		postErr: &api.StatusError{Method: "POST", Path: "/events", Status: 503, Body: "unavailable"},
	}
	r := newTestReporter(client)
	r.Begin("job-1", 1)
	defer func() { _ = r.Complete(0, false) }()

	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)

	r.Emit(line("hello"))
	r.flush()

	calls, _ := client.snapshot()
	if calls != deliverAttempts {
		t.Errorf("PostEvents called %d times, want %d attempts", calls, deliverAttempts)
	}
	if !strings.Contains(logged.String(), "DROPPED") {
		t.Errorf("log output %q does not report the drop loudly", logged.String())
	}
}

// TestDeliveryDoesNotRetryPermanentFailures: a rejected batch will not become
// acceptable by asking again.
func TestDeliveryDoesNotRetryPermanentFailures(t *testing.T) {
	client := &fakeClient{
		postErr: &api.StatusError{Method: "POST", Path: "/events", Status: 413, Body: "too large"},
	}
	r := newTestReporter(client)
	r.Begin("job-1", 1)
	defer func() { _ = r.Complete(0, false) }()

	r.Emit(line("hello"))
	r.flush()

	calls, _ := client.snapshot()
	if calls != 1 {
		t.Errorf("PostEvents called %d times, want 1 — a 413 must not be retried", calls)
	}
}

// TestDeliveryRetriesUntilItSucceeds: a transient failure that clears is
// recovered from without losing the batch.
func TestDeliveryRetriesUntilItSucceeds(t *testing.T) {
	calls := 0
	client := &flakyClient{inner: &fakeClient{}, failUntil: 2, calls: &calls}
	r := newTestReporter(client)
	r.Begin("job-1", 1)
	defer func() { _ = r.Complete(0, false) }()

	r.Emit(line("hello"))
	r.flush()

	if calls != 3 {
		t.Errorf("PostEvents called %d times, want 3 — two failures then a success", calls)
	}
	if _, batches := client.inner.snapshot(); len(batches) != 1 {
		t.Errorf("delivered %d batches, want 1", len(batches))
	}
}

// flakyClient fails the first failUntil attempts and then succeeds.
type flakyClient struct {
	inner     *fakeClient
	failUntil int
	calls     *int
}

func (f *flakyClient) PostEvents(jobID string, attemptNo int, batch []api.LogLine) error {
	*f.calls++
	if *f.calls <= f.failUntil {
		return &api.StatusError{Method: "POST", Path: "/events", Status: 429, Body: "slow down"}
	}
	return f.inner.PostEvents(jobID, attemptNo, batch)
}

func (f *flakyClient) JobHeartbeat(jobID string, attemptNo int) (api.Lease, error) {
	return api.Lease{}, nil
}

func (f *flakyClient) Complete(jobID string, result api.Result) error {
	return nil
}
