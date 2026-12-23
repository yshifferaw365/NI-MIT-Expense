import test from 'node:test';
import assert from 'node:assert/strict';
import { accountOf, countYear, createDiscovery, discoverMonth, discoverPeriods, monthWindows } from '../server/account-discovery.mjs';
import { readMiddlewareConfig } from '../lib/middleware-client.mjs';

// Synthetic only: the middleware is a function in this file; every account, name and amount is invented.
const config = readMiddlewareConfig({ MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret' });
const ROOT = 'Synthetic Expense : Synthetic Technology';
const acct = (id, number, leaf, type = 'Expense') => ({ id, number, name: `${ROOT} : ${leaf}`, type });
const glLine = (k, account, extra = {}) => ({
  lineKey: 'L' + k, transactionId: 'T' + k, account, amount: 1234.56, cadAmount: 1234.56, memo: 'synthetic memo', entity: { id: '1', name: 'Synthetic vendor' }, ...extra
});

/** A fake middleware: the lines of each date window, paged by cursor. Records every request. */
function fakeMiddleware(linesFor, { pageSize = 2, total = null, fail = null } = {}) {
  const calls = [];
  const fetchFn = async (url, options) => {
    const u = new URL(url);
    calls.push({ method: options?.method ?? 'GET', params: Object.fromEntries(u.searchParams) });
    if (fail) { const r = fail(u, calls.length); if (r) return r; }
    const all = linesFor(u.searchParams.get('fromDate'), u.searchParams.get('toDate'), u.searchParams);
    const start = Number(u.searchParams.get('cursor') ?? 0);
    const limit = Math.min(Number(u.searchParams.get('limit')), pageSize);
    const page = all.slice(start, start + limit);
    const hasMore = start + limit < all.length;
    return Response.json({ data: page, meta: { total: total ?? all.length, hasMore, nextCursor: hasMore ? String(start + limit) : null } });
  };
  return { fetchFn, calls };
}

test('month windows split the month and stop at today', () => {
  assert.deepEqual(monthWindows('2026-11', '2026-12-23'), [{ from: '2026-11-01', to: '2026-11-15' }, { from: '2026-11-16', to: '2026-11-30' }]);
  assert.deepEqual(monthWindows('2026-12', '2026-12-10'), [{ from: '2026-12-01', to: '2026-12-10' }]);
  assert.deepEqual(monthWindows('2027-01', '2026-12-23'), []);
});

test('accountOf keeps metadata only and needs a numeric internal id', () => {
  assert.deepEqual(accountOf(glLine(1, acct('9101', '7101', 'Syn Voice'))), { id: '9101', number: '7101', name: `${ROOT} : Syn Voice`, type: 'Expense' });
  assert.equal(accountOf(glLine(2, null)), null);
  assert.equal(accountOf(glLine(3, { id: 'abc', number: '1' })), null);
});

test('a month is discovered from every GL line, paged to the end, with metadata and counts only', async () => {
  const voice = acct('9101', '7101', 'Syn Voice'), devices = acct('9103', '7103', 'Syn Devices'), travel = acct('9900', '7900', 'Syn Travel');
  const first = [glLine(1, voice), glLine(2, devices), glLine(3, voice), glLine(4, null)];
  const second = [glLine(5, travel), glLine(6, voice), glLine(7, { ...devices, name: `${ROOT} : Syn Devices (renamed)` })];
  const { fetchFn, calls } = fakeMiddleware(from => (from.endsWith('-01') ? first : second));
  const r = await discoverMonth(config, '2026-11', { fetchFn, today: '2026-12-23' });
  assert.equal(r.complete, true);
  assert.deepEqual([r.lines, r.expected, r.withoutAccount], [7, 7, 1]);
  assert.deepEqual(r.accounts.map(a => [a.id, a.number, a.lines]), [['9101', '7101', 3], ['9103', '7103', 2], ['9900', '7900', 1]]);
  for (const a of r.accounts) assert.deepEqual(Object.keys(a).sort(), ['id', 'lines', 'name', 'number', 'type'], 'never amounts, memos or vendors');
  assert.ok(!JSON.stringify(r).includes('1234.56') && !JSON.stringify(r).includes('synthetic memo') && !JSON.stringify(r).includes('Synthetic vendor'));
  // All accounts: no account filter is sent; GET only; every request bounded by dates and a page limit.
  for (const c of calls) {
    assert.equal(c.method, 'GET');
    assert.ok(!('accountNumber' in c.params) && !('accountId' in c.params));
    assert.ok(c.params.fromDate && c.params.toDate && Number(c.params.limit) > 0);
  }
  assert.equal(r.requests, calls.length);
});

test('a month whose lines do not add up to the middleware total is incomplete, and is not cached', async () => {
  const lines = [glLine(1, acct('9101', '7101', 'Syn Voice'))];
  const { fetchFn } = fakeMiddleware(() => lines, { total: 5 });
  const r = await discoverMonth(config, '2026-10', { fetchFn, today: '2026-12-23' });
  assert.equal(r.complete, false);
  const discovery = createDiscovery();
  const a = await discovery.month(config, '2026-10', { fetchFn, today: '2026-12-23' });
  const b = await discovery.month(config, '2026-10', { fetchFn, today: '2026-12-23' });
  assert.deepEqual([a.cached, b.cached], [false, false], 'an incomplete scan is read again next time');
});

test('discovery cache: closed months are reused, refresh reads again, new and renamed accounts appear', async () => {
  let lines = [glLine(1, acct('9101', '7101', 'Syn Voice'))];
  const { fetchFn, calls } = fakeMiddleware(() => lines);
  let clock = 0;
  const discovery = createDiscovery({ now: () => clock });
  const a = await discovery.month(config, '2026-11', { fetchFn, today: '2026-12-23' });
  const used = calls.length;
  lines = [glLine(1, acct('9101', '7101', 'Syn Voice (renamed)')), glLine(2, acct('9107', '7107', 'Syn New'))];
  const b = await discovery.month(config, '2026-11', { fetchFn, today: '2026-12-23' });
  assert.equal(b.cached, true);
  assert.equal(calls.length, used, 'no request for a cached closed month');
  assert.deepEqual(b.accounts.map(x => x.id), a.accounts.map(x => x.id));
  const c = await discovery.month(config, '2026-11', { fetchFn, today: '2026-12-23', refresh: true });
  assert.equal(c.cached, false);
  assert.deepEqual(c.accounts.map(x => [x.id, x.name]), [['9101', `${ROOT} : Syn Voice (renamed)`], ['9107', `${ROOT} : Syn New`]]);
  // The current month expires after minutes, a closed month after hours.
  await discovery.month(config, '2026-12', { fetchFn, today: '2026-12-23' });
  clock += 11 * 60 * 1000;
  assert.equal((await discovery.month(config, '2026-12', { fetchFn, today: '2026-12-23' })).cached, false);
  assert.equal((await discovery.month(config, '2026-11', { fetchFn, today: '2026-12-23' })).cached, true);
});

test('transient middleware errors are retried; other errors are not', async () => {
  let failures = 0;
  const { fetchFn } = fakeMiddleware(() => [glLine(1, acct('9101', '7101', 'Syn Voice'))], { fail: () => (failures++ < 1 ? new Response('busy', { status: 502 }) : null) });
  const r = await discoverMonth(config, '2026-12', { fetchFn, today: '2026-12-05' });
  assert.equal(r.retries, 1);
  assert.equal(r.complete, true);
  const denied = fakeMiddleware(() => [], { fail: () => new Response('no', { status: 403 }) });
  await assert.rejects(discoverMonth(config, '2026-12', { fetchFn: denied.fetchFn, today: '2026-12-05' }), /HTTP 403/);
  assert.equal(denied.calls.length, 1);
});

test('years are listed quickly: only the small early years are counted, down to the oldest year with lines', async () => {
  const counts = { 2026: 40, 2025: 300, 2024: 2, 2023: 0, 2022: 1 };
  const { fetchFn, calls } = fakeMiddleware((from) => Array.from({ length: counts[Number(from.slice(0, 4))] ?? 0 }, (_, i) => glLine(i, null)));
  const p = await discoverPeriods(config, { startMonth: 4, fetchFn, today: '2026-12-23' });
  assert.equal(p.currentFy, 2026);
  assert.equal(p.oldestFy, 2022);
  // Every year from the oldest with lines to today is listed; the large recent years are not counted here.
  assert.deepEqual(p.years.map(y => [y.fy, y.from, y.to, y.lines]), [
    [2026, '2026-04-01', '2026-12-23', null], [2025, '2025-04-01', '2026-03-31', null], [2024, '2024-04-01', '2025-03-31', null],
    [2023, '2023-04-01', '2024-03-31', null], [2022, '2022-04-01', '2023-03-31', 1]
  ]);
  const counted = calls.map(c => c.params.fromDate.slice(0, 4));
  assert.deepEqual(counted, ['2015', '2016', '2017', '2018', '2019', '2020', '2021', '2022'], 'counts upward from twelve years back and stops at the first year with lines');
  for (const c of calls) assert.equal(c.params.limit, '1', 'counts only: one-line pages');
  // Counts already known (e.g. cached) are not requested again.
  const again = fakeMiddleware(() => []);
  const known = new Map([[2015, 0], [2016, 0], [2017, 0], [2018, 0], [2019, 0], [2020, 0], [2021, 0], [2022, 1]]);
  const k = await discoverPeriods(config, { startMonth: 4, fetchFn: again.fetchFn, today: '2026-12-23', known });
  assert.equal(again.calls.length, 0);
  assert.equal(k.oldestFy, 2022);
  const calendar = await discoverPeriods(config, { startMonth: 1, fetchFn, today: '2026-12-23' });
  assert.deepEqual(calendar.years[0], { fy: 2026, from: '2026-01-01', to: '2026-12-23', lines: null });
});

test('a year with no lines anywhere lists the current year only', async () => {
  const { fetchFn } = fakeMiddleware(() => []);
  const p = await discoverPeriods(config, { startMonth: 4, fetchFn, today: '2026-12-23' });
  assert.deepEqual(p.years.map(y => y.fy), [2026]);
});

test('each year is counted separately and cached; closed years for days, failures not at all', async () => {
  const counts = { 2026: 40, 2025: 300 };
  let fail = false;
  const { fetchFn, calls } = fakeMiddleware((from) => Array.from({ length: counts[Number(from.slice(0, 4))] ?? 0 }, (_, i) => glLine(i, null)),
    { fail: () => (fail ? new Response('denied', { status: 403 }) : null) });
  const c = await countYear(config, 2025, { startMonth: 4, fetchFn, today: '2026-12-23' });
  assert.deepEqual([c.fy, c.from, c.to, c.lines], [2025, '2025-04-01', '2026-03-31', 300]);
  await assert.rejects(countYear(config, 2027, { startMonth: 4, fetchFn, today: '2026-12-23' }), /INPUT/);
  await assert.rejects(countYear(config, 2025, { startMonth: 13, fetchFn, today: '2026-12-23' }), /INPUT/);

  let now = Date.parse('2026-12-23T12:00:00Z');
  const discovery = createDiscovery({ now: () => now });
  const today = '2026-12-23';
  const before = calls.length;
  assert.equal((await discovery.yearCount(config, 2025, { fetchFn, today })).cached, false);
  assert.equal((await discovery.yearCount(config, 2025, { fetchFn, today })).cached, true);
  now += 3 * 24 * 3600 * 1000; // three days later: a closed year is still cached
  assert.equal((await discovery.yearCount(config, 2025, { fetchFn, today })).cached, true);
  assert.equal(calls.length, before + 1);
  // The current year is re-counted after ten minutes.
  await discovery.yearCount(config, 2026, { fetchFn, today });
  now += 11 * 60 * 1000;
  assert.equal((await discovery.yearCount(config, 2026, { fetchFn, today })).cached, false);
  // A failed count is reported and not cached.
  fail = true;
  await assert.rejects(discovery.yearCount(config, 2024, { fetchFn, today }), /HTTP 403/);
  fail = false;
  assert.equal((await discovery.yearCount(config, 2024, { fetchFn, today })).lines, 0);
  // The listing fills in counts already read.
  const listed = await discovery.periods(config, { fetchFn, today });
  assert.equal(listed.years.find(y => y.fy === 2025).lines, 300);
});
