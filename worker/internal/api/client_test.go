// Package api unit tests cover the worker's error classification and the
// size of the events request body.
//
// The classification decides whether the agent sleeps and tries again or stops
// for good, so it is the difference between a worker that survives a throttled
// API and one that crash-loops.
// Run with: go test ./internal/api/...
// See worker/README.md.
package api

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
	"time"
)

const testWorkerID = "11111111-1111-4111-8111-111111111111"

func TestDownloadArchiveVerifiesAndStoresBytes(t *testing.T) {
	contents := []byte("zip bytes")
	sum := sha256.Sum256(contents)
	checksum := hex.EncodeToString(sum[:])
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/workers/"+testWorkerID+"/jobs/job/attempts/2/archive" { t.Errorf("unexpected request %s %s", r.Method, r.URL.Path) }
		if r.Header.Get("Authorization") != "Bearer token" { t.Errorf("missing worker auth") }
		w.Header().Set("X-Archive-Sha256", checksum)
		_, _ = w.Write(contents)
	}))
	defer server.Close()
	c := NewClient(server.URL, testWorkerID, "token")
	path, err := c.DownloadArchive(JobSpec{JobID: "job", AttemptNo: 2, InputArchive: &InputArchive{SizeBytes: int64(len(contents)), SHA256: checksum}})
	if err != nil { t.Fatal(err) }
	defer os.Remove(path)
	got, err := os.ReadFile(path); if err != nil { t.Fatal(err) }
	if string(got) != string(contents) { t.Fatalf("archive = %q, want %q", got, contents) }
}

func statusError(code int) *StatusError {
	return &StatusError{Method: http.MethodPost, Path: "/workers/x/claim", Status: code, Body: "body"}
}

func TestIsRetryable(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		// The API throttles per IP, and lab machines behind one campus NAT
		// share an address, so a 429 is a realistic answer to a claim.
		{"too many requests", statusError(http.StatusTooManyRequests), true},
		{"internal server error", statusError(http.StatusInternalServerError), true},
		{"service unavailable", statusError(http.StatusServiceUnavailable), true},
		{"network failure", &url.Error{Op: "Post", URL: "http://api", Err: errors.New("connection refused")}, true},
		{"unauthorized", statusError(http.StatusUnauthorized), false},
		{"forbidden", statusError(http.StatusForbidden), false},
		{"conflict", statusError(http.StatusConflict), false},
		{"payload too large", statusError(http.StatusRequestEntityTooLarge), false},
		{"not found", statusError(http.StatusNotFound), false},
		{"plain error", errors.New("boom"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsRetryable(tc.err); got != tc.want {
				t.Errorf("IsRetryable(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

func TestIsForbidden(t *testing.T) {
	if !IsForbidden(statusError(http.StatusForbidden)) {
		t.Error("IsForbidden(403) = false, want true")
	}
	if IsForbidden(statusError(http.StatusUnauthorized)) {
		t.Error("IsForbidden(401) = true, want false")
	}
	if IsForbidden(errors.New("boom")) {
		t.Error("IsForbidden(plain error) = true, want false")
	}
}

func TestIsUnauthorized(t *testing.T) {
	if !IsUnauthorized(statusError(http.StatusUnauthorized)) {
		t.Error("IsUnauthorized(401) = false, want true")
	}
	if IsUnauthorized(statusError(http.StatusForbidden)) {
		t.Error("IsUnauthorized(403) = true, want false")
	}
	if IsUnauthorized(errors.New("boom")) {
		t.Error("IsUnauthorized(plain error) = true, want false")
	}
}

// TestEventsPayloadBytesMatchesTheWire pins the contract the reporter relies
// on: the measured size must be the size of the body that is actually sent.
// If the two drift, the reporter would start rejecting or overshooting the
// API's 64 KB limit without any signal.
func TestEventsPayloadBytesMatchesTheWire(t *testing.T) {
	var body []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()

	client := NewClient(server.URL, testWorkerID, "token")
	batch := []LogLine{
		{TS: time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC), Stream: "stdout", Text: "hello"},
		{TS: time.Date(2026, 12, 6, 10, 0, 1, 0, time.UTC), Stream: "stderr", Text: "warn"},
	}

	if err := client.PostEvents("job-1", 3, batch); err != nil {
		t.Fatalf("PostEvents: %v", err)
	}

	measured, err := EventsPayloadBytes(3, batch)
	if err != nil {
		t.Fatalf("EventsPayloadBytes: %v", err)
	}
	if measured != len(body) {
		t.Errorf("EventsPayloadBytes = %d, body sent = %d — the measurement must match the wire",
			measured, len(body))
	}
}

func TestEventsPayloadBytesGrowsWithTheBatch(t *testing.T) {
	line := LogLine{TS: time.Now(), Stream: "stdout", Text: "x"}
	small, err := EventsPayloadBytes(1, []LogLine{line})
	if err != nil {
		t.Fatalf("EventsPayloadBytes: %v", err)
	}
	large, err := EventsPayloadBytes(1, []LogLine{line, line, line})
	if err != nil {
		t.Fatalf("EventsPayloadBytes: %v", err)
	}
	if large <= small {
		t.Errorf("EventsPayloadBytes did not grow with the batch: %d then %d", small, large)
	}
}
