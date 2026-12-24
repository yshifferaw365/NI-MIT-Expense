// Finance-confirmed budget ownership mappings (Administration → Financial Configuration).
//
// NetSuite can hold an approved budget at one entity (for example headquarters) while the spending it covers posts at
// another. A mapping states, for one fiscal year, which share or amount of the budget held at one entity on one natural
// account (or on every natural account in scope) belongs to another entity. Finance users propose and approve mappings
// here; only approved mappings are applied by the dashboard. NetSuite and the middleware are never written to: the
// middleware stays read-only (GET), and nothing here changes a NetSuite budget.
//
// Storage (opt-in, no database): one append-only approval log in JSON lines, at an absolute path outside the repository
// (BUDGET_OWNERSHIP_LOG). Each entry is chained to the one before by an HMAC keyed with BUDGET_OWNERSHIP_LOG_KEY, so an
// edited, removed or reordered entry is detected; a log that does not verify applies no mapping and accepts no change.
// The log holds the mapping rules and their approval history only: no NetSuite record, no transaction, no budget line.
//
// Users (FINANCE_CONFIG_USERS, a private secret): one entry per authorised person, "Name|role|sha256 of their personal
// token", entries separated by ";" or new lines; roles are editor (proposes and withdraws mappings) and approver
// (approves, rejects and revokes), joined with "+" for both. The server holds token hashes only
// (scripts/finance-user.mjs makes a token and its entry). Nobody approves or rejects a mapping they proposed.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROLES = Object.freeze(['editor', 'approver']);
export const STATUSES = Object.freeze(['draft', 'approved', 'rejected', 'withdrawn', 'revoked', 'superseded']);
export const ACTIONS = Object.freeze({ approve: 'approver', reject: 'approver', revoke: 'approver', withdraw: 'editor' });
const NAME = /^\p{L}[\p{L}\p{M} .'’-]{0,78}[\p{L}.]$/u;
const HEX64 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT_ID = /^\d{1,12}$/;
const RULE_ID = /^BOM-\d{4,6}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MIN_TOKEN = 32, MAX_TOKEN = 256, MIN_KEY = 32;
const MAX_NOTE = 500, MAX_REFERENCE = 120, MAX_ENTITY = 120, MAX_ACCOUNT_NAME = 200;
const GENESIS = 'budget-ownership-log-v1';

const sha256 = value => createHash('sha256').update(value).digest();
const pad = n => String(n).padStart(2, '0');
const round = (x, places) => Math.round(x * 10 ** places) / 10 ** places;

/** Plain text of at most `max` characters (trimmed), or null when empty; `false` when it is not acceptable text. */
function cleanText(value, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || CONTROL.test(value)) return false;
  const t = value.trim().replace(/\s+/g, ' ');
  if (!t) return null;
  return t.length > max ? false : t;
}

/** The users entitled to change mappings, from FINANCE_CONFIG_USERS. Errors name the entry, never its content. */
export function parseFinanceUsers(text) {
  const users = [];
  const errors = [];
  const names = new Set(), hashes = new Set();
  String(text ?? '').split(/[\n;]+/).map(s => s.trim()).filter(Boolean).forEach((entry, i) => {
    const parts = entry.split('|').map(s => s.trim());
    const where = `entry ${i + 1}`;
    if (parts.length !== 3) return errors.push(`${where}: expected Name|role|token hash`);
    const [name, roleText, hashText] = parts;
    const roles = [...new Set(roleText.toLowerCase().split(/[+,]/).map(s => s.trim()).filter(Boolean))].sort();
    const hash = hashText.toLowerCase();
    if (!NAME.test(name)) return errors.push(`${where}: the name must be 2 to 80 letters (spaces, . ' - allowed)`);
    if (!roles.length || roles.some(r => !ROLES.includes(r))) return errors.push(`${where}: role must be editor, approver or editor+approver`);
    if (!HEX64.test(hash)) return errors.push(`${where}: the token hash must be 64 hexadecimal characters (SHA-256)`);
    if (names.has(name.toLowerCase())) return errors.push(`${where}: the name is listed twice`);
    if (hashes.has(hash)) return errors.push(`${where}: the token hash is listed twice`);
    names.add(name.toLowerCase()); hashes.add(hash);
    users.push({ name, roles, digest: Buffer.from(hash, 'hex') });
  });
  return { users, errors };
}

