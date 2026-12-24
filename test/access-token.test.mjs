// The dashboard access token: the same rule on every start, a check code that tells two tokens apart without showing
// them, a rejection the sign-in page can tell apart from a refusal in front of the dashboard, and restarts that keep
// the token the running server accepts. Synthetic tokens, /proc trees and child processes only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCode, readAccessToken, sameToken, tokenSummary } from '../server/access-token.mjs';
import { startedWithToken } from '../server/older-server.mjs';
import { tokenStatus } from '../server/token-status.mjs';
import { createDashboardHandler } from '../server/dashboard-server.mjs';
import * as browser from '../public/it/access.mjs';
import { GATEWAY_MESSAGE, createRequester } from '../public/it/requests.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER = path.join(ROOT, 'server/dashboard-server.mjs');
const TOKEN_A = 'synthetic-token-alpha-'.padEnd(40, 'a');
const TOKEN_B = 'synthetic-token-bravo-'.padEnd(44, 'b');
const MIDDLEWARE = { MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret' };

test('the token is read the same way on every start and never generated', () => {
  assert.equal(readAccessToken({ DASHBOARD_ACCESS_TOKEN: `  ${TOKEN_A}\n` }), TOKEN_A, 'surrounding spaces and line breaks are ignored');
  for (const value of [undefined, '', 'short', ' '.repeat(40), 'x'.repeat(31)]) {
    assert.throws(() => readAccessToken({ DASHBOARD_ACCESS_TOKEN: value }), /^Error: Set DASHBOARD_ACCESS_TOKEN \(at least 32 characters\) as a private secret before starting the dashboard\.$/);
  }
  assert.throws(() => createDashboardHandler({ ...MIDDLEWARE, DASHBOARD_ACCESS_TOKEN: 'short' }), /DASHBOARD_ACCESS_TOKEN/);
  assert.equal(sameToken(TOKEN_A, TOKEN_A), true);
  assert.equal(sameToken(TOKEN_A, TOKEN_B), false);
  assert.equal(sameToken(TOKEN_A, null), false);
});

test('the check code is the same in the server and the browser, and shows neither token', async () => {
  for (const token of [TOKEN_A, TOKEN_B, 'synthetic passphrase with spaces and é ü ñ '.padEnd(48, '.')]) {
    const code = checkCode(token);
    assert.match(code, /^[0-9a-f]{4}-[0-9a-f]{4}$/);
    assert.equal(await browser.checkCode(token), code, 'browser and server agree');
    assert.equal(checkCode(token), code, 'stable');
  }
  assert.notEqual(checkCode(TOKEN_A), checkCode(TOKEN_B));
  assert.equal(await browser.checkCode(TOKEN_A, null), null, 'no hashing offered: no code, no failure');
  const summary = tokenSummary(TOKEN_A);
  assert.match(summary, new RegExp(`^Access token: DASHBOARD_ACCESS_TOKEN from this process's environment, 40 characters, check code ${checkCode(TOKEN_A)} `));
  assert.ok(!summary.includes(TOKEN_A) && !summary.includes('alpha'));
  const message = browser.rejectedMessage(TOKEN_A, checkCode(TOKEN_A));
  assert.match(message, /^The dashboard server did not accept this access token \(40 characters, check code [0-9a-f]{4}-[0-9a-f]{4}\)\. If it is your authorized token, run npm run dashboard:set-token in the codespace terminal/);
  assert.ok(!message.includes(TOKEN_A) && !message.includes('alpha'));
});

test('characters a browser cannot send are caught before signing in', () => {
  assert.equal(browser.unsendable(TOKEN_A), false);
  assert.equal(browser.unsendable('latin-1 letters é ü ñ and spaces are fine'), false);
  for (const bad of ['curly “quotes”', 'long — dash', 'line\nbreak', 'emoji 🙂', 'tab\there']) assert.equal(browser.unsendable(bad), true, bad);
});

async function withServer(run) {
  const calls = [];
  const handler = createDashboardHandler({ ...MIDDLEWARE, DASHBOARD_ACCESS_TOKEN: TOKEN_A }, { fetchFn: async url => { calls.push(String(url)); return Response.json({ data: [] }); } });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
  assert.deepEqual(calls, [], 'no middleware request');
}

test('the dashboard marks the 401 it sends for a token it checked; the check itself is unchanged', async () => {
  await withServer(async base => {
    for (const headers of [{}, { Authorization: 'Bearer ' + TOKEN_B }, { Authorization: 'Bearer ' + TOKEN_A.slice(0, -1) }, { Authorization: 'Basic ' + TOKEN_A }]) {
      for (const p of ['/api/meta', '/api/finance-config/budget-ownership']) {
        const r = await fetch(base + p, { headers });
        assert.equal(r.status, 401, `${p} still needs the token`);
        assert.equal(r.headers.get('x-dashboard-auth'), 'rejected');
        assert.equal(r.headers.get('www-authenticate'), 'Bearer');
        assert.deepEqual(await r.json(), { error: 'Unauthorized.' });
      }
    }
    const ok = await fetch(base + '/api/meta', { headers: { Authorization: 'Bearer ' + TOKEN_A } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('x-dashboard-auth'), null);
    const page = await fetch(base + '/it');
    assert.equal(page.status, 200, 'the sign-in page itself needs no token');
    assert.match(page.headers.get('content-security-policy'), /^default-src 'none'; script-src 'self';/);
  });
});

const responseOf = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
// What fetch gives for a redirect when redirect is 'manual' (a sign-in page in front of the dashboard).
const opaqueRedirect = () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), json: async () => { throw new SyntaxError('no body'); } });

