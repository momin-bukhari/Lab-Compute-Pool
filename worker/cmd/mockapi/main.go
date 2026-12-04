// Command mockapi is a throwaway development stub of the NestJS Job API,
// used only for the local M0 demo (see deploy/compose.local.yml).
// It implements the M0 subset of the worker-facing contract on :8080 —
// POST /workers/:id/claim, /heartbeat, /jobs/:jobId/heartbeat, /events,
// /complete — behind Bearer WORKER_TOKEN auth (enforced only when
// WORKER_TOKEN is set in the mock's environment). The first claim returns
// a single canned job (env MOCK_IMAGE / MOCK_COMMAND / MOCK_CPU /
// MOCK_MEMORY_MB / MOCK_TIMEOUT), state moves pending -> running ->
// succeeded, and subsequent claims return 204. Logs every received
// heartbeat and event batch to stdout.
// It performs no persistence and is never deployed to production; the real
// API (api/, NestJS) replaces it unchanged from the worker's point of view.
// See worker/README.md and docs/LabComputePool_Worker_Local_Docker_Plan.md.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	listenAddr = ":8080"
	leaseTTL   = 15 * time.Second // matches the real API's lease TTL (README)
	defaultID  = "mock-job-1"
	defaultCPU = 1.0
	defaultMem = 512 // MB
	defaultTO  = 300 // seconds
)

// Job spec / payload shapes mirror the contract in
// docs/LabComputePool_Worker_Local_Docker_Plan.md §3.3. They are declared
// locally: cmd/mockapi imports nothing from internal/*.
type jobSpec struct {
	JobID          string    `json:"job_id"`
	AttemptNo      int       `json:"attempt_no"`
	Image          string    `json:"image"`
	Command        []string  `json:"command"`
	CPU            float64   `json:"cpu"`
	MemoryMB       int       `json:"memory_mb"`
	TimeoutS       int       `json:"timeout_s"`
	LeaseExpiresAt time.Time `json:"lease_expires_at"`
}

type lease struct {
	LeaseExpiresAt time.Time `json:"lease_expires_at"`
}

type pushResult struct {
	Commands []string `json:"commands"`
}

type eventsPayload struct {
	AttemptNo int       `json:"attempt_no"`
	Batch     []logLine `json:"batch"`
}

type logLine struct {
	TS     time.Time `json:"ts"`
	Stream string    `json:"stream"`
	Text   string    `json:"text"`
}

type resultPayload struct {
	AttemptNo int  `json:"attempt_no"`
	ExitCode  int  `json:"exit_code"`
	TimedOut  bool `json:"timed_out"`
}

// state is the mock's job state machine: pending -> running -> succeeded.
type state int

const (
	statePending state = iota
	stateRunning
	stateSucceeded
)

type server struct {
	mu    sync.Mutex
	token string
	spec  jobSpec
	st    state
}

func main() {
	spec := jobSpec{
		JobID:     defaultID,
		AttemptNo: 1,
		Image:     getenv("MOCK_IMAGE", "alpine:3"),
		CPU:       getenvFloat("MOCK_CPU", defaultCPU),
		MemoryMB:  getenvInt("MOCK_MEMORY_MB", defaultMem),
		TimeoutS:  getenvInt("MOCK_TIMEOUT", defaultTO),
	}
	var err error
	spec.Command, err = splitCommand(getenv("MOCK_COMMAND", "sh -c 'echo hello from the pool; uname -a'"))
	if err != nil {
		log.Fatalf("mockapi: MOCK_COMMAND: %v", err)
	}

	s := &server{token: os.Getenv("WORKER_TOKEN"), spec: spec}
	if s.token == "" {
		log.Print("mockapi: WORKER_TOKEN not set — bearer auth disabled (dev only)")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /workers/{id}/claim", s.auth(s.claim))
	mux.HandleFunc("POST /workers/{id}/heartbeat", s.auth(s.workerHeartbeat))
	mux.HandleFunc("POST /workers/{id}/jobs/{jobId}/heartbeat", s.auth(s.jobHeartbeat))
	mux.HandleFunc("POST /workers/{id}/jobs/{jobId}/events", s.auth(s.events))
	mux.HandleFunc("POST /workers/{id}/jobs/{jobId}/complete", s.auth(s.complete))

	log.Printf("mockapi: serving M0 contract subset on %s (job %s, image %s, command %q)",
		listenAddr, spec.JobID, spec.Image, spec.Command)
	log.Fatal(http.ListenAndServe(listenAddr, mux))
}

func (s *server) claim(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	if s.st != statePending {
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.st = stateRunning
	s.mu.Unlock()
	spec := s.spec
	spec.LeaseExpiresAt = time.Now().Add(leaseTTL)
	log.Printf("claim: worker %s granted %s (attempt %d)", r.PathValue("id"), spec.JobID, spec.AttemptNo)
	writeJSON(w, http.StatusOK, spec)
}

func (s *server) workerHeartbeat(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	log.Printf("heartbeat: worker %s %s", r.PathValue("id"), body)
	writeJSON(w, http.StatusOK, pushResult{Commands: []string{}})
}

func (s *server) jobHeartbeat(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	log.Printf("job heartbeat: job %s worker %s %s", r.PathValue("jobId"), r.PathValue("id"), body)
	writeJSON(w, http.StatusOK, lease{LeaseExpiresAt: time.Now().Add(leaseTTL)})
}

func (s *server) events(w http.ResponseWriter, r *http.Request) {
	var p eventsPayload
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
		return
	}
	for _, l := range p.Batch {
		log.Printf("event: job %s attempt %d [%s] %s", r.PathValue("jobId"), p.AttemptNo, l.Stream, l.Text)
	}
	w.WriteHeader(http.StatusAccepted)
}

func (s *server) complete(w http.ResponseWriter, r *http.Request) {
	var p resultPayload
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	s.st = stateSucceeded
	s.mu.Unlock()
	log.Printf("complete: job %s attempt %d exit_code=%d timed_out=%v -> succeeded",
		r.PathValue("jobId"), p.AttemptNo, p.ExitCode, p.TimedOut)
	writeJSON(w, http.StatusOK, p)
}

// auth enforces "Bearer WORKER_TOKEN" when the mock was given a token.
func (s *server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.token != "" && r.Header.Get("Authorization") != "Bearer "+s.token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("mockapi: write response: %v", err)
	}
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getenvInt(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		log.Fatalf("mockapi: %s must be an integer, got %q", key, v)
	}
	return n
}

