// `npm run dashboard` replaces an older copy of this server that still holds the port (a server started before the
// last update), and leaves any other program alone. Synthetic /proc trees and child processes only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasExited, listeningInodes, portHolders, runsServerFile, socketOwners, stopOlder } from '../server/older-server.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER = path.join(ROOT, 'server/dashboard-server.mjs');
const hex = port => port.toString(16).toUpperCase().padStart(4, '0');
const tcpLine = (port, inode, state = '0A') => `   0: 0100007F:${hex(port)} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;

/** A synthetic /proc: processes with command lines, working directories and open sockets. */
function fakeProc(processes, listening) {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-'));
  fs.mkdirSync(path.join(proc, 'net'));
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  fs.writeFileSync(path.join(proc, 'net/tcp'), [header, ...listening.map(([port, inode, state]) => tcpLine(port, inode, state))].join('\n') + '\n');
  fs.writeFileSync(path.join(proc, 'net/tcp6'), header + '\n');
  for (const [pid, { args, cwd, sockets = [], state = 'S' }] of Object.entries(processes)) {
    const dir = path.join(proc, pid);
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), args.join('\0') + '\0');
    fs.symlinkSync(cwd, path.join(dir, 'cwd'));
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (node) ${state} 1 ${pid}`);
    fs.symlinkSync('/dev/null', path.join(dir, 'fd', '0'));
    sockets.forEach((inode, i) => fs.symlinkSync(`socket:[${inode}]`, path.join(dir, 'fd', String(3 + i))));
  }
  return proc;
}

test('finds the older copy of this server on the port, and only that', () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'other-checkout-'));
  fs.mkdirSync(path.join(elsewhere, 'server'));
  fs.writeFileSync(path.join(elsewhere, 'server/dashboard-server.mjs'), '');
  const proc = fakeProc({
    100: { args: ['node', 'server/dashboard-server.mjs'], cwd: ROOT, sockets: [5001] },             // older copy, port 8080
    200: { args: ['/usr/local/bin/node', SERVER], cwd: '/', sockets: [5002] },                        // older copy, absolute path, port 8081
    300: { args: ['python3', '-m', 'http.server', '9090'], cwd: ROOT, sockets: [5003] },              // another program
    400: { args: ['node', 'server/dashboard-server.mjs'], cwd: elsewhere, sockets: [5004] },          // a dashboard of another checkout
    500: { args: ['node', 'server/dashboard-server.mjs'], cwd: ROOT, sockets: [5005] }                // connected, not listening
  }, [[8080, '5001'], [8081, '5002'], [9090, '5003'], [9091, '5004'], [8080, '5005', '01']]);

  assert.deepEqual([...listeningInodes(8080, { proc })], ['5001'], 'only the listening socket (state 0A)');
  assert.deepEqual([...socketOwners(new Set(['5001']), { proc })], [100]);
  assert.equal(runsServerFile(100, SERVER, { proc }), true);
  assert.equal(runsServerFile(200, SERVER, { proc }), true);
  assert.equal(runsServerFile(300, SERVER, { proc }), false);
  assert.equal(runsServerFile(400, SERVER, { proc }), false, 'same file name in another folder is not this server');

  assert.deepEqual(portHolders(8080, SERVER, { proc, self: 1 }), { older: [100], other: false });
  assert.deepEqual(portHolders(8081, SERVER, { proc, self: 1 }), { older: [200], other: false });
  assert.deepEqual(portHolders(9090, SERVER, { proc, self: 1 }), { older: [], other: true });
  assert.deepEqual(portHolders(9091, SERVER, { proc, self: 1 }), { older: [], other: true });
  assert.deepEqual(portHolders(8080, SERVER, { proc, self: 100 }), { older: [], other: false }, 'never itself');
  assert.deepEqual(portHolders(7000, SERVER, { proc, self: 1 }), { older: [], other: false }, 'free port');
  // A socket held by a process this user cannot inspect: reported as another program, never stopped.
  const hidden = fakeProc({}, [[8080, '6001']]);
  assert.deepEqual(portHolders(8080, SERVER, { proc: hidden, self: 1 }), { older: [], other: true });
  // Without /proc (not Linux) nothing is found.
  assert.deepEqual(portHolders(8080, SERVER, { proc: path.join(hidden, 'missing'), self: 1 }), { older: [], other: false });
});

test('stops with SIGTERM and waits for the exit; a zombie counts as exited', async () => {
  const proc = fakeProc({ 10: { args: ['node'], cwd: '/', state: 'Z' }, 11: { args: ['node'], cwd: '/', state: 'S' } }, []);
  const signals = [];
  const alive = new Set([10, 11, 12]);
  const kill = (pid, signal) => {
    if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (signal === 'SIGTERM') { signals.push(pid); if (pid === 12) alive.delete(12); }
    return true;
  };
  assert.equal(hasExited(10, { proc, kill }), true, 'zombie');
  assert.equal(hasExited(11, { proc, kill }), false, 'running');
  assert.equal(hasExited(99, { proc, kill }), true, 'gone');
  const stopped = await stopOlder([12, 11, 99], { proc, kill, timeoutMs: 300, pollMs: 20 });
  assert.deepEqual(signals, [12, 11], 'SIGTERM only, to processes that exist');
  assert.deepEqual(stopped, [12], 'a process that does not exit in time is not reported as stopped');
});

// ---------- real processes (Linux) ----------
const linux = fs.existsSync('/proc/net/tcp');
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
// An empty home folder: a token saved with npm run dashboard:set-token on this machine must not be used here.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'older-server-home-'));
const ENV = port => ({ PATH: process.env.PATH, HOME, MIDDLEWARE_BASE_URL: 'https://middleware.invalid', MIDDLEWARE_API_KEY: 'synthetic-key-'.padEnd(40, 'x'), DASHBOARD_ACCESS_TOKEN: 'synthetic-token-'.padEnd(40, 'y'), HOST: '127.0.0.1', PORT: String(port) });
function start(port) {
  const child = spawn(process.execPath, ['server/dashboard-server.mjs'], { cwd: ROOT, env: ENV(port), stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', d => { child.output += d; });
  child.stderr.on('data', d => { child.output += d; });
  child.exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  return child;
}
const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };

test('a second npm run dashboard replaces the older server on the port', { skip: !linux && 'needs /proc' }, async () => {
  const port = await freePort();
  const older = start(port);
  let newer;
  try {
    await until(() => /listening/.test(older.output));
    newer = start(port);
    await until(() => /listening/.test(newer.output));
    assert.match(newer.output, new RegExp(`Stopped an older dashboard server \\(process ${older.pid}\\)`));
    assert.deepEqual(await older.exited, { code: null, signal: 'SIGTERM' });
    const r = await fetch(`http://127.0.0.1:${port}/api/meta`);
    assert.equal(r.status, 401, 'the new server answers (and still requires the token)');
  } finally { older.kill(); newer?.kill(); }
});

test('another program on the port is left alone, with a clear message', { skip: !linux && 'needs /proc' }, async () => {
  const other = net.createServer(socket => socket.end('other program')).listen(0, '127.0.0.1');
  await new Promise(resolve => other.once('listening', resolve));
  const { port } = other.address();
  const dashboard = start(port);
  try {
    assert.deepEqual(await dashboard.exited, { code: 1, signal: null });
    assert.match(dashboard.output, new RegExp(`Dashboard not started: port ${port} is already in use by another program`));
    assert.doesNotMatch(dashboard.output, /Unhandled 'error' event|Stopped an older/);
    assert.equal(other.listening, true, 'the other program keeps running');
  } finally { dashboard.kill(); other.close(); }
});
