// Package api implements the worker's client for the five worker-facing
// REST endpoints exposed by the Job API (implementation plan §3.3):
//
//	POST /workers/:id/claim                     -> 200 job spec | 204 no work | error
//	POST /workers/:id/heartbeat                 -> 200 {commands: []} (empty until M3)
//	POST /workers/:id/jobs/:jobId/heartbeat     -> 200 {lease_expires_at} (lease renew)
//	                                       | 409 lease lost (requeued elsewhere, stop
//	                                         reporting for the attempt — DR-9)
//	POST /workers/:id/jobs/:jobId/events        -> 202 (batched log ingest)
//	POST /workers/:id/jobs/:jobId/complete      -> 200 {attempt_no, exit_code, timed_out}
//
// All requests carry "Authorization: Bearer $WORKER_TOKEN". The client applies
// per-request timeouts and classifies outcomes (204 vs 409 lease-lost vs 5xx vs
// network) so the scheduler can decide between sleeping, exponential backoff,
// and entering job mode. It performs JSON (un)marshalling only — no retries of
// its own. See worker/README.md for the claim-to-complete sequence.
package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// JobSpec is the job granted by a successful claim (200).
type JobSpec struct {
	JobID          string        `json:"job_id"`
	AttemptNo      int           `json:"attempt_no"`
	Image          string        `json:"image"`
	Command        []string      `json:"command"`
	CPU            float64       `json:"cpu"`
	MemoryMB       int           `json:"memory_mb"`
	TimeoutS       int           `json:"timeout_s"`
	LeaseExpiresAt time.Time     `json:"lease_expires_at"`
	InputArchive   *InputArchive `json:"input_archive,omitempty"`
	ArchivePath    string        `json:"-"`
}

type InputArchive struct {
	ID string `json:"id"`
	SizeBytes int64 `json:"size_bytes"`
	SHA256 string `json:"sha256"`
}

// LogLine is one line of container output inside an events batch.
type LogLine struct {
	TS     time.Time `json:"ts"`
	Stream string    `json:"stream"` // "stdout" | "stderr"
	Text   string    `json:"text"`
}

// Result is the terminal report for an attempt posted to complete.
type Result struct {
	AttemptNo int  `json:"attempt_no"`
	ExitCode  int  `json:"exit_code"`
	TimedOut  bool `json:"timed_out"`
}

// Lease is the renewed job lease returned by the job heartbeat.
type Lease struct {
	LeaseExpiresAt time.Time `json:"lease_expires_at"`
}

// PushResult is the worker heartbeat response: server-side tasks queued for
// this worker (empty until M3, which wires cancel).
type PushResult struct {
	Commands []string `json:"commands"`
}

// StatusError classifies a non-success HTTP status so callers can react per
// code: 409 is lease-lost (IsLeaseLost), 5xx is transient (IsRetryable).
type StatusError struct {
	Method string
	Path   string
	Status int
	Body   string
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("api: %s %s: status %d: %s", e.Method, e.Path, e.Status, e.Body)
}

// IsRetryable reports whether err is transient: a network failure, a 429 (the
// API throttles per IP, and a campus NAT makes 429 realistic for a single
// lab machine), or a 5xx response. The scheduler backs off on these and
// retries later.
//
// 401, 403 and 409 are deliberately not retryable: a wrong token, a pending or
// revoked machine, and a lost lease are all decided by the server and will
// not change by asking again immediately.
func IsRetryable(err error) bool {
	var ue *url.Error
	if errors.As(err, &ue) {
		return true
	}
	var se *StatusError
	if !errors.As(err, &se) {
		return false
	}
	return se.Status == http.StatusTooManyRequests || se.Status >= 500
}

// IsForbidden reports whether err is the 403 from a worker endpoint: the
// machine is known and holds a valid token, but is not allowed to perform the
// request. On claim it means "not approved yet"; on heartbeat it means
// "revoked".
func IsForbidden(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Status == http.StatusForbidden
}

// IsUnauthorized reports whether err is the 401 from a worker endpoint: the
// token is missing or wrong. Retrying cannot fix it, so the worker must stop.
func IsUnauthorized(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Status == http.StatusUnauthorized
}

