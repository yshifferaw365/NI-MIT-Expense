// npm run dashboard:set-token: the authorized token is saved once, privately and outside the repository, and every
// later start uses it, whatever the Codespaces secret or a terminal's DASHBOARD_ACCESS_TOKEN holds. Synthetic tokens,
// temporary home folders and child processes only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCode, clearSavedToken, readSavedToken, resolveAccessToken, saveToken, savedTokenFile } from '../server/access-token.mjs';
import { createDashboardHandler } from '../server/dashboard-server.mjs';
import { readHidden, tokenProblem } from '../server/set-token.mjs';
import { tokenStatus } from '../server/token-status.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SECRET = 'synthetic-codespaces-secret-'.padEnd(44, 's');       // what the codespace environment holds
const AUTHORIZED = 'synthetic-authorized-token-'.padEnd(72, 'a');    // what the person signs in with
const MIDDLEWARE = { MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret' };
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'saved-token-home-'));
const noToken = text => !text.includes(AUTHORIZED) && !text.includes(SECRET) && !/authorized-token|codespaces-secret/.test(text);

test('a saved token is kept privately outside the repository and wins over the environment', () => {
  const HOME = home();
  const env = { HOME, DASHBOARD_ACCESS_TOKEN: SECRET };
  assert.deepEqual(resolveAccessToken(env), { token: SECRET, source: 'environment' }, 'nothing saved: the environment');
  assert.equal(readSavedToken(env), null);
  const file = saveToken(env, AUTHORIZED);
  assert.equal(file, path.join(HOME, '.config', 'ni-mit-dashboard', 'access-token'));
  assert.equal(savedTokenFile({ XDG_CONFIG_HOME: '/x/config' }), '/x/config/ni-mit-dashboard/access-token');
  assert.ok(path.relative(ROOT, file).startsWith('..' + path.sep), 'outside the repository');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'readable by this user only');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(resolveAccessToken(env), { token: AUTHORIZED, source: 'saved' });
  assert.deepEqual(resolveAccessToken({ HOME }), { token: AUTHORIZED, source: 'saved' }, 'even with no DASHBOARD_ACCESS_TOKEN');
  fs.chmodSync(file, 0o644);
  resolveAccessToken(env);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'permissions put back');
  saveToken(env, SECRET);
  assert.equal(readSavedToken(env), SECRET, 'saving again replaces it');
  fs.writeFileSync(file, 'short\n');
  assert.throws(() => resolveAccessToken(env), /The saved dashboard token is shorter than 32 characters: run npm run dashboard:set-token again\./);
  assert.equal(clearSavedToken(env), true);
  assert.equal(clearSavedToken(env), false);
  assert.deepEqual(resolveAccessToken(env), { token: SECRET, source: 'environment' }, 'cleared: the environment again');
  assert.deepEqual(resolveAccessToken({ DASHBOARD_ACCESS_TOKEN: SECRET }), { token: SECRET, source: 'environment' }, 'no home folder: no saved token');
});

test('the dashboard accepts the saved token and still requires it', async () => {
  const HOME = home();
  saveToken({ HOME }, AUTHORIZED);
  const handler = createDashboardHandler({ ...MIDDLEWARE, HOME, DASHBOARD_ACCESS_TOKEN: SECRET }, { fetchFn: async () => { throw new Error('no middleware call expected'); } });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const status = async token => (await fetch(base + '/api/meta', { headers: token ? { Authorization: 'Bearer ' + token } : {} })).status;
    assert.equal(await status(AUTHORIZED), 200);
    assert.equal(await status(SECRET), 401, 'the overridden environment value is not accepted as well');
    assert.equal(await status(''), 401);
    assert.equal(await status(AUTHORIZED.slice(0, -1)), 401);
  } finally { server.close(); }
});

test('only tokens a browser can send are saved', () => {
  assert.equal(tokenProblem(AUTHORIZED), null);
  assert.match(tokenProblem('short'), /has 5 characters; at least 32 are needed/);
  assert.match(tokenProblem('a long enough token with a curly “quote” inside it'), /characters a browser cannot send/);
});

