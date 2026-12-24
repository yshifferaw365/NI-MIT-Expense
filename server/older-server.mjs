/**
 * Finds and stops an older copy of this dashboard server that still holds the port, so `npm run dashboard` always
 * starts the code on disk.
 *
 * Why: the server reads its code and routes once, when it starts. In a codespace, `postAttachCommand` starts a
 * server that keeps running after `git pull`. Starting the dashboard again then failed with EADDRINUSE, and the old
 * process went on serving the new pages while answering 404 for newer files, so the dashboard never started (Connect
 * stayed disabled).
 *
 * Only a process that meets every one of these conditions is stopped:
 * - it listens on the requested TCP port;
 * - its command line runs this very server file (the same resolved path);
 * - it is not this process, and the current user is allowed to signal it.
 * Anything else on the port is left alone and reported. Linux only (it reads /proc); elsewhere nothing is found.
 * A replacement also keeps the authentication configuration: the start-up code (server/dashboard-server.mjs) stops an
 * older server only when that server was started with the same access token (startedWithToken below), so restarting
 * never changes which token is accepted without saying so.
 */
import { readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** The inodes of the TCP sockets (IPv4 and IPv6) that listen on the port, from /proc/net/tcp and tcp6. */
export function listeningInodes(port, { proc = '/proc' } = {}) {
  const inodes = new Set();
  for (const file of ['net/tcp', 'net/tcp6']) {
    let text;
    try { text = readFileSync(path.join(proc, file), 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const localPort = parseInt(cols[1].split(':').pop(), 16);
      if (localPort === port && cols[3] === '0A' && cols[9] !== '0') inodes.add(cols[9]); // 0A: LISTEN
    }
  }
  return inodes;
}

/** The processes that hold one of these sockets open (only processes this user may inspect are seen). */
export function socketOwners(inodes, { proc = '/proc' } = {}) {
  const pids = new Set();
  if (!inodes.size) return pids;
  const wanted = new Set([...inodes].map(i => `socket:[${i}]`));
  for (const entry of readdirSync(proc)) {
    if (!/^\d+$/.test(entry)) continue;
    let fds;
    try { fds = readdirSync(path.join(proc, entry, 'fd')); } catch { continue; }
    for (const fd of fds) {
      let target;
      try { target = readlinkSync(path.join(proc, entry, 'fd', fd)); } catch { continue; }
      if (wanted.has(target)) { pids.add(Number(entry)); break; }
    }
  }
  return pids;
}

/** Whether the process runs this server file: its command line names a script that resolves to the same file. */
export function runsServerFile(pid, serverFile, { proc = '/proc' } = {}) {
  let args, cwd;
  try {
    args = readFileSync(path.join(proc, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean);
    cwd = readlinkSync(path.join(proc, String(pid), 'cwd'));
  } catch { return false; }
  if (!args.length || !/^node(js)?(\.exe)?$/.test(path.basename(args[0]))) return false;
  const target = resolveReal(serverFile);
  return args.slice(1).some(arg => !arg.startsWith('-') && resolveReal(path.resolve(cwd, arg)) === target);
}
const resolveReal = file => { try { return realpathSync(file); } catch { return path.resolve(file); } };

/**
 * Looks at what holds the port. Returns { older: [pids of older copies of this server], other: true when another
 * program holds it, or a holder could not be identified }.
 */
export function portHolders(port, serverFile, { proc = '/proc', self = process.pid } = {}) {
  const inodes = listeningInodes(port, { proc });
  const owners = [...socketOwners(inodes, { proc })];
  const pids = owners.filter(pid => pid !== self);
  const older = pids.filter(pid => runsServerFile(pid, serverFile, { proc }));
  return { older, other: older.length < pids.length || (inodes.size > 0 && owners.length === 0) };
}

/** Whether the process has exited (no longer exists, or exited and not yet collected by its parent). */
export function hasExited(pid, { proc = '/proc', kill = process.kill.bind(process) } = {}) {
  try { kill(pid, 0); } catch { return true; }
  try { return /^\d+ \(.*\) Z/s.test(readFileSync(path.join(proc, String(pid), 'stat'), 'utf8')); } catch { return true; }
}

/** Stops the older copies (SIGTERM, then waits up to timeoutMs for each to exit). Returns the pids that stopped. */
export async function stopOlder(pids, { proc = '/proc', kill = process.kill.bind(process), timeoutMs = 5000, pollMs = 100 } = {}) {
  const stopped = [];
  for (const pid of pids) {
    try { kill(pid, 'SIGTERM'); } catch { continue; } // already gone, or not ours to stop
    const deadline = Date.now() + timeoutMs;
    let exited = false;
    while (!exited && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, pollMs));
      exited = hasExited(pid, { proc, kill });
    }
    if (exited) stopped.push(pid);
  }
  return stopped;
}

/** Waits until nothing listens on the port any more (up to timeoutMs). */
export async function portReleased(port, { proc = '/proc', timeoutMs = 3000, pollMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (listeningInodes(port, { proc }).size) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return true;
}

/**
 * The access token an older server was started with, from its environment (/proc/<pid>/environ, readable only by the
 * same user), so a replacement can check that it would accept the same token. Kept in memory and compared by digest;
 * never printed. null when it cannot be read or was not set.
 */
export function startedWithToken(pid, { proc = '/proc', variable = 'DASHBOARD_ACCESS_TOKEN' } = {}) {
  let environ;
  try { environ = readFileSync(path.join(proc, String(pid), 'environ'), 'utf8'); } catch { return null; }
  const entry = environ.split('\0').find(e => e.startsWith(variable + '='));
  return entry === undefined ? null : entry.slice(variable.length + 1).trim();
}

/** When the process started (ms since the epoch), from /proc/stat and /proc/<pid>/stat; null when unknown. */
export function processStartedAt(pid, { proc = '/proc', ticksPerSecond = 100 } = {}) {
  try {
    const boot = Number(/^btime (\d+)$/m.exec(readFileSync(path.join(proc, 'stat'), 'utf8'))?.[1]);
    const stat = readFileSync(path.join(proc, String(pid), 'stat'), 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]); // field 22: start time in clock ticks
    return Number.isFinite(boot) && boot > 0 && Number.isFinite(ticks) ? boot * 1000 + (ticks / ticksPerSecond) * 1000 : null;
  } catch { return null; }
}
