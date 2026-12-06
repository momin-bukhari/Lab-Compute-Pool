# Multi-stage image for the Lab Compute Pool dashboard.
#
# Stage 1 (`build`) installs the dependencies and produces the static bundle in
# `dist/`. Stage 2 (`runtime`) serves that bundle with nginx and adds nothing
# else: no Node.js, no package manager, no source.
#
# The result is a single-purpose static file server. The dashboard is a browser
# application, so the server's whole job is to hand over files and to proxy the
# API. Anything more would be a larger attack surface for no benefit.

# -----------------------------------------------------------------------------
# Build stage
# -----------------------------------------------------------------------------
FROM node:22-alpine AS build

WORKDIR /app

# Copy manifests first so a source-only change does not invalidate the dependency
# layer, which is the slow part of the build.
COPY package.json package-lock.json ./

# `--include=dev` is explicit: the Vite toolchain and the type checker are dev
# dependencies, and a NODE_ENV=production on the build host would otherwise omit
# the compiler.
RUN npm ci --include=dev

COPY tsconfig.json tsconfig.app.json tsconfig.node.json ./
COPY vite.config.ts ./
COPY index.html ./
COPY src ./src

# `npm run build` type-checks before it bundles, so a type error fails the
# image build rather than reaching a browser.
RUN npm run build

# -----------------------------------------------------------------------------
# Runtime stage
# -----------------------------------------------------------------------------
FROM nginx:1.27-alpine AS runtime

# The server configuration replaces the stock one. It carries the SPA fallback
# and the API proxy, both of which are required for the dashboard to work as a
# single-origin application.
COPY nginx.conf /etc/nginx/conf.d/default.conf

COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

# nginx serves the application shell and the API proxy. It does not serve the
# API itself, and it never writes to disk.