// IsLeaseLost reports whether err is the 409 from the job heartbeat: the
// attempt was requeued and re-claimed elsewhere, so reporting must stop
// for it (DR-9).
func IsLeaseLost(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Status == http.StatusConflict
}

const (
	requestTimeout = 10 * time.Second
	maxBodyBytes   = 1 << 20 // responses are small; cap at 1 MB
	maxErrorBody   = 512     // keep StatusError bodies short
)

// Client is a typed HTTP client for the five worker-facing endpoints. It is
// constructed once in main from the validated config and never mutated.
type Client struct {
	baseURL  string
	workerID string
	token    string
	http     *http.Client
}

// NewClient builds a client for the Job API at baseURL, authenticating as
// workerID with the bearer token. Every request carries a 10 s timeout; the
// client performs no retries of its own.
func NewClient(baseURL, workerID, token string) *Client {
	return &Client{
		baseURL:  strings.TrimRight(baseURL, "/"),
		workerID: workerID,
		token:    token,
		http:     &http.Client{Timeout: requestTimeout},
	}
}

// Claim requests the next job for this worker. granted is false on 204 (no
// work available); a 5xx or network failure is classified retryable.
func (c *Client) Claim() (JobSpec, bool, error) {
	path := c.workerPath("claim")
	status, body, err := c.post(path, nil)
	if err != nil {
		return JobSpec{}, false, err
	}
	if status == http.StatusNoContent {
		return JobSpec{}, false, nil
	}
	if status < 200 || status >= 300 {
		return JobSpec{}, false, newStatusError(path, status, body)
	}
	var spec JobSpec
	if err := json.Unmarshal(body, &spec); err != nil {
		return JobSpec{}, false, fmt.Errorf("api: POST %s: decode response: %w", path, err)
	}
	return spec, true, nil
}

// DownloadArchive fetches and verifies the input for a claimed attempt.
func (c *Client) DownloadArchive(spec JobSpec) (string, error) {
	path := c.workerPath("jobs/" + url.PathEscape(spec.JobID) + "/attempts/" + fmt.Sprint(spec.AttemptNo) + "/archive")
	req, err := http.NewRequest(http.MethodGet, c.baseURL+path, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	resp, err := c.http.Do(req)
	if err != nil {
		return "", fmt.Errorf("api: GET %s: %w", path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
		return "", newStatusError(path, resp.StatusCode, body)
	}
	if spec.InputArchive == nil || resp.Header.Get("X-Archive-Sha256") != spec.InputArchive.SHA256 {
		return "", fmt.Errorf("api: archive checksum header mismatch")
	}
	f, err := os.CreateTemp("", "labpool-input-*.zip")
	if err != nil {
		return "", err
	}
	ok := false
	defer func() { if !ok { _ = os.Remove(f.Name()) } }()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, spec.InputArchive.SizeBytes+1))
	if err == nil && n != spec.InputArchive.SizeBytes {
		err = fmt.Errorf("api: archive size mismatch: got %d want %d", n, spec.InputArchive.SizeBytes)
	}
	if err == nil && hex.EncodeToString(h.Sum(nil)) != spec.InputArchive.SHA256 {
		err = fmt.Errorf("api: archive checksum mismatch")
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return "", err
	}
	ok = true
	return f.Name(), nil
}

// Heartbeat pushes the worker's load/occupancy snapshot and returns any
// server-pushed commands ride along on the response.
func (c *Client) Heartbeat(load1 float64, memFreeMB, activeJobs int, isIdle bool) (PushResult, error) {
	path := c.workerPath("heartbeat")
	payload := struct {
		Load1      float64 `json:"load1"`
		MemFreeMB  int     `json:"mem_free_mb"`
		ActiveJobs int     `json:"active_jobs"`
		IsIdle     bool    `json:"is_idle"`
	}{load1, memFreeMB, activeJobs, isIdle}

	status, body, err := c.post(path, payload)
	if err != nil {
		return PushResult{}, err
	}
	if status < 200 || status >= 300 {
		return PushResult{}, newStatusError(path, status, body)
	}
	var res PushResult
	if err := json.Unmarshal(body, &res); err != nil {
		return PushResult{}, fmt.Errorf("api: POST %s: decode response: %w", path, err)
	}
	return res, nil
}

