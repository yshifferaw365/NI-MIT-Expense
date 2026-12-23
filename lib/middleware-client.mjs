// Shared read-only client for the NI middleware.
// Every middleware request in this repository goes through middlewareGet(), so the
// `ni-middleware-key` header is attached in exactly one place and only GET is possible.

export const LINES_PATH = '/api/v1/transactions/lines';

// /api/v1/transactions/lines takes ~9-12 s server-side even for ?limit=10, while the
// service's health route answers in well under a second. The former 15 s cap left too
// little headroom once runner network latency was added, so the default is 60 s.
export const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

export const MAX_PAGE_LIMIT = 100;
// The lines endpoint serves at most 1,000 lines per page (its own cap, confirmed by read-only GET): about 1.3 MB.
// A single transaction document with many lines can be as large. 4 MiB leaves headroom and still stops runaway bodies.
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class MiddlewareError extends Error {
  constructor(code, message, details = {}) {
    super(code + ': ' + message);
    this.name = 'MiddlewareError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function readMiddlewareConfig(env) {
  // Secrets pasted into a settings page often carry a trailing newline; an untrimmed
  // value makes fetch() reject the header before any request is sent.
  const baseUrl = env.MIDDLEWARE_BASE_URL?.trim();
  const apiKey = env.MIDDLEWARE_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    throw new MiddlewareError('CONFIG', 'Missing MIDDLEWARE_BASE_URL or MIDDLEWARE_API_KEY. No request was sent.');
  }
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new MiddlewareError('CONFIG', 'MIDDLEWARE_BASE_URL is not a valid absolute URL. No request was sent.');
  }
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new MiddlewareError('CONFIG', 'Middleware URL must use HTTPS without embedded credentials. No request was sent.');
  }
  if (/[\u0000-\u001f\u007f]/.test(apiKey)) {
    throw new MiddlewareError('CONFIG', 'MIDDLEWARE_API_KEY contains control characters (for example a line break). No request was sent.');
  }
  const rawTimeout = env.MIDDLEWARE_TIMEOUT_MS?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new MiddlewareError('CONFIG', `MIDDLEWARE_TIMEOUT_MS must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}. No request was sent.`);
  }
  return { base, apiKey, timeoutMs };
}

// The endpoint path is absolute, so any path in MIDDLEWARE_BASE_URL is ignored:
// "https://host", "https://host/" and "https://host/api/v1" all reach the same route.
export function buildGetRequest(config, path, params = {}, { signal = null } = {}) {
  if (!path.startsWith('/api/')) {
    throw new MiddlewareError('CONFIG', 'Only /api/ middleware routes may be requested.');
  }
  const url = new URL(path, config.base);
  // An absent value is left out, never sent as the text "undefined" or "null" (which the middleware may ignore).
  for (const [name, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  return {
    url: url.toString(),
    options: {
      method: 'GET',
      headers: { Accept: 'application/json', 'ni-middleware-key': config.apiKey },
      redirect: 'error', // never forward the key to another location
      cache: 'no-store',
      // The timeout, and the browser's request when it is cancelled (a new year or scope was chosen meanwhile).
      signal: signal ? AbortSignal.any([AbortSignal.timeout(config.timeoutMs), signal]) : AbortSignal.timeout(config.timeoutMs)
    }
  };
}

function isTimeout(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError';
}

// Raw network errors are not passed on: they can include internal host names.
function classifyNetworkError(error, timeoutMs, elapsedMs) {
  const details = { elapsedMs };
  if (isTimeout(error)) {
    return new MiddlewareError('NETWORK_TIMEOUT',
      `No complete middleware response within ${timeoutMs / 1000} s. The TCP/TLS connection itself did not fail ` +
      '(that is reported as NETWORK_CONNECT); the endpoint was still processing. Raise MIDDLEWARE_TIMEOUT_MS or ask the ' +
      'middleware owner about endpoint latency.', details);
  }
  const code = error?.cause?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new MiddlewareError('NETWORK_DNS', 'The middleware host name could not be resolved.', details);
  }
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH') {
    return new MiddlewareError('NETWORK_CONNECT', 'A TCP connection to the middleware could not be established. Check firewall, IP allow-list or private network routing.', details);
  }
  if (typeof code === 'string' && (code.startsWith('ERR_TLS') || code.includes('CERT') || code.startsWith('UNABLE_TO'))) {
    return new MiddlewareError('NETWORK_TLS', 'The TLS handshake with the middleware failed. Check the certificate chain and any TLS-inspecting proxy.', details);
  }
  return new MiddlewareError('NETWORK_FAILURE', 'The middleware could not be reached. Check network reachability and TLS configuration.', details);
}

