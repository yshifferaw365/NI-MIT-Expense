import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboardHandler, toDashboardRow } from '../server/dashboard-server.mjs';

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

test('fetches 10 vendor-bill lines with the key header and returns mapped fields only', async () => {
  const calls = [];
  await withServer(ok(calls), async base => {
    const response = await fetch(base + '/api/lines?recordType=vendorbill', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.total, 1);
    assert.deepEqual(body.rows, [toDashboardRow(syntheticLine)]);
    assert.ok(!('transactionId' in body.rows[0]) && !('debit' in body.rows[0]));
    assert.ok(!JSON.stringify(body).includes(env.MIDDLEWARE_API_KEY));
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers['ni-middleware-key'], env.MIDDLEWARE_API_KEY);
  assert.equal(calls[0].url, 'https://middleware.example.invalid/api/v1/transactions/lines?limit=10&recordType=vendorbill');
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
    assert.ok((await page.text()).includes('NI-MIT | Finance Explorer'));
    assert.equal((await fetch(base + '/app.js')).status, 200);
    assert.equal((await fetch(base + '/analytics.mjs')).status, 200);
  });
});

test('expense posting guards are mapped from confirmed middleware line flags', () => {
  assert.deepEqual({ isTaxLine: toDashboardRow(syntheticLine).isTaxLine, isSummaryLine: toDashboardRow(syntheticLine).isSummaryLine, voided: toDashboardRow(syntheticLine).voided }, { isTaxLine: false, isSummaryLine: false, voided: false });
});
