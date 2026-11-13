// Command mockapi is a throwaway development stub of the NestJS Job API,
// used only for the local M0 demo (see deploy/compose.local.yml).
// It implements the M0 subset of the worker-facing contract on :8080 —
// POST /workers/:id/claim, /heartbeat, /jobs/:jobId/heartbeat, /events,
// /complete — behind Bearer WORKER_TOKEN auth. The first claim returns a
// single canned job (env MOCK_IMAGE / MOCK_COMMAND), subsequent claims return
// 204, and logs every received heartbeat and event batch to stdout.
// It performs no persistence and is never deployed to production; the real
// API (api/, NestJS) replaces it unchanged from the worker's point of view.
// See worker/README.md and docs/LabComputePool_Worker_Local_Docker_Plan.md.
package main

import "log"

func main() {
	log.Fatal("mockapi: not implemented yet — see README.md and docs/LabComputePool_Worker_Local_Docker_Plan.md")
}
