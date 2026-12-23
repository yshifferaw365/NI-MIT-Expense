import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { createDashboardHandler, parseLinesQuery, toDashboardRow } from '../server/dashboard-server.mjs';

// Synthetic only: the middleware is replaced by an in-test function; no real call is made.
const TOKEN = 'synthetic-dashboard-token-0123456789abcdef';
const env = {
  MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid',
  MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret',
  DASHBOARD_ACCESS_TOKEN: TOKEN
};

// Same shape as a real /api/v1/transactions/lines record; values are synthetic.
const syntheticLine = {
  lineKey: 'L1', transactionId: 'T1', lineId: 1, lineSequence: 1, isMainline: false, isTaxLine: false,
  isClosed: false, accountingLineType: 'EXPENSE',
  account: { id: 'a', number: '0000', name: 'Synthetic account', type: 'Expense' },
  subsidiary: { id: 's', name: 'Synthetic subsidiary' },
  entity: { id: 'e', name: 'Synthetic vendor' },
  memo: '<img src=x onerror=alert(1)>', quantity: null, rate: null,
  foreignAmount: 1, amount: 1, baseCurrency: 'CAD', cadAmount: null, debit: 1, credit: null, glAmount: 1,
  glPosting: true, tranId: 'SYN-1', recordType: 'vendorbill', tranDate: '2000-01-01',
  postingPeriod: { id: 'p', name: 'Jan 2000' }, status: { id: 'x', name: 'Synthetic status' },
  currency: { id: 'c', name: 'CAD' }, voided: false, isSummaryLine: false
};

async function withServer(fetchFn, run) {
  const handler = createDashboardHandler(env, { fetchFn });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); } finally { server.close(); }
}

const ok = calls => async (url, options) => {
  calls.push({ url, options });
  return Response.json({ data: [syntheticLine], meta: { total: 1 } });
};

test('refuses to start without a strong dashboard access token', () => {
  assert.throws(() => createDashboardHandler({ ...env, DASHBOARD_ACCESS_TOKEN: '' }), /DASHBOARD_ACCESS_TOKEN/);
  assert.throws(() => createDashboardHandler({ ...env, DASHBOARD_ACCESS_TOKEN: 'short' }), /DASHBOARD_ACCESS_TOKEN/);
});

test('API requires the access token and never calls middleware without it', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    assert.equal((await fetch(base + '/api/lines')).status, 401);
    assert.equal((await fetch(base + '/api/lines', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  });
  assert.equal(calls.length, 0);
});

test('only GET is served', async () => {
  await withServer(ok([]), async base => {
    const response = await fetch(base + '/api/lines', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 405);
  });
});

test('fetches vendor-bill lines with the key header and returns mapped fields plus provenance', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    const response = await fetch(base + '/api/lines?recordType=vendorbill', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.total, 1);
    assert.deepEqual(body.rows, [toDashboardRow(syntheticLine)]);
    assert.ok(!('debit' in body.rows[0]) && !('glAmount' in body.rows[0]));
    assert.equal(body.rows[0].transactionId, 'T1');
    assert.equal(body.hasMore, false);
    assert.equal(body.nextCursor, null);
    assert.equal(body.source.method, 'GET');
    assert.equal(body.source.path, '/api/v1/transactions/lines');
    assert.equal(body.source.httpStatus, 200);
    assert.deepEqual(body.source.query, { limit: 100, recordType: 'vendorbill' });
    assert.ok(Number.isInteger(body.source.middlewareMs) && !Number.isNaN(Date.parse(body.source.fetchedAt)));
    assert.ok(!JSON.stringify(body).includes(env.MIDDLEWARE_API_KEY));
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers['ni-middleware-key'], env.MIDDLEWARE_API_KEY);
  assert.equal(calls[0].url, 'https://middleware.example.invalid/api/v1/transactions/lines?limit=100&recordType=vendorbill');
});

