// Natural-account discovery from the general ledger: read-only, metadata only.
//
// The middleware has no chart-of-accounts, Natural Account report or parent-account filter (read-only GET probes:
// every accounts / natural-account / reports path answers 404, and /api/v1/transactions/lines filters by exact
// accountNumber or accountId only). What every GL line does carry is its account {id, number, name, type}, where name
// is NetSuite's full hierarchy path. So the natural accounts, their names and their parent-child structure are
// discovered by reading the GL lines of a period and keeping only the distinct accounts. Nothing is typed by hand.
//
// What leaves this module: account id, number, name path, type and line counts. Never amounts, memos, vendors or
// any other line field. The in-memory cache holds the same metadata only and is cleared on restart.
import { LINES_PATH, MiddlewareError, middlewareGet } from '../lib/middleware-client.mjs';

export const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const PAGE = 1000; // the middleware's maximum page: half the requests of 500-line pages
const WINDOWS_PER_MONTH = 2; // date windows read in parallel within one month (the middleware answers 502 under heavier load)
const MAX_PAGES_PER_WINDOW = 120; // 60,000 lines; beyond that a month is reported incomplete, never guessed
const CURSOR_PATTERN = /^[A-Za-z0-9+/_=-]{1,512}$/;
const TRANSIENT = new Set(['HTTP_502', 'HTTP_503', 'HTTP_504', 'NETWORK_TIMEOUT', 'NETWORK_FAILURE', 'NETWORK_CONNECT']);
const RETRY_DELAYS_MS = [800, 2000, 5000];
const CLOSED_MONTH_TTL_MS = 12 * 60 * 60 * 1000;
const OPEN_MONTH_TTL_MS = 10 * 60 * 1000;
const PERIODS_TTL_MS = 6 * 60 * 60 * 1000;
const CLOSED_YEAR_TTL_MS = 7 * 24 * 60 * 60 * 1000; // months and counts of years that have ended
const MAX_YEARS_BACK = 12;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pad = n => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const isoToday = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

