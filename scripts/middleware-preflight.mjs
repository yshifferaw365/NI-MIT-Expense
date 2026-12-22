import { pathToFileURL } from 'node:url';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_LINES_PATH = '/api/v1/transactions/lines';

export function buildMiddlewareRequest(env) {
  const { MIDDLEWARE_BASE_URL: baseUrl, MIDDLEWARE_API_KEY: key, MIDDLEWARE_PAGE_QUERY: pageQuery } = env;
  if (!baseUrl || !key || !pageQuery) {
    throw new Error('Missing MIDDLEWARE_BASE_URL, MIDDLEWARE_API_KEY, or MIDDLEWARE_PAGE_QUERY. No request was sent.');
  }
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new Error('Middleware URL must use HTTPS without embedded credentials.');
  }
  if (!pageQuery.startsWith('?') || pageQuery.length < 3) {
    throw new Error('MIDDLEWARE_PAGE_QUERY must be an API-documented, bounded page query starting with ?.');
  }
  const url = new URL(DEFAULT_LINES_PATH, base);
  url.search = pageQuery;
  return {
    url: url.toString(),
    options: {
      method: 'GET',
      headers: { Accept: 'application/json', 'ni-middleware-key': key },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000)
    }
  };
}

async function readJsonLimited(response) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    throw new Error('Response exceeds 1 MiB safety limit; verify paging before retrying.');
  }
  if (!response.body) throw new Error('Middleware returned an empty response body.');
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('Response exceeds 1 MiB safety limit; verify paging before retrying.');
    }
    parts.push(value);
  }
  const buffer = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    buffer.set(part, offset);
    offset += part.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(buffer));
}

export function summarizeShape(payload) {
  const candidates = [
    payload,
    payload?.data,
    payload?.items,
    payload?.lines,
    payload?.records,
    payload?.results,
    payload?.data?.items,
    payload?.data?.lines,
    payload?.data?.records,
    payload?.data?.results
  ];
  const rows = candidates.find(Array.isArray);
  return {
    recordsInReturnedPage: rows ? rows.length : null,
    firstRecordFields: rows?.[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]).sort() : [],
    topLevelFields: payload && !Array.isArray(payload) && typeof payload === 'object'
      ? Object.keys(payload).sort() : []
  };
}

export async function probeMiddleware(env, fetchFn = fetch) {
  const { url, options } = buildMiddlewareRequest(env);
  let response;
  try {
    response = await fetchFn(url, options);
  } catch (error) {
    // Do not include raw network errors: they may include internal endpoints.
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('NETWORK_TIMEOUT: GitHub runner received no middleware response within 15 seconds. Check private network/firewall/VPN routing and API responsiveness.');
    }
    const code = error?.cause?.code;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      throw new Error('NETWORK_DNS: GitHub runner could not resolve the middleware host.');
    }
    if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
      throw new Error('NETWORK_CONNECT: GitHub runner could not establish a middleware connection. Check private network/firewall/VPN routing.');
    }
    throw new Error('NETWORK_FAILURE: Middleware could not be reached from the GitHub runner. Check network reachability and TLS configuration.');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Middleware returned HTTP ' + response.status + '. Verify read-only transaction:read scope. No records returned.');
    }
    throw new Error('Middleware returned HTTP ' + response.status + '. No records returned.');
  }
  const payload = await readJsonLimited(response);
  return { httpStatus: response.status, ...summarizeShape(payload) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  probeMiddleware(process.env)
    .then(result => {
      console.log(JSON.stringify(result, null, 2));
      if (result.recordsInReturnedPage === null) {
        console.error('Response structure is not recognized; inspect the API schema before building the dashboard.');
        process.exitCode = 1;
      }
    })
    .catch(error => {
      console.error('Preflight failed: ' + error.message);
      process.exitCode = 1;
    });
}
