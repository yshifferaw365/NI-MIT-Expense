// The pages' files and the browser–server interface: every module a page loads is served (an unserved module stops
// the whole page and lets its forms submit natively, which the Content Security Policy blocks), the Content Security
// Policy is unchanged, no form can submit before its script is ready, and a server older than its page says so.
// Synthetic only: no middleware request is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DASHBOARD_API_VERSION, createDashboardHandler } from '../server/dashboard-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const TOKEN = 'synthetic-dashboard-token-0123456789abcdef';
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function withServer(run) {
  const calls = [];
  const handler = createDashboardHandler({ MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret', DASHBOARD_ACCESS_TOKEN: TOKEN }, { fetchFn: async url => { calls.push(String(url)); return Response.json({ data: [] }); } });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
  assert.deepEqual(calls, [], 'no middleware request');
}

/** Every module URL a page loads: its <script src> and, recursively, each module's static and dynamic relative imports. */
function moduleGraph(htmlFile) {
  const html = fs.readFileSync(path.join(PUBLIC, htmlFile), 'utf8');
  const seen = new Set();
  const queue = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(m => m[1]);
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    const text = fs.readFileSync(path.join(PUBLIC, url), 'utf8');
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) queue.push(path.posix.join(path.posix.dirname(url), m[1]));
  }
  return [...seen];
}

test('every module the two pages load is served (200, JavaScript, same Content Security Policy)', async () => {
  const it = moduleGraph('it/index.html'), root = moduleGraph('index.html');
  assert.ok(it.includes('/it/finconfig.mjs') && it.includes('/it/ownership.mjs') && it.includes('/executive.mjs'));
  assert.ok(it.length >= 19 && root.includes('/app.js'));
  // Every module file in public/it is part of the page (none left behind unused, none missing).
  const files = fs.readdirSync(path.join(PUBLIC, 'it')).filter(f => f.endsWith('.mjs')).map(f => '/it/' + f).sort();
  assert.deepEqual(it.filter(u => u.startsWith('/it/')).sort(), files);
  await withServer(async base => {
    for (const url of ['/it', '/it/', '/', ...it, ...root]) {
      const r = await fetch(base + url);
      assert.equal(r.status, 200, url);
      assert.match(r.headers.get('content-type'), url.endsWith('.mjs') || url.endsWith('.js') ? /^text\/javascript/ : /^text\/html/, url);
      assert.equal(r.headers.get('content-security-policy'), CSP, `${url}: the Content Security Policy is unchanged`);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    }
  });
});

test('module names are matched strictly: nothing outside public/it, no other file type, missing files are 404', async () => {
  await withServer(async base => {
    for (const url of ['/it/missing-module.mjs', '/it/App.mjs', '/it/app.mjs.map', '/it/a.b.mjs', '/it/index.html', '/it/../server/dashboard-server.mjs', '/it/%2e%2e/server/budget-ownership.mjs', '/it/..%2fserver%2fbudget-ownership.mjs', '/it/sub/app.mjs', '/server/dashboard-server.mjs', '/package.json']) {
      const r = await fetch(base + url);
      assert.equal(r.status, 404, url);
      assert.doesNotMatch(await r.text(), /import |export /, `${url}: no source is returned`);
    }
    assert.equal((await fetch(base + '/it/app.mjs', { method: 'POST' })).status, 405, 'static files stay GET-only');
  });
});

test('/favicon.ico is answered with no content (no 404), without weakening the page policy', async () => {
  await withServer(async base => {
    const r = await fetch(base + '/favicon.ico');
    assert.equal(r.status, 204);
    assert.equal((await r.arrayBuffer()).byteLength, 0);
    // The same global policy and headers as every other response.
    assert.equal(r.headers.get('content-security-policy'), CSP);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    // The pages declare no icon, so no image source is needed in their policy.
    for (const file of ['it/index.html', 'index.html']) assert.doesNotMatch(fs.readFileSync(path.join(PUBLIC, file), 'utf8'), /rel="(shortcut )?icon"/);
  });
});

test('no form can submit natively: buttons wait for the script, and every submit is handled by script', () => {
  const it = fs.readFileSync(path.join(PUBLIC, 'it/index.html'), 'utf8'), root = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  for (const html of [it, root]) {
    assert.doesNotMatch(html, /<form[^>]*\s(action|method)=/i, 'no form names a native destination');
    assert.doesNotMatch(html, /\son[a-z]+="/i, 'no inline event handler (blocked by the policy)');
  }
  assert.match(it, /<button class="btn" type="submit" id="connect-submit" disabled>/);
  assert.match(it, /<p class="connect-boot" id="connect-boot">/);
  // The start-up diagnostics load first and import nothing, so they still run when a dashboard module fails.
  assert.match(it, /<script type="module" src="\/it\/boot\.mjs"><\/script>\n<script type="module" src="\/it\/app\.mjs"><\/script>/);
  assert.doesNotMatch(fs.readFileSync(path.join(PUBLIC, 'it/boot.mjs'), 'utf8'), /^\s*import\b/m);
  assert.match(it, /<div class="menu" id="views-menu" hidden>/, 'the saved-view form opens only through the script');
  assert.match(root, /<button class="btn" id="load" type="submit" disabled>/);
  const app = fs.readFileSync(path.join(PUBLIC, 'it/app.mjs'), 'utf8'), rootApp = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  for (const js of [app, rootApp]) assert.match(js, /document\.addEventListener\('submit', event => event\.preventDefault\(\), true\);/);
  // Connect is bound, then enabled, before any other start-up step, so a failing step cannot block login.
  assert.match(app, /\$\('connect'\)\.addEventListener\('submit', connect\);\n\$\('connect-submit'\)\.disabled = false;/);
  const start = app.indexOf('// ---------- start ----------');
  assert.ok(start > 0 && app.indexOf("$('connect-submit').disabled = false;", start) < app.indexOf('fillFy]', start));
  assert.match(app, /try \{ step\(\); \} catch \(error\) \{/, 'each later start-up step is guarded and reported');
  assert.match(rootApp, /\$\('controls'\)\.addEventListener\('submit'[^\n]*\n[^\n]*\n\$\('load'\)\.disabled = false;/);
  // The Financial Configuration forms prevent native submission first, before any await.
  const fc = fs.readFileSync(path.join(PUBLIC, 'it/finconfig.mjs'), 'utf8');
  const handlers = [...fc.matchAll(/const submit = async event => \{\n\s*([^\n]+)/g)].map(m => m[1].trim());
  assert.equal(handlers.length, 3);
  assert.ok(handlers.every(h => h === 'event.preventDefault();'));
});

test('the server reports its interface version; the page expects the same one', async () => {
  const app = fs.readFileSync(path.join(PUBLIC, 'it/app.mjs'), 'utf8');
  assert.equal(Number(/const SERVER_API_VERSION = (\d+);/.exec(app)?.[1]), DASHBOARD_API_VERSION);
  await withServer(async base => {
    assert.equal((await fetch(base + '/api/meta')).status, 401, 'meta still needs the dashboard token');
    const meta = await (await fetch(base + '/api/meta', { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(meta.apiVersion, DASHBOARD_API_VERSION);
  });
});
