// Package config unit tests cover the startup validation.
//
// The worker id is the case that matters: the API parses it out of every
// worker route with ParseUUIDPipe({ version: '4' }), so a malformed id used to
// produce a permanent, silent 401 on every request.
// Run with: go test ./internal/config/...
// See worker/README.md.
package config

import (
	"strings"
	"testing"
)

// baseEnv is the minimum configuration that passes validation. Individual
// tests override the field they are about.
func baseEnv(t *testing.T) {
	t.Helper()
	t.Setenv("API_URL", "http://localhost:3000")
	t.Setenv("WORKER_TOKEN", "dev-worker-token")
	t.Setenv("WORKER_ID", "11111111-1111-4111-8111-111111111111")
	t.Setenv("POLL_INTERVAL", "")
	t.Setenv("IDLE_GATE", "")
	t.Setenv("DOCKER_BIN", "")
}

func TestLoadAcceptsUUIDv4WorkerID(t *testing.T) {
	baseEnv(t)

	if _, err := Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
}

func TestLoadAcceptsUppercaseUUIDv4(t *testing.T) {
	baseEnv(t)
	t.Setenv("WORKER_ID", "11111111-1111-4111-8111-11111111111A")

	if _, err := Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
}

func TestLoadRejectsMalformedWorkerID(t *testing.T) {
	cases := []struct {
		name string
		id   string
	}{
		{"not a uuid", "worker-1"},
		{"missing hyphens", "11111111111141118111111111111111"},
		{"version 1", "11111111-1111-1111-8111-111111111111"},
		{"version 5", "11111111-1111-5111-8111-111111111111"},
		{"bad variant", "11111111-1111-4111-c111-111111111111"},
		{"too short", "11111111-1111-4111-8111-11111111111"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			baseEnv(t)
			t.Setenv("WORKER_ID", tc.id)

			_, err := Load()
			if err == nil {
				t.Fatalf("Load accepted WORKER_ID %q, want an error", tc.id)
			}
			if !strings.Contains(err.Error(), "WORKER_ID") {
				t.Errorf("error %q does not name WORKER_ID", err)
			}
		})
	}
}

func TestLoadRequiresWorkerID(t *testing.T) {
	baseEnv(t)
	t.Setenv("WORKER_ID", "")

	if _, err := Load(); err == nil {
		t.Fatal("Load accepted an empty WORKER_ID, want an error")
	}
}

func TestLoadAppliesDefaults(t *testing.T) {
	baseEnv(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PollInterval.String() != "5s" {
		t.Errorf("PollInterval = %s, want 5s", cfg.PollInterval)
	}
	if cfg.IdleGate {
		t.Error("IdleGate = true, want false by default")
	}
	if cfg.DockerBin != "docker" {
		t.Errorf("DockerBin = %q, want \"docker\"", cfg.DockerBin)
	}
}

func TestLoadRejectsMalformedAPIURL(t *testing.T) {
	baseEnv(t)
	t.Setenv("API_URL", "localhost:3000")

	if _, err := Load(); err == nil {
		t.Fatal("Load accepted a URL without a scheme, want an error")
	}
}
