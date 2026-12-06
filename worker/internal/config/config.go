// Package config loads and validates the worker agent's environment
// configuration.
// It reads API_URL, WORKER_TOKEN, WORKER_ID (required) and POLL_INTERVAL
// (default 5s), IDLE_GATE (default off), DOCKER_BIN (default "docker"),
// and returns an error when a required value is missing or malformed so
// main can fail fast at startup. It owns no behaviour beyond parsing and
// validation; callers receive an immutable Config value or an error.
// See worker/README.md.
package config

import (
	"fmt"
	"net/url"
	"os"
	"regexp"
	"time"
)

// uuidV4Pattern matches the canonical text form of a version 4 UUID.
//
// It is the same rule the API applies to the worker id in every worker route
// (ParseUUIDPipe({ version: '4' })), so a worker configured with an id the API
// would reject fails here, at startup, with an explanation — instead of
// answering 401 on every request for the lifetime of the process. The match is
// case-insensitive, as the API's own check is.
var uuidV4Pattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// Config is the fully validated environment configuration for one worker
// process. It is constructed once at startup and never mutated.
type Config struct {
	APIURL       string
	WorkerToken  string
	WorkerID     string
	PollInterval time.Duration
	IdleGate     bool
	DockerBin    string
}

// Load reads the worker configuration from the environment, applies
// defaults, and validates every field. It returns an error naming the
// offending variable on the first problem so main can fail fast.
func Load() (Config, error) {
	cfg := Config{
		APIURL:       os.Getenv("API_URL"),
		WorkerToken:  os.Getenv("WORKER_TOKEN"),
		WorkerID:     os.Getenv("WORKER_ID"),
		PollInterval: 5 * time.Second,
		IdleGate:     false,
		DockerBin:    "docker",
	}

	if cfg.APIURL == "" {
		return Config{}, fmt.Errorf("config: API_URL is required")
	}
	parsed, err := url.Parse(cfg.APIURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return Config{}, fmt.Errorf("config: API_URL %q is not a valid absolute URL", cfg.APIURL)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return Config{}, fmt.Errorf("config: API_URL %q must use http or https", cfg.APIURL)
	}

	if cfg.WorkerToken == "" {
		return Config{}, fmt.Errorf("config: WORKER_TOKEN is required")
	}
	if cfg.WorkerID == "" {
		return Config{}, fmt.Errorf("config: WORKER_ID is required")
	}
	if !uuidV4Pattern.MatchString(cfg.WorkerID) {
		return Config{}, fmt.Errorf(
			"config: WORKER_ID %q is not a valid UUID v4 — every worker route requires one "+
				"(the API parses it with ParseUUIDPipe version 4)",
			cfg.WorkerID)
	}

	if v := os.Getenv("POLL_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return Config{}, fmt.Errorf("config: POLL_INTERVAL %q is not a duration: %w", v, err)
		}
		if d <= 0 {
			return Config{}, fmt.Errorf("config: POLL_INTERVAL must be positive, got %s", d)
		}
		cfg.PollInterval = d
	}

	if v := os.Getenv("IDLE_GATE"); v != "" {
		b, err := parseBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("config: IDLE_GATE %q is not a boolean: %w", v, err)
		}
		cfg.IdleGate = b
	}

	if v := os.Getenv("DOCKER_BIN"); v != "" {
		cfg.DockerBin = v
	}

	return cfg, nil
}

// parseBool accepts Go boolean spellings plus the common "on"/"off"
// and "1"/"0" forms used in environment configuration.
func parseBool(v string) (bool, error) {
	switch v {
	case "1", "on", "ON", "On", "true", "TRUE", "True":
		return true, nil
	case "0", "off", "OFF", "Off", "false", "FALSE", "False":
		return false, nil
	}
	return false, fmt.Errorf("expected true/false, on/off, or 1/0")
}
