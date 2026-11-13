// Package report owns all reporting from a running job back to the Job API.
// It batches stdout/stderr log lines and flushes them on the earlier of a
// 1-second timer or a 64 KB buffer (lines over 8 KB are truncated to fit the
// server's per-line limit, implementation plan §3.3), renews the job lease
// with a 5-second heartbeat while the container runs, and posts the final
// complete payload (attempt_no, exit_code, timed_out).
// Later milestones extend it: output manifest + download relay uploads (M2)
// and Pushgateway metric push on the heartbeat cycle (M5, DR-10).
// It never talks to Docker; it receives lines and the exit result from the
// Runner and posts to the API through internal/api.Client.
// See worker/README.md.
package report
