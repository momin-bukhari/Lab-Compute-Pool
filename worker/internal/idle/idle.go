// Package idle decides whether the machine may claim work (architecture DR-7,
// implementation plan §3.6).
// M0 stub: it reads /proc/loadavg to populate the load1 value reported in
// worker heartbeats and reports IsIdle() == true unconditionally, so the
// claim loop is never blocked.
// The real gate — no interactive session (loginctl/who) AND load1 below a
// tuned threshold sustained for 10 minutes, with instant flip-off on any user
// activity — is enabled later via IDLE_GATE; a running job always continues
// niced while claiming stops.
// See worker/README.md.
package idle

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// loadAvgPath holds the kernel's load averages: three figures (1/5/15
// minutes) followed by runnable/total process counts and the last PID.
const loadAvgPath = "/proc/loadavg"

// IdleWatcher supplies the heartbeat's load1 reading and the claim gate.
// It keeps no state, so the zero value is ready to use.
type IdleWatcher struct{}

// Load1 reads /proc/loadavg and returns its first field — the 1-minute load
// average reported in worker heartbeats. Read and parse failures are passed
// back to the caller rather than replaced with a fabricated value.
func (IdleWatcher) Load1() (float64, error) {
	data, err := os.ReadFile(loadAvgPath)
	if err != nil {
		return 0, fmt.Errorf("idle: read %s: %w", loadAvgPath, err)
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0, fmt.Errorf("idle: %s is empty", loadAvgPath)
	}
	load1, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0, fmt.Errorf("idle: %s: load1 %q: %w", loadAvgPath, fields[0], err)
	}
	return load1, nil
}

// IsIdle reports whether the agent may claim work. M0 returns true
// unconditionally; the DR-7 gate (no interactive session AND load1 below a
// threshold sustained for 10 minutes) arrives later behind IDLE_GATE.
func (IdleWatcher) IsIdle() bool {
	return true
}
