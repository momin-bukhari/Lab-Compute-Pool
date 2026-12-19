import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getStoredToken } from './client';
import type {
  JobDetailResponse,
  JobListResponse,
  JobStatus,
  SubmitJobResponse,
} from './types';

/**
 * Job data access.
 *
 * This module owns everything the dashboard needs to know about jobs: the
 * transport calls, and the TanStack Query hooks that wrap them.
 *
 * Keeping the two together is deliberate. A hook is a cache policy for a
 * request, and splitting them would put the policy (when to refetch, what the
 * cache key is, what invalidates it) in a different file from the request it
 * describes, which is where the two drift apart.
 */

/** How often the job list refreshes while something is still in flight. */
export const POLL_INTERVAL_MS = 3_000;

/** Filters accepted by the job list. */
export interface ListJobsParams {
  limit?: number;
  offset?: number;
  status?: JobStatus;
  search?: string;
}

/**
 * Lists jobs.
 *
 * @param params paging and optional status and job ID filters.
 */
export async function listJobs(params: ListJobsParams = {}, signal?: AbortSignal): Promise<JobListResponse> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) {
    query.set('limit', String(params.limit));
  }
  if (params.offset !== undefined) {
    query.set('offset', String(params.offset));
  }
  if (params.status !== undefined) {
    query.set('status', params.status);
  }
  if (params.search) {
    query.set('search', params.search);
  }

  const suffix = query.toString();
  return apiFetch<JobListResponse>(`/jobs${suffix ? `?${suffix}` : ''}`, { signal: signal ?? null });
}

/** Reads one job with its attempt history. */
export async function getJob(jobId: string): Promise<JobDetailResponse> {
  return apiFetch<JobDetailResponse>(`/jobs/${encodeURIComponent(jobId)}`);
}

/** The body of a job submission. */
export interface SubmitJobInput {
  archive?: File;
  image: string;
  command: string[];
  cpu: number;
  memory_mb: number;
  timeout_s: number;
}

/** Submits a job. */
export async function submitJob(input: SubmitJobInput, token: string | null): Promise<SubmitJobResponse> {
  if (!token || token !== getStoredToken()) throw new Error('Session changed before submission');
  const { archive, ...body } = input;
  if (!archive) return apiFetch<SubmitJobResponse>('/jobs', { method: 'POST', body, token });

  const multipart = new FormData();
  multipart.append('archive', archive);
  const upload = await apiFetch<{ archive_id: string }>('/jobs/archives', {
    method: 'POST', body: multipart, token,
  });
  if (token !== getStoredToken()) throw new Error('Session changed during upload');
  return apiFetch<SubmitJobResponse>('/jobs', {
    method: 'POST', body: { ...body, archive_id: upload.archive_id }, token,
  });
}

/**
 * Cancels a queued job.
 *
 * The API answers 409 for a job that has already started, which is surfaced to
 * the caller as an `ApiError` rather than as a generic failure.
 */
export async function cancelJob(jobId: string): Promise<void> {
  await apiFetch<void>(`/jobs/${jobId}/cancel`, { method: 'POST' });
}

/**
 * The job list, kept fresh while something is running.
 *
 * The list polls every three seconds only while it contains a queued or a
 * running job. A list of finished jobs is static, so continuing to poll it
 * would spend the rate limit for nothing.
 */
export function useJobsQuery(params: ListJobsParams = {}, enabled = true) {
  return useQuery({
    queryKey: ['jobs', params],
    queryFn: ({ signal }) => listJobs(params, signal),
    enabled,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) {
        return false;
      }
      const inFlight = data.items.some(
        (job) => job.status === 'QUEUED' || job.status === 'RUNNING',
      );
      return inFlight ? POLL_INTERVAL_MS : false;
    },
  });
}

/**
 * The number of jobs waiting for a machine.
 *
 * The top bar shows this, so it is fetched as its own query with a page size
 * of one: the count comes from the `total` field, and the row itself is never
 * rendered.
 */
export function useQueueDepthQuery() {
  return useQuery({
    queryKey: ['jobs', 'queue-depth'],
    queryFn: () => listJobs({ status: 'QUEUED', limit: 1 }),
    refetchInterval: POLL_INTERVAL_MS,
  });
}

/**
 * One job and its attempt history.
 *
 * The job is polled while it is queued or running, because the status, the
 * attempt count and the attempts table all change underneath the reader.
 */
export function useJobQuery(jobId: string) {
  return useQuery({
    queryKey: ['job', jobId],
    queryFn: () => getJob(jobId),
    enabled: Boolean(jobId),
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) {
        return false;
      }
      return data.status === 'QUEUED' || data.status === 'RUNNING' ? POLL_INTERVAL_MS : false;
    },
  });
}

/** Submits a job and moves the browser to the new job's page. */
export function useSubmitJobMutation(sessionToken: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: SubmitJobInput) => submitJob(input, sessionToken),
    onSuccess: () => {
      if (sessionToken !== getStoredToken()) return;
      // The list and the queue depth both changed, so both are stale.
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
}

/**
 * Cancels a job.
 *
 * The job's own detail is invalidated on success because the status, the
 * finished timestamp and the failure reason all change.
 */
export function useCancelJobMutation(jobId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => cancelJob(jobId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['job', jobId] });
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
}

/**
 * Whether a session token is present.
 *
 * The hooks use it to avoid firing a request that would only be rejected.
 */
export function hasSession(): boolean {
  return getStoredToken() !== null;
}
