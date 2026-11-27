// Package config loads and validates the worker agent's environment
// configuration.
// It reads API_URL, WORKER_TOKEN, WORKER_ID (required) and POLL_INTERVAL
// (default 5s), IDLE_GATE (default off), DOCKER_BIN (default "docker"),
// and returns an error when a required value is missing or malformed so
// main can fail fast at startup. It owns no behaviour beyond parsing and
// validation; callers receive an immutable Config value or an error.
// See worker/README.md.
package config
