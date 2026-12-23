// Minimal read-only finance dashboard backend.
// Browser -> this server (access token) -> NI middleware (server-side key, GET only).
// No database, no files written, no background job, no logging of financial values. Recent middleware answers are
// kept compressed in this process's memory for a few minutes (server/response-cache.mjs); a restart empties it.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gzip as gzipCb, gunzipSync } from 'node:zlib';
import { CACHE_TTL_MS, CHAIN_GRACE_MS, chainKey, createResponseCache, linesTtl, pageKey } from './response-cache.mjs';
import { LINES_PATH, MiddlewareError, middlewareGet, readMiddlewareConfig } from '../lib/middleware-client.mjs';
import { MONTH_PATTERN, createDiscovery, isoToday } from './account-discovery.mjs';
import { BUDGET_LINES_PATH, BUDGET_SCOPE, normalizeBudgetLines } from '../lib/budget-source.mjs';

// Per middleware request; the browser pages with `cursor`. 1000 is the middleware's own maximum (larger values are capped
// to it), so a closed month is read in half the requests of 500-line pages.
const PAGE_LIMITS = new Set([10, 25, 50, 100, 250, 500, 1000]);
const DEFAULT_PAGE_LIMIT = 100;
const RECORD_TYPE_PATTERN = /^[a-z]{1,40}$/; // NetSuite record types, e.g. vendorbill
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9+/_=-]{1,512}$/; // opaque meta.nextCursor from the middleware
const ACCOUNT_LIST_PATTERN = /^\d{3,8}(,\d{3,8}){0,29}$/; // GL account numbers, comma separated (confirmed filter)
const ACCOUNT_ID_LIST_PATTERN = /^\d{1,12}(,\d{1,12}){0,49}$/; // NetSuite account internal ids, comma separated (confirmed filter)
const TRANSACTION_LIST_PATTERN = /^\d{1,12}(,\d{1,12}){0,99}$/; // NetSuite internal ids, comma separated
const TRANSACTIONS_PATH = '/api/v1/transactions';
const BUDGET_PATH = '/api/v1/budget';
// A natural-account (chart of accounts) endpoint, checked for availability only. Today it answers 404, so the
// dashboard discovers natural accounts from GL lines instead (server/account-discovery.mjs).
const NATURAL_ACCOUNTS_PATH = '/api/v1/accounts';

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
  const accountNumber = searchParams.get('accountNumber');
  if (accountNumber) {
    if (!ACCOUNT_LIST_PATTERN.test(accountNumber)) return { error: 'accountNumber must be one or more GL account numbers, comma separated.' };
    params.accountNumber = accountNumber;
  }
  // Natural accounts by NetSuite internal id: the scope discovered from the GL (confirmed filter).
  const accountId = searchParams.get('accountId');
  if (accountId) {
    if (!ACCOUNT_ID_LIST_PATTERN.test(accountId)) return { error: 'accountId must be 1 to 50 NetSuite account internal ids, comma separated.' };
    params.accountId = accountId;
  }
  // All GL lines of up to 100 transactions (drill-down to the full source document; confirmed filter).
  const transactionId = searchParams.get('transactionId');
  if (transactionId) {
    if (!TRANSACTION_LIST_PATTERN.test(transactionId)) return { error: 'transactionId must be 1 to 100 NetSuite internal ids, comma separated.' };
    params.transactionId = transactionId;
  }
  return { params };
}

// Settlement and commitment fields of up to 20 documents (one middleware GET /api/v1/transactions/:id each).
const DOCUMENT_LIST_PATTERN = /^\d{1,12}(,\d{1,12}){0,19}$/;
// Two at a time: three concurrent document reads next to the line pages drew repeated HTTP 502s from the middleware.
const DOCUMENT_CONCURRENCY = 2;
// The middleware answers 502/503/504 intermittently under load: such per-document failures are retried with a longer
// backoff (the same document often succeeds a few seconds later). The browser asks again later for any still failing.
const TRANSIENT_CODES = new Set(['HTTP_502', 'HTTP_503', 'HTTP_504', 'NETWORK_TIMEOUT', 'NETWORK_FAILURE', 'NETWORK_CONNECT']);
const DOCUMENT_RETRY_DELAYS_MS = [1000, 3000, 6000];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function getDocumentWithRetry(config, id, fetchFn, signal = null) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await middlewareGet(config, `${TRANSACTIONS_PATH}/${id}`, {}, fetchFn, { signal });
    } catch (error) {
      const transient = error instanceof MiddlewareError && TRANSIENT_CODES.has(error.code) && !signal?.aborted;
      if (!transient || attempt >= DOCUMENT_RETRY_DELAYS_MS.length) { if (error && typeof error === 'object') error.attempts = attempt + 1; throw error; }
      await sleep(DOCUMENT_RETRY_DELAYS_MS[attempt]);
    }
  }
}
export function parseDocumentsQuery(searchParams) {
  const ids = searchParams.get('transactionId');
  if (!ids || !DOCUMENT_LIST_PATTERN.test(ids)) return { error: 'transactionId must be 1 to 20 NetSuite internal ids, comma separated.' };
  return { ids: [...new Set(ids.split(','))] };
}