/** The user a personal token belongs to ({ name, roles }), or null. Compared in constant time against every entry. */
export function userForToken(users, token) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN || token.length > MAX_TOKEN) return null;
  const d = sha256(token);
  let found = null;
  for (const u of users) if (timingSafeEqual(d, u.digest) && !found) found = u;
  return found ? { name: found.name, roles: [...found.roles] } : null;
}

/** True when `p` is the directory `root` or inside it. */
const inside = (p, root) => { const rel = path.relative(root, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
/** The real path of `p`, resolving its nearest existing ancestor (so a link cannot point the log into the repository). */
function realish(p) {
  let dir = p; const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(dir), ...rest.reverse()); } catch { /* not there yet */ }
    const up = path.dirname(dir);
    if (up === dir) return p;
    rest.push(path.basename(dir)); dir = up;
  }
}

/**
 * The Financial Configuration settings from the environment: { enabled: true, status: 'enabled', file, key, users } or
 * { enabled: false, status, reason }. An optional pilot, disabled by default: nothing is recorded or applied unless all
 * three settings are present and safe. status is 'disabled' (none set: the default) or 'misconfigured' (some set,
 * or not valid).
 */
export function ownershipConfig(env, { repoRoot = REPO_ROOT } = {}) {
  const file = env.BUDGET_OWNERSHIP_LOG?.trim();
  const key = env.BUDGET_OWNERSHIP_LOG_KEY?.trim();
  const usersText = env.FINANCE_CONFIG_USERS?.trim();
  const missing = [['BUDGET_OWNERSHIP_LOG', file], ['BUDGET_OWNERSHIP_LOG_KEY', key], ['FINANCE_CONFIG_USERS', usersText]].filter(([, v]) => !v).map(([k]) => k);
  const off = reason => ({ enabled: false, status: 'misconfigured', reason });
  if (missing.length === 3) return { enabled: false, status: 'disabled', reason: 'The Financial Configuration pilot is disabled (the default) and not set up on this server: no Finance-confirmed mapping can be recorded or applied. To run the pilot, the server operator sets BUDGET_OWNERSHIP_LOG, BUDGET_OWNERSHIP_LOG_KEY and FINANCE_CONFIG_USERS as private settings (see README).' };
  if (missing.length) return off(`Financial Configuration is incomplete on this server (missing ${missing.join(', ')}): no Finance-confirmed mapping can be recorded or applied.`);
  if (!path.isAbsolute(file)) return off('BUDGET_OWNERSHIP_LOG must be an absolute path outside the repository.');
  const resolved = path.resolve(file);
  const roots = [path.resolve(repoRoot), realish(path.resolve(repoRoot))];
  if (roots.some(r => inside(resolved, r) || inside(realish(resolved), r))) return off('BUDGET_OWNERSHIP_LOG points inside the repository; the approval log must be kept outside it so it can never be committed.');
  if (key.length < MIN_KEY) return off(`BUDGET_OWNERSHIP_LOG_KEY must be at least ${MIN_KEY} characters.`);
  const { users, errors } = parseFinanceUsers(usersText);
  if (errors.length) return off(`FINANCE_CONFIG_USERS is not valid (${errors.join('; ')}).`);
  if (!users.length) return off('FINANCE_CONFIG_USERS lists no user.');
  if (!users.some(u => u.roles.includes('approver'))) return off('FINANCE_CONFIG_USERS lists no approver.');
  return { enabled: true, status: 'enabled', file: resolved, key, users };
}

/** Which of the three pilot settings are present (true/false only: never a value, a path, a key or a token). */
export const pilotSettings = env => Object.fromEntries(['BUDGET_OWNERSHIP_LOG', 'BUDGET_OWNERSHIP_LOG_KEY', 'FINANCE_CONFIG_USERS'].map(k => [k, Boolean(env[k]?.trim())]));

