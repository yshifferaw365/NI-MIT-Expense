// Read-only GET requests from the browser to the dashboard server (never to the middleware directly).
// Identical requests already on their way are shared, never sent twice; 502/503/504 and network errors are retried a
// bounded number of times with a growing pause; a request of an abandoned load is cancelled and never retried.

export class HttpError extends Error { constructor(message, status, body = {}) { super(message); this.status = status; this.body = body; } }
export const isAbort = error => error?.name === 'AbortError';
const abortError = () => new DOMException('Cancelled', 'AbortError');

/**
 * fetchFn: fetch; token(): the access token; retries: attempts after the first; pause(attempt): ms before a retry;
 * onRetry(), onShared(), onCacheHit(): counters for the source line.
 * get(path, params, { signal, group }) → parsed JSON. Requests with a signal are shared only within the same group
 * (the load they belong to), so a cancelled load never hands its answer to the next one.
 */
export function createRequester({ fetchFn = (...a) => fetch(...a), token = () => '', retries = 3, pause = attempt => 1500 * (attempt + 1),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), onRetry = () => {}, onShared = () => {}, onCacheHit = () => {} } = {}) {
  const inflight = new Map();
  async function once(url, signal) {
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      try {
        const response = await fetchFn(url, { method: 'GET', headers: { Authorization: 'Bearer ' + token(), Accept: 'application/json' }, cache: 'no-store', signal });
        status = response.status;
        const body = await response.json().catch(() => ({}));
        if (response.ok) {
          // Answered from the server's few-minute memory copy (the body keeps its original reading time).
          if (response.headers?.get?.('X-Dashboard-Cache') === 'hit') onCacheHit();
          return body;
        }
        if (![502, 503, 504].includes(status) || attempt >= retries) {
          throw new HttpError(status === 401 ? 'The access token was not accepted.' : (body.error || `Request failed (HTTP ${status}).`), status, body);
        }
      } catch (error) {
        if (error instanceof HttpError || isAbort(error)) throw error;
        if (signal?.aborted) throw abortError();
        if (attempt >= retries) throw new HttpError('The dashboard server could not be reached.', 0);
      }
      if (signal?.aborted) throw abortError();
      onRetry();
      await sleep(pause(attempt));
      if (signal?.aborted) throw abortError();
    }
  }
  function get(path, params = {}, { signal = null, group = '' } = {}) {
    const url = path + (Object.keys(params).length ? '?' + new URLSearchParams(params) : '');
    const key = url + '|' + (signal ? group : '');
    if (inflight.has(key)) { onShared(); return inflight.get(key); }
    const job = once(url, signal).finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }
  /** Requests of one group (load) still on their way. */
  const pending = group => [...inflight.keys()].filter(k => k.endsWith('|' + group)).length;
  return { get, pending, size: () => inflight.size };
}
