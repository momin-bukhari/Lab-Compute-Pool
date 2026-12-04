# Dockerfile builds the single OCI image used by both binaries of the worker module.
# Intended: multi-stage build — golang:1.25-alpine compiles cmd/worker and cmd/mockapi;
# the runtime stage is alpine:3 plus the docker-cli package, because the agent shells out
# to the Docker CLI and internal/runner owns the flag set. One image, two commands,
# selected by the `command` field in deploy/compose.local.yml (mock-api or worker).
# The worker is also built as a standalone static linux/amd64 binary for lab machines.
# See worker/README.md and docs/LabComputePool_Worker_Local_Docker_Plan.md.
