# Multi-stage image for the Lab Compute Pool Job API.
#
# Stage 1 (`build`) installs dev dependencies and compiles TypeScript, and also
# generates the Prisma Client from the pinned `prisma` version in the lockfile.
# Stage 2 (`runtime`) installs production dependencies only and copies the
# already-generated client from stage 1.
#
# Why the client is copied rather than regenerated: `prisma` is a devDependency.
# After `npm ci --omit=dev` the CLI is absent, so `npx prisma generate` would not
# use the pinned version; it would silently download whatever the registry serves
# at build time, and the resulting client could disagree with the schema that was
# compiled in stage 1. Generating once, in the stage that has the pinned CLI, and
# copying the output makes the runtime image reproducible and removes the network
# dependency from the final stage.
#
# The migration one-off in deploy/compose.local.yml builds the `build` stage
# directly (it needs ts-node and the Prisma CLI to run `migrate deploy` and the
# seed). This image is the lean long-lived API process.

# -----------------------------------------------------------------------------
# Build stage
# -----------------------------------------------------------------------------
FROM node:22-alpine AS build

WORKDIR /app

# Copy manifests first so a source-only change does not invalidate the dependency
# layer, which is the slow part of the build.
COPY package.json package-lock.json ./

# `--include=dev` is explicit because a NODE_ENV=production on the build host
# would otherwise omit the compiler and the Prisma CLI.
RUN npm ci --include=dev

# Prisma needs the schema before it can generate the client.
COPY prisma ./prisma

# `npm exec` runs the CLI from node_modules, which is the version pinned in the
# lockfile. No network fetch and no floating version.
RUN npm exec -- prisma generate

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# -----------------------------------------------------------------------------
# Runtime stage
# -----------------------------------------------------------------------------
FROM node:22-alpine AS runtime

WORKDIR /app

# A dedicated non-root user: the container runs the control plane for
# student-adjacent workloads and has no reason to be root.
RUN addgroup -S labpool && adduser -S labpool -G labpool

ENV NODE_ENV=production

# Production dependencies only. No dev tooling, no Prisma CLI.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy the client generated in the build stage, where the pinned CLI ran. The
# generated client is written into node_modules/.prisma and node_modules/@prisma,
# so both are copied over the production install. This is why stage 2 never needs
# the Prisma CLI: the artefact is already present and exactly matches the schema
# that stage 1 compiled against.
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/node_modules/@prisma/client ./node_modules/@prisma/client

COPY --from=build /app/dist ./dist

ENV ARCHIVE_STORAGE_DIR=/var/lib/labpool/archives
RUN mkdir -p "$ARCHIVE_STORAGE_DIR" && chown labpool:labpool "$ARCHIVE_STORAGE_DIR" && chmod 700 "$ARCHIVE_STORAGE_DIR"
USER labpool

EXPOSE 3000

# `dist/main.js` is the compiled bootstrap. Migrations are applied by the
# dedicated migrate one-off, not here, so a restart never surprises the schema.
CMD ["node", "dist/main.js"]