test('forwards only validated date range, page size and cursor to the middleware', async () => {
  const calls = [];
  const cursor = 'WyIyMDI2LTExLTAyIiwiMTIzIiwxXQ==';
  await withServer(async (url, options) => {
    calls.push({ url, options });
    return Response.json({ data: [syntheticLine], meta: { total: 9, hasMore: true, nextCursor: cursor } });
  }, async base => {
    const query = `?recordType=vendorbill&fromDate=2026-11-01&toDate=2026-11-30&limit=50&cursor=${encodeURIComponent(cursor)}&ignored=1`;
    const body = await (await fetch(base + '/api/lines' + query, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(body.hasMore, true);
    assert.equal(body.nextCursor, cursor);
    assert.equal(body.source.query.cursor, '(next page)');
  });
  const forwarded = new URL(calls[0].url);
  assert.deepEqual(Object.fromEntries(forwarded.searchParams),
    { limit: '50', recordType: 'vendorbill', fromDate: '2026-11-01', toDate: '2026-11-30', cursor });
  assert.equal(calls[0].options.method, 'GET');
});

test('rejects invalid dates, ranges, page sizes and cursors before calling middleware', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    for (const query of ['fromDate=2026-02-30', 'toDate=26-11-01', 'fromDate=2026-12-01&toDate=2026-11-01',
      'limit=2000', 'limit=7', 'cursor=' + encodeURIComponent('a b'), 'cursor=' + 'x'.repeat(600)]) {
      const response = await fetch(base + '/api/lines?' + query, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(response.status, 400, query);
    }
  });
  assert.equal(calls.length, 0);
});

test('parseLinesQuery defaults to 100 lines and ignores unknown parameters', () => {
  assert.deepEqual(parseLinesQuery(new URLSearchParams('foo=bar')), { params: { limit: 100 } });
});

test('parseLinesQuery accepts the 250, 500 and 1,000 line pages used by the IT dashboard (the middleware maximum)', () => {
  assert.deepEqual(parseLinesQuery(new URLSearchParams('limit=1000')), { params: { limit: 1000 } });
  assert.deepEqual(parseLinesQuery(new URLSearchParams('limit=500')), { params: { limit: 500 } });
  assert.deepEqual(parseLinesQuery(new URLSearchParams('limit=250')), { params: { limit: 250 } });
  assert.ok(parseLinesQuery(new URLSearchParams('limit=2000')).error);
});

test('rejects an unexpected recordType value before calling middleware', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    const response = await fetch(base + '/api/lines?recordType=x%26limit%3D100000', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 400);
  });
  assert.equal(calls.length, 0);
});

test('middleware timeout becomes HTTP 504 with a safe message', async () => {
  const timeout = new Error('internal host detail');
  timeout.name = 'TimeoutError';
  await withServer(async () => { throw timeout; }, async base => {
    const response = await fetch(base + '/api/lines', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 504);
    const body = await response.json();
    assert.match(body.error, /NETWORK_TIMEOUT/);
    assert.ok(!body.error.includes('internal host'));
  });
});

test('serves the read-only page with a restrictive CSP', async () => {
  await withServer(ok([]), async base => {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.ok((await page.text()).includes('NI-MIT | Executive Finance Dashboard'));
    for (const asset of ['/app.js', '/analytics.mjs', '/executive.mjs']) {
      const response = await fetch(base + asset);
      assert.equal(response.status, 200, asset);
      assert.match(response.headers.get('content-type'), /text\/javascript/);
    }
  });
});

test('expense posting guards are mapped from confirmed middleware line flags', () => {
  assert.deepEqual({ isTaxLine: toDashboardRow(syntheticLine).isTaxLine, isSummaryLine: toDashboardRow(syntheticLine).isSummaryLine, voided: toDashboardRow(syntheticLine).voided }, { isTaxLine: false, isSummaryLine: false, voided: false });
});

// ---------- IT Budget & Transaction Dashboard routes ----------
const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };

test('forwards a validated GL account list and rejects anything else', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    assert.equal((await fetch(base + '/api/lines?accountNumber=7101,7104&fromDate=2026-04-01&toDate=2026-04-30', auth)).status, 200);
    for (const bad of ['51;54', 'abc', '7101,', '1,2']) {
      assert.equal((await fetch(base + '/api/lines?accountNumber=' + encodeURIComponent(bad), auth)).status, 400, bad);
    }
  });
  assert.equal(calls.length, 1);
  const forwarded = new URL(calls[0].url);
  assert.equal(forwarded.searchParams.get('accountNumber'), '7101,7104');
  assert.equal(calls[0].options.method, 'GET');
});

