import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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
      'limit=1000', 'limit=7', 'cursor=' + encodeURIComponent('a b'), 'cursor=' + 'x'.repeat(600)]) {
      const response = await fetch(base + '/api/lines?' + query, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(response.status, 400, query);
    }
  });
  assert.equal(calls.length, 0);
});

test('parseLinesQuery defaults to 100 lines and ignores unknown parameters', () => {
  assert.deepEqual(parseLinesQuery(new URLSearchParams('foo=bar')), { params: { limit: 100 } });
});

test('parseLinesQuery accepts the larger 250 and 500 line pages used by the IT dashboard', () => {
  assert.deepEqual(parseLinesQuery(new URLSearchParams('limit=500')), { params: { limit: 500 } });
  assert.deepEqual(parseLinesQuery(new URLSearchParams('limit=250')), { params: { limit: 250 } });
  assert.ok(parseLinesQuery(new URLSearchParams('limit=1000')).error);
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
    assert.equal((await fetch(base + '/api/lines?accountNumber=5151,5154&fromDate=2026-04-01&toDate=2026-04-30', auth)).status, 200);
    for (const bad of ['51;54', 'abc', '5151,', '1,2']) {
      assert.equal((await fetch(base + '/api/lines?accountNumber=' + encodeURIComponent(bad), auth)).status, 400, bad);
    }
  });
  assert.equal(calls.length, 1);
  const forwarded = new URL(calls[0].url);
  assert.equal(forwarded.searchParams.get('accountNumber'), '5151,5154');
  assert.equal(calls[0].options.method, 'GET');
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
    for (const asset of ['app', 'model', 'mapping', 'charts', 'ui', 'views', 'drill', 'workbook', 'report']) {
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
  const row = toDashboardRow({ ...syntheticLine, item: { id: '7', name: '5154 Synthetic item' }, quantity: 2, rate: 5, lineSequence: 3, accountingLineType: 'EXPENSE', restriction: { id: '1', name: '----' } });
  assert.deepEqual([row.item, row.quantity, row.rate, row.lineSequence, row.accountingLineType, row.restriction], ['5154 Synthetic item', 2, 5, 3, 'EXPENSE', null]);
});