/**
 * The pilot's configuration status for Administration, safe to show to every dashboard user:
 * - status: 'disabled' (the default: no setting), 'misconfigured' (incomplete or not valid: nothing recorded or
 *   applied), 'blocked' (set up, but the approval log does not verify: nothing applied, changes refused) or 'active';
 * - twoPersonReady: whether some approver can approve a proposal made by someone else (the four-eyes rule needs two
 *   people, one of them an approver);
 * - users: counts by role (names are not listed here); lastChangeAt: the latest verified log entry.
 * The current sign-in (personal Finance tokens) and storage (a signed, append-only file on this server) are pilot
 * mechanisms; docs/financial-configuration-pilot.md describes their replacement.
 */
export function pilotStatus(config, settings, current = null) {
  const users = config.enabled ? config.users : [];
  const approvers = users.filter(u => u.roles.includes('approver'));
  const proposers = users.filter(u => u.roles.includes('editor') || u.roles.includes('approver'));
  const verified = Boolean(current?.ok);
  return {
    mode: 'pilot',
    status: !config.enabled ? config.status : verified ? 'active' : 'blocked',
    reason: config.enabled ? null : config.reason,
    settings,
    users: config.enabled ? { total: users.length, editors: users.filter(u => u.roles.includes('editor')).length, approvers: approvers.length } : null,
    twoPersonReady: config.enabled ? approvers.some(a => proposers.some(p => p.name !== a.name)) : null,
    lastChangeAt: verified ? current.entries.at(-1)?.at ?? null : null,
    signIn: 'personal Finance tokens (pilot)',
    storage: 'signed, append-only file on this dashboard server, outside the repository (pilot)'
  };
}

/**
 * The approval log: read (verified) and append. Lines are "<hmac hex>\t<json>"; the HMAC of each line covers the
 * previous line's HMAC and the line's exact JSON text.
 */
