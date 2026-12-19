import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { listCatalog } from '../api/catalog';
import { API_BASE, apiFetch, getStoredToken } from '../api/client';
import { StatusChip } from '../components/JobStatusChip';
import { formatMemory, formatTimestamp } from '../lib/format';
import { useAuth } from '../state/auth';

interface RequestRow {
  id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  requester?: { displayName: string; email: string };
  created_at: string;
  decision_note?: string | null;
}

interface Requests {
  image_requests: (RequestRow & { image: string })[];
  machine_association_requests: (RequestRow & { hostname: string; worker_id: string | null })[];
}

interface Enrollment {
  request: { hostname: string };
  enrollment_code: string;
  enrollment_expires_at: string;
}

interface Machine {
  id: string;
  hostname: string;
  approvalStatus: 'PENDING' | 'APPROVED' | 'REVOKED';
  cpuTotal: number;
  memTotal: number;
  lastSeen: string | null;
  runtimeStatus: 'OFFLINE' | 'IDLE' | 'RUNNING' | 'BUSY';
}

interface Image {
  id: string;
  name: string;
  digest: string | null;
  status: 'ALLOWLISTED' | 'BLOCKED';
}

const pageStyle = 'mx-auto grid max-w-6xl gap-6 px-4 py-6 sm:px-6';
const titleStyle = 'text-2xl font-semibold tracking-tight';

function Section({ title, error, children }: { title: string; error: Error | null; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <h2 className="mb-2 text-lg font-semibold">{title}</h2>
      {error && (
        <p role="alert" className="mb-2 text-sm text-failure">
          {error.message}
        </p>
      )}
      <div className="divide-y divide-hairline rounded-chip border border-hairline bg-panel text-sm">
        {children ?? (!error && <p className="p-4 text-ink-muted">Loading…</p>)}
      </div>
    </section>
  );
}

function Row({
  title,
  status,
  children,
  actions,
}: {
  title: string;
  status: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const tone =
    ['PENDING', 'Waiting for enrollment', 'Offline'].includes(status) ? 'pending' : ['APPROVED', 'ALLOWLISTED', 'Online'].includes(status) ? 'accent' : 'failure';
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="min-w-0 flex-1 basis-64 space-y-1 wrap-anywhere text-ink-muted">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-medium text-ink">{title}</strong>
          <StatusChip label={status[0] + status.slice(1).toLowerCase()} tone={tone} />
        </div>
        {children}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

function RequestForm({ machine = false }: { machine?: boolean }) {
  const { sessionToken } = useAuth();
  const [value, setValue] = useState('');
  const client = useQueryClient();
  const create = useMutation({
    mutationFn: async (name: string) => {
      if (sessionToken !== getStoredToken()) throw new Error('Account changed. Reload this page.');
      if (machine) {
        return apiFetch<Enrollment>('/requests/machines', { method: 'POST', body: { hostname: name } });
      }
      await apiFetch('/requests/images', { method: 'POST', body: { image: name } });
      return null;
    },
    onSuccess: () => {
      setValue('');
      setCopied(false);
      return client.invalidateQueries({ queryKey: ['requests'] });
    },
  });
  const enrollment = create.data;
  const [copied, setCopied] = useState(false);
  const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const setupCommand = enrollment
    ? [
        'bash worker/setup.sh',
        shellQuote(new URL(API_BASE, window.location.href).href),
        shellQuote(enrollment.request.hostname),
      ].join(' ')
    : '';
  return (
    <form
      className="min-w-0 space-y-3 rounded-chip border border-hairline bg-panel p-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim() && !create.isPending) create.mutate(value.trim());
      }}
    >
      <label className="grid gap-2 font-medium">
        {machine ? 'Machine hostname' : 'Container image'}
        <input
          className="ui-field font-mono font-normal"
          required
          maxLength={255}
          value={value}
          disabled={create.isPending}
          placeholder={machine ? 'compute-01' : 'python:3.12-alpine'}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <button disabled={!value.trim() || create.isPending} className="ui-button ui-button-primary">
        {create.isPending ? 'Submitting…' : machine ? 'Authorize worker' : 'Request image'}
      </button>
      {create.error && (
        <p role="alert" className="text-failure">
          {create.error.message}
        </p>
      )}
      {create.isSuccess && (
        <p role="status" className="text-accent">
          {machine ? 'Worker authorized.' : 'Request submitted.'}
        </p>
      )}
      {enrollment && (
        <div className="space-y-2 wrap-anywhere bg-canvas p-3">
          <p>
            Run this command from the repo root on the worker PC, then paste the one-time code before{' '}
            {formatTimestamp(enrollment.enrollment_expires_at)}. It appears only here.
          </p>
          <code className="block select-all">{setupCommand}</code>
          <button type="button" className="ui-button ui-button-secondary" onClick={async () => {
            try {
              await navigator.clipboard.writeText(setupCommand);
              setCopied(true);
            } catch {
              setCopied(false);
            }
          }}>{copied ? 'Copied' : 'Copy setup command'}</button>
          <p>Enrollment code</p>
          <code className="block select-all">{enrollment.enrollment_code}</code>
        </div>
      )}
    </form>
  );
}