async function getWithRetry(config, params, fetchFn, stats) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      stats.requests += 1;
      return await middlewareGet(config, LINES_PATH, params, fetchFn);
    } catch (error) {
      const transient = error instanceof MiddlewareError && TRANSIENT.has(error.code);
      if (!transient || attempt >= RETRY_DELAYS_MS.length) throw error;
      stats.retries += 1;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** The month split into date windows (read in parallel), capped at today. Empty for a future month. */
export function monthWindows(month, today) {
  const [, y, m] = MONTH_PATTERN.exec(month).map(Number);
  const end = lastDay(y, m);
  const size = Math.ceil(end / WINDOWS_PER_MONTH);
  const windows = [];
  for (let start = 1; start <= end; start += size) {
    const from = `${y}-${pad(m)}-${pad(start)}`;
    const to = `${y}-${pad(m)}-${pad(Math.min(end, start + size - 1))}`;
    if (from > today) break;
    windows.push({ from, to: to > today ? today : to });
  }
  return windows;
}

const text = value => (typeof value === 'string' || typeof value === 'number') && String(value).trim() ? String(value).trim().slice(0, 300) : null;
/** The account of one GL line, as metadata. Lines without an account id are counted but not listed. */
export function accountOf(line) {
  const a = line?.account;
  if (!a || typeof a !== 'object') return null;
  const id = text(a.id);
  if (!id || !/^\d{1,12}$/.test(id)) return null;
  return { id, number: text(a.number), name: text(a.name), type: text(a.type) };
}

async function scanWindow(config, window, fetchFn, accounts, stats) {
  let cursor = null, expected = null, scanned = 0, pages = 0, complete = true;
  for (;;) {
    const params = { limit: PAGE, fromDate: window.from, toDate: window.to };
    if (cursor) params.cursor = cursor;
    const { payload } = await getWithRetry(config, params, fetchFn, stats);
    if (!Array.isArray(payload?.data)) throw new MiddlewareError('SHAPE', 'Unexpected middleware response shape.');
    pages += 1;
    if (expected === null && Number.isFinite(payload.meta?.total)) expected = payload.meta.total;
    for (const line of payload.data) {
      scanned += 1;
      const a = accountOf(line);
      if (!a) { stats.withoutAccount += 1; continue; }
      const entry = accounts.get(a.id);
      if (entry) {
        entry.lines += 1;
        if (!entry.number && a.number) entry.number = a.number;
        if (!entry.type && a.type) entry.type = a.type;
      } else accounts.set(a.id, { ...a, lines: 1 });
    }
    const next = typeof payload.meta?.nextCursor === 'string' && CURSOR_PATTERN.test(payload.meta.nextCursor) ? payload.meta.nextCursor : null;
    if (payload.meta?.hasMore !== true || !next) {
      if (payload.meta?.hasMore === true) complete = false; // more pages announced but no usable cursor
      break;
    }
    if (pages >= MAX_PAGES_PER_WINDOW) { complete = false; break; }
    cursor = next;
  }
  return { ...window, expected, scanned, pages, complete: complete && (expected === null || expected === scanned) };
}

/**
 * Every account with at least one GL line dated in the month (all record types, all subsidiaries), with line counts.
 * complete is true only when every window was read to its end and the lines read equal the middleware's meta.total.
 */
export async function discoverMonth(config, month, { fetchFn = fetch, today = isoToday() } = {}) {
  if (!MONTH_PATTERN.test(month)) throw new MiddlewareError('INPUT', 'month must be YYYY-MM.');
  const windows = monthWindows(month, today);
  const accounts = new Map();
  const stats = { requests: 0, retries: 0, withoutAccount: 0 };
  const results = await Promise.all(windows.map(w => scanWindow(config, w, fetchFn, accounts, stats)));
  const lines = results.reduce((t, r) => t + r.scanned, 0);
  const expected = results.every(r => r.expected !== null) ? results.reduce((t, r) => t + r.expected, 0) : null;
  return {
    month,
    from: windows[0]?.from ?? null,
    to: windows.at(-1)?.to ?? null,
    accounts: [...accounts.values()].sort((a, b) => String(a.number ?? '~').localeCompare(String(b.number ?? '~')) || a.id.localeCompare(b.id)),
    lines, expected, withoutAccount: stats.withoutAccount,
    complete: results.every(r => r.complete),
    windows: results.map(({ from, to, expected: e, scanned, pages, complete }) => ({ from, to, expected: e, scanned, pages, complete })),
    requests: stats.requests, retries: stats.retries,
    fetchedAt: new Date().toISOString()
  };
}

/** GL line count for a date range, optionally for a list of account internal ids (meta.total only; no lines kept). */
export async function countLines(config, { fromDate, toDate, accountId = null }, { fetchFn = fetch, stats = { requests: 0, retries: 0 } } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(toDate ?? '')) throw new MiddlewareError('INPUT', 'A line count needs fromDate and toDate.');
  const params = { limit: 1, fromDate, toDate };
  if (accountId) params.accountId = accountId;
  const { payload } = await getWithRetry(config, params, fetchFn, stats);
  return Number.isFinite(payload?.meta?.total) ? payload.meta.total : null;
}

/** The date span of a year (fiscal or calendar), capped at today. fy is named by its first calendar year. */
export function yearSpan(fy, startMonth, today) {
  const endY = startMonth === 1 ? fy : fy + 1, endM = startMonth === 1 ? 12 : startMonth - 1;
  const to = `${endY}-${pad(endM)}-${pad(lastDay(endY, endM))}`;
  return { from: `${fy}-${pad(startMonth)}-01`, to: to > today ? today : to };
}
const checkStart = startMonth => {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) throw new MiddlewareError('INPUT', 'startMonth must be 1 to 12.');
};
export const currentYearOf = (today, startMonth) => { const [ty, tm] = today.split('-').map(Number); return tm >= startMonth ? ty : ty - 1; };

/**
 * The years that hold GL lines, newest first, without counting the large years: the oldest year with lines is found by
 * counting upward from twelve years back (old years are small and quick), and every year from it to the current one is
 * listed. Counting a large year can take most of a minute, so each year's count is a separate request (countYear).
 */
export async function discoverPeriods(config, { startMonth = 4, fetchFn = fetch, today = isoToday(), known = new Map() } = {}) {
  checkStart(startMonth);
  const stats = { requests: 0, retries: 0 };
  const currentFy = currentYearOf(today, startMonth);
  const counts = new Map(known);
  let oldest = currentFy;
  for (let fy = currentFy - MAX_YEARS_BACK + 1; fy < currentFy; fy += 1) {
    const { from, to } = yearSpan(fy, startMonth, today);
    const lines = counts.has(fy) ? counts.get(fy) : await countLines(config, { fromDate: from, toDate: to }, { fetchFn, stats });
    counts.set(fy, lines);
    if (lines > 0) { oldest = fy; break; }
  }
  const years = [];
  for (let fy = currentFy; fy >= oldest; fy -= 1) years.push({ fy, ...yearSpan(fy, startMonth, today), lines: counts.has(fy) ? counts.get(fy) : null });
  return { startMonth, currentFy, oldestFy: oldest, years, requests: stats.requests, retries: stats.retries, fetchedAt: new Date().toISOString() };
}