export function createOwnershipLog({ file, key, now = () => new Date() }) {
  const mac = (prev, json) => createHmac('sha256', key).update(prev + '\n' + json).digest('hex');
  function read() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, entries: [], head: GENESIS };
      return { ok: false, entries: [], error: 'The approval log cannot be read on the server.' };
    }
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const entries = [];
    let head = GENESIS;
    for (const [i, line] of lines.entries()) {
      const tab = line.indexOf('\t');
      const sig = tab === 64 ? line.slice(0, 64) : '', json = line.slice(tab + 1);
      let entry = null;
      try { entry = JSON.parse(json); } catch { entry = null; }
      const expected = mac(head, json);
      if (!HEX64.test(sig) || !entry || entry.seq !== i + 1 || !timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) {
        return { ok: false, entries, error: `The approval log does not verify at entry ${i + 1} of ${lines.length}: it was changed outside the dashboard, or written with another key. No Finance-confirmed mapping is applied and no change is accepted until the server operator restores the log.` };
      }
      entries.push(entry);
      head = sig;
    }
    return { ok: true, entries, head };
  }
  function append(entry) {
    const log = read();
    if (!log.ok) throw Object.assign(new Error(log.error), { status: 409 });
    const record = { seq: log.entries.length + 1, at: now().toISOString(), ...entry };
    const json = JSON.stringify(record);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.writeSync(fd, `${mac(log.head, json)}\t${json}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return record;
  }
  return { read, append };
}

/** The fiscal-year label of a 12-month window starting on the first of a month (as the dashboard labels it). */
export function fiscalYearLabel(from) {
  const [y, m] = from.split('-').map(Number);
  return m === 1 ? `CY ${y}` : `FY ${y}–${pad((y + 1) % 100)}`;
}
function fiscalWindow(fy) {
  const from = fy?.from;
  if (typeof from !== 'string' || !DATE.test(from) || !from.endsWith('-01')) return null;
  const [y, m] = from.split('-').map(Number);
  if (y < 2000 || y > 2100 || m < 1 || m > 12) return null;
  const end = new Date(Date.UTC(y, m - 1 + 12, 0)); // last day of the 12th month
  const to = end.toISOString().slice(0, 10);
  if (fy.to !== undefined && fy.to !== to) return null;
  return { label: fiscalYearLabel(from), from, to };
}

/** A proposed mapping from a request body: { rule } or { error }. Values are checked, never trusted. */
export function validateProposal(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'The request must be a JSON object.' };
  const fiscalYear = fiscalWindow(body.fiscalYear);
  if (!fiscalYear) return { error: 'fiscalYear.from must be the first day of a month (YYYY-MM-01, years 2000–2100); the fiscal year is the 12 months from it.' };
  const holder = cleanText(body.holder, MAX_ENTITY), target = cleanText(body.target, MAX_ENTITY);
  if (!holder) return { error: `holder must name the NetSuite entity that holds the budget (1–${MAX_ENTITY} characters).` };
  if (!target) return { error: `target must name the NetSuite entity the budget belongs to (1–${MAX_ENTITY} characters).` };
  if (holder === target) return { error: 'The budget-holding entity and the entity it is mapped to must differ.' };
  const a = body.account;
  if (!a || typeof a !== 'object') return { error: 'account must be { id, number, name } or { id: "*" } for every natural account in scope.' };
  let account;
  if (a.id === '*') account = { id: '*', number: null, name: null };
  else {
    const id = typeof a.id === 'number' ? String(a.id) : a.id;
    const number = a.number === undefined || a.number === null || a.number === '' ? null : String(a.number);
    const name = cleanText(a.name, MAX_ACCOUNT_NAME);
    if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) return { error: 'account.id must be a NetSuite account internal id (digits) or "*".' };
    if (number !== null && !ACCOUNT_ID.test(number)) return { error: 'account.number must be digits.' };
    if (name === false) return { error: `account.name must be text of at most ${MAX_ACCOUNT_NAME} characters.` };
    account = { id, number, name };
  }
  const basis = body.basis;
  const value = typeof body.value === 'string' && body.value.trim() !== '' ? Number(body.value) : body.value;
  if (basis !== 'share' && basis !== 'amount') return { error: 'basis must be "share" (a percentage of the held budget) or "amount" (CAD).' };
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return { error: 'value must be a positive number.' };
  if (basis === 'share' && (value > 100 || round(value, 4) !== value)) return { error: 'A share is a percentage above 0 and at most 100, with at most 4 decimals.' };
  if (basis === 'amount' && (value > 1e12 || round(value, 2) !== value)) return { error: 'An amount is in CAD, above 0, with at most 2 decimals.' };
  const note = cleanText(body.note, MAX_NOTE);
  if (note === false) return { error: `note must be text of at most ${MAX_NOTE} characters.` };
  const supersedes = body.supersedes === undefined || body.supersedes === null || body.supersedes === '' ? null : body.supersedes;
  if (supersedes !== null && (typeof supersedes !== 'string' || !RULE_ID.test(supersedes))) return { error: 'supersedes must be a mapping id (BOM-0001).' };
  return { rule: { fiscalYear, holder, target, account, basis, value, ...(basis === 'amount' ? { currency: 'CAD' } : {}), supersedes }, note };
}

/** The mappings and their current status, replayed from the log entries (oldest first). */
export function ownershipRules(entries) {
  const rules = new Map();
  for (const e of entries) {
    const r = e.id ? rules.get(e.id) : null;
    if (e.action === 'propose') {
      rules.set(e.id, { id: e.id, ...e.rule, status: 'draft', proposedBy: e.by, proposedAt: e.at, note: e.note ?? null,
        approvedBy: null, approvedAt: null, reference: null, approvalNote: null, closedBy: null, closedAt: null, closeReference: null, closeNote: null, supersededBy: null });
      continue;
    }
    if (!r) continue;
    if (e.action === 'approve') {
      Object.assign(r, { status: 'approved', approvedBy: e.by, approvedAt: e.at, reference: e.reference ?? null, approvalNote: e.note ?? null });
      const old = r.supersedes ? rules.get(r.supersedes) : null;
      if (old && old.status === 'approved') Object.assign(old, { status: 'superseded', closedBy: e.by, closedAt: e.at, closeReference: e.reference ?? null, supersededBy: r.id });
    } else if (e.action === 'reject' || e.action === 'withdraw' || e.action === 'revoke') {
      Object.assign(r, { status: e.action === 'reject' ? 'rejected' : e.action === 'withdraw' ? 'withdrawn' : 'revoked', closedBy: e.by, closedAt: e.at, closeReference: e.reference ?? null, closeNote: e.note ?? null });
    }
  }
  return [...rules.values()];
}

const sameYear = (a, b) => a.fiscalYear.from === b.fiscalYear.from && a.fiscalYear.to === b.fiscalYear.to;
const accountText = a => (a.id === '*' ? 'every natural account in scope' : `natural account ${[a.number, a.name].filter(Boolean).join(' · ') || a.id}`);
const ruleText = r => `${r.fiscalYear.label} · “${r.holder}” → “${r.target}” · ${accountText(r.account)} · ${r.basis === 'share' ? `${r.value} %` : `CAD ${r.value.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}`;

/**
 * Conflicts of a mapping with the other active mappings (draft or approved; `among` chooses): a second mapping of the
 * same budget to the same entity, an all-accounts mapping overlapping an account mapping to the same entity, or shares
 * of one budget adding to more than 100 %. Returns an error text or null. Amounts are reconciled against the NetSuite
 * budget wherever the mapping is applied (they need the budget lines), and never applied when they exceed it.
 */
export function proposalConflict(rule, rules, { among = ['draft', 'approved'], self = null } = {}) {
  const others = rules.filter(r => r.id !== self && r.id !== rule.supersedes && among.includes(r.status) && sameYear(r, rule) && r.holder === rule.holder);
  const revising = rule.supersedes ? rules.find(r => r.id !== self && r.status === 'draft' && r.supersedes === rule.supersedes) : null;
  if (revising) return `A revision of ${rule.supersedes} (${revising.id}) is already awaiting approval; approve, reject or withdraw it first.`;
  for (const r of others.filter(o => o.target === rule.target)) {
    const label = r.status === 'approved' ? 'approved' : 'awaiting approval';
    if (r.account.id === rule.account.id) return `Mapping ${r.id} (${label}) already maps this budget to “${rule.target}” (${ruleText(r)}). Revise it instead of adding a second mapping, so the budget is never allocated twice.`;
    if (r.account.id === '*' || rule.account.id === '*') return `Mapping ${r.id} (${label}) already maps ${accountText(r.account)} of this budget to “${rule.target}”; an all-accounts mapping and an account mapping to the same entity would allocate the same budget twice.`;
  }
  if (rule.basis === 'share') {
    const shares = [...others.filter(r => r.basis === 'share'), rule];
    const keys = new Set(shares.map(r => r.account.id));
    // An account's shares: its own mappings and the all-accounts mappings ("*" alone for the all-accounts key).
    for (const k of keys) {
      const total = round(shares.filter(r => r.account.id === k || r.account.id === '*').reduce((t, r) => t + r.value, 0), 4);
      if (total > 100) return `The shares of the budget held at “${rule.holder}” for ${rule.fiscalYear.label} on ${k === '*' ? 'one or more natural accounts' : accountText(shares.find(r => r.account.id === k).account)} would add to ${total} % (more than 100 %).`;
    }
  }
  return null;
}

/** A change history entry as shown to dashboard users. */
const historyOf = (e, byId) => ({
  seq: e.seq, at: e.at, by: e.by, roles: e.roles ?? [], action: e.action, id: e.id,
  mapping: byId.get(e.id) ? ruleText(byId.get(e.id)) : null,
  reference: e.reference ?? null, note: e.note ?? null, supersedes: e.action === 'propose' ? e.rule?.supersedes ?? null : null
});

/**
 * The Financial Configuration service used by the dashboard server. state() for every dashboard user; propose() and
 * act() for authorised Finance users only (the caller passes the user resolved from their personal token).
 */
export function createOwnershipService(env, { repoRoot = REPO_ROOT, now = () => new Date() } = {}) {
  const config = ownershipConfig(env, { repoRoot });
  const settings = pilotSettings(env);
  const log = config.enabled ? createOwnershipLog({ file: config.file, key: config.key, now }) : null;
  const fail = (status, error) => Object.assign(new Error(error), { status });
  function current() {
    if (!log) return { ok: false, entries: [], rules: [] };
    const read = log.read();
    return { ...read, rules: ownershipRules(read.entries) };
  }
  function state() {
    if (!config.enabled) return { configured: false, reason: config.reason, pilot: pilotStatus(config, settings), integrity: null, rules: [], history: [] };
    const c = current();
    const byId = new Map(c.rules.map(r => [r.id, r]));
    return {
      configured: true, reason: null, pilot: pilotStatus(config, settings, c),
      integrity: { ok: c.ok, entries: c.entries.length, error: c.ok ? null : c.error },
      // A log that does not verify applies nothing: its rules are listed for review but marked unverified.
      rules: c.rules.map(r => ({ ...r, verified: c.ok })),
      history: c.entries.map(e => historyOf(e, byId)).reverse()
    };
  }
  function userFor(token) { return config.enabled ? userForToken(config.users, token) : null; }
  function writable() {
    if (!config.enabled) throw fail(503, config.reason);
    const c = current();
    if (!c.ok) throw fail(409, c.error);
    return c;
  }
  function propose(user, body) {
    if (!user?.roles?.includes('editor') && !user?.roles?.includes('approver')) throw fail(403, 'Only Finance editors and approvers can propose a mapping.');
    const c = writable();
    const { rule, note, error } = validateProposal(body);
    if (error) throw fail(400, error);
    if (rule.supersedes) {
      const old = c.rules.find(r => r.id === rule.supersedes);
      if (!old || old.status !== 'approved') throw fail(409, `${rule.supersedes} is not an approved mapping, so it cannot be revised.`);
    }
    const conflict = proposalConflict(rule, c.rules);
    if (conflict) throw fail(409, conflict);
    const id = `BOM-${String(c.rules.length + 1).padStart(4, '0')}`;
    const entry = log.append({ action: 'propose', id, by: user.name, roles: user.roles, rule, note });
    return ownershipRules([...c.entries, entry]).find(r => r.id === id);
  }
  function act(user, id, action, body = {}) {
    if (!Object.hasOwn(ACTIONS, action)) throw fail(404, 'Unknown action.');
    if (typeof id !== 'string' || !RULE_ID.test(id)) throw fail(404, 'Unknown mapping.');
    const c = writable();
    const rule = c.rules.find(r => r.id === id);
    if (!rule) throw fail(404, 'Unknown mapping.');
    const reference = cleanText(body?.reference, MAX_REFERENCE), note = cleanText(body?.note, MAX_NOTE);
    if (reference === false) throw fail(400, `reference must be text of at most ${MAX_REFERENCE} characters.`);
    if (note === false) throw fail(400, `note must be text of at most ${MAX_NOTE} characters.`);
    const isApprover = user?.roles?.includes('approver');
    if (action === 'withdraw') {
      if (rule.status !== 'draft') throw fail(409, `${id} is ${rule.status}; only a mapping awaiting approval can be withdrawn.`);
      if (rule.proposedBy !== user?.name) throw fail(403, 'Only the person who proposed a mapping can withdraw it (an approver can reject it).');
    } else {
      if (!isApprover) throw fail(403, 'Only Finance approvers can approve, reject or revoke a mapping.');
      if (action === 'approve' || action === 'reject') {
        if (rule.status !== 'draft') throw fail(409, `${id} is ${rule.status}; only a mapping awaiting approval can be ${action === 'approve' ? 'approved' : 'rejected'}.`);
        if (rule.proposedBy === user.name) throw fail(403, `${id} was proposed by you; another approver must ${action} it (four-eyes rule).`);
      }
      if (action === 'revoke' && rule.status !== 'approved') throw fail(409, `${id} is ${rule.status}; only an approved mapping can be revoked.`);
      if ((action === 'approve' || action === 'revoke') && !reference) throw fail(400, `A Finance approval reference (for example the decision memo or ticket) is required to ${action} a mapping.`);
      if (action === 'reject' && !note) throw fail(400, 'Give the reason for rejecting the mapping.');
      if (action === 'approve') {
        if (rule.supersedes && c.rules.find(r => r.id === rule.supersedes)?.status !== 'approved') throw fail(409, `${rule.supersedes}, which ${id} revises, is no longer approved; propose the mapping again.`);
        const conflict = proposalConflict(rule, c.rules, { among: ['approved'], self: id });
        if (conflict) throw fail(409, conflict);
      }
    }
    const entry = log.append({ action, id, by: user.name, roles: user.roles, reference, note });
    return ownershipRules([...c.entries, entry]).find(r => r.id === id);
  }
  return { config: { enabled: config.enabled, status: config.status, reason: config.reason ?? null }, state, userFor, propose, act };
}
