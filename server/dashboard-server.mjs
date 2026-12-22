// Minimal read-only finance dashboard backend.
// Browser -> this server (access token) -> NI middleware (server-side key, GET only).
// No database, no cache, no background job, no logging of financial values.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { LINES_PATH, MiddlewareError, middlewareGet, readMiddlewareConfig } from '../lib/middleware-client.mjs';

const PAGE_LIMITS = new Set([10, 25, 50, 100]); // per middleware request; the browser pages with `cursor`
const DEFAULT_PAGE_LIMIT = 100;
const RECORD_TYPE_PATTERN = /^[a-z]{1,40}$/; // NetSuite record types, e.g. vendorbill
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9+/_=-]{1,512}$/; // opaque meta.nextCursor from the middleware

function isCalendarDate(value) {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

// Only these query parameters are forwarded, after validation. Confirmed against the live API:
// recordType, fromDate and toDate filter (meta.total changes); cursor pages; limit bounds the page.
export function parseLinesQuery(searchParams) {
  const params = {};
  const limit = searchParams.get('limit');
  params.limit = limit === null ? DEFAULT_PAGE_LIMIT : Number(limit);
  if (!PAGE_LIMITS.has(params.limit)) return { error: 'limit must be one of ' + [...PAGE_LIMITS].join(', ') + '.' };
  const recordType = searchParams.get('recordType');
  if (recordType) {
    if (!RECORD_TYPE_PATTERN.test(recordType)) return { error: 'Invalid recordType.' };
    params.recordType = recordType;
  }
  for (const name of ['fromDate', 'toDate']) {
    const value = searchParams.get(name);
    if (!value) continue;
    if (!isCalendarDate(value)) return { error: name + ' must be a date in YYYY-MM-DD format.' };
    params[name] = value;
  }
  if (params.fromDate && params.toDate && params.fromDate > params.toDate) return { error: 'fromDate must not be after toDate.' };
  const cursor = searchParams.get('cursor');
  if (cursor) {
    if (!CURSOR_PATTERN.test(cursor)) return { error: 'Invalid cursor.' };
    params.cursor = cursor;
  }
  return { params };
}

const STATIC_FILES = {
  '/': { file: new URL('../public/index.html', import.meta.url), type: 'text/html; charset=utf-8' },
  '/app.js': { file: new URL('../public/app.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/analytics.mjs': { file: new URL('../public/analytics.mjs', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/executive.mjs': { file: new URL('../public/executive.mjs', import.meta.url), type: 'text/javascript; charset=utf-8' }
};

// Only fields confirmed on real /api/v1/transactions/lines records are exposed.
// `amount` is signed, in the subsidiary's baseCurrency; `foreignAmount` is in currency.
export function toDashboardRow(line) {
  return {
    lineKey: line.lineKey ?? null,
    transactionId: line.transactionId ?? null, // links expense lines to their bill's vendor (mainline)
    tranDate: line.tranDate ?? null,
    postingPeriod: line.postingPeriod?.name ?? null,
    tranId: line.tranId ?? null,
    recordType: line.recordType ?? null,
    status: line.status?.name ?? null,
    subsidiary: line.subsidiary?.name ?? null,
    accountNumber: line.account?.number ?? null,
    accountName: line.account?.name ?? null,
    accountType: line.account?.type ?? null,
    costCentre: line.costCentre?.name ?? null,           // empty in the middleware today; used to report
    expenseCategory: line.expenseCategory?.name ?? null, // whether IM/IT spend can be isolated
    entity: line.entity?.name ?? null,
    memo: line.memo ?? null,
    currency: line.currency?.name ?? null,
    foreignAmount: line.foreignAmount ?? null,
    baseCurrency: line.baseCurrency ?? null,
    amount: line.amount ?? null,
    cadAmount: line.cadAmount ?? null, // middleware-supplied CAD equivalent (present on expense postings)
    isMainline: line.isMainline ?? null,
    isTaxLine: line.isTaxLine ?? null,
    isSummaryLine: line.isSummaryLine ?? null,
    voided: line.voided ?? null,
    glPosting: line.glPosting ?? null
  };
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function isAuthorized(req, expectedTokenDigest) {
  const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  return Boolean(match) && timingSafeEqual(digest(match[1]), expectedTokenDigest);
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : headers['Content-Type'],
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...headers
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

export function createDashboardHandler(env, { fetchFn = fetch, readStatic = file => readFile(file) } = {}) {
  const config = readMiddlewareConfig(env); // fail fast on missing/unsafe middleware settings
  const token = env.DASHBOARD_ACCESS_TOKEN?.trim();
  if (!token || token.length < 32) {
    throw new Error('Set DASHBOARD_ACCESS_TOKEN (at least 32 characters) as a private secret before starting the dashboard.');
  }
  const expectedTokenDigest = digest(token);

  return async function handle(req, res) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Read-only: only GET is allowed.' }, { Allow: 'GET' });
    const url = new URL(req.url, 'http://dashboard.invalid');

    const asset = STATIC_FILES[url.pathname];
    if (asset) return send(res, 200, await readStatic(asset.file), { 'Content-Type': asset.type });

    if (url.pathname !== '/api/lines') return send(res, 404, { error: 'Not found.' });
    if (!isAuthorized(req, expectedTokenDigest)) {
      return send(res, 401, { error: 'Unauthorized.' }, { 'WWW-Authenticate': 'Bearer' });
    }

    const parsed = parseLinesQuery(url.searchParams);
    if (parsed.error) return send(res, 400, { error: parsed.error });
    const { params } = parsed;

    try {
      const fetchedAt = new Date().toISOString();
      const { httpStatus, payload, totalMs } = await middlewareGet(config, LINES_PATH, params, fetchFn);
      if (!Array.isArray(payload?.data)) return send(res, 502, { error: 'Unexpected middleware response shape.' });
      const rows = payload.data.slice(0, params.limit).map(toDashboardRow);
      const nextCursor = typeof payload.meta?.nextCursor === 'string' && CURSOR_PATTERN.test(payload.meta.nextCursor)
        ? payload.meta.nextCursor : null;
      // Counts and timings only: never financial values.
      console.log(`GET ${LINES_PATH} -> HTTP ${httpStatus}, ${rows.length} lines, ${totalMs} ms`);
      return send(res, 200, {
        total: Number.isFinite(payload.meta?.total) ? payload.meta.total : null,
        hasMore: payload.meta?.hasMore === true && nextCursor !== null,
        nextCursor,
        rows,
        source: {
          method: 'GET',
          path: LINES_PATH,
          query: { ...params, cursor: params.cursor ? '(next page)' : undefined },
          httpStatus,
          fetchedAt,
          middlewareMs: totalMs
        }
      });
    } catch (error) {
      const message = error instanceof MiddlewareError ? error.message : 'Middleware request failed.';
      console.error('Middleware request failed: ' + (error instanceof MiddlewareError ? error.code : 'UNEXPECTED'));
      return send(res, error?.code === 'NETWORK_TIMEOUT' ? 504 : 502, { error: message });
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const handler = createDashboardHandler(process.env);
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 8080);
    http.createServer((req, res) => {
      handler(req, res).catch(() => {
        if (!res.headersSent) send(res, 500, { error: 'Internal error.' });
        else res.destroy();
      });
    }).listen(port, host, () => {
      console.log(`Read-only dashboard listening on http://${host}:${port}`);
      const { CODESPACE_NAME: codespace, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: domain } = process.env;
      if (codespace && domain) {
        console.log(`Private preview: https://${codespace}-${port}.${domain}  (GitHub sign-in required; keep port visibility Private)`);
      }
    });
  } catch (error) {
    console.error('Dashboard not started: ' + error.message);
    process.exitCode = 1;
  }
}