/** GL line count of one year (meta.total only). */
export async function countYear(config, fy, { startMonth = 4, fetchFn = fetch, today = isoToday() } = {}) {
  checkStart(startMonth);
  if (!Number.isInteger(fy) || fy < 1990 || fy > currentYearOf(today, startMonth)) throw new MiddlewareError('INPUT', 'fy must be a year that has started.');
  const stats = { requests: 0, retries: 0 };
  const span = yearSpan(fy, startMonth, today);
  const t = Date.now();
  const lines = await countLines(config, { fromDate: span.from, toDate: span.to }, { fetchFn, stats });
  return { fy, startMonth, ...span, lines, ms: Date.now() - t, requests: stats.requests, retries: stats.retries, fetchedAt: new Date().toISOString() };
}

/**
 * Discovery with an in-memory cache of the metadata above (never amounts): a closed month is re-read after 12 hours,
 * the current month after 10 minutes, and refresh re-reads at once. Concurrent requests for the same month share one scan.
 */
export function createDiscovery({ now = () => Date.now() } = {}) {
  const months = new Map(), periods = new Map(), years = new Map(), inflight = new Map();
  const fresh = (entry, ttl) => entry && now() - entry.at < ttl;
  async function once(key, run) {
    if (inflight.has(key)) return inflight.get(key);
    const p = run().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }
  // A closed month of a closed year rarely changes: kept for days, so a past year's GL pages are not read again.
  const monthTtl = (month, today, startMonth = 4) => (month >= today.slice(0, 7) ? OPEN_MONTH_TTL_MS
    : Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) < (currentYearOf(today, startMonth) * 12 + startMonth) ? CLOSED_YEAR_TTL_MS : CLOSED_MONTH_TTL_MS);
  const yearKey = (startMonth, fy) => startMonth + '|' + fy;
  const yearTtl = (fy, today, startMonth) => (fy >= currentYearOf(today, startMonth) ? OPEN_MONTH_TTL_MS : CLOSED_YEAR_TTL_MS);
  return {
    async month(config, month, { refresh = false, fetchFn = fetch, today = isoToday(now()), startMonth = 4 } = {}) {
      const ttl = monthTtl(month, today, startMonth);
      const hit = months.get(month);
      if (!refresh && fresh(hit, ttl)) return { ...hit.result, cached: true, cachedAgeMs: now() - hit.at };
      const result = await once('m:' + month, () => discoverMonth(config, month, { fetchFn, today }));
      if (result.complete) months.set(month, { at: now(), result }); // an incomplete scan is never cached
      return { ...result, cached: false, cachedAgeMs: 0 };
    },
    async periods(config, { startMonth = 4, refresh = false, fetchFn = fetch, today = isoToday(now()) } = {}) {
      const key = startMonth + '|' + today;
      const hit = periods.get(key);
      const known = new Map();
      for (const [k, v] of years) if (k.startsWith(startMonth + '|') && fresh(v, yearTtl(v.result.fy, today, startMonth))) known.set(v.result.fy, v.result.lines);
      const result = !refresh && fresh(hit, PERIODS_TTL_MS) ? { ...hit.result, cached: true }
        : await once('p:' + key, () => discoverPeriods(config, { startMonth, fetchFn, today, known: refresh ? new Map() : known })).then(r => { periods.set(key, { at: now(), result: r }); return { ...r, cached: false }; });
      // Counts read since the listing (countYear) are filled in.
      return { ...result, years: result.years.map(y => (y.lines === null && known.has(y.fy) ? { ...y, lines: known.get(y.fy) } : y)) };
    },
    async yearCount(config, fy, { startMonth = 4, refresh = false, fetchFn = fetch, today = isoToday(now()) } = {}) {
      const key = yearKey(startMonth, fy);
      const hit = years.get(key);
      if (!refresh && fresh(hit, yearTtl(fy, today, startMonth))) return { ...hit.result, cached: true };
      const result = await once('y:' + key, () => countYear(config, fy, { startMonth, fetchFn, today }));
      years.set(key, { at: now(), result }); // a failed count throws and is not cached
      return { ...result, cached: false };
    }
  };
}
