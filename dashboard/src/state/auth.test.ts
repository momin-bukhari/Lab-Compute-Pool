import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App, queryClient } from '../App';
import { TOKEN_STORAGE_KEY } from '../api/client';
import { DEFAULT_JOB_FORM, saveJobDraft } from '../lib/jobDraft';

const alice = { id: 'alice', display_name: 'Alice', role: 'STUDENT' };
const bob = { ...alice, id: 'bob', display_name: 'Bob' };
const submissions: string[] = [];
let root: ReturnType<typeof createRoot>;
let pendingProfile: Promise<Response> | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  submissions.length = 0;
  pendingProfile = undefined;
  history.replaceState(null, '', '/jobs/new');
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  saveJobDraft(alice.id, { ...DEFAULT_JOB_FORM, script: 'echo private' });
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    const auth = new Headers(options.headers).get('Authorization');
    if (url.endsWith('/auth/me')) {
      if (auth === 'Bearer alice' && pendingProfile) return pendingProfile;
      return Response.json(auth === 'Bearer alice' ? alice : bob);
    }
    if (url.endsWith('/auth/login')) return Response.json({ user: alice, access_token: 'alice' });
    if (url.endsWith('/jobs') && options.method === 'POST') {
      submissions.push(String(auth));
      return Response.json({ job_id: 'created' }, { status: 202 });
    }
    const items = url.includes('/catalog/images') ? [{ name: 'alpine:3' }] : [];
    return Response.json({ items, total: items.length });
  });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  localStorage.clear();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openForm() {
  localStorage.setItem(TOKEN_STORAGE_KEY, 'alice');
  await act(async () => root.render(createElement(App)));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

async function notifyStorageChange() {
  await act(async () => {
    window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_STORAGE_KEY }));
  });
}

it('blocks the stale form even before storage notification and replaces account state', async () => {
  await openForm();
  expect(document.querySelector('textarea')?.value).toBe('echo private');
  queryClient.setQueryData(['job', 'private'], alice);
  expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
  localStorage.setItem(TOKEN_STORAGE_KEY, 'bob');
  await act(async () => document.querySelector('form')!.requestSubmit());
  expect(submissions).toEqual([]);
  await notifyStorageChange();
  expect(document.body.textContent).toContain('Bob');
  expect(document.querySelector('textarea')?.value).toBe(DEFAULT_JOB_FORM.script);
  expect(queryClient.getQueryData(['job', 'private'])).toBeUndefined();
  expect(localStorage.getItem('labpool.job-draft.alice')).toContain('echo private');
});

it('unmounts the form on logout in another tab', async () => {
  await openForm();
  expect(document.querySelector('textarea')).toBeTruthy();
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  await notifyStorageChange();
  expect(document.querySelector('textarea')).toBeNull();
  expect(location.pathname).toBe('/login');
});

it.each([200, 401])('ignores an obsolete profile response with status %i', async (status) => {
  let finish!: (response: Response) => void;
  pendingProfile = new Promise((resolve) => { finish = resolve; });
  await openForm();
  localStorage.setItem(TOKEN_STORAGE_KEY, 'bob');
  await notifyStorageChange();
  await act(async () => finish(Response.json(alice, { status })));
  expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe('bob');
  expect(document.body.textContent).toContain('Bob');
  expect(document.querySelector('textarea')?.value).toBe(DEFAULT_JOB_FORM.script);
});

it('can sign in and send a job with the current session in one tab', async () => {
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  await act(async () => document.querySelector('form')!.requestSubmit());
  expect(submissions).toEqual(['Bearer alice']);
  expect(location.pathname).toBe('/jobs/created');
});

it('redirects a regular account away from administration before loading private lists', async () => {
  const requests = vi.spyOn(window, 'fetch');
  history.replaceState(null, '', '/admin');
  await openForm();
  expect(location.pathname).toBe('/jobs');
  expect(document.querySelector('a[href="/admin"]')).toBeNull();
  expect(requests.mock.calls.some(([url]) =>
    /^\/api\/(admin\/requests|images\?|workers\?)/.test(String(url)),
  )).toBe(false);
});

it('opens the administration dashboard after an admin signs in and refreshes decisions', async () => {
  const decisions: string[] = [];
  const pending = {
    id: 'request', image: 'example:3', status: 'PENDING', created_at: '2026-12-01T10:00:00Z',
    requester: { displayName: 'Alice', email: 'alice@example.com' },
  };
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/auth/login')) {
      return Response.json({ user: { ...bob, role: 'ADMIN' }, access_token: 'admin' });
    }
    if (url.endsWith('/admin/requests/pending')) {
      return Response.json({ image_requests: decisions.length ? [] : [pending], machine_association_requests: [] });
    }
    if (url.endsWith('/admin/requests/images/request/decision')) {
      decisions.push(JSON.parse(String(options.body)).decision);
      return Response.json({ status: 'APPROVED' });
    }
    return Response.json({ items: [], total: 0 });
  });
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(5); });
  expect(location.pathname).toBe('/admin');
  expect(document.body.textContent).toContain('alice@example.com');
  const approve = Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Approve');
  await act(async () => approve!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(5); });
  expect(decisions).toEqual(['APPROVED']);
  expect(document.body.textContent).toContain('No pending requests.');
});
