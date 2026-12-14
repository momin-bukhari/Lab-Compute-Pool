import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JobSummary } from '../api/types';
import { JobsPage } from './JobsPage';

const olderJobId = 'aaaaaaaa-1111-4111-8111-111111111111';
const job: JobSummary = {
  job_id: olderJobId, status: 'FAILED', image: 'alpine:3', command: ['sh', '-c', 'exit 1'],
  cpu: 1, memory_mb: 512, timeout_s: 300, attempt_count: 1, max_attempts: 3,
  submitted_at: '2026-12-02T00:00:00Z', started_at: null, finished_at: '2026-12-02T00:01:00Z', worker_id: null,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let requests: URLSearchParams[];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path, 'http://localhost');
    if (url.pathname.endsWith('/catalog/workers')) return Response.json({ items: [], total: 0 });

    requests.push(url.searchParams);
    const offset = Number(url.searchParams.get('offset'));
    const search = url.searchParams.get('search');
    if (search === 'aaaa') return Response.json({ items: [job], total: 1, limit: 50, offset });
    if (search) return Response.json({ items: [], total: 0, limit: 50, offset });
    const items = offset === 0
      ? Array.from({ length: 50 }, (_, index) => ({ ...job, job_id: `${index}-new-job` }))
      : [job];
    return Response.json({ items, total: 51, limit: 50, offset });
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, null, createElement(JobsPage)),
  )));
  await advance(1);
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function advance(ms: number) {
  return act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function searchFor(value: string) {
  const input = container.querySelector<HTMLInputElement>('#job-search')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function click(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label)!;
  act(() => button.click());
}

it('debounces the server query, resets the page and preserves the status filter', async () => {
  click('Failed');
  await advance(1);
  click('Next');
  await advance(1);
  expect(requests.at(-1)?.get('offset')).toBe('50');
  expect(container.textContent).toContain('Showing 51–51 of 51');
  const requestCount = requests.length;

  searchFor(' A');
  await advance(150);
  searchFor(' AAAA ');
  await advance(299);
  expect(requests).toHaveLength(requestCount);
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Searching jobs');

  await advance(1);
  await advance(1);
  expect(requests).toHaveLength(requestCount + 1);
  expect(Object.fromEntries(requests.at(-1)!)).toEqual({ limit: '50', offset: '0', status: 'FAILED', search: 'aaaa' });
  expect(container.querySelector(`a[href="/jobs/${olderJobId}"]`)).not.toBeNull();
  expect(container.textContent).toContain('Showing 1–1 of 1');
  expect(container.querySelector('nav[aria-label="Job pages"]')).toBeNull();
});

it('shows empty results and restores unfiltered pagination when the search is cleared', async () => {
  searchFor('missing');
  await advance(300);
  await advance(1);
  expect(container.textContent).toContain('No jobs match this filter.');
  expect(container.textContent).toContain('Showing 0–0 of 0');

  searchFor('');
  await advance(1);
  expect(container.textContent).toContain('Showing 1–50 of 51');
  expect(container.querySelector('nav[aria-label="Job pages"]')).not.toBeNull();
});