test('the sign-in page tells a rejected token from a refusal in front of the dashboard', async () => {
  const run = async response => {
    let calls = 0; const options = [];
    const api = createRequester({ fetchFn: async (url, o) => { calls += 1; options.push(o); return response(); }, token: () => TOKEN_A, sleep: async () => {} });
    const error = await api.get('/api/meta').then(() => null, e => e);
    return { error, calls, options };
  };
  const rejected = await run(() => responseOf(401, { error: 'Unauthorized.' }, { 'X-Dashboard-Auth': 'rejected', 'WWW-Authenticate': 'Bearer' }));
  assert.equal(rejected.error.kind, 'token');
  assert.equal(rejected.error.message, 'The access token was not accepted.');
  assert.equal(rejected.calls, 1, 'not retried');
  assert.equal(rejected.options[0].redirect, 'manual');
  assert.equal(rejected.options[0].method, 'GET');
  assert.equal(rejected.options[0].headers.Authorization, 'Bearer ' + TOKEN_A);

  const olderServer = await run(() => responseOf(401, { error: 'Unauthorized.' }, { 'WWW-Authenticate': 'Bearer' }));
  assert.equal(olderServer.error.kind, 'token', 'a server from before the marker is recognised by its answer');

  for (const gateway of [() => responseOf(401, null, { 'Content-Type': 'text/html' }), () => responseOf(401, { message: 'Sign in' }), opaqueRedirect]) {
    const result = await run(gateway);
    assert.equal(result.error.kind, 'gateway');
    assert.equal(result.error.message, GATEWAY_MESSAGE);
    assert.match(GATEWAY_MESSAGE, /your access token was not checked/);
    assert.deepEqual(result.error.body, {});
    assert.equal(result.calls, 1, 'not retried');
  }
  const other = await run(() => responseOf(403, { error: 'Not authorized for this API key.' }));
  assert.equal(other.error.kind, '', 'other refusals keep their own message');
  assert.equal(other.error.message, 'Not authorized for this API key.');
});

