// Package runner unit tests cover the pure flag builder in isolation.
// They assert the exact hardened docker-run flag set, its ordering and the
// values derived from a job spec (cpus, memory_mb, timeout_s, and the
// labpool-job-<job>-<attempt> container name), so flag drift is caught in CI
// without a Docker daemon.
// Run with: go test ./internal/runner/...
// See worker/README.md.
package runner