const numberOrNull = value => {
  if (value === '' || value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};
const magnitude = value => { const n = numberOrNull(value); return n === null ? null : Math.abs(n); };
const flagOrNull = value => (value === 'T' ? true : value === 'F' ? false : null);
// NetSuite raw body dates are MM/DD/YYYY. The format is confirmed per document against the ISO tranDate of the
// same record before any raw date is used, so a different account date preference can never be misread.
function rawDate(value) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(typeof value === 'string' ? value : '');
  if (!m) return null;
  const iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return isCalendarDate(iso) ? iso : null;
}
const text = (value, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

// Whitelisted settlement fields only: no names of creators or approvers, no addresses, no line memos or entities.
export function toDocument(data) {
  const f = data?.fields && typeof data.fields === 'object' ? data.fields : {};
  const datesVerified = Boolean(data?.tranDate) && rawDate(f.trandate) === data.tranDate;
  const recordType = data?.recordType ?? null;
  const lines = Array.isArray(data?.lines) ? data.lines : [];
  return {
    transactionId: data?.transactionId ?? null,
    tranId: data?.tranId ?? null,
    recordType,
    status: data?.status?.name ?? null,
    statusCode: typeof f.status === 'string' ? f.status.slice(0, 8) : null,
    approvalStatus: data?.approvalStatus?.name ?? null,
    tranDate: data?.tranDate ?? null,
    dueDate: data?.dueDate ?? null,
    closeDate: datesVerified ? rawDate(f.closedate) : null,
    datesVerified,
    currency: data?.currency?.name ?? null,
    exchangeRate: numberOrNull(f.exchangerate) ?? numberOrNull(data?.exchangeRate),
    // Transaction currency. NetSuite stores an AP document total with the payable sign; magnitudes are returned.
    total: magnitude(f.foreigntotal),
    amountPaid: numberOrNull(f.foreignamountpaid),
    amountUnpaid: numberOrNull(f.foreignamountunpaid),
    amountPaidNotPosted: numberOrNull(f.foreignamountpaidnopost),
    // Subsidiary base currency.
    baseTotal: magnitude(f.total),
    // NetSuite returns a PO's total and unbilled amount with the same (credit) sign: only the magnitude is meaningful.
    amountUnbilled: recordType === 'purchaseorder' ? magnitude(f.amountunbilled) : null,
    daysOverdue: numberOrNull(f.daysoverduesearch),
    paymentHold: flagOrNull(f.paymenthold),
    contract: recordType === 'purchaseorder'
      ? { code: text(f.custbody_ns_po_contract_code, 80), title: text(f.custbody_ns_po_contract_title), type: text(f.custbody_ns_po_contract_type, 80) }
      : null,
    lineCount: numberOrNull(data?.lineCount) ?? lines.length,
    lines: lines.slice(0, 1000).map(l => ({
      lineKey: l?.lineKey ?? null,
      accountNumber: l?.account?.number ?? null,
      accountType: l?.account?.type ?? null,
      mainline: l?.isMainline === true,
      tax: l?.isTaxLine === true,
      closed: l?.isClosed === true,
      amount: numberOrNull(l?.amount),
      cadAmount: numberOrNull(l?.cadAmount),
      baseCurrency: l?.baseCurrency ?? null
    }))
  };
}

// Transaction headers, used only to attribute a vendor (entity) to bill and PO lines.
export function parseTransactionsQuery(searchParams) {
  const ids = searchParams.get('transactionId');
  if (!ids || !TRANSACTION_LIST_PATTERN.test(ids)) return { error: 'transactionId must be 1 to 100 NetSuite internal ids, comma separated.' };
  return { params: { limit: 100, transactionId: ids } };
}

const STATIC_FILES = {
  '/': { file: new URL('../public/index.html', import.meta.url), type: 'text/html; charset=utf-8' },
  '/app.js': { file: new URL('../public/app.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/analytics.mjs': { file: new URL('../public/analytics.mjs', import.meta.url), type: 'text/javascript; charset=utf-8' },
  '/executive.mjs': { file: new URL('../public/executive.mjs', import.meta.url), type: 'text/javascript; charset=utf-8' },
  // NI-MIT IT Budget & Transaction Dashboard
  '/it': { file: new URL('../public/it/index.html', import.meta.url), type: 'text/html; charset=utf-8' },
  '/it/': { file: new URL('../public/it/index.html', import.meta.url), type: 'text/html; charset=utf-8' },
  ...Object.fromEntries(['app', 'model', 'mapping', 'charts', 'ui', 'views', 'drill', 'workbook', 'report', 'payments', 'evidence', 'accounts', 'scope', 'budget', 'nav', 'requests'].map(name => [
    `/it/${name}.mjs`, { file: new URL(`../public/it/${name}.mjs`, import.meta.url), type: 'text/javascript; charset=utf-8' }
  ]))
};

// Segment values such as "----" mean "none" in the source.
const segment = value => (typeof value?.name === 'string' && !/^-+$/.test(value.name.trim()) ? value.name : null);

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
    accountId: line.account?.id ?? null,     // NetSuite internal id: checked against the approved natural-account ids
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
    glPosting: line.glPosting ?? null,
    isClosed: line.isClosed ?? null,
    lineSequence: Number.isFinite(line.lineSequence) ? line.lineSequence : null,
    accountingLineType: typeof line.accountingLineType === 'string' ? line.accountingLineType : null,
    item: segment(line.item),               // NetSuite item on bill and PO lines (an expense item per GL account)
    quantity: Number.isFinite(line.quantity) ? line.quantity : null,
    rate: Number.isFinite(line.rate) ? line.rate : null,
    restriction: segment(line.restriction),
    project: segment(line.project),
    region: segment(line.region),
    location: segment(line.location),
    lastModifiedDate: typeof line.lastModifiedDate === 'string' ? line.lastModifiedDate : null,
    // Ledger integrity, computed here so raw debit/credit/glAmount never leave the server:
    // a posting line's amount equals its GL amount and its debit minus credit.
    ledgerCheck: line.glPosting === true && typeof line.amount === 'number'
      ? line.amount === line.glAmount && Math.abs((line.debit ?? 0) - (line.credit ?? 0) - line.amount) < 0.005
      : null
  };
}

export function toTransactionHeader(header) {
  return {
    transactionId: header.transactionId ?? null,
    tranId: header.tranId ?? null,
    recordType: header.recordType ?? null,
    tranDate: header.tranDate ?? null,
    type: header.type?.name ?? null,
    postingPeriod: header.postingPeriod?.name ?? null,
    status: header.status?.name ?? null,
    approvalStatus: header.approvalStatus?.name ?? null,
    entity: header.entity?.name ?? null,
    subsidiary: header.subsidiary?.name ?? null,
    memo: typeof header.memo === 'string' ? header.memo : null, // states a journal's purpose (e.g. correction, allocation)
    currency: header.currency?.name ?? null,
    exchangeRate: Number.isFinite(header.exchangeRate) ? header.exchangeRate : null,
    foreignTotal: Number.isFinite(header.foreignTotal) ? header.foreignTotal : null,
    dueDate: header.dueDate ?? null,
    posting: header.posting ?? null,
    voided: header.voided ?? null,
    isReversal: header.isReversal ?? null
  };
}

const BUDGET_PAGE = 100, BUDGET_MAX_PAGES = 50;
/**
 * Reads every budget line of a span, page by page. The date filter is sent as fromDate/toDate; if the endpoint rejects
 * it (HTTP 400) the lines are read without it. Either way each line is kept or dropped by its own period dates (client).
 */
async function readBudgetLines(config, { fromDate, toDate }, fetchFn) {
  const fetchedAt = new Date().toISOString();
  let requests = 0, filtersApplied = true, cursor = null, complete = true, total = null;
  const raw = [];
  for (let page = 0; ; page += 1) {
    if (page >= BUDGET_MAX_PAGES) { complete = false; break; }
    const params = { limit: BUDGET_PAGE, ...(filtersApplied ? { fromDate, toDate } : {}), ...(cursor ? { cursor } : {}) };
    let payload;
    try {
      requests += 1;
      ({ payload } = await middlewareGet(config, BUDGET_LINES_PATH, params, fetchFn));
    } catch (error) {
      if (error?.httpStatus === 400 && filtersApplied && page === 0) { filtersApplied = false; page = -1; continue; }
      throw error;
    }
    if (!Array.isArray(payload?.data)) {
      // Field names only (never values), so the response contract can be confirmed.
      throw new MiddlewareError('UNEXPECTED_SHAPE', `Unexpected budget response shape (top-level fields: ${Object.keys(payload ?? {}).slice(0, 12).join(', ') || 'none'}).`);
    }
    raw.push(...payload.data);
    if (total === null && Number.isFinite(payload.meta?.total)) total = payload.meta.total;
    const next = typeof payload.meta?.nextCursor === 'string' && CURSOR_PATTERN.test(payload.meta.nextCursor) ? payload.meta.nextCursor : null;
    if (payload.meta?.hasMore !== true || !next) { if (payload.meta?.hasMore === true) complete = false; break; }
    cursor = next;
  }
  const { rows, excluded, fieldsUsed } = normalizeBudgetLines(raw);
  if (total !== null && raw.length !== total) complete = false;
  return {
    fromDate, toDate, rows, excluded, excludedCount: excluded.reduce((n, e) => n + e.count, 0), fieldsUsed, received: raw.length, total, complete,
    filtersApplied, requests, fetchedAt,
    source: { method: 'GET', path: BUDGET_LINES_PATH, scope: BUDGET_SCOPE, basis: filtersApplied ? 'Budget lines for the span (fromDate/toDate), normalized by field name' : 'All budget lines (the endpoint rejected a date filter), kept by their own period dates' }
  };
}

// Reports whether a middleware source can be read with this key. Status only: no data is returned.
async function checkSource(config, path, fetchFn, scope = 'budget:read') {
  const checkedAt = new Date().toISOString();
  try {
    const { httpStatus } = await middlewareGet(config, path, { limit: 1 }, fetchFn);
    console.log(`GET ${path} -> HTTP ${httpStatus} (availability check)`);
    return { path, available: true, httpStatus, checkedAt, reason: 'Readable with this key; dashboard integration is pending confirmation of its fields.' };
  } catch (error) {
    const httpStatus = error?.httpStatus ?? null;
    console.log(`GET ${path} -> ${error?.code ?? 'ERROR'} (availability check)`);
    const reason = httpStatus === 403 ? `Not authorized for this API key (${error?.missingScope ? `missing scope ${error.missingScope}` : `requires the ${scope} scope`}).`
      : httpStatus === 404 ? 'Endpoint not found on the middleware.'
        : 'Unavailable: ' + (error?.code ?? 'request failed') + '.';
    return { path, available: false, httpStatus, checkedAt, reason, missingScope: error?.missingScope ?? null };
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function isAuthorized(req, expectedTokenDigest) {
  const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  return Boolean(match) && timingSafeEqual(digest(match[1]), expectedTokenDigest);
}

const gzip = promisify(gzipCb);
const COMPRESS_MIN_BYTES = 1024;
const acceptsGzip = res => /\bgzip\b/.test(res.req?.headers?.['accept-encoding'] ?? '');
const baseHeaders = (contentType, headers) => ({
  'Content-Type': contentType,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  ...headers
});
/** Sends JSON (or a static body), gzip-compressed when the browser accepts it and the body is not tiny. */
async function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const raw = Buffer.from(isJson ? JSON.stringify(body) : body);
  if (raw.length >= COMPRESS_MIN_BYTES && acceptsGzip(res)) {
    const packed = await gzip(raw, { level: 5 });
    if (res.destroyed) return;
    res.writeHead(status, baseHeaders(isJson ? 'application/json; charset=utf-8' : headers['Content-Type'], { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }));
    return res.end(packed);
  }
  res.writeHead(status, baseHeaders(isJson ? 'application/json; charset=utf-8' : headers['Content-Type'], { ...headers, Vary: 'Accept-Encoding' }));
  res.end(raw);
}
/** Sends an answer kept compressed in the response cache, decompressing it for a browser without gzip. */
function sendPacked(res, packed, headers = {}) {
  const gz = acceptsGzip(res);
  res.writeHead(200, baseHeaders('application/json; charset=utf-8', { ...headers, ...(gz ? { 'Content-Encoding': 'gzip' } : {}), Vary: 'Accept-Encoding' }));
  res.end(gz ? packed : gunzipSync(packed));
}

export function createDashboardHandler(env, { fetchFn = fetch, readStatic = file => readFile(file) } = {}) {
  const config = readMiddlewareConfig(env); // fail fast on missing/unsafe middleware settings
  const token = env.DASHBOARD_ACCESS_TOKEN?.trim();
  if (!token || token.length < 32) {
    throw new Error('Set DASHBOARD_ACCESS_TOKEN (at least 32 characters) as a private secret before starting the dashboard.');
  }
  const expectedTokenDigest = digest(token);
  const discovery = createDiscovery();
  // Recent middleware answers, compressed, in this process's memory only (DASHBOARD_RESPONSE_CACHE=off disables it).
  const cacheOn = env.DASHBOARD_RESPONSE_CACHE !== 'off';
  const cache = createResponseCache({ maxWeight: Number(env.DASHBOARD_RESPONSE_CACHE_MB || 64) * 1024 * 1024 });
  const packedFor = async body => gzip(Buffer.from(JSON.stringify(body)), { level: 5 });
  // Static files: revalidated by ETag (no financial data), compressed once per content version.
  const staticPacked = new Map();
  const budgetCache = new Map(); // from|to → { at, result }: budget lines (normalized), 10 minutes; failures are not kept
  let sourcesCache = null; const SOURCES_TTL_MS = 10 * 60 * 1000; // availability statuses only

  return async function handle(req, res) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Read-only: only GET is allowed.' }, { Allow: 'GET' });
    const url = new URL(req.url, 'http://dashboard.invalid');

    const asset = STATIC_FILES[url.pathname];
    if (asset) {
      const content = Buffer.from(await readStatic(asset.file));
      const etag = '"' + createHash('sha256').update(content).digest('base64url').slice(0, 27) + '"';
      const headers = { 'Content-Type': asset.type, 'Cache-Control': 'no-cache', ETag: etag };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, baseHeaders(asset.type, headers)); return res.end(); }
      if (!acceptsGzip(res) || content.length < COMPRESS_MIN_BYTES) return send(res, 200, content, headers);
      let packed = staticPacked.get(asset.file.href);
      if (packed?.etag !== etag) { packed = { etag, body: await gzip(content, { level: 9 }) }; staticPacked.set(asset.file.href, packed); }
      res.writeHead(200, baseHeaders(asset.type, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }));
      return res.end(packed.body);
    }

    if (!['/api/lines', '/api/transactions', '/api/documents', '/api/sources', '/api/meta', '/api/accounts', '/api/periods', '/api/periods/count', '/api/budget'].includes(url.pathname)) return send(res, 404, { error: 'Not found.' });
    if (!isAuthorized(req, expectedTokenDigest)) {
      return send(res, 401, { error: 'Unauthorized.' }, { 'WWW-Authenticate': 'Bearer' });
    }
    // When the browser cancels a request (another year or scope was chosen), the middleware request is cancelled too.
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    const signal = gone.signal;
    const refresh = url.searchParams.get('refresh') === '1';

    if (url.pathname === '/api/meta') {
      return send(res, 200, {
        readOnly: true,
        environment: env.CODESPACE_NAME ? 'GitHub Codespaces (private preview)' : 'Local server',
        user: env.GITHUB_USER || null,
        // Optional deployment setting: the NetSuite parent (name path) used as the scope until a user chooses one.
        scopeRoot: env.NATURAL_ACCOUNT_SCOPE_ROOT?.trim() || null,
        serverTime: new Date().toISOString()
      });
    }
    if (url.pathname === '/api/sources') {
      // Availability checks only (HTTP status, no records): kept 10 minutes so reconnecting does not ask again.
      if (!sourcesCache || Date.now() - sourcesCache.at > SOURCES_TTL_MS || url.searchParams.get('refresh') === '1') {
        const [budget, naturalAccounts] = await Promise.all([checkSource(config, BUDGET_PATH, fetchFn), checkSource(config, NATURAL_ACCOUNTS_PATH, fetchFn, 'account read')]);
        sourcesCache = { at: Date.now(), body: { budget, naturalAccounts } };
      }
      return send(res, 200, sourcesCache.body);
    }
    // Natural accounts with GL lines in one month: id, number, name path, type and line counts. Never amounts.
    if (url.pathname === '/api/accounts') {
      const month = url.searchParams.get('month') ?? '';
      const today = isoToday();
      if (!MONTH_PATTERN.test(month) || month > today.slice(0, 7)) return send(res, 400, { error: 'month must be YYYY-MM, not in the future.' });
      try {
        const startMonth = Number(url.searchParams.get('startMonth') ?? 4);
        const result = await discovery.month(config, month, { refresh: url.searchParams.get('refresh') === '1', fetchFn, today, startMonth: Number.isInteger(startMonth) && startMonth >= 1 && startMonth <= 12 ? startMonth : 4 });
        console.log(`GET ${LINES_PATH} (account discovery ${month}) -> ${result.cached ? 'cached' : `${result.requests} requests`}, ${result.accounts.length} accounts, ${result.lines} lines${result.complete ? '' : ' (incomplete)'}`);
        return send(res, 200, { ...result, source: { method: 'GET', path: LINES_PATH, basis: 'Distinct GL accounts on the month’s lines (all record types and subsidiaries)' } });
      } catch (error) {
        const message = error instanceof MiddlewareError ? error.message : 'Middleware request failed.';
        console.error('Account discovery failed: ' + (error instanceof MiddlewareError ? error.code : 'UNEXPECTED'));
        return send(res, error?.code === 'NETWORK_TIMEOUT' ? 504 : 502, { error: message });
      }
    }
    // Years that hold GL lines (fiscal or calendar basis), listed quickly; each year's line count separately.
    if (url.pathname === '/api/periods' || url.pathname === '/api/periods/count') {
      const startMonth = Number(url.searchParams.get('startMonth') ?? 4);
      if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) return send(res, 400, { error: 'startMonth must be 1 to 12.' });
      const refresh = url.searchParams.get('refresh') === '1';
      try {
        if (url.pathname === '/api/periods') {
          const result = await discovery.periods(config, { startMonth, refresh, fetchFn });
          console.log(`GET ${LINES_PATH} (year listing) -> ${result.cached ? 'cached' : `${result.requests} count requests`}, ${result.years.length} years`);
          return send(res, 200, { ...result, source: { method: 'GET', path: LINES_PATH, basis: 'meta.total line counts; the oldest year with lines is found by counting upward' } });
        }
        const fy = Number(url.searchParams.get('fy'));
        if (!Number.isInteger(fy)) return send(res, 400, { error: 'fy must be a year.' });
        const result = await discovery.yearCount(config, fy, { startMonth, refresh, fetchFn });
        console.log(`GET ${LINES_PATH} (year count) -> ${result.cached ? 'cached' : `${result.ms} ms`}`);
        return send(res, 200, { ...result, source: { method: 'GET', path: LINES_PATH, basis: 'meta.total of the year’s GL lines' } });
      } catch (error) {
        const message = error instanceof MiddlewareError ? error.message : 'Middleware request failed.';
        console.error('Year discovery failed: ' + (error instanceof MiddlewareError ? error.code : 'UNEXPECTED'));
        return send(res, error?.code === 'INPUT' ? 400 : error?.code === 'NETWORK_TIMEOUT' ? 504 : 502, { error: message, code: error instanceof MiddlewareError ? error.code : 'UNEXPECTED' });
      }
    }
    // Approved budget lines for a date span (read-only GET /api/v1/budget/lines, scope budget:read). Lines are
    // normalized strictly (lib/budget-source.mjs); without the scope the 403 is passed on with the missing scope's name.
    if (url.pathname === '/api/budget') {
      const fromDate = url.searchParams.get('fromDate') ?? '', toDate = url.searchParams.get('toDate') ?? '';
      if (!isCalendarDate(fromDate) || !isCalendarDate(toDate) || fromDate > toDate) return send(res, 400, { error: 'fromDate and toDate must be dates (YYYY-MM-DD), fromDate first.' });
      const key = fromDate + '|' + toDate;
      const hit = budgetCache.get(key);
      if (url.searchParams.get('refresh') !== '1' && hit && Date.now() - hit.at < 10 * 60 * 1000) return send(res, 200, { ...hit.result, cached: true });
      try {
        const result = await readBudgetLines(config, { fromDate, toDate }, fetchFn);
        budgetCache.set(key, { at: Date.now(), result });
        console.log(`GET ${BUDGET_LINES_PATH} -> ${result.requests} requests, ${result.rows.length} budget lines read, ${result.excludedCount} excluded${result.complete ? '' : ' (incomplete)'}`);
        return send(res, 200, { ...result, cached: false });
      } catch (error) {
        const code = error instanceof MiddlewareError ? error.code : 'UNEXPECTED';
        console.error(`GET ${BUDGET_LINES_PATH} -> ${code}`);
        const status = error?.httpStatus === 403 || error?.httpStatus === 401 ? 403 : code === 'NETWORK_TIMEOUT' ? 504 : 502;
        return send(res, status, {
          error: status === 403 ? `The middleware refuses the dashboard key for ${BUDGET_LINES_PATH} (HTTP ${error.httpStatus}${error.missingScope ? `, missing scope ${error.missingScope}` : ''}).` : (error instanceof MiddlewareError ? error.message : 'Middleware request failed.'),
          code, httpStatus: error?.httpStatus ?? null, missingScope: error?.missingScope ?? null, requiredScope: BUDGET_SCOPE, path: BUDGET_LINES_PATH
        });
      }
    }
    if (url.pathname === '/api/documents') {
      const parsedDocs = parseDocumentsQuery(url.searchParams);
      if (parsedDocs.error) return send(res, 400, { error: parsedDocs.error });
      let fetchedAt = new Date().toISOString();
      const rows = [];
      // Documents read in the last minutes are reused (errors never are); the oldest reading time is reported.
      const todo = [];
      let reused = 0;
      for (const id of parsedDocs.ids) {
        const hit = cacheOn && !refresh ? cache.get('doc|' + id) : null;
        if (hit) { rows.push(hit.value.row); reused += 1; if (hit.value.fetchedAt < fetchedAt) fetchedAt = hit.value.fetchedAt; } else todo.push(id);
      }
      const readAt = new Date().toISOString();
      let next = 0, totalMs = 0;
      const worker = async () => {
        while (next < todo.length && !signal.aborted) {
          const id = todo[next++];
          try {
            const result = await getDocumentWithRetry(config, id, fetchFn, signal);
            totalMs = Math.max(totalMs, result.totalMs ?? 0);
            if (!result.payload?.data || typeof result.payload.data !== 'object') { rows.push({ transactionId: id, error: 'Unexpected middleware response shape.' }); continue; }
            const row = toDocument(result.payload.data);
            rows.push(row);
            if (cacheOn) cache.set('doc|' + id, { row, fetchedAt: readAt }, { ttlMs: CACHE_TTL_MS.documents, weight: 600 });
          } catch (error) {
            rows.push({ transactionId: id, error: error instanceof MiddlewareError ? error.code : 'Request failed', httpStatus: error?.httpStatus ?? null, attempts: error?.attempts ?? 1 });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(DOCUMENT_CONCURRENCY, todo.length) }, worker));
      if (signal.aborted) { console.log(`GET ${TRANSACTIONS_PATH}/:id x${parsedDocs.ids.length} -> cancelled by the browser`); return; }
      const failedRows = rows.filter(r => r.error), failed = failedRows.length;
      const codes = Object.entries(failedRows.reduce((m, r) => ({ ...m, [r.error]: (m[r.error] ?? 0) + 1 }), {})).map(([code, n]) => `${code}×${n}`).join(', ');
      console.log(`GET ${TRANSACTIONS_PATH}/:id x${parsedDocs.ids.length} -> ${parsedDocs.ids.length - failed} documents${reused ? ` (${reused} from memory)` : ''}, ${failed} failed${codes ? ` (${codes})` : ''}, slowest ${totalMs} ms`);
      return send(res, 200, { rows, source: { method: 'GET', path: TRANSACTIONS_PATH + '/:id', fetchedAt, middlewareMs: totalMs, cached: reused } }, reused ? { 'X-Dashboard-Cache': reused === parsedDocs.ids.length ? 'hit' : 'partial' } : {});
    }
    if (url.pathname === '/api/transactions') {
      const parsedIds = parseTransactionsQuery(url.searchParams);
      if (parsedIds.error) return send(res, 400, { error: parsedIds.error });
      const key = 'headers|' + [...new Set(parsedIds.params.transactionId.split(','))].sort().join(',');
      const hit = cacheOn && !refresh ? cache.get(key) : null;
      if (hit) { console.log(`GET ${TRANSACTIONS_PATH} -> from memory`); return sendPacked(res, hit.value, { 'X-Dashboard-Cache': 'hit' }); }
      try {
        const fetchedAt = new Date().toISOString();
        const { httpStatus, payload, totalMs } = await middlewareGet(config, TRANSACTIONS_PATH, parsedIds.params, fetchFn, { signal });
        if (!Array.isArray(payload?.data)) return send(res, 502, { error: 'Unexpected middleware response shape.' });
        const rows = payload.data.slice(0, 100).map(toTransactionHeader);
        console.log(`GET ${TRANSACTIONS_PATH} -> HTTP ${httpStatus}, ${rows.length} headers, ${totalMs} ms`);
        const body = { rows, source: { method: 'GET', path: TRANSACTIONS_PATH, httpStatus, fetchedAt, middlewareMs: totalMs } };
        if (!cacheOn) return send(res, 200, body);
        const packed = await packedFor(body);
        cache.set(key, packed, { ttlMs: CACHE_TTL_MS.headers, weight: packed.length });
        return sendPacked(res, packed, { 'X-Dashboard-Cache': 'miss' });
      } catch (error) {
        if (error?.code === 'CLIENT_GONE') return;
        const message = error instanceof MiddlewareError ? error.message : 'Middleware request failed.';
        console.error('Middleware request failed: ' + (error instanceof MiddlewareError ? error.code : 'UNEXPECTED'));
        return send(res, error?.code === 'NETWORK_TIMEOUT' ? 504 : 502, { error: message });
      }
    }

    const parsed = parseLinesQuery(url.searchParams);
    if (parsed.error) return send(res, 400, { error: parsed.error });
    const { params } = parsed;
    // GL line pages: a chain (the query without its cursor) is reused whole or read again whole, never mixed.
    const ttl = cacheOn ? linesTtl(params, isoToday()) : 0;
    const key = pageKey(params);
    if (ttl && !refresh) {
      const hit = cache.get(key, { minRemainingMs: params.cursor ? 0 : Math.min(CHAIN_GRACE_MS, ttl / 2) });
      if (hit) { console.log(`GET ${LINES_PATH} -> from memory`); return sendPacked(res, hit.value, { 'X-Dashboard-Cache': 'hit' }); }
    }
    if (ttl && !params.cursor) { const chain = chainKey(params); cache.deleteWhere(k => k.startsWith('lines|' + chain + '|')); }

    try {
      const fetchedAt = new Date().toISOString();
      const { httpStatus, payload, totalMs } = await middlewareGet(config, LINES_PATH, params, fetchFn, { signal });
      if (!Array.isArray(payload?.data)) return send(res, 502, { error: 'Unexpected middleware response shape.' });
      const rows = payload.data.slice(0, params.limit).map(toDashboardRow);
      const nextCursor = typeof payload.meta?.nextCursor === 'string' && CURSOR_PATTERN.test(payload.meta.nextCursor)
        ? payload.meta.nextCursor : null;
      // Counts and timings only: never financial values.
      console.log(`GET ${LINES_PATH} -> HTTP ${httpStatus}, ${rows.length} lines, ${totalMs} ms`);
      const body = {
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
      };
      if (!ttl) return send(res, 200, body);
      const packed = await packedFor(body);
      // Later pages expire with the chain's first page, so a chain read from memory is complete in memory.
      const first = params.cursor ? null : true;
      const chainFirst = first ? null : cache.peek(pageKey({ ...params, cursor: undefined }));
      cache.set(key, packed, { ttlMs: ttl, weight: packed.length, expiresAt: chainFirst?.expiresAt ?? null });
      return sendPacked(res, packed, { 'X-Dashboard-Cache': 'miss' });
    } catch (error) {
      if (error?.code === 'CLIENT_GONE') { console.log(`GET ${LINES_PATH} -> cancelled by the browser`); return; }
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
