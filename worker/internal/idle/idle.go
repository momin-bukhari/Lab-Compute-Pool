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
