import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboardHandler } from '../server/dashboard-server.mjs';
import { budgetLineSpan, normalizeBudgetHeader, periodSpan, readBudgetPages, reconcileBudgetTotal } from '../lib/budget-source.mjs';

// Synthetic only: the middleware is replaced by an in-test function shaped like the confirmed budget contract
// (GET /api/v1/budget records; GET /api/v1/budget/lines paged by ?page= and filtered by ?budgetId=). Every id,
// account, name and amount below is invented.
const TOKEN = 'synthetic-dashboard-token-0123456789abcdef';
const env = { MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret', DASHBOARD_ACCESS_TOKEN: TOKEN };
const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
const SPAN = '?fromDate=2026-04-01&toDate=2027-03-31';

async function withServer(fetchFn, run, options = {}) {
  const handler = createDashboardHandler(env, { fetchFn, retryDelaysMs: [1, 1, 1], ...options });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

const line = (budgetId, n, { start = '04/01/2026', end = '03/31/2027', amount = 10 + n } = {}) => ({
  lineId: `${budgetId}-${n}`, budgetId, version: 'Syn Version', isCurrent: true, budgetRange: 'Yearly',
  period: { id: 'p' + budgetId, name: 'Syn FY', startDate: start, endDate: end },
  account: { id: String(9101 + (n % 3)), number: String(7101 + (n % 3)), name: `Syn Expense : Syn IT : Syn Leaf ${n % 3}` },
  subsidiary: { id: '1', name: 'Syn Sub A' }, currency: 'CAD', amount
});
const sum = list => Math.round(list.reduce((t, l) => t + l.amount, 0) * 100) / 100;

/** A synthetic budget source: records + lines, page size `size` regardless of the limit asked, with optional faults. */
function source({ budgets, size = 2, faults = {} }) {
  const calls = [];
  const fetchFn = async url => {
    const u = new URL(url);
    calls.push(u);
    if (u.pathname === '/api/v1/budget') {
      if (faults.records) return faults.records();
      return Response.json({ data: budgets.map(b => ({ budgetId: b.id, budgetName: 'Syn budget ' + b.id, version: 'Syn Version', isCurrent: true, isOriginal: true, financialYear: 'Syn FY', fiscalYear: b.fy, budgetRange: 'Yearly', currency: 'CAD', lineCount: b.lineCount ?? b.lines.length, totalAmount: b.totalAmount ?? sum(b.lines) })) });
    }
    const b = budgets.find(x => x.id === u.searchParams.get('budgetId'));
    const all = b ? b.lines : budgets.flatMap(x => x.lines);
    const limit = Number(u.searchParams.get('limit'));
    const pageSize = limit === 1 ? 1 : size;
    let page = Number(u.searchParams.get('page') ?? 1);
    if (faults.line) { const r = await faults.line(u, page); if (r) return r; }
    if (faults.stuckPage) page = 1;
    const totalPages = Math.ceil(all.length / pageSize);
    return Response.json({ data: all.slice((page - 1) * pageSize, page * pageSize), meta: { page, limit: pageSize, total: all.length, totalPages, hasMore: page < totalPages } });
  };
  return { calls, fetchFn };
}

const fy27 = { id: '701', fy: 2027, lines: Array.from({ length: 5 }, (_, i) => line('701', i)) };
const fy28 = { id: '702', fy: 2028, lines: Array.from({ length: 3 }, (_, i) => line('702', i, { start: '04/01/2027', end: '03/31/2028' })) };

test('slash period dates are read when the pair settles month/day; an ambiguous pair is not read', () => {
  const f = value => ({ value });
  assert.deepEqual(periodSpan(f('04/01/2026'), f('03/31/2027')), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(periodSpan(f('01/04/2026'), f('31/03/2027')), { from: '2026-04-01', to: '2027-03-31' }, 'day/month when a 31 is in front');
  assert.deepEqual(periodSpan(f('2026-04-01'), f('2027-03-31T00:00:00Z')), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(periodSpan(f('01/04/2026'), f('03/04/2026')), { ambiguous: true });
  assert.equal(periodSpan(f('13/13/2026'), f('03/31/2027')), null);
  assert.deepEqual(budgetLineSpan(line('701', 0)), { from: '2026-04-01', to: '2027-03-31' });
  const h = normalizeBudgetHeader({ budgetId: '701', lineCount: 5, totalAmount: 12.5, isCurrent: true, version: 'Syn Version', fiscalYear: 2027 });
  assert.equal(h.ok, true);
  assert.deepEqual([h.header.lineCount, h.header.totalAmount, h.header.isCurrent, h.header.version], [5, 12.5, true, 'Syn Version']);
  assert.equal(normalizeBudgetHeader({ lineCount: 5 }).ok, false);
  assert.deepEqual(reconcileBudgetTotal([{ amount: 0.1 }, { amount: 0.2 }], 0.3), { reconciled: true, lineTotal: 0.3, headerTotal: 0.3 });
  assert.equal(reconcileBudgetTotal([{ amount: 1 }], 2).reconciled, false);
});

test('the page reader keeps each line once and refuses repeated pages, repeated cursors and short reads', async () => {
  const pages = [[{ lineId: 'a' }, { lineId: 'b' }], [{ lineId: 'b' }, { lineId: 'c' }], [{ lineId: 'd' }]];
  const meta = page => ({ page, total: 4, totalPages: 3, hasMore: page < 3 });
  const ok = await readBudgetPages(({ page }) => ({ data: pages[page - 1], meta: meta(page) }), { expected: 4 });
  assert.equal(ok.complete, true);
  assert.deepEqual([ok.unique, ok.received, ok.duplicates, ok.pages], [4, 5, 1, 3], 'an overlapping line is counted once');
  // The source ignores the page number: page 2 repeats page 1.
  const stuck = await readBudgetPages(() => ({ data: pages[0], meta: { total: 4, totalPages: 3, hasMore: true } }), {});
  assert.equal(stuck.complete, false);
  assert.match(stuck.problems.join(' '), /duplicate page/);
  // The source answers another page number than asked.
  const wrong = await readBudgetPages(() => ({ data: pages[0], meta: { page: 1, total: 4, hasMore: true } }), {});
  assert.match(wrong.problems.join(' '), /answered as page 1/);
  // A cursor that repeats.
  let n = 0;
  const loop = await readBudgetPages(() => ({ data: [{ lineId: 'x' + (n += 1) }], meta: { total: 9, hasMore: true, nextCursor: 'AAA' } }), {});
  assert.match(loop.problems.join(' '), /repeated a page cursor/);
  // Fewer lines than meta.total, and a page bound reached.
  const short = await readBudgetPages(({ page }) => ({ data: page === 1 ? pages[0] : [], meta: { page, total: 4, hasMore: false } }), {});
  assert.match(short.problems.join(' '), /2 distinct line\(s\) read of 4/);
  const bound = await readBudgetPages(({ page }) => ({ data: [{ lineId: 'p' + page }], meta: { page, total: 99, hasMore: true } }), { maxPages: 3 });
  assert.match(bound.problems.join(' '), /safety bound of 3 pages/);
  // Lines of another budget mean the budget filter was ignored.
  const other = await readBudgetPages(() => ({ data: [{ lineId: 'a', budgetId: '2' }], meta: { page: 1, total: 1, hasMore: false } }), { budgetId: '1' });
  assert.match(other.problems.join(' '), /filter was not applied/);
  // The record's line count disagrees with the line route.
  const disagree = await readBudgetPages(({ page }) => ({ data: pages[page - 1], meta: meta(page) }), { expected: 5 });
  assert.match(disagree.problems.join(' '), /record states 5/);
});

test('only the budgets of the span are read, page by page, and reconciled to their records', async () => {
  const s = source({ budgets: [fy27, fy28] });
  await withServer(s.fetchFn, async base => {
    const body = await (await fetch(base + '/api/budget' + SPAN, auth)).json();
    assert.equal(body.complete, true, body.problems?.join(' '));
    assert.equal(body.filtersApplied, 'budgetId');
    assert.equal(body.rows.length, 5);
    assert.deepEqual([body.received, body.total, body.pages, body.budgetsOutsideSpan], [5, 5, 3, 1]);
    assert.deepEqual(body.rows.map(r => [r.from, r.to, r.granularity, r.budgetId]).at(0), ['2026-04-01', '2027-03-31', 'span', '701']);
    assert.equal(body.rows[0].accountName, 'Syn Expense : Syn IT : Syn Leaf 0');
    assert.equal(body.budgets.length, 1);
    assert.deepEqual([body.budgets[0].budgetId, body.budgets[0].read, body.budgets[0].lineCount, body.budgets[0].reconciled], ['701', 5, 5, true]);
    assert.equal(body.index, undefined, 'the internal index is not sent');
  });
  const lineCalls = s.calls.filter(u => u.pathname === '/api/v1/budget/lines' && u.searchParams.get('limit') !== '1');
  assert.ok(lineCalls.every(u => u.searchParams.get('budgetId') === '701'), 'the other year’s budget is not read');
  assert.deepEqual(lineCalls.map(u => u.searchParams.get('page')), ['1', '2', '3']);
  assert.ok(lineCalls.every(u => u.searchParams.get('limit') === '1000'));
  assert.ok(!s.calls.some(u => u.searchParams.has('fromDate') || u.searchParams.has('cursor')));
});

test('a year with no budget record is read as complete and empty, naming the periods that hold a budget', async () => {
  const s = source({ budgets: [fy27, fy28] });
  await withServer(s.fetchFn, async base => {
    const body = await (await fetch(base + '/api/budget?fromDate=2025-04-01&toDate=2026-03-31', auth)).json();
    assert.deepEqual([body.complete, body.rows.length, body.budgets.length, body.total], [true, 0, 0, 0]);
    assert.deepEqual(body.available.map(b => [b.budgetId, b.from, b.to]), [['701', '2026-04-01', '2027-03-31'], ['702', '2027-04-01', '2028-03-31']]);
    assert.ok(!JSON.stringify(body.available).includes('totalAmount'), 'no amounts in the list of budgets held');
  });
  assert.ok(!s.calls.some(u => u.searchParams.get('limit') === '1000'), 'no line page is read for a year without a budget');
});

test('an incomplete read is returned with its reason but never cached; the next request reads again', async () => {
  const s = source({ budgets: [fy27], faults: { stuckPage: true } });
  await withServer(s.fetchFn, async base => {
    const body = await (await fetch(base + '/api/budget' + SPAN, auth)).json();
    assert.equal(body.complete, false);
    assert.match(body.problems.join(' '), /answered as page 1/);
    assert.match(body.problems.join(' '), /2 distinct line\(s\) read of 5/);
    const n = s.calls.length;
    const again = await (await fetch(base + '/api/budget' + SPAN, auth)).json();
    assert.equal(again.cached, false);
    assert.ok(s.calls.length > n, 'an incomplete read is not served from the cache');
    assert.ok(s.calls.slice(n).some(u => u.pathname === '/api/v1/budget'), 'the budget records are read again too');
  });
});

test('line amounts that do not sum to the budget record’s total make the read incomplete', async () => {
  const s = source({ budgets: [{ ...fy27, totalAmount: sum(fy27.lines) + 1 }] });
  await withServer(s.fetchFn, async base => {
    const body = await (await fetch(base + '/api/budget' + SPAN, auth)).json();
    assert.equal(body.complete, false);
    assert.equal(body.budgets[0].reconciled, false);
    assert.match(body.problems.join(' '), /budget record states/);
  });
});

test('transient HTTP 502/503/504 answers are retried a bounded number of times', async () => {
  let failures = 0;
  const flaky = source({ budgets: [fy27], faults: { line: async (u, page) => (page === 2 && failures < 2 ? (failures += 1, new Response('busy', { status: 502 })) : null) } });
  await withServer(flaky.fetchFn, async base => {
    const body = await (await fetch(base + '/api/budget' + SPAN, auth)).json();
    assert.equal(body.complete, true);
    assert.equal(body.retries, 2);
  });
  const down = source({ budgets: [fy27], faults: { line: async (u, page) => (page === 2 ? new Response('busy', { status: 503 }) : null) } });
  await withServer(down.fetchFn, async base => {
    const r = await fetch(base + '/api/budget' + SPAN, auth);
    assert.equal(r.status, 502);
    const body = await r.json();
    assert.equal(body.code, 'HTTP_503');
    assert.equal(body.attempts, 4, 'one request and three retries, then the failure is reported');
  });
});

test('the progress route reports pages and lines read while a read is running; concurrent requests share it', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const s = source({ budgets: [fy27], faults: { line: async (u, page) => { if (page === 3) await gate; return null; } } });
  await withServer(s.fetchFn, async base => {
    assert.equal((await (await fetch(base + '/api/budget/progress' + SPAN, auth)).json()).state, 'idle');
    const first = fetch(base + '/api/budget' + SPAN, auth).then(r => r.json());
    let p;
    for (let i = 0; i < 50; i += 1) { p = await (await fetch(base + '/api/budget/progress' + SPAN, auth)).json(); if (p.received === 4) break; await new Promise(r => setTimeout(r, 10)); }
    assert.equal(p.state, 'reading');
    assert.deepEqual([p.phase, p.received, p.expected, p.pages, p.budgets], ['lines', 4, 5, 2, 1]);
    const second = fetch(base + '/api/budget' + SPAN, auth).then(r => r.json());
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.complete && b.complete, true);
    assert.equal(s.calls.filter(u => u.searchParams.get('page') === '3' && u.searchParams.get('limit') === '1000').length, 1, 'one read for both requests');
    assert.equal((await (await fetch(base + '/api/budget/progress' + SPAN, auth)).json()).state, 'done');
  });
});
