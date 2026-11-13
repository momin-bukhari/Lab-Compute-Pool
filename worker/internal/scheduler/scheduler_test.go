// Package scheduler unit tests cover the poll loop's decision logic in
// isolation: exponential backoff growth (5 -> 10 -> 20 -> 40 -> 60 s cap)
// and its reset on a successful claim, plus the 204/backoff/200 job-mode
// transitions of a tick. The API and Runner are faked behind interfaces so
// no network or Docker daemon is required.
// Run with: go test ./internal/scheduler/...
// See worker/README.md.
package scheduler