interface Action {
  path: string;
  body?: object;
  message: string;
  method?: 'POST' | 'PATCH';
}

interface Controls {
  busy: boolean;
  run: (action: Action) => void;
}

function RequestList({
  data,
  error,
  controls,
}: {
  data: Requests | undefined;
  error: Error | null;
  controls?: Controls;
}) {
  const rows =
    data &&
    [
      ...data.image_requests.map((item) => ({ ...item, kind: 'images', name: item.image, workerId: null })),
      ...data.machine_association_requests.map((item) => ({
        ...item,
        kind: 'machines',
        name: item.hostname,
        workerId: item.worker_id,
      })),
    ].sort((a, b) =>
      controls ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at),
    );
  return (
    <Section title={controls ? 'Pending requests' : 'Request history'} error={error}>
      {rows?.length === 0 ? (
        <p className="p-4 text-ink-muted">{controls ? 'No pending requests.' : 'No requests yet.'}</p>
      ) : (
        rows?.map((row) => {
          const machine = row.kind === 'machines';
          const awaitingEnrollment = machine && !row.workerId;
          const authorized = awaitingEnrollment && row.status === 'APPROVED';
          function decide(decision: 'APPROVED' | 'REJECTED') {
            controls?.run({
              path: '/admin/requests/' + row.kind + '/' + row.id + '/decision',
              body: { decision },
              message: row.name + ' request ' + decision.toLowerCase() + '.',
            });
          }
          return (
            <Row
              key={row.id}
              title={row.name}
              status={authorized && controls ? 'Waiting for enrollment' : row.status}
              actions={
                controls && (
                  <>
                    {!authorized && (
                      <button
                        className="ui-button ui-button-primary"
                        disabled={controls.busy || awaitingEnrollment}
                        onClick={() => decide('APPROVED')}
                      >
                        Approve
                      </button>
                    )}
                    <button
                      className="ui-button ui-button-secondary"
                      disabled={controls.busy}
                      onClick={() => decide('REJECTED')}
                    >
                      {authorized ? 'Cancel authorization' : 'Reject'}
                    </button>
                  </>
                )
              }
            >
              <p>
                {machine ? 'Machine' : 'Image'} · {formatTimestamp(row.created_at)}
              </p>
              {row.requester && (
                <p>
                  Requested by {row.requester.displayName} · {row.requester.email}
                </p>
              )}
              {awaitingEnrollment && !authorized && row.status === 'PENDING' && (
                <p className="text-pending">Waiting for worker enrollment before approval.</p>
              )}
              {row.workerId && <p className="font-mono text-xs">Worker ID {row.workerId}</p>}
              {row.decision_note && <p>{row.decision_note}</p>}
            </Row>
          );
        })
      )}
    </Section>
  );
}

export function RequestsPage() {
  const { user } = useAuth();
  const mine = useQuery({
    queryKey: ['requests', 'mine', user?.id],
    queryFn: () => apiFetch<Requests>('/requests/mine'),
    refetchInterval: 10_000,
  });
  return (
    <div className={pageStyle}>
      <h1 className={titleStyle}>My requests</h1>
      <RequestForm />
      <RequestList data={mine.data} error={mine.error} />
    </div>
  );
}