func getenvFloat(key string, fallback float64) float64 {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		log.Fatalf("mockapi: %s must be a number, got %q", key, v)
	}
	return f
}

// splitCommand splits MOCK_COMMAND into argv, honouring single and double
// quotes so the default `sh -c 'echo hello from the pool; uname -a'` reaches
// the container as three arguments.
func splitCommand(s string) ([]string, error) {
	var args []string
	var cur strings.Builder
	var quote rune
	inWord := false
	for _, r := range s {
		switch {
		case quote != 0:
			if r == quote {
				quote = 0
			} else {
				cur.WriteRune(r)
			}
		case r == '\'' || r == '"':
			quote = r
			inWord = true
		case unicode.IsSpace(r):
			if inWord {
				args = append(args, cur.String())
				cur.Reset()
				inWord = false
			}
		default:
			cur.WriteRune(r)
			inWord = true
		}
	}
	if quote != 0 {
		return nil, fmt.Errorf("unterminated quote in %q", s)
	}
	if inWord {
		args = append(args, cur.String())
	}
	if len(args) == 0 {
		return nil, errors.New("empty command")
	}
	return args, nil
}

// # 1. First claim → 200 with the canned job
// curl -i -X POST -H 'Authorization: Bearer tok' localhost:8080/workers/w1/claim

// # 2. Second claim → 204 (state is now running)
// curl -i -X POST -H 'Authorization: Bearer tok' localhost:8080/workers/w1/claim

// # 3. Wrong token → 401
// curl -i -X POST -H 'Authorization: Bearer nope' localhost:8080/workers/w1/claim

// # 4. Worker heartbeat → {"commands":[]}
// curl -s -X POST -H 'Authorization: Bearer tok' -H 'Content-Type: application/json' \
//   -d '{"load1":0.1,"mem_free_mb":100,"active_jobs":0,"is_idle":true}' \
//   localhost:8080/workers/w1/heartbeat

// # 5. Job heartbeat (lease renew) → {"lease_expires_at": "..."}
// curl -s -X POST -H 'Authorization: Bearer tok' -H 'Content-Type: application/json' \
//   -d '{"attempt_no":1}' localhost:8080/workers/w1/jobs/mock-job-1/heartbeat

// # 6. Post a log batch → 202
// curl -i -X POST -H 'Authorization: Bearer tok' -H 'Content-Type: application/json' \
//   -d '{"attempt_no":1,"batch":[{"ts":"2026-11-28T00:00:00Z","stream":"stdout","text":"hello"}]}' \
//   localhost:8080/workers/w1/jobs/mock-job-1/events

// # 7. Complete → 200, state becomes succeeded
// curl -s -X POST -H 'Authorization: Bearer tok' -H 'Content-Type: application/json' \
//   -d '{"attempt_no":1,"exit_code":0,"timed_out":false}' \
//   localhost:8080/workers/w1/jobs/mock-job-1/complete

// # 8. Claim again → 204 (succeeded)
// curl -i -X POST -H 'Authorization: Bearer tok' localhost:8080/workers/w1/claim
