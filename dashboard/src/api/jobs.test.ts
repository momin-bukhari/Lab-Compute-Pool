import { afterEach, expect, it, vi } from 'vitest';
import { API_BASE, clearStoredToken, storeToken } from './client';
import { submitJob } from './jobs';

afterEach(() => {
  clearStoredToken();
  vi.unstubAllGlobals();
});

const input = { image: 'alpine:3', cpu: 1, memory_mb: 512, timeout_s: 120, command: ['sh', 'main.sh'] };

it('posts authenticated multipart data and uses only the returned archive ID in the job', async () => {
  storeToken('session');
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ archive_id: 'upload' }))
    .mockResolvedValueOnce(Response.json({ job_id: 'job' }));
  vi.stubGlobal('fetch', fetch);
  const archive = new File(['data'], 'example.zip');
  await submitJob({ ...input, archive }, 'session');

  const [url, upload] = fetch.mock.calls[0]!;
  expect(url).toBe(API_BASE + '/jobs/archives');
  expect(upload.headers.get('Authorization')).toBe('Bearer session');
  expect(upload.headers.has('Content-Type')).toBe(false);
  expect(upload.body.get('archive')).toBe(archive);
  const [jobUrl, job] = fetch.mock.calls[1]!;
  expect(jobUrl).toBe(API_BASE + '/jobs');
  expect(JSON.parse(job.body)).toEqual({ ...input, archive_id: 'upload' });
});

it('stops before job creation when the session changes during upload', async () => {
  storeToken('session');
  const fetch = vi.fn(async () => {
    storeToken('other');
    return Response.json({ archive_id: 'upload' });
  });
  vi.stubGlobal('fetch', fetch);
  await expect(submitJob({ ...input, archive: new File(['data'], 'example.zip') }, 'session')).rejects.toThrow('Session changed');
  expect(fetch).toHaveBeenCalledTimes(1);
});