test('forwards a validated natural-account internal id list (the discovered scope)', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    assert.equal((await fetch(base + '/api/lines?accountId=9101,9104&fromDate=2026-04-01&toDate=2026-04-30', auth)).status, 200);
    for (const bad of ['9101;9104', 'abc', '9101,', Array.from({ length: 51 }, (_, i) => 1000 + i).join(',')]) {
      assert.equal((await fetch(base + '/api/lines?accountId=' + encodeURIComponent(bad), auth)).status, 400, bad.slice(0, 20));
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('accountId'), '9101,9104');
});

test('account discovery route: one past month, all accounts, metadata and counts only', async () => {
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, options });
    const page = [
      { ...syntheticLine, account: { id: '9101', number: '7101', name: 'Synthetic Expense : Synthetic Technology : Syn Voice', type: 'Expense' } },
      { ...syntheticLine, account: null }
    ];
    return Response.json({ data: page, meta: { total: page.length, hasMore: false } });
  };
  await withServer(fetchFn, async base => {
    assert.equal((await fetch(base + '/api/accounts?month=2026-11')).status, 401, 'token required');
    for (const bad of ['', '2026-13', '2026-1', '2999-01']) assert.equal((await fetch(base + '/api/accounts?month=' + bad, auth)).status, 400, bad);
    assert.equal(calls.length, 0);
    const response = await fetch(base + '/api/accounts?month=2026-11', auth);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.accounts, [{ id: '9101', number: '7101', name: 'Synthetic Expense : Synthetic Technology : Syn Voice', type: 'Expense', lines: 2 }]);
    assert.deepEqual([body.lines, body.expected, body.withoutAccount, body.complete, body.cached], [4, 4, 2, true, false]);
    assert.ok(!JSON.stringify(body).includes('Synthetic vendor') && !JSON.stringify(body).includes('onerror'), 'no line fields leave the server');
    const again = await (await fetch(base + '/api/accounts?month=2026-11', auth)).json();
    assert.equal(again.cached, true);
    const refreshed = await (await fetch(base + '/api/accounts?month=2026-11&refresh=1', auth)).json();
    assert.equal(refreshed.cached, false);
  });
  for (const c of calls) {
    const u = new URL(c.url);
    assert.equal(c.options.method, 'GET');
    assert.equal(u.pathname, '/api/v1/transactions/lines');
    assert.ok(!u.searchParams.has('accountNumber') && !u.searchParams.has('accountId'));
  }
});

test('period routes: years listed quickly, each year counted separately, errors explicit', async () => {
  const calls = [];
  let deny = false;
  const fetchFn = async url => {
    calls.push(url);
    if (deny) return new Response('denied', { status: 403 });
    const from = new URL(url).searchParams.get('fromDate');
    return Response.json({ data: [], meta: { total: from >= '2025-04-01' ? 3 : 0, hasMore: false } });
  };
  await withServer(fetchFn, async base => {
    assert.equal((await fetch(base + '/api/periods?startMonth=13', auth)).status, 400);
    const body = await (await fetch(base + '/api/periods?startMonth=4', auth)).json();
    assert.ok(body.years.length >= 2, 'the current year and the year before are listed');
    assert.equal(body.years[0].fy, body.currentFy);
    assert.ok(body.years.every(y => y.from && y.to && (y.lines === null || Number.isInteger(y.lines))));
    const fy = body.years[1].fy;
    const count = await (await fetch(base + `/api/periods/count?startMonth=4&fy=${fy}`, auth)).json();
    assert.deepEqual([count.fy, count.lines], [fy, 3]);
    assert.equal((await fetch(base + '/api/periods/count?startMonth=4&fy=abc', auth)).status, 400);
    assert.equal((await fetch(base + `/api/periods/count?startMonth=4&fy=${body.currentFy + 1}`, auth)).status, 400);
    const calendar = await (await fetch(base + '/api/periods?startMonth=1', auth)).json();
    assert.equal(calendar.startMonth, 1);
    assert.ok(calendar.years.every(y => y.from.endsWith('-01-01')));
    deny = true;
    const failed = await fetch(base + `/api/periods/count?startMonth=4&fy=${body.currentFy - 3}`, auth);
    assert.equal(failed.status, 502);
    const err = await failed.json();
    assert.equal(err.code, 'HTTP_403');
    assert.ok(!JSON.stringify(err).includes('denied'), 'the middleware body is not passed on');
  });
  for (const url of calls) assert.equal(new URL(url).searchParams.get('limit'), '1');
});

