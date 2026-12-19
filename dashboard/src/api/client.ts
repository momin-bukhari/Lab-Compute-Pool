import type { ApiErrorDetail } from './types';

/**
 * The HTTP client for the Lab Compute Pool API.
 *
 * Everything the dashboard sends goes through here, which is what makes three
 * behaviours uniform rather than repeated at each call site:
 *
 *   - the bearer token is attached and read from one place,
 *   - the server's error envelope is turned into one typed exception,
 *   - a 401 anywhere clears the stored token and sends the browser to the sign
 *     in page, because a session that the server has rejected must not keep
 *     looking authenticated in the UI.
 */

/** Use the hosted API origin when configured, or the local proxy by default. */
const configuredBase = import.meta.env.VITE_API_BASE_URL?.trim();
export const API_BASE = configuredBase?.replace(/\/+$/, '') || '/api';

/** Key under which the access token is kept in `localStorage`. */
export const TOKEN_STORAGE_KEY = 'labpool.access_token';

/**
 * Event dispatched when the server rejects the stored token.
 *
 * The auth provider listens for it and drops the session, which unmounts the
 * protected routes and lets the router send the browser to `/login`.
 */
export const UNAUTHORIZED_EVENT = 'labpool:unauthorized';

/**
 * An error carrying the server's error envelope.
 *
 * `status` and `code` are what a component branches on. `message` is the
 * server's own wording, shown verbatim when there is nothing better to say:
 * the API's messages are written to be read by a student, and paraphrasing
 * them would only lose precision.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: ApiErrorDetail[];

  constructor(status: number, code: string, message: string, details: ApiErrorDetail[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** True when the failure is about one specific field of a form. */
  get isValidation(): boolean {
    return this.status === 400;
  }

  /** The message for one field, or undefined when the field is not at fault. */
  detailFor(field: string): string | undefined {
    return this.details.find((detail) => detail.field === field)?.message;
  }
}

/** Reads the stored access token, or null when there is none. */
export function getStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    // A browser with storage disabled (private mode, strict policy) must still
    // be able to use the dashboard, just without persistence across reloads.
    return null;
  }
}

/** Stores the access token. */
export function storeToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Not being able to persist the token is not worth failing a login over.
  }
}

/** Removes the stored access token. */
export function clearStoredToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Nothing to do: the token is already unreachable.
  }
}

/** Options accepted by `apiFetch`, on top of the standard `RequestInit`. */
export interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  /** Send FormData directly and encode other bodies as JSON. */
  body?: unknown;
  /** The access token to present. Falls back to the stored one. */
  token?: string | null;
  /** Sent as-is when set, bypassing the JSON envelope. */
  accept?: string;
}

/**
 * Performs an API request and returns the parsed response body.
 *
 * @throws {ApiError} for any response outside the 2xx range.
 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { body, token, accept, headers, ...rest } = options;

  const effectiveToken = token ?? getStoredToken();

  const requestHeaders = new Headers(headers);
  requestHeaders.set('Accept', accept ?? 'application/json');

  if (effectiveToken) {
    requestHeaders.set('Authorization', `Bearer ${effectiveToken}`);
  }

  let payload: string | FormData | undefined;
  if (body instanceof FormData) {
    // The browser adds the multipart boundary along with the content type.
    payload = body;
  } else if (body !== undefined) {
    requestHeaders.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }

  const response = await fetch(`${API_BASE}${path}`, {
    ...rest,
    headers: requestHeaders,
    ...(payload === undefined ? {} : { body: payload }),
  });

  if (!response.ok) {
    throw await readApiError(response, effectiveToken);
  }

  // 204 No Content is the answer to a cancel and to a logout.
  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

/**
 * Turns a failed response into an `ApiError`.
 *
 * The API always answers with the same envelope, so the body can be trusted.
 * A body that does not parse (a proxy error page, for instance) still has to
 * become an exception rather than a crash, so the fallback keeps the status
 * code and a generic message.
 *
 * Exported because the SSE reader bypasses `apiFetch` and has to produce the
 * same error type for a failed stream handshake.
 */
export async function readApiError(response: Response, token: string | null): Promise<ApiError> {
  let code = 'UNKNOWN';
  let message = `The request failed with status ${response.status}`;
  let details: ApiErrorDetail[] = [];

  try {
    const body = (await response.json()) as {
      code?: string;
      message?: string;
      details?: ApiErrorDetail[];
    };
    if (typeof body.code === 'string') {
      code = body.code;
    }
    if (typeof body.message === 'string') {
      message = body.message;
    }
    if (Array.isArray(body.details)) {
      details = body.details;
    }
  } catch {
    // The body was not the documented envelope. Keep the generic message.
  }

  if (response.status === 401 && token === getStoredToken()) {
    // The session is gone as far as the server is concerned. Clear it here so
    // no other request keeps presenting a token the API has rejected.
    clearStoredToken();
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }

  return new ApiError(response.status, code, message, details);
}
