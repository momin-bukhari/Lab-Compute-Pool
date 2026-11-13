// Package config loads and validates the worker agent's environment
// configuration.
// It reads API_URL, WORKER_TOKEN, WORKER_ID (required) and POLL_INTERVAL
// (default 5s), IDLE_GATE (default off), DOCKER_BIN (default "docker"),
// and fails fast at startup when a required value is missing or malformed.
// It owns no behaviour beyond parsing and validation; callers receive an
// immutable Config value.
// See worker/README.md.
package config