test('budget route: 403 passes on the missing scope only; authorised lines are read strictly', async () => {
  const forbidden = async () => new Response(JSON.stringify({ message: 'API key "Synthetic key label" is not permitted to call this endpoint (missing scope: budget:read)', error: 'Forbidden', statusCode: 403 }), { status: 403 });
  await withServer(forbidden, async base => {
    assert.equal((await fetch(base + '/api/budget', auth)).status, 400);
    assert.equal((await fetch(base + '/api/budget?fromDate=2026-04-01&toDate=2026-03-31', auth)).status, 400);
    const r = await fetch(base + '/api/budget?fromDate=2026-04-01&toDate=2027-03-31', auth);
    assert.equal(r.status, 403);
    const body = await r.json();
    assert.equal(body.missingScope, 'budget:read');
    assert.equal(body.requiredScope, 'budget:read');
    assert.ok(!JSON.stringify(body).includes('Synthetic key label'), 'the key label is not passed on');
  });
  const calls = [];
  const lines = [
    { id: 'b1', accountId: '9101', periodStartDate: '2026-04-01', periodEndDate: '2026-04-30', subsidiary: 'Synthetic Sub', currency: 'CAD', amount: '100.50', version: 'Synthetic v1' },
    { id: 'b2', account: { id: '9102' }, month: '2026-05', currency: 'USD', amount: 80, amountCad: 110 },
    { id: 'b3', accountId: '9103', fiscalYear: 2026, currency: 'CAD', amount: 5 },
    { id: 'b4', accountId: '9104', month: '2026-06', currency: 'EUR', amount: 7 }
  ];
  // A source without the budget-record route (HTTP 404): every line is read, here by cursor, and checked against meta.total.
  const fetchFn = async url => {
    const u = new URL(url);
    calls.push(u);
    if (u.pathname === '/api/v1/budget') return new Response('not found', { status: 404 });
    const start = Number(u.searchParams.get('cursor') ?? 0);
    const page = lines.slice(start, start + 2);
    const hasMore = start + 2 < lines.length;
    return Response.json({ data: page, meta: { total: lines.length, hasMore, nextCursor: hasMore ? String(start + 2) : null } });
  };
  await withServer(fetchFn, async base => {
    const body = await (await fetch(base + '/api/budget?fromDate=2026-04-01&toDate=2027-03-31', auth)).json();
    assert.equal(body.complete, true);
    assert.equal(body.filtersApplied, false, 'without budget records every line is read and kept by its own dates');
    assert.equal(body.budgets, null);
    assert.deepEqual(body.rows.map(r => [r.accountId, r.month, r.cad]), [['9101', '2026-04', 100.5], ['9102', '2026-05', 110]]);
    assert.deepEqual(body.excluded.map(e => e.count).sort(), [1, 1]);
    assert.equal(body.excludedCount, 2);
    assert.deepEqual(body.excludedAccounts.map(e => e.accountId).sort(), ['9103', '9104'], 'an excluded line keeps its natural account');
    assert.deepEqual(body.fieldsUsed.accountId.map(f => f.name).sort(), ['account.id', 'accountId']);
    // A complete read is kept for ten minutes: the second read makes no middleware request.
    const n = calls.length;
    assert.equal((await (await fetch(base + '/api/budget?fromDate=2026-04-01&toDate=2027-03-31', auth)).json()).cached, true);
    assert.equal(calls.length, n);
  });
  for (const u of calls) assert.ok(['/api/v1/budget', '/api/v1/budget/lines'].includes(u.pathname));
  assert.ok(!calls.some(u => u.searchParams.has('fromDate')), 'fromDate/toDate are not budget-line filters and are not sent');
});