test('the token is read from the terminal without being shown', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, raw: [], setRawMode(on) { this.raw.push(on); } });
  const output = new PassThrough();
  let shown = '';
  output.on('data', d => { shown += d; });
  const read = readHidden({ input, output, prompt: 'Token: ' });
  input.write('\x1b[200~' + AUTHORIZED + 'xy\x1b[201~');   // pasted, with bracketed-paste markers
  input.write('\x7f\x7f');                               // two backspaces
  input.write('\r');
  assert.equal(await read, AUTHORIZED);
  assert.deepEqual(input.raw, [true, false], 'raw mode on while typing, then off');
  assert.equal(shown, 'Token: \n', 'nothing typed is shown');

  const cancelInput = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const cancelled = readHidden({ input: cancelInput, output: new PassThrough() });
  cancelInput.write('abc\u0003');
  await assert.rejects(cancelled, /Cancelled: nothing was changed\./);
});

// ---------- real processes (Linux) ----------
const linux = fs.existsSync('/proc/net/tcp');
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
function run(args, { HOME, port, token = SECRET, input = null }) {
  const env = { PATH: process.env.PATH, HOME, ...MIDDLEWARE, DASHBOARD_ACCESS_TOKEN: token, HOST: '127.0.0.1', PORT: String(port) };
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', d => { child.output += d; });
  child.stderr.on('data', d => { child.output += d; });
  child.exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  if (input !== null) child.stdin.end(input); else child.stdin.end();
  return child;
}
const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };
const accepts = async (port, token) => (await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: 'Bearer ' + token } })).status === 200;

test('set-token resolves a mismatch, and restarts and branch updates keep the token', { skip: !linux && 'needs /proc' }, async () => {
  const HOME = home();
  const port = await freePort();
  const children = [];
  const go = (args, opts = {}) => { const c = run(args, { HOME, port, ...opts }); children.push(c); return c; };
  try {
    // The codespace started the dashboard with its environment's value; the authorized token is rejected.
    const first = go(['server/dashboard-server.mjs']);
    await until(() => /Access token: .*\n/.test(first.output));
    assert.equal(await accepts(port, AUTHORIZED), false);

    // Bad input changes nothing.
    const bad = go(['server/set-token.mjs'], { input: 'too short\n' });
    assert.deepEqual(await bad.exited, { code: 1, signal: null });
    assert.match(bad.output, /Token not saved: it has 9 characters; at least 32 are needed\. Nothing was changed\./);
    assert.equal(readSavedToken({ HOME }), null);
    assert.equal(first.exitCode, null);

    // One command: save the authorized token and restart the dashboard with it.
    const set = go(['server/set-token.mjs'], { input: AUTHORIZED + '\n' });
    await until(() => /Access token: .*\n/.test(set.output));
    assert.match(set.output, new RegExp(`Saved the dashboard access token for this codespace: 72 characters, check code ${checkCode(AUTHORIZED)}\\.`));
    assert.match(set.output, new RegExp(`Stopped an older dashboard server \\(process ${first.pid}\\).*with the saved access token\\.`));
    assert.match(set.output, new RegExp(`Access token: the token saved with npm run dashboard:set-token, 72 characters, check code ${checkCode(AUTHORIZED)} `));
    assert.deepEqual(await first.exited, { code: null, signal: 'SIGTERM' });
    assert.equal(await accepts(port, AUTHORIZED), true, 'the authorized token is accepted');
    assert.equal(await accepts(port, SECRET), false);
    assert.deepEqual(tokenStatus({ HOME, DASHBOARD_ACCESS_TOKEN: SECRET }, { port, serverFile: path.join(ROOT, 'server/dashboard-server.mjs') }).filter(l => /saved/i.test(l)).length, 3);

    // A branch update and restart from any terminal (still holding the old value), as postAttachCommand does.
    const restart = go(['server/dashboard-server.mjs']);
    await until(() => /Access token: .*\n/.test(restart.output));
    assert.match(restart.output, /with the saved access token\./);
    assert.equal(await accepts(port, AUTHORIZED), true, 'still accepted after the restart');

    // Forgetting the saved token is explicit.
    const clear = go(['server/set-token.mjs', '--clear']);
    assert.deepEqual(await clear.exited, { code: 0, signal: null });
    assert.match(clear.output, /Removed the saved dashboard token\./);
    assert.equal(readSavedToken({ HOME }), null);

    const printed = children.map(c => c.output).join('\n');
    assert.ok(noToken(printed), 'no token printed');
  } finally { for (const c of children) c.kill(); }
});
