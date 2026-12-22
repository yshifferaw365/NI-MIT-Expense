import { pathToFileURL } from 'node:url';
import { LINES_PATH, MAX_PAGE_LIMIT, MiddlewareError, buildGetRequest, middlewareGet, readMiddlewareConfig } from '../lib/middleware-client.mjs';

// MIDDLEWARE_PAGE_QUERY must be a bounded page query such as "?limit=10"
// (optionally with a documented filter, e.g. "?limit=10&recordType=vendorbill").
export function parsePageQuery(pageQuery) {
  const query = pageQuery?.trim();
  if (!query || !query.startsWith('?') || query.length < 3) {
    throw new MiddlewareError('CONFIG', 'MIDDLEWARE_PAGE_QUERY must be a bounded page query starting with ?, for example ?limit=10. No request was sent.');
  }
  const params = Object.fromEntries(new URLSearchParams(query.slice(1)));
  const limit = Number(params.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new MiddlewareError('CONFIG', `MIDDLEWARE_PAGE_QUERY must include limit between 1 and ${MAX_PAGE_LIMIT}. No request was sent.`);
  }
  return params;
}

export function buildMiddlewareRequest(env) {
  const config = readMiddlewareConfig(env);
  return buildGetRequest(config, LINES_PATH, parsePageQuery(env.MIDDLEWARE_PAGE_QUERY));
}

function fieldPaths(record, prefix = '') {
  return Object.entries(record).flatMap(([key, value]) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? fieldPaths(value, prefix + key + '.')
      : [prefix + key]);
}

// Field names and counts only: never financial values.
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
    firstRecordFields: rows?.[0] && typeof rows[0] === 'object' ? fieldPaths(rows[0]).sort() : [],
    topLevelFields: payload && !Array.isArray(payload) && typeof payload === 'object'
      ? Object.keys(payload).sort() : []
  };
}

export async function probeMiddleware(env, fetchFn = fetch) {
  const config = readMiddlewareConfig(env);
  const params = parsePageQuery(env.MIDDLEWARE_PAGE_QUERY);
  const { httpStatus, payload, headersMs, totalMs } = await middlewareGet(config, LINES_PATH, params, fetchFn);
  return {
    httpStatus,
    requestPath: LINES_PATH, // host deliberately omitted
    timeoutMs: config.timeoutMs,
    responseHeadersMs: headersMs,
    totalMs,
    ...summarizeShape(payload)
  };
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
      const elapsed = Number.isFinite(error?.elapsedMs) ? ` (after ${error.elapsedMs} ms)` : '';
      console.error('Preflight failed' + elapsed + ': ' + (error instanceof MiddlewareError ? error.message : 'unexpected ' + (error?.name ?? 'error') + '.'));
      process.exitCode = 1;
    });
}
