// Package runner builds and executes the hardened `docker run` invocation
// for a claimed job (architecture DR-2).
// It exposes a pure flag builder (unit-tested) producing:
//
//	docker run --rm --network none --cpus <cpu> --memory <mem_mb>m
//	  --pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL
//	  --security-opt no-new-privileges --user 1000
//	  --name labpool-job-<job>-<attempt> <image> <command…>
//
// followed by os/exec of DOCKER_BIN. It streams stdout/stderr line-wise to
// the Reporter and enforces the job's timeout_s via context cancellation,
// killing the container (docker kill) and reporting timed_out=true, which is
// terminal (I-DR3 — no retry on timeout). It owns container naming and never
// contacts the API directly. M0 builds the flag set above; tmpfs /out and the
// read-only /work archive mount arrive with M2 (plan §3.6).
// See worker/README.md for the claim-to-complete flow.
package runner
