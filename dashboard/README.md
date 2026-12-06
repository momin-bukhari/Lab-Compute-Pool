# Lab Compute Pool — Dashboard

The student dashboard for the Lab Compute Pool: submit a script, watch it queue
and run on a lab machine, and read its output live.

## Stack

React 19 · Vite 6 · TypeScript 5 · Tailwind CSS v4 · React Router 7 · TanStack
Query 5.

The build produces a static `dist/` directory. It is served by nginx in the
compose stack and by Caddy at the edge, both with a single-page fallback, so
the application owns its own routes.

## Running it

### Against the compose stack

```bash
# From the repository root: start the database, the API and the dashboard.
docker compose -f deploy/compose.local.yml up --build -d

# Then open the dashboard.
open http://localhost:8080
```

The seeded accounts are `student@labpool.local` / `student_dev_password` and
`admin@labpool.local` / `admin_dev_password`.

### Against a local API

```bash
cd dashboard
npm install
npm run dev
```

The dev server runs on `http://localhost:5173` and proxies `/api` to the API on
`http://localhost:3000`, rewriting the prefix away so the browser sees one
origin. The API already allows that origin (`CORS_ORIGIN`).

### Checks

```bash
npm run typecheck   # tsc over the application and the build config
npm run lint        # eslint, including the React Compiler rules
npm test            # vitest
npm run build       # typecheck, then the production bundle
```

## How it is put together

```
src/
├── api/
│   ├── client.ts      fetch wrapper: bearer token, error envelope, 401 handling
│   ├── types.ts       mirrors the API's own wire types
│   ├── auth.ts        login, session check, logout
│   ├── jobs.ts        job endpoints and the queries over them
│   ├── catalog.ts     image and worker catalog, plus the worker-id lookup
│   └── sse.ts         the fetch-based SSE reader and the log stream hook
├── state/auth.tsx     AuthProvider, useAuth
├── components/        Layout, JobStatusChip, ResourceInputs, LogViewer,
│                      DataTable, EmptyState
├── pages/             LoginPage, NewJobPage, JobsPage, JobDetailPage,
│                      NotFoundPage
└── lib/               format.ts, constants.ts, cx.ts, useNow.ts
```

Each `api/` module owns both the transport calls and the query hooks over
them. A hook is a cache policy for a request, and keeping the two in one file
is what stops the policy and the request from drifting apart.

## Three things worth knowing

### The log tail cannot use `EventSource`

`GET /jobs/:id/logs` sits behind the JWT guard, and `EventSource` has no way to
send an `Authorization` header. A dashboard built on `EventSource` connects,
is rejected with a 401, and silently never receives a line.

`src/api/sse.ts` therefore reads the stream with `fetch` and a
`ReadableStream`. The frame parser is a separate class so it can be tested
without a network, and the tests in `src/api/sse.test.ts` cover the boundaries
a network read can produce: a frame split across chunks, a multi-line `data:`
field, and the terminal `job-finished` event.

The server replays the whole history when the client sends no cursor, so the
stream alone is the backfill. There is no separate history request. A dropped
connection is retried with a backoff, and replayed events are recognised by
their identifier so they are not shown twice.

### The proxies must not buffer

A buffered proxy turns a live transcript into a series of bursts. Both proxies
in this project turn buffering off: nginx with `proxy_buffering off`, Caddy
with `flush_interval -1`.

### The design tokens are the specification

`src/index.css` defines the palette, the type scale and the radii as Tailwind
theme tokens. The rules the interface follows are:

- Colour only ever carries meaning: job status, the primary action, focus, or a
  destructive confirmation. The chrome is achromatic.
- Hairlines do the separating. Tables, panels and dividers have square
  corners; only inputs, buttons and chips are rounded, and only by 3px.
- Machine-readable values — ids, digests, hostnames, commands, timestamps,
  exit codes, resource numbers and the whole transcript — are set in IBM Plex
  Mono with tabular figures, so a column of them stays aligned while it
  updates.

The fonts are self-hosted through `@fontsource` rather than fetched from a
font CDN: the lab machines are frequently on a network with no outbound
access, and a dashboard that renders in a fallback face is not the same
instrument.

## What the dashboard deliberately does not do

These are decisions, not omissions. Each one is deferred in
`LabComputePool_MVP_Slice.md` §4.

| Not implemented | Why |
|---|---|
| Archive upload | The API has no input mounting and the worker has no relay. The form states the limit instead of pretending. |
| Download output | There is no output relay to download from yet. |
| Cancelling a running job | The API refuses with a 409 because stopping a container needs a command channel the worker does not have. The button is disabled and says why. |
| Fair-share notes | Fair-share admission is not implemented, so the interface does not claim a cap it does not enforce. |
| Department SSO | Not enabled in this deployment. The link is present and disabled. |
| Administrator screens | The MVP bar is the student loop. |

## The inline-script limit

A submission carries its source in the `command` array as `["sh", "-c", "<script>"]`,
because there is no archive to upload. The script is therefore bounded at 4096
characters — the API's per-argument limit — and the form shows a live counter
rather than discovering the limit after the student has typed the script.