test('IT row fields: empty segments are null and ledger integrity is computed server-side', () => {
  const row = toDashboardRow({ ...syntheticLine, project: { id: '1', name: '----' }, region: { id: '2', name: 'SYN - Synthetic' }, lastModifiedDate: '2000-01-02 03:04:05' });
  assert.equal(row.project, null);
  assert.equal(row.region, 'SYN - Synthetic');
  assert.equal(row.ledgerCheck, true);
  assert.equal(toDashboardRow({ ...syntheticLine, glAmount: 2 }).ledgerCheck, false);
  assert.equal(toDashboardRow({ ...syntheticLine, glPosting: false }).ledgerCheck, null);
  assert.ok(!('debit' in row) && !('credit' in row) && !('glAmount' in row));
});

test('vendor lookup forwards only validated transaction ids and returns whitelisted header fields', async () => {
  const calls = [];
  const header = { transactionId: '101', tranId: 'SYN-1', recordType: 'vendorbill', tranDate: '2000-01-01', status: { name: 'Synthetic' },
    approvalStatus: { name: 'Approved' }, entity: { id: '9', name: 'Synthetic vendor' }, isReversal: false,
    createdBy: { name: 'Synthetic person' }, lastModifiedBy: { name: 'Synthetic person' }, memo: 'synthetic' };
  const fake = async (url, options) => { calls.push({ url, options }); return Response.json({ data: [header], meta: { total: 1 } }); };
  await withServer(fake, async base => {
    assert.equal((await fetch(base + '/api/transactions?transactionId=101')).status, 401);
    for (const bad of ['', 'x', '1;2', Array.from({ length: 101 }, (_, i) => i + 1).join(',')]) {
      assert.equal((await fetch(base + '/api/transactions?transactionId=' + encodeURIComponent(bad), auth)).status, 400);
    }
    const response = await fetch(base + '/api/transactions?transactionId=101,102', auth);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.rows, [{ transactionId: '101', tranId: 'SYN-1', recordType: 'vendorbill', tranDate: '2000-01-01', type: null, postingPeriod: null, status: 'Synthetic', approvalStatus: 'Approved',
      entity: 'Synthetic vendor', subsidiary: null, memo: 'synthetic', currency: null, exchangeRate: null, foreignTotal: null, dueDate: null, posting: null, voided: null, isReversal: false }]);
    assert.ok(!JSON.stringify(body).includes('Synthetic person'));
    assert.equal(body.source.path, '/api/v1/transactions');
  });
  assert.equal(calls.length, 1);
  const forwarded = new URL(calls[0].url);
  assert.equal(forwarded.pathname, '/api/v1/transactions');
  assert.equal(forwarded.searchParams.get('transactionId'), '101,102');
  assert.equal(forwarded.searchParams.get('limit'), '100');
});

test('source availability is checked once per 10 minutes; refresh=1 checks again', async () => {
  let calls = 0;
  const forbidden = async () => { calls += 1; return new Response('{}', { status: 403 }); };
  await withServer(forbidden, async base => {
    await (await fetch(base + '/api/sources', auth)).json();
    const first = calls;
    assert.ok(first >= 1);
    const again = await (await fetch(base + '/api/sources', auth)).json();
    assert.equal(calls, first, 'the second visit within 10 minutes reuses the check');
    assert.equal(again.budget.httpStatus, 403);
    await (await fetch(base + '/api/sources?refresh=1', auth)).json();
    assert.equal(calls, first * 2, 'refresh asks the middleware again');
  });
});

test('budget source check reports authorization status without returning data', async () => {
  const forbidden = async () => new Response(JSON.stringify({ message: 'secret detail' }), { status: 403 });
  await withServer(forbidden, async base => {
    const body = await (await fetch(base + '/api/sources', auth)).json();
    assert.equal(body.budget.available, false);
    assert.equal(body.budget.httpStatus, 403);
    assert.match(body.budget.reason, /budget:read/);
    assert.ok(!JSON.stringify(body).includes('secret detail'));
  });
  await withServer(async () => Response.json({ data: [{ amount: 123456 }] }), async base => {
    const body = await (await fetch(base + '/api/sources', auth)).json();
    assert.equal(body.budget.available, true);
    assert.ok(!JSON.stringify(body).includes('123456'));
  });
});

test('meta reports environment and user only to an authorized caller', async () => {
  await withServer(ok([]), async base => {
    assert.equal((await fetch(base + '/api/meta')).status, 401);
    const body = await (await fetch(base + '/api/meta', auth)).json();
    assert.equal(body.readOnly, true);
    assert.equal(body.environment, 'Local server');
  });
});

