// Loading performance: the server's in-memory response cache, compression, cancellation of abandoned requests, the
// browser request layer (shared duplicates, bounded retries, cancel), navigation routes and the heatmap bands.
// Synthetic only: the middleware is an in-test function; no real call is made and no real record is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createDashboardHandler } from '../server/dashboard-server.mjs';
import { CACHE_TTL_MS, chainKey, createResponseCache, linesTtl, pageKey } from '../server/response-cache.mjs';
import { createRequester, isAbort } from '../public/it/requests.mjs';
import { NAV_GROUPS, ROUTES, SUBVIEWS } from '../public/it/nav.mjs';
import { HEAT_COLORS, heatBand, heatColor, heatThresholds } from '../public/it/charts.mjs';

const TOKEN = 'synthetic-dashboard-token-0123456789abcdef';
const env = { MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret', DASHBOARD_ACCESS_TOKEN: TOKEN };
const auth = { Authorization: `Bearer ${TOKEN}` };
const line = n => ({ lineKey: 'L' + n, transactionId: 'T' + n, lineId: n, account: { id: '1', number: '0000', name: 'Synthetic account', type: 'Expense' },
  amount: n, cadAmount: n, baseCurrency: 'CAD', tranDate: '2000-01-15', recordType: 'vendorbill', glPosting: true, voided: false, memo: 'Synthetic' });

async function withServer(fetchFn, run, extraEnv = {}) {
  const handler = createDashboardHandler({ ...env, ...extraEnv }, { fetchFn });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
// A two-page synthetic chain: the first page points to the second with a cursor.
const twoPages = calls => async url => {
  calls.push(url);
  const cursor = new URL(url).searchParams.get('cursor');
  return cursor ? Response.json({ data: [line(2)], meta: { total: 2, hasMore: false } }) : Response.json({ data: [line(1)], meta: { total: 2, hasMore: true, nextCursor: 'c2' } });
};
const readChain = async (base, query) => {
  const first = await fetch(`${base}/api/lines?${query}`, { headers: auth });
  const a = await first.json();
  const second = await fetch(`${base}/api/lines?${query}&cursor=${a.nextCursor}`, { headers: auth });
  return { a, b: await second.json(), cache: [first.headers.get('x-dashboard-cache'), second.headers.get('x-dashboard-cache')] };
};

test('response cache: least recently used entries leave first and the weight budget is kept', () => {
  let t = 0;
  const cache = createResponseCache({ maxWeight: 10, now: () => t });
  cache.set('a', 1, { ttlMs: 100, weight: 4 });
  cache.set('b', 2, { ttlMs: 100, weight: 4 });
  assert.equal(cache.get('a').value, 1); // a is now the most recently used
  cache.set('c', 3, { ttlMs: 100, weight: 4 }); // over budget: b leaves
  assert.equal(cache.get('b'), null);
  assert.equal(cache.get('a').value, 1);
  t = 101;
  assert.equal(cache.get('a'), null, 'expired entries are never returned');
  assert.deepEqual({ entries: cache.stats().entries <= 2, weight: cache.stats().weight <= 10 }, { entries: true, weight: true });
});

test('response cache: a first page is reused only with enough life left for the rest of its chain', () => {
  let t = 0;
  const cache = createResponseCache({ now: () => t });
  cache.set('p1', 'x', { ttlMs: 1000, weight: 1 });
  t = 700;
  assert.equal(cache.get('p1', { minRemainingMs: 400 }), null);
  assert.ok(cache.peek('p1'), 'kept for later pages already started');
});

test('closed months are kept 30 minutes, the open month and open POs briefly, drill-downs not at all', () => {
  const today = '2026-12-23';
  assert.equal(linesTtl({ fromDate: '2026-11-01', toDate: '2026-11-30' }, today), CACHE_TTL_MS.closedLines);
  assert.equal(linesTtl({ fromDate: '2026-12-01', toDate: '2026-12-23' }, today), CACHE_TTL_MS.openLines);
  assert.equal(linesTtl({ recordType: 'purchaseorder', fromDate: '2018-01-01', toDate: '2026-12-23' }, today), CACHE_TTL_MS.openLines);
  assert.equal(linesTtl({ transactionId: '1,2' }, today), 0);
  assert.equal(chainKey({ limit: 1000, cursor: 'x', accountId: '1' }), chainKey({ accountId: '1', limit: 1000 }));
  assert.notEqual(pageKey({ limit: 1000, cursor: 'x' }), pageKey({ limit: 1000 }));
});

test('a closed-month chain read twice reaches the middleware once per page; Refresh reads it again', async () => {
  const calls = [];
  await withServer(twoPages(calls), async base => {
    const q = 'limit=1000&accountId=1&fromDate=2000-01-01&toDate=2000-01-31';
    const first = await readChain(base, q);
    assert.deepEqual(first.cache, ['miss', 'miss']);
    const again = await readChain(base, q);
    assert.deepEqual(again.cache, ['hit', 'hit']);
    assert.equal(calls.length, 2, 'the second reading came from memory');
    assert.deepEqual(again.a.rows, first.a.rows);
    assert.equal(again.a.source.fetchedAt, first.a.source.fetchedAt, 'a reused answer keeps its original reading time');
    const refreshed = await readChain(base, q + '&refresh=1');
    assert.deepEqual(refreshed.cache, ['miss', 'miss']);
    assert.equal(calls.length, 4);
    assert.ok(!calls.some(u => u.includes('refresh')), 'refresh is never forwarded to the middleware');
  });
});

test('with DASHBOARD_RESPONSE_CACHE=off every request reaches the middleware', async () => {
  const calls = [];
  await withServer(twoPages(calls), async base => {
    const q = 'limit=1000&accountId=1&fromDate=2000-01-01&toDate=2000-01-31';
    await readChain(base, q);
    await readChain(base, q);
  }, { DASHBOARD_RESPONSE_CACHE: 'off' });
  assert.equal(calls.length, 4);
});

test('errors are never kept: a failed page is asked again', async () => {
  let n = 0;
  await withServer(async () => { n += 1; return n === 1 ? new Response('busy', { status: 502 }) : Response.json({ data: [line(1)], meta: { total: 1 } }); }, async base => {
    const q = '/api/lines?limit=1000&fromDate=2000-01-01&toDate=2000-01-31';
    assert.equal((await fetch(base + q, { headers: auth })).status, 502);
    assert.equal((await fetch(base + q, { headers: auth })).status, 200);
    assert.equal((await fetch(base + q, { headers: auth })).headers.get('x-dashboard-cache'), 'hit');
  });
  assert.equal(n, 2);
});

test('document fields are reused for a few minutes; failures are read again', async () => {
  const asked = [];
  await withServer(async url => {
    const id = new URL(url).pathname.split('/').pop();
    asked.push(id);
    if (id === '2' && asked.filter(x => x === '2').length < 5) return new Response('busy', { status: 404 });
    return Response.json({ data: { id, tranId: 'SYN' + id, recordType: 'purchaseorder', fields: { amountunbilled: -10 } } });
  }, async base => {
    const one = await (await fetch(base + '/api/documents?transactionId=1,2', { headers: auth })).json();
    assert.equal(one.rows.filter(r => r.error).length, 1);
    const two = await fetch(base + '/api/documents?transactionId=1,2', { headers: auth });
    assert.equal(two.headers.get('x-dashboard-cache'), 'partial');
    const body = await two.json();
    assert.equal(body.source.cached, 1);
  });
  assert.equal(asked.filter(x => x === '1').length, 1, 'document 1 was read once');
  assert.equal(asked.filter(x => x === '2').length, 2, 'the failed document was asked again');
});

test('JSON and static files are gzip-compressed for browsers that accept it; static files revalidate by ETag', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => line(i));
  await withServer(async () => Response.json({ data: rows, meta: { total: rows.length } }), async base => {
    const r = await new Promise((resolve, reject) => {
      http.get(base + '/api/lines?limit=250&fromDate=2000-01-01&toDate=2000-01-31', { headers: { ...auth, 'Accept-Encoding': 'gzip' } }, res => {
        const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.equal(r.headers['cache-control'], 'no-store');
    const json = JSON.parse(gunzipSync(r.body).toString());
    assert.equal(json.rows.length, 200);
    assert.ok(r.body.length < JSON.stringify(json).length / 3, 'compressed to well under a third');
    // A browser without gzip gets the same JSON uncompressed.
    const plain = await new Promise((resolve, reject) => {
      http.get(base + '/api/lines?limit=250&fromDate=2000-01-01&toDate=2000-01-31', { headers: auth }, res => {
        const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(JSON.parse(plain.body.toString()).rows.length, 200);
    const page = await fetch(base + '/it');
    const etag = page.headers.get('etag');
    assert.ok(etag && page.headers.get('cache-control') === 'no-cache');
    assert.equal((await fetch(base + '/it', { headers: { 'If-None-Match': etag } })).status, 304);
  });
});

test('when the browser cancels a request, the middleware request is cancelled too', async () => {
  let upstreamSignal = null;
  let release;
  const started = new Promise(resolve => { release = resolve; });
  await withServer(async (url, options) => {
    upstreamSignal = options.signal;
    release();
    await new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
  }, async base => {
    const controller = new AbortController();
    const pending = fetch(base + '/api/lines?limit=1000&fromDate=2000-01-01&toDate=2000-01-31', { headers: auth, signal: controller.signal }).catch(e => e);
    await started;
    controller.abort();
    assert.ok(isAbort(await pending));
    for (let i = 0; i < 50 && !upstreamSignal.aborted; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(upstreamSignal.aborted, true);
  });
});

// ---------- browser request layer ----------
const jsonResponse = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: new Headers(headers) });

test('identical requests on their way are shared, not sent twice', async () => {
  let calls = 0, shared = 0;
  let release;
  const gate = new Promise(r => { release = r; });
  const api = createRequester({ fetchFn: async () => { calls += 1; await gate; return jsonResponse(200, { ok: 1 }); }, onShared: () => { shared += 1; } });
  const a = api.get('/api/sources'), b = api.get('/api/sources');
  release();
  assert.deepEqual(await a, await b);
  assert.equal(calls, 1);
  assert.equal(shared, 1);
  await api.get('/api/sources');
  assert.equal(calls, 2, 'a finished request is asked again next time');
});

test('requests of different loads are not shared, so a cancelled load never answers the next one', async () => {
  let calls = 0;
  const api = createRequester({ fetchFn: async () => { calls += 1; return jsonResponse(200, {}); } });
  const one = new AbortController(), two = new AbortController();
  await Promise.all([api.get('/api/lines', { limit: '1000' }, { signal: one.signal, group: '1' }), api.get('/api/lines', { limit: '1000' }, { signal: two.signal, group: '2' })]);
  assert.equal(calls, 2);
});

test('502/503/504 are retried a bounded number of times; other errors are not', async () => {
  let calls = 0, retries = 0;
  const api = createRequester({ fetchFn: async () => { calls += 1; return jsonResponse(502, { error: 'busy' }); }, retries: 3, sleep: async () => {}, onRetry: () => { retries += 1; } });
  await assert.rejects(api.get('/api/lines'), e => e.status === 502);
  assert.equal(calls, 4);
  assert.equal(retries, 3);
  calls = 0;
  const denied = createRequester({ fetchFn: async () => { calls += 1; return jsonResponse(403, { error: 'missing scope' }); }, sleep: async () => {} });
  await assert.rejects(denied.get('/api/budget'), e => e.status === 403);
  assert.equal(calls, 1, 'a 403 is reported, never retried');
});

test('a cancelled request stops retrying and reports the cancellation', async () => {
  const controller = new AbortController();
  let calls = 0;
  const api = createRequester({ fetchFn: async () => { calls += 1; controller.abort(); return jsonResponse(503, {}); }, sleep: async () => {} });
  await assert.rejects(api.get('/api/lines', {}, { signal: controller.signal, group: '1' }), e => isAbort(e));
  assert.equal(calls, 1);
});

test('answers reused by the server are counted for the source line', async () => {
  let hits = 0;
  const api = createRequester({ fetchFn: async () => jsonResponse(200, {}, { 'X-Dashboard-Cache': 'hit' }), onCacheHit: () => { hits += 1; } });
  await api.get('/api/lines');
  assert.equal(hits, 1);
});

// ---------- navigation ----------
test('every earlier module hash still opens, and every sidebar link has a route', () => {
  for (const old of ['overview', 'budget', 'transactions', 'vendors', 'analytics', 'trends', 'alerts', 'health']) assert.ok(ROUTES[old], old);
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  const links = [...html.matchAll(/data-route="([a-z]+)"/g)].map(m => m[1]);
  assert.deepEqual(links, NAV_GROUPS.flatMap(([, routes]) => routes), 'the static sidebar matches the navigation groups, in order');
  assert.equal(links.length, 12, 'Administration → Financial Configuration is the twelfth');
  for (const id of links) assert.ok(ROUTES[id], id);
  for (const r of Object.values(ROUTES)) assert.ok(html.includes(`id="tab-${r.tab}"`), r.tab);
  for (const views of Object.values(SUBVIEWS)) for (const v of views) assert.ok(ROUTES[v]);
  assert.deepEqual(NAV_GROUPS.map(([g]) => g), ['Financial Overview', 'Budget & Forecast', 'Analysis & Reports', 'Administration']);
});

test('the Budget sub-entries open existing panels of the Budget vs. Actual module', () => {
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  for (const r of Object.values(ROUTES).filter(x => x.anchor)) {
    assert.equal(r.tab, 'budget');
    assert.ok(views.includes(`id: '${r.anchor.replace(/^panel-/, '')}'`), r.anchor);
  }
});

test('the sidebar ends after its last item and the active item is Carmine with white text', () => {
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  assert.match(html, /--carmine:#9D2130/);
  assert.match(html, /\.side-nav a\[aria-current="page"\]\{background:var\(--carmine\);color:#fff/);
  assert.doesNotMatch(html, /\.sidebar\{[^}]*height:100vh/, 'not a full-height column');
  assert.match(html, /thead th\{position:sticky;top:0;z-index:1;background:var\(--charcoal\);color:#fff/);
});

test('desktop tables fit their panel and the six KPI cards share one height', () => {
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  const desktop = /@media\(min-width:1101px\)\{([\s\S]*?)\n\}/.exec(html)?.[1] ?? '';
  assert.match(desktop, /\.table-scroll table,\.table-scroll table\.ledger\{min-width:0\}/, 'no minimum table width on desktop');
  assert.match(desktop, /thead th,thead th\.num[^{]*\{white-space:normal\}/, 'headings wrap');
  assert.doesNotMatch(desktop, /td\.num\{[^}]*overflow-wrap:anywhere/, 'a figure never splits inside its digits');
  assert.match(html, /\.kpi-grid\.six\{grid-auto-rows:1fr\}/);
});

// ---------- heatmap bands ----------
test('heatmap bands come from the data: sextiles of the positive cells, green lowest, red highest', () => {
  const values = Array.from({ length: 60 }, (_, i) => (i + 1) * 1000);
  const t = heatThresholds([...values, null, 0, -500]);
  assert.equal(t.length, 5);
  assert.deepEqual(t, [...t].sort((a, b) => a - b));
  assert.ok(t[0] >= 9000 && t[0] <= 12000 && t[4] >= 49000 && t[4] <= 52000, JSON.stringify(t));
  assert.equal(heatBand(0, t), 0, 'no spend is the lowest band');
  assert.equal(heatBand(-500, t), 0, 'a net credit is the lowest band, never a separate colour');
  assert.equal(heatBand(60000, t), 5);
  assert.equal(heatColor(0, 6), HEAT_COLORS[0]);
  assert.equal(heatColor(5, 6), HEAT_COLORS[5]);
  // Scaling every amount scales the limits: no fixed amounts in the scale.
  assert.deepEqual(heatThresholds(values.map(v => v * 10)), t.map(x => x * 10));
});

test('heatmap bands: a single distinct value gives one band; few values give fewer bands', () => {
  assert.deepEqual(heatThresholds([5000]), []);
  assert.deepEqual(heatThresholds([null, null]), []);
  const few = heatThresholds([100, 100, 100, 9000]);
  assert.ok(few.length >= 1 && few.length < 5);
  assert.equal(heatColor(0, 1), HEAT_COLORS[0]);
});