export function AdminPage() {
  const { sessionToken } = useAuth();
  const client = useQueryClient();
  const pending = useQuery({
    queryKey: ['requests', 'pending'],
    queryFn: () => apiFetch<Requests>('/admin/requests/pending'),
    refetchInterval: 10_000,
  });
  const machines = useQuery({
    queryKey: ['admin', 'workers'],
    queryFn: () => listCatalog<Machine>('/workers'),
    refetchInterval: 10_000,
  });
  const images = useQuery({
    queryKey: ['admin', 'images'],
    queryFn: () => listCatalog<Image>('/images'),
  });
  const action = useMutation({
    mutationFn: async ({ path, method = 'POST', body, message }: Action) => {
      if (sessionToken !== getStoredToken()) throw new Error('Account changed. Reload this page.');
      await apiFetch(path, { method, body });
      return message;
    },
    onSettled: () =>
      Promise.all(
        ['requests', 'admin', 'catalog'].map((key) => client.invalidateQueries({ queryKey: [key] })),
      ),
  });
  const busy = action.isPending;
  return (
    <div className={pageStyle}>
      <h1 className={titleStyle}>Administration</h1>
      <section className="min-w-0">
        <h2 className="mb-2 text-lg font-semibold">Enroll a machine</h2>
        <RequestForm machine />
      </section>
      {action.error && (
        <p role="alert" className="wrap-anywhere text-failure">
          {action.error.message}
        </p>
      )}
      {action.isSuccess && (
        <p role="status" className="wrap-anywhere text-accent">
          {action.data}
        </p>
      )}
      <RequestList data={pending.data} error={pending.error} controls={{ busy, run: action.mutate }} />
      <Section title="Machine inventory" error={machines.error}>
        {machines.data?.total === 0 ? (
          <p className="p-4">No machines registered.</p>
        ) : (
          machines.data?.items.map((machine) => {
            const standalone =
              pending.isSuccess &&
              !pending.data.machine_association_requests.some((row) => row.worker_id === machine.id);
            return (
              <Row
                key={machine.id}
                title={machine.hostname}
                status={machine.approvalStatus === 'APPROVED' ? (machine.runtimeStatus === 'OFFLINE' ? 'Offline' : 'Online') : machine.approvalStatus}
                actions={
                  <>
                    {machine.approvalStatus === 'PENDING' && standalone && (
                      <button
                        disabled={busy}
                        className="ui-button ui-button-primary"
                        onClick={() =>
                          action.mutate({
                            path: '/workers/' + machine.id + '/approve',
                            message: machine.hostname + ' approved.',
                          })
                        }
                      >
                        Approve
                      </button>
                    )}
                    {machine.approvalStatus !== 'REVOKED' &&
                      (machine.approvalStatus === 'APPROVED' || standalone) && (
                        <button
                          disabled={busy}
                          className="ui-button ui-button-secondary"
                          onClick={() =>
                            action.mutate({
                              path: '/workers/' + machine.id + '/revoke',
                              message: machine.hostname + ' revoked.',
                            })
                          }
                        >
                          Revoke
                        </button>
                      )}
                  </>
                }
              >
                <p className="font-mono text-xs">Worker ID {machine.id}</p>
                <p>
                  {machine.cpuTotal} vCPU · {formatMemory(machine.memTotal)} · Last heartbeat{' '}
                  {machine.lastSeen ? formatTimestamp(machine.lastSeen) : 'never'}
                </p>
              </Row>
            );
          })
        )}
      </Section>
      <Section title="Images" error={images.error}>
        {images.data?.total === 0 ? (
          <p className="p-4">No images registered.</p>
        ) : (
          images.data?.items.map((image) => {
            const blocked = image.status === 'BLOCKED';
            return (
              <Row
                key={image.id}
                title={image.name}
                status={image.status}
                actions={
                  <button
                    disabled={busy}
                    className="ui-button ui-button-secondary"
                    onClick={() =>
                      action.mutate({
                        path: '/images/' + image.id,
                        method: 'PATCH',
                        body: { status: blocked ? 'ALLOWLISTED' : 'BLOCKED' },
                        message: image.name + (blocked ? ' restored.' : ' blocked.'),
                      })
                    }
                  >
                    {blocked ? 'Restore' : 'Block'}
                  </button>
                }
              >
                <p className="font-mono text-xs">{image.digest ?? 'No pinned digest'}</p>
              </Row>
            );
          })
        )}
      </Section>
    </div>
  );
}
