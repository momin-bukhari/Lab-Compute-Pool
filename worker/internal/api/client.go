// Package api implements the worker's client for the five worker-facing
// REST endpoints exposed by the Job API (implementation plan §3.3):
//
//	POST /workers/:id/claim                     -> 200 job spec | 204 no work | error
//	POST /workers/:id/heartbeat                 -> 200 {commands: []} (empty until M3)
//	POST /workers/:id/jobs/:jobId/heartbeat     -> 200 {lease_expires_at} (lease renew)
//	                                       | 409 lease lost (requeued elsewhere, stop
//	                                         reporting for the attempt — DR-9)
//	POST /workers/:id/jobs/:jobId/events        -> 202 (batched log ingest)
//	POST /workers/:id/jobs/:jobId/complete      -> 200 {attempt_no, exit_code, timed_out}
//
// All requests carry "Authorization: Bearer $WORKER_TOKEN". The client applies
// per-request timeouts and classifies outcomes (204 vs 409 lease-lost vs 5xx vs
// network) so the scheduler can decide between sleeping, exponential backoff,
// and entering job mode. It performs JSON (un)marshalling only — no retries of
// its own. See worker/README.md for the claim-to-complete sequence.
package api