async function readJsonLimited(response) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new MiddlewareError('RESPONSE_TOO_LARGE', 'Response exceeds the 4 MiB safety limit; verify paging before retrying.');
  }
  if (!response.body) throw new MiddlewareError('EMPTY_RESPONSE', 'Middleware returned an empty response body.');
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new MiddlewareError('RESPONSE_TOO_LARGE', 'Response exceeds the 4 MiB safety limit; verify paging before retrying.');
    }
    parts.push(value);
  }
  const buffer = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    buffer.set(part, offset);
    offset += part.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    throw new MiddlewareError('INVALID_JSON', 'Middleware response was not valid JSON.');
  }
}

const SCOPE_PATTERN = /missing scope:\s*([a-z][a-z0-9_-]{0,30}:[a-z][a-z0-9_-]{0,30})/i;
/** The scope a 401/403 names as missing (read from at most 4 KiB of the body), or null. */
async function readMissingScope(response) {
  try {
    const reader = response.body?.getReader();
    if (!reader) return null;
    let text = '';
    while (text.length < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader.cancel().catch(() => {});
    return SCOPE_PATTERN.exec(text)?.[1].toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * The only way this repository talks to the middleware: one HTTPS GET with the key header.
 * Returns the parsed JSON plus timings. Never logs or persists the payload (the dashboard server may keep a
 * compressed copy in its own memory for a few minutes: server/response-cache.mjs).
 * options.signal: aborts the request when the browser no longer waits for it (code CLIENT_GONE).
 */
export async function middlewareGet(config, path, params = {}, fetchFn = fetch, { signal = null } = {}) {
  if (signal?.aborted) throw new MiddlewareError('CLIENT_GONE', 'The browser cancelled the request.');
  const { url, options } = buildGetRequest(config, path, params, { signal });
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let response;
  try {
    response = await fetchFn(url, options);
  } catch (error) {
    if (signal?.aborted) throw new MiddlewareError('CLIENT_GONE', 'The browser cancelled the request.', { elapsedMs: elapsed() });
    throw classifyNetworkError(error, config.timeoutMs, elapsed());
  }
  const headersMs = elapsed();
  if (!response.ok) {
    // Of a 401/403 body only the name of a missing scope is kept (e.g. budget:read); the rest is discarded unread.
    const denied = response.status === 401 || response.status === 403;
    const missingScope = denied ? await readMissingScope(response) : null;
    if (!denied) await response.body?.cancel().catch(() => {});
    const hint = missingScope ? ` The key is not permitted to call this endpoint (missing scope: ${missingScope}).`
      : response.status === 401 || response.status === 403 ? ' The key was rejected: verify it is the read-only key with transaction:read scope.'
        : '';
    throw new MiddlewareError('HTTP_' + response.status, `Middleware returned HTTP ${response.status}. No records returned.${hint}`, { httpStatus: response.status, elapsedMs: headersMs, missingScope });
  }
  let payload;
  try {
    payload = await readJsonLimited(response);
  } catch (error) {
    if (error instanceof MiddlewareError) throw error;
    if (signal?.aborted) throw new MiddlewareError('CLIENT_GONE', 'The browser cancelled the request.', { elapsedMs: elapsed() });
    throw classifyNetworkError(error, config.timeoutMs, elapsed());
  }
  return { httpStatus: response.status, payload, headersMs, totalMs: elapsed() };
}