test('serves the IT dashboard and its modules with the same restrictive CSP', async () => {
  await withServer(ok([]), async base => {
    for (const path of ['/it', '/it/']) {
      const page = await fetch(base + path);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
      assert.ok((await page.text()).includes('NI-MIT | IT Budget & Transaction Dashboard'));
    }
    // Every module the IT pages import must be served, or the dashboard fails to start in the browser.
    const dir = new URL('../public/it/', import.meta.url);
    const imported = new Set(['app']);
    for (const file of readdirSync(dir).filter(f => f.endsWith('.mjs'))) {
      for (const m of readFileSync(new URL(file, dir), 'utf8').matchAll(/from '\.\/([a-z]+)\.mjs'/g)) imported.add(m[1]);
    }
    assert.ok(imported.has('evidence') && imported.has('payments'));
    for (const asset of imported) {
      const response = await fetch(`${base}/it/${asset}.mjs`);
      assert.equal(response.status, 200, asset);
      assert.match(response.headers.get('content-type'), /text\/javascript/);
    }
    assert.equal((await fetch(base + '/it/../server/dashboard-server.mjs')).status, 404);
  });
});

test('drill-down: all GL lines of validated transactions, with item and line detail fields', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    assert.equal((await fetch(base + '/api/lines?transactionId=101,102&limit=500', auth)).status, 200);
    for (const bad of ['x', '1;2', '1,,2', Array.from({ length: 101 }, (_, i) => i + 1).join(',')]) {
      assert.equal((await fetch(base + '/api/lines?transactionId=' + encodeURIComponent(bad), auth)).status, 400, bad);
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('transactionId'), '101,102');
  const row = toDashboardRow({ ...syntheticLine, item: { id: '7', name: '7104 Synthetic item' }, quantity: 2, rate: 5, lineSequence: 3, accountingLineType: 'EXPENSE', restriction: { id: '1', name: '----' } });
  assert.deepEqual([row.item, row.quantity, row.rate, row.lineSequence, row.accountingLineType, row.restriction], ['7104 Synthetic item', 2, 5, 3, 'EXPENSE', null]);
});

// Same shape as a real /api/v1/transactions/:id record; values are synthetic.
const syntheticDocument = (id, overrides = {}) => ({
  data: {
    transactionId: id, tranId: 'SYN-' + id, recordType: 'vendorbill', tranDate: '2000-02-03', dueDate: '2000-03-04',
    status: { id: 'A', name: 'AP Invoice : Open' }, approvalStatus: { id: '2', name: 'Approved' }, currency: { id: 'c', name: 'USD' },
    exchangeRate: 1.3, createdBy: { id: '9', name: 'Synthetic Person' }, lastModifiedBy: { id: '9', name: 'Synthetic Person' },
    fields: {
      trandate: '02/03/2000', closedate: '02/20/2000', status: 'A', foreigntotal: '-100.50', foreignamountpaid: '40', foreignamountunpaid: '60.50',
      foreignamountpaidnopost: '10', total: '-130.65', amountunbilled: '-55', daysoverduesearch: '7', paymenthold: 'F', exchangerate: '1.3',
      createdby: 'Synthetic Person', nextapprover: '42', billingaddress: 'Synthetic street', custbody_ni_approved_by_user: 'Synthetic Person',
      custbody_ns_po_contract_code: 'C-1', custbody_ns_po_contract_title: 'Synthetic contract'
    },
    lineCount: 2,
    lines: [
      { lineKey: id + '-0', isMainline: true, isTaxLine: false, isClosed: false, account: { number: '2000', type: 'Accounts Payable' }, amount: -130.65, cadAmount: null, baseCurrency: 'CAD', memo: 'Synthetic memo', entity: { name: 'Synthetic vendor' } },
      { lineKey: id + '-1', isMainline: false, isTaxLine: false, isClosed: false, account: { number: '0000', type: 'Expense' }, amount: 130.65, cadAmount: 130.65, baseCurrency: 'CAD', memo: 'Synthetic memo', entity: { name: null } }
    ],
    ...overrides
  }
});