/** A synthetic /proc with processes, their environments and listening sockets. */
function fakeProc(processes, listening) {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-token-'));
  fs.mkdirSync(path.join(proc, 'net'));
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const line = (port, inode) => `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
  fs.writeFileSync(path.join(proc, 'net/tcp'), [header, ...listening.map(([port, inode]) => line(port, inode))].join('\n') + '\n');
  fs.writeFileSync(path.join(proc, 'net/tcp6'), header + '\n');
  for (const [pid, { env, sockets = [] }] of Object.entries(processes)) {
    const dir = path.join(proc, pid);
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), ['node', 'server/dashboard-server.mjs'].join('\0') + '\0');
    fs.symlinkSync(ROOT, path.join(dir, 'cwd'));
    if (env) fs.writeFileSync(path.join(dir, 'environ'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\0') + '\0');
    sockets.forEach((inode, i) => fs.symlinkSync(`socket:[${inode}]`, path.join(dir, 'fd', String(3 + i))));
  }
  return proc;
}

test('the token a running server was started with is read for comparison only', () => {
  const proc = fakeProc({
    100: { env: { PATH: '/usr/bin', DASHBOARD_ACCESS_TOKEN: TOKEN_A + '\n', OTHER: 'x' }, sockets: [7001] },
    200: { env: { PATH: '/usr/bin' }, sockets: [7002] },
    300: { sockets: [7003] }
  }, [[8080, 7001], [8081, 7002], [8082, 7003]]);
  assert.equal(startedWithToken(100, { proc }), TOKEN_A);
  assert.equal(startedWithToken(200, { proc }), null, 'not set');
  assert.equal(startedWithToken(300, { proc }), null, 'unreadable');
  assert.equal(startedWithToken(999, { proc }), null, 'gone');

  const status = (env, port) => tokenStatus(env, { port, serverFile: SERVER, proc, self: 1 });
  const same = status({ DASHBOARD_ACCESS_TOKEN: TOKEN_A }, 8080);
  assert.deepEqual(same, [
    `DASHBOARD_ACCESS_TOKEN here: 40 characters, check code ${checkCode(TOKEN_A)}.`,
    `Dashboard server on port 8080 (process 100) accepts a token of 40 characters, check code ${checkCode(TOKEN_A)}: the same token as here.`
  ]);
  const differ = status({ DASHBOARD_ACCESS_TOKEN: TOKEN_B }, 8080);
  assert.match(differ[1], /: a different token from the one here\.$/);
  assert.match(status({}, 8080)[0], /is not set here: npm run dashboard would not start\. In a codespace, add it as a Codespaces secret for this repository, then stop and restart the codespace\./);
  assert.match(status({ DASHBOARD_ACCESS_TOKEN: 'short' }, 8080)[0], /has 5 characters; at least 32 are needed/);
  assert.match(status({ DASHBOARD_ACCESS_TOKEN: TOKEN_A }, 8081)[1], /its access token could not be read\./);
  assert.match(status({ DASHBOARD_ACCESS_TOKEN: TOKEN_A }, 9000)[1], /No dashboard server is running on port 9000\./);
  for (const text of [same, differ].flat()) assert.ok(!text.includes(TOKEN_A) && !text.includes(TOKEN_B) && !/alpha|bravo/.test(text), 'no token printed');
});

// ---------- real processes (Linux) ----------
const linux = fs.existsSync('/proc/net/tcp');
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const emptyHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-home-'));
function start(port, token, args = [], home = emptyHome()) {
  const env = { PATH: process.env.PATH, HOME: home, ...MIDDLEWARE, DASHBOARD_ACCESS_TOKEN: token, HOST: '127.0.0.1', PORT: String(port) };
  const child = spawn(process.execPath, ['server/dashboard-server.mjs', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', d => { child.output += d; });
  child.stderr.on('data', d => { child.output += d; });
  child.exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  return child;
}
const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };
const accepts = async (port, token) => (await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: 'Bearer ' + token } })).status === 200;

test('restarting keeps the accepted token; changing it takes --switch-token', { skip: !linux && 'needs /proc' }, async () => {
  const port = await freePort();
  const children = [];
  const run = (token, args) => { const c = start(port, token, args); children.push(c); return c; };
  try {
    const first = run(TOKEN_A);
    await until(() => /listening/.test(first.output) && /Access token: .*\n/.test(first.output)); // printed in two writes
    assert.match(first.output, new RegExp(`Access token: DASHBOARD_ACCESS_TOKEN from this process's environment, 40 characters, check code ${checkCode(TOKEN_A)} `));
    assert.equal(await accepts(port, TOKEN_A), true);

    // A start with a different token leaves the running server, and the token in use, alone.
    const other = run(TOKEN_B);
    assert.deepEqual(await other.exited, { code: 1, signal: null });
    assert.match(other.output, new RegExp(`Dashboard not started: the dashboard server already running on port ${port} \\(process ${first.pid}: check code ${checkCode(TOKEN_A)}\\) accepts a different access token from DASHBOARD_ACCESS_TOKEN here \\(check code ${checkCode(TOKEN_B)}\\)\\. It was left running, so the token in use keeps working; nothing was changed\\. To choose the token the dashboard accepts from now on, including after restarts and branch updates, run: npm run dashboard:set-token`));
    assert.equal(first.exitCode, null, 'still running');
    assert.equal(await accepts(port, TOKEN_A), true, 'the existing token still works');
    assert.equal(await accepts(port, TOKEN_B), false);

    // A restart with the same token replaces the server (current code) and keeps accepting it.
    const second = run(TOKEN_A);
    await until(() => /listening/.test(second.output));
    assert.match(second.output, new RegExp(`Stopped an older dashboard server \\(process ${first.pid}\\).*Starting the current code with the same access token\\.`));
    assert.deepEqual(await first.exited, { code: null, signal: 'SIGTERM' });
    assert.equal(await accepts(port, TOKEN_A), true, 'the same token works after the restart');

    // Changing the token is deliberate.
    const third = run(TOKEN_B, ['--switch-token']);
    await until(() => /listening/.test(third.output));
    assert.match(third.output, /Starting the current code with the access token set here \(--switch-token\)\./);
    assert.deepEqual(await second.exited, { code: null, signal: 'SIGTERM' });
    assert.equal(await accepts(port, TOKEN_B), true);
    assert.equal(await accepts(port, TOKEN_A), false);

    const printed = children.map(c => c.output).join('\n');
    assert.ok(!printed.includes(TOKEN_A) && !printed.includes(TOKEN_B) && !/alpha|bravo/.test(printed), 'no token printed');
  } finally { for (const c of children) c.kill(); }
});
