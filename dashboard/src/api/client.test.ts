import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  [undefined, '/api'],
  ['   ', '/api'],
  [' https://demo-api.example.invalid/// ', 'https://demo-api.example.invalid'],
])('uses the same base for REST and logs with VITE_API_BASE_URL=%s', async (configured, base) => {
  vi.stubEnv('VITE_API_BASE_URL', configured);
  vi.resetModules();

  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(new Response('event: job-finished\ndata: {}\n\n'));
  vi.stubGlobal('fetch', fetch);

  const { apiFetch } = await import('./client');
  const { streamJobEvents } = await import('./sse');
  await apiFetch('/catalog/images', { token: 'test-token' });

  const stream = streamJobEvents('test-job', 'test-token', new AbortController().signal);
  await expect(stream.next()).resolves.toMatchObject({ value: { type: 'job-finished' } });
  await stream.return(undefined);

  expect(fetch).toHaveBeenNthCalledWith(1, `${base}/catalog/images`, expect.anything());
  expect(fetch).toHaveBeenNthCalledWith(2, `${base}/jobs/test-job/logs`, expect.anything());
});