test('settlement documents: one GET per validated id, whitelisted fields only, raw dates verified', async () => {
  const calls = [];
  const fetchFn = async url => {
    calls.push(url);
    const id = new URL(url).pathname.split('/').at(-1);
    if (id === '13') return new Response('{}', { status: 403 });
    if (id === '12') return Response.json(syntheticDocument(id, { recordType: 'purchaseorder', tranDate: '2000-03-02' })); // raw date order disagrees
    return Response.json(syntheticDocument(id));
  };
  await withServer(fetchFn, async base => {
    const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
    assert.equal((await fetch(base + '/api/documents?transactionId=' + Array.from({ length: 21 }, (_, i) => i + 1).join(','), auth)).status, 400);
    assert.equal((await fetch(base + '/api/documents?transactionId=1;2', auth)).status, 400);
    assert.equal((await fetch(base + '/api/documents?transactionId=11')).status, 401);
    const body = await (await fetch(base + '/api/documents?transactionId=11,12,13,11', auth)).json();
    const byId = new Map(body.rows.map(r => [String(r.transactionId), r]));
    const bill = byId.get('11');
    assert.equal(bill.total, 100.5);
    assert.equal(bill.amountPaid, 40);
    assert.equal(bill.amountUnpaid, 60.5);
    assert.equal(bill.amountPaidNotPosted, 10);
    assert.equal(bill.baseTotal, 130.65);
    assert.equal(bill.closeDate, '2000-02-20');
    assert.equal(bill.datesVerified, true);
    assert.equal(bill.dueDate, '2000-03-04');
    assert.equal(bill.paymentHold, false);
    assert.equal(bill.amountUnbilled, null, 'unbilled amount is only read for purchase orders');
    assert.equal(bill.contract, null);
    const po = byId.get('12');
    assert.equal(po.datesVerified, false);
    assert.equal(po.closeDate, null, 'a raw date is never used when its format cannot be confirmed');
    assert.equal(po.amountUnbilled, 55, 'the unbilled amount arrives with the credit sign of the PO total; its magnitude is used');
    assert.deepEqual(po.contract, { code: 'C-1', title: 'Synthetic contract', type: null });
    assert.equal(byId.get('13').error, 'HTTP_403');
    const serialized = JSON.stringify(body);
    for (const secret of ['Synthetic Person', 'Synthetic street', 'Synthetic memo', 'Synthetic vendor', 'nextapprover', 'createdBy']) assert.equal(serialized.includes(secret), false, secret);
    assert.deepEqual(Object.keys(bill.lines[1]).sort(), ['accountNumber', 'accountType', 'amount', 'baseCurrency', 'cadAmount', 'closed', 'lineKey', 'mainline', 'tax']);
  });
  assert.equal(calls.length, 3, 'duplicate ids are requested once');
  for (const url of calls) assert.match(new URL(url).pathname, /^\/api\/v1\/transactions\/\d+$/);
});

test('settlement documents: transient 502s are retried with backoff, permanent errors are not', async () => {
  const calls = new Map();
  const fetchFn = async url => {
    const id = new URL(url).pathname.split('/').at(-1);
    calls.set(id, (calls.get(id) ?? 0) + 1);
    if (id === '21' && calls.get(id) === 1) return new Response('{}', { status: 502 });
    if (id === '22') return new Response('{}', { status: 504 });
    if (id === '23') return new Response('{}', { status: 404 });
    return Response.json(syntheticDocument(id));
  };
  await withServer(fetchFn, async base => {
    const body = await (await fetch(base + '/api/documents?transactionId=21,22,23', { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    const byId = new Map(body.rows.map(r => [String(r.transactionId), r]));
    assert.equal(byId.get('21').error, undefined, 'recovered after one retry');
    assert.equal(byId.get('21').amountPaid, 40);
    assert.equal(byId.get('22').error, 'HTTP_504', 'reported after the retries are spent');
    assert.equal(byId.get('23').error, 'HTTP_404');
    assert.deepEqual([byId.get('22').attempts, byId.get('23').attempts], [4, 1], 'attempts are reported with a lasting error');
  });
  assert.equal(calls.get('21'), 2);
  assert.equal(calls.get('22'), 4, 'one request plus three retries');
  assert.equal(calls.get('23'), 1, 'a permanent error is not retried');
});
