# Multi-stage image for the Lab Compute Pool worker agent.
#
# Stage 1 (`build`) compiles both binaries of the worker module — the agent
# (`cmd/worker`) and the throwaway API stub (`cmd/mockapi`) — with a
# `golang:1.25-alpine` toolchain that matches the `go 1.25` directive in
# go.mod. The binaries are linked statically, so the runtime stage needs no Go
# toolchain and no libc beyond musl.
#
# Stage 2 (`runtime`) carries the two binaries, the Docker CLI, and nothing
# else. The CLI is the agent's only runtime dependency: `internal/runner`
# owns the `docker run` flag set and shells out to it.
#
# One image, two commands — the `command` field in deploy/compose.local.yml
# selects `mockapi` or `worker`. The image carries both because the worker
# module ships as a single artifact to the lab machines.
#
# A third target (`standalone`) produces the bare static binary for the lab
# machines that run the agent directly, without a container.

# -----------------------------------------------------------------------------
# Build stage
# -----------------------------------------------------------------------------
FROM golang:1.25-alpine AS build

WORKDIR /src

# The module is standard-library only, so there is no dependency download
# step. Copying the manifests on their own keeps them in a separate layer, so
# a source-only change does not invalidate the module cache.
COPY go.mod go.sum ./
COPY cmd ./cmd
COPY internal ./internal

# CGO_ENABLED=0 produces a statically linked binary, which is what lets the
# alpine runtime stage run it without a Go base image. -trimpath removes the
# build-host paths so the binary is reproducible; -ldflags="-s -w" drops the
# symbol table and DWARF data.
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/worker ./cmd/worker \
 && CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/mockapi ./cmd/mockapi

# -----------------------------------------------------------------------------
# Standalone binary
# -----------------------------------------------------------------------------
# For the lab machines that run the agent directly, without a container:
#
#   docker build --platform linux/amd64 --target standalone \
#     --output type=local,dest=dist worker/
#
# The result is dist/worker — a statically linked linux/amd64 binary with no
# runtime dependencies. This target is declared before `runtime` on purpose:
# the last stage in the file is the one built by default, and that must stay
# `runtime`, the image the compose stack runs.
FROM scratch AS standalone
COPY --from=build /out/worker /worker

# -----------------------------------------------------------------------------
# Runtime stage
# -----------------------------------------------------------------------------
FROM alpine:3 AS runtime

# The Docker CLI lives in Alpine's `community` repository, not `main`. The
# official alpine image lists both; the guard appends the community line if a
# base image ever ships with only `main`, so the build cannot fail with
# "unable to select packages". `ca-certificates` arrives with the CLI and is
# what lets the agent validate the TLS certificate of an HTTPS Job API.
RUN set -eux; \
    if ! grep -q '/community' /etc/apk/repositories; then \
        sed 's,/main$,/community,' /etc/apk/repositories >> /etc/apk/repositories; \
    fi; \
    apk add --no-cache docker-cli

COPY --from=build /out/worker /usr/local/bin/worker
COPY --from=build /out/mockapi /usr/local/bin/mockapi

# The agent reaches the host Docker daemon through the mounted
# /var/run/docker.sock, which is root-owned on the host, so the container
# runs as root. That grants nothing beyond what the socket already implies: a
# process allowed to run `docker run` on the host can bind-mount any host path
# anyway. A deployment that wants an unprivileged agent adds the host's docker
# group with `group_add` instead.
#
# The agent itself has no listening port — every call goes outbound to the
# Job API (architecture NFR-6). The exposed port belongs to the mock API stub,
# which is the other command this image can run.
EXPOSE 8080

CMD ["/usr/local/bin/worker"]