// JobHeartbeat renews the lease on an attempt. A 409 means the lease was
// lost (IsLeaseLost): the caller must stop reporting for this attempt.
func (c *Client) JobHeartbeat(jobID string, attemptNo int) (Lease, error) {
	path := c.jobPath(jobID, "heartbeat")
	status, body, err := c.post(path, struct {
		AttemptNo int `json:"attempt_no"`
	}{attemptNo})
	if err != nil {
		return Lease{}, err
	}
	if status < 200 || status >= 300 {
		return Lease{}, newStatusError(path, status, body)
	}
	var lease Lease
	if err := json.Unmarshal(body, &lease); err != nil {
		return Lease{}, fmt.Errorf("api: POST %s: decode response: %w", path, err)
	}
	return lease, nil
}

// PostEvents delivers one batch of log lines (flushed per the reporter's
// 1 s / 60 KB policy) and expects 202.
func (c *Client) PostEvents(jobID string, attemptNo int, batch []LogLine) error {
	path := c.jobPath(jobID, "events")

	status, body, err := c.post(path, eventsPayload{AttemptNo: attemptNo, Batch: batch})
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return newStatusError(path, status, body)
	}
	return nil
}

// eventsPayload is the body of the events request. It is a named type rather
// than an inline struct so that the reporter can measure the exact bytes that
// PostEvents will put on the wire.
type eventsPayload struct {
	AttemptNo int       `json:"attempt_no"`
	Batch     []LogLine `json:"batch"`
}

// EventsPayloadBytes returns the serialised size of the body PostEvents sends
// for this batch.
//
// The API rejects a batch whose serialised form exceeds 64 KB with a 413, so
// the reporter has to know the size before it posts. Measuring the serialised
// body — rather than the text it contains — is the only way to stay under that
// limit: the JSON escaping of a line can be several times its raw length.
//
// The envelope is included, so the number is marginally larger than what the
// server measures, which keeps the worker on the safe side of the limit.
func EventsPayloadBytes(attemptNo int, batch []LogLine) (int, error) {
	payload, err := json.Marshal(eventsPayload{AttemptNo: attemptNo, Batch: batch})
	if err != nil {
		return 0, fmt.Errorf("api: encode events payload: %w", err)
	}
	return len(payload), nil
}

// Complete posts the terminal result for an attempt and expects 200.
func (c *Client) Complete(jobID string, result Result) error {
	path := c.jobPath(jobID, "complete")
	status, body, err := c.post(path, result)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return newStatusError(path, status, body)
	}
	return nil
}

// post sends a JSON POST with the bearer token and returns the status code
// and raw body. It performs no retries; transport failures are wrapped so
// IsRetryable can classify them via errors.As.
func (c *Client) post(path string, payload any) (int, []byte, error) {
	var reader io.Reader
	if payload != nil {
		buf, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, fmt.Errorf("api: POST %s: encode request: %w", path, err)
		}
		reader = bytes.NewReader(buf)
	}

	req, err := http.NewRequest(http.MethodPost, c.baseURL+path, reader)
	if err != nil {
		return 0, nil, fmt.Errorf("api: POST %s: %w", path, err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("api: POST %s: %w", path, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes))
	if err != nil {
		return 0, nil, fmt.Errorf("api: POST %s: read response: %w", path, err)
	}
	return resp.StatusCode, body, nil
}

func (c *Client) workerPath(endpoint string) string {
	return "/workers/" + url.PathEscape(c.workerID) + "/" + endpoint
}

func (c *Client) jobPath(jobID, endpoint string) string {
	return c.workerPath("jobs/" + url.PathEscape(jobID) + "/" + endpoint)
}

func newStatusError(path string, status int, body []byte) error {
	msg := strings.TrimSpace(string(body))
	if len(msg) > maxErrorBody {
		msg = msg[:maxErrorBody] + "…"
	}
	return &StatusError{Method: http.MethodPost, Path: path, Status: status, Body: msg}
}
