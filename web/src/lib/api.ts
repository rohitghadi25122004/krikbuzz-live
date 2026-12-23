import { ApiFailure } from '../contracts.ts';

let token: string | null = null;
let onUnauthorized: () => void = () => {};

export function setToken(value: string | null): void { token = value; }
export function setUnauthorizedHandler(fn: () => void): void { onUnauthorized = fn; }

export interface ApiOptions { method?: string; body?: unknown }

/** Like api(), and also says whether the service worker answered from its offline copy. */
export async function apiWithSource<T>(path: string, { method = 'GET', body }: ApiOptions = {}): Promise<{ data: T; cached: boolean }> {
  const sent = token;
  const headers: Record<string, string> = {};
  if (sent) headers.Authorization = `Bearer ${sent}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  let data: unknown;
  try {
    res = await fetch(path, {
      method, headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    data = text ? JSON.parse(text) : null;
  } catch (err) {
    if (err instanceof SyntaxError) throw new ApiFailure(502, 'bad_response', 'The server sent an answer we could not read. Try again.');
    throw new ApiFailure(0, 'network', 'Could not reach the server. Check your connection and try again.');
  }
  if (!res.ok) {
    const { error, code } = (data ?? {}) as { error?: string; code?: string };
    // Only when this very token was refused: a slow old request must not sign out a newer session.
    if (res.status === 401 && sent && sent === token) onUnauthorized();
    const failure = new ApiFailure(res.status, code ?? 'unknown', error ?? 'Something went wrong. Try again.');
    throw Object.assign(failure, { retryAfter: res.headers.get('Retry-After') });
  }
  return { data: data as T, cached: res.headers.get('X-From-Cache') === '1' };
}

export async function api<T>(path: string, options?: ApiOptions): Promise<T> {
  return (await apiWithSource<T>(path, options)).data;
}
