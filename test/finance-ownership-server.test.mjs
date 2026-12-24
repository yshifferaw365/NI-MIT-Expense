// Administration → Financial Configuration on the server: users and roles, the four-eyes approval, the verified
// append-only log and the HTTP routes. Synthetic only: every person, token, entity, reference and amount is invented,
// and the log is written to a temporary directory outside the repository, then deleted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, createOwnershipService, ownershipConfig, ownershipRules, parseFinanceUsers, pilotStatus, proposalConflict, userForToken, validateProposal } from '../server/budget-ownership.mjs';
import { createDashboardHandler } from '../server/dashboard-server.mjs';
import { financeUserEntry } from '../scripts/finance-user.mjs';

const TOKEN = 'synthetic-dashboard-token-0123456789abcdef';
const EDITOR = 'synthetic-editor-token-0123456789abcdefghij', APPROVER = 'synthetic-approver-token-0123456789abcdefgh', APPROVER2 = 'synthetic-second-approver-token-0123456789ab';
const hash = t => createHash('sha256').update(t).digest('hex');
const USERS = `Syn Editor|editor|${hash(EDITOR)}; Syn Approver|approver|${hash(APPROVER)}\nSyn Second|editor+approver|${hash(APPROVER2)}`;
const KEY = 'synthetic-log-key-0123456789abcdefghijklmnop';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'syn-bom-'));
const envFor = (dir, extra = {}) => ({ BUDGET_OWNERSHIP_LOG: path.join(dir, 'log', 'budget-ownership.jsonl'), BUDGET_OWNERSHIP_LOG_KEY: KEY, FINANCE_CONFIG_USERS: USERS, ...extra });
const PROPOSAL = { fiscalYear: { from: '2026-04-01' }, holder: 'Syn Holding Entity', target: 'Syn Operating Entity', account: { id: '9101', number: '7101', name: 'Syn Voice' }, basis: 'share', value: 60, note: 'Synthetic decision' };
const editor = { name: 'Syn Editor', roles: ['editor'] }, approver = { name: 'Syn Approver', roles: ['approver'] }, second = { name: 'Syn Second', roles: ['approver', 'editor'] };

test('users: hashed tokens only, two roles, constant-time lookup, errors never echo an entry', () => {
  const { users, errors } = parseFinanceUsers(USERS);
  assert.deepEqual(errors, []);
  assert.deepEqual(users.map(u => [u.name, u.roles]), [['Syn Editor', ['editor']], ['Syn Approver', ['approver']], ['Syn Second', ['approver', 'editor']]]);
  assert.deepEqual(userForToken(users, APPROVER), { name: 'Syn Approver', roles: ['approver'] });
  assert.equal(userForToken(users, 'wrong-token-0123456789abcdefghijklmnop'), null);
  assert.equal(userForToken(users, 'short'), null);
  const bad = parseFinanceUsers(`Syn A|owner|${hash('x'.repeat(40))};Syn B|editor|nothex;Syn C|editor|${hash(EDITOR)};Syn C|approver|${hash(APPROVER)};x|editor|${hash('y'.repeat(40))}`);
  assert.deepEqual(bad.errors.map(e => e.split(':')[0]), ['entry 1', 'entry 2', 'entry 4', 'entry 5']);
  assert.ok(bad.errors.every(e => !e.includes(hash(EDITOR)) && !e.includes('Syn C')));
  const made = financeUserEntry('Syn Person', 'editor+approver');
  assert.ok(made.token.length >= 32);
  assert.deepEqual(parseFinanceUsers(made.entry).users.map(u => u.roles), [['approver', 'editor']]);
  assert.throws(() => financeUserEntry('Syn Person', 'owner'), /role/);
});

test('configuration: disabled unless all three settings are present, safe and outside the repository', () => {
  assert.match(ownershipConfig({}).reason, /not set up on this server/);
  assert.match(ownershipConfig({ BUDGET_OWNERSHIP_LOG: '/tmp/x.jsonl' }).reason, /incomplete.*BUDGET_OWNERSHIP_LOG_KEY, FINANCE_CONFIG_USERS/);
  const dir = tmp();
  try {
    assert.equal(ownershipConfig(envFor(dir)).enabled, true);
    assert.match(ownershipConfig(envFor(dir, { BUDGET_OWNERSHIP_LOG: 'relative/log.jsonl' })).reason, /absolute path/);
    assert.match(ownershipConfig(envFor(dir, { BUDGET_OWNERSHIP_LOG: path.join(REPO_ROOT, 'private', 'log.jsonl') })).reason, /inside the repository/);
    // A link pointing into the repository is resolved and refused too.
    fs.symlinkSync(REPO_ROOT, path.join(dir, 'repo-link'));
    assert.match(ownershipConfig(envFor(dir, { BUDGET_OWNERSHIP_LOG: path.join(dir, 'repo-link', 'log.jsonl') })).reason, /inside the repository/);
    assert.match(ownershipConfig(envFor(dir, { BUDGET_OWNERSHIP_LOG_KEY: 'short' })).reason, /at least 32/);
    assert.match(ownershipConfig(envFor(dir, { FINANCE_CONFIG_USERS: `Syn Editor|editor|${hash(EDITOR)}` })).reason, /no approver/);
    assert.match(ownershipConfig(envFor(dir, { FINANCE_CONFIG_USERS: 'Syn Editor|editor' })).reason, /not valid \(entry 1/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('proposals are validated, never trusted', () => {
  const ok = validateProposal(PROPOSAL);
  assert.deepEqual(ok.rule.fiscalYear, { label: 'FY 2026–27', from: '2026-04-01', to: '2027-03-31' });
  assert.equal(validateProposal({ ...PROPOSAL, fiscalYear: { from: '2026-01-01' } }).rule.fiscalYear.label, 'CY 2026');
  const errors = [
    [{ fiscalYear: { from: '2026-04-15' } }, /first day of a month/],
    [{ fiscalYear: { from: '2026-04-01', to: '2026-12-31' } }, /first day of a month/],
    [{ target: 'Syn Holding Entity' }, /must differ/],
    [{ holder: '<b>\u0007</b>' }, /holder/],
    [{ account: { id: '91a' } }, /internal id/],
    [{ basis: 'formula' }, /basis/],
    [{ value: 0 }, /positive/],
    [{ value: 100.5 }, /at most 100/],
    [{ basis: 'amount', value: 10.555 }, /2 decimals/],
    [{ note: 'x'.repeat(501) }, /at most 500/],
    [{ supersedes: 'X-1' }, /mapping id/]
  ];
  for (const [change, pattern] of errors) assert.match(validateProposal({ ...PROPOSAL, ...change }).error, pattern, JSON.stringify(change));
  assert.equal(validateProposal({ ...PROPOSAL, account: { id: '*' } }).rule.account.number, null);
});

test('duplicate and overlapping allocations are refused; shares never exceed 100 %', () => {
  const base = ownershipRules([{ seq: 1, action: 'propose', id: 'BOM-0001', by: 'Syn Editor', rule: validateProposal(PROPOSAL).rule }, { seq: 2, action: 'approve', id: 'BOM-0001', by: 'Syn Approver', reference: 'SYN-1' }]);
  const rule = change => validateProposal({ ...PROPOSAL, ...change }).rule;
  assert.match(proposalConflict(rule({ value: 10 }), base), /BOM-0001 \(approved\) already maps this budget to “Syn Operating Entity”/);
  assert.match(proposalConflict(rule({ account: { id: '*' }, value: 10 }), base), /all-accounts mapping and an account mapping to the same entity/);
  assert.match(proposalConflict(rule({ target: 'Syn Country Entity', value: 41 }), base), /would add to 101 %/);
  assert.equal(proposalConflict(rule({ target: 'Syn Country Entity', value: 40 }), base), null);
  assert.match(proposalConflict(rule({ target: 'Syn Country Entity', account: { id: '*' }, value: 50 }), base), /would add to 110 %/);
  assert.equal(proposalConflict(rule({ fiscalYear: { from: '2027-04-01' }, value: 90 }), base), null, 'another fiscal year');
  assert.equal(proposalConflict(rule({ value: 70, supersedes: 'BOM-0001' }), base), null, 'a revision replaces the mapping it revises');
});

test('four-eyes approval, revision, revocation and the change history', () => {
  const dir = tmp();
  let clock = Date.parse('2026-12-01T09:00:00Z');
  const svc = createOwnershipService(envFor(dir), { now: () => new Date(clock += 60_000) });
  try {
    assert.throws(() => svc.propose({ name: 'Nobody', roles: [] }, PROPOSAL), e => e.status === 403);
    const draft = svc.propose(editor, PROPOSAL);
    assert.deepEqual([draft.id, draft.status, draft.proposedBy], ['BOM-0001', 'draft', 'Syn Editor']);
    assert.throws(() => svc.propose(editor, PROPOSAL), e => e.status === 409 && /awaiting approval/.test(e.message), 'a second, identical draft is refused');
    assert.throws(() => svc.act(editor, 'BOM-0001', 'approve', { reference: 'SYN-1' }), e => e.status === 403, 'an editor cannot approve');
    assert.throws(() => svc.act(approver, 'BOM-0001', 'approve', {}), e => e.status === 400 && /reference/.test(e.message));
    const own = svc.propose(second, { ...PROPOSAL, target: 'Syn Country Entity', value: 10 });
    assert.throws(() => svc.act(second, own.id, 'approve', { reference: 'SYN-2' }), e => e.status === 403 && /four-eyes/.test(e.message), 'nobody approves their own proposal');
    assert.throws(() => svc.act(approver, own.id, 'withdraw'), e => e.status === 403, 'only the proposer withdraws');
    assert.equal(svc.act(second, own.id, 'withdraw').status, 'withdrawn');
    const approved = svc.act(approver, 'BOM-0001', 'approve', { reference: 'SYN-MEMO-1', note: 'Synthetic approval' });
    assert.deepEqual([approved.status, approved.approvedBy, approved.reference, approved.approvedAt], ['approved', 'Syn Approver', 'SYN-MEMO-1', '2026-12-01T09:04:00.000Z']);
    assert.throws(() => svc.act(approver, 'BOM-0001', 'approve', { reference: 'again' }), e => e.status === 409);
    // A revision supersedes the approved mapping only when it is approved itself.
    const revision = svc.propose(editor, { ...PROPOSAL, value: 75, supersedes: 'BOM-0001' });
    assert.equal(svc.state().rules.find(r => r.id === 'BOM-0001').status, 'approved', 'still in force while the revision awaits approval');
    assert.throws(() => svc.act(approver, revision.id, 'reject', {}), e => e.status === 400 && /reason/.test(e.message));
    svc.act(second, revision.id, 'approve', { reference: 'SYN-MEMO-2' });
    const state = svc.state();
    assert.deepEqual(state.rules.map(r => [r.id, r.status]), [['BOM-0001', 'superseded'], ['BOM-0002', 'withdrawn'], ['BOM-0003', 'approved']]);
    assert.equal(state.rules.find(r => r.id === 'BOM-0001').supersededBy, 'BOM-0003');
    assert.throws(() => svc.act(approver, 'BOM-0003', 'revoke', {}), e => e.status === 400);
    assert.equal(svc.act(approver, 'BOM-0003', 'revoke', { reference: 'SYN-MEMO-3', note: 'Synthetic revocation' }).status, 'revoked');
    const history = svc.state().history;
    assert.deepEqual(history.map(h => [h.seq, h.action, h.id, h.by]), [
      [7, 'revoke', 'BOM-0003', 'Syn Approver'], [6, 'approve', 'BOM-0003', 'Syn Second'], [5, 'propose', 'BOM-0003', 'Syn Editor'], [4, 'approve', 'BOM-0001', 'Syn Approver'],
      [3, 'withdraw', 'BOM-0002', 'Syn Second'], [2, 'propose', 'BOM-0002', 'Syn Second'], [1, 'propose', 'BOM-0001', 'Syn Editor']
    ]);
    assert.deepEqual(history.map(h => h.action), ['revoke', 'approve', 'propose', 'approve', 'withdraw', 'propose', 'propose'], 'newest first; refused requests leave no entry');
    assert.equal(history[0].reference, 'SYN-MEMO-3');
    assert.match(history.at(-1).mapping, /^FY 2026–27 · “Syn Holding Entity” → “Syn Operating Entity” · natural account 7101 · Syn Voice · 60 %$/);
    // The log file: outside the repository, owner-only, one signed line per change.
    const file = envFor(dir).BUDGET_OWNERSHIP_LOG;
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 7);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a log changed outside the dashboard applies nothing and accepts no change', () => {
  const dir = tmp();
  try {
    const svc = createOwnershipService(envFor(dir));
    svc.propose(editor, PROPOSAL);
    svc.act(approver, 'BOM-0001', 'approve', { reference: 'SYN-1' });
    const file = envFor(dir).BUDGET_OWNERSHIP_LOG;
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('"value":60', '"value":95'));
    const state = svc.state();
    assert.equal(state.integrity.ok, false);
    assert.match(state.integrity.error, /does not verify at entry 1 of 2.*No Finance-confirmed mapping is applied/);
    assert.ok(state.rules.every(r => r.verified === false));
    assert.throws(() => svc.propose(editor, { ...PROPOSAL, target: 'Syn Country Entity', value: 1 }), e => e.status === 409);
    // Reordered or removed entries are detected too; another key cannot verify it either.
    fs.writeFileSync(file, text.split('\n').filter(Boolean).reverse().join('\n') + '\n');
    assert.equal(svc.state().integrity.ok, false);
    fs.writeFileSync(file, text);
    assert.equal(svc.state().integrity.ok, true);
    assert.equal(createOwnershipService(envFor(dir, { BUDGET_OWNERSHIP_LOG_KEY: KEY.replace('0', '9') })).state().integrity.ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const env = { MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid', MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret', DASHBOARD_ACCESS_TOKEN: TOKEN };
async function withServer(extraEnv, run) {
  const calls = [];
  const handler = createDashboardHandler({ ...env, ...extraEnv }, { fetchFn: async url => { calls.push(String(url)); return Response.json({ data: [], meta: { total: 0 } }); } });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
  return calls;
}
const auth = (finance, extra = {}) => ({ Authorization: `Bearer ${TOKEN}`, ...(finance ? { 'X-Finance-Token': finance } : {}), ...extra });
const post = (base, p, body, finance, headers = { 'Content-Type': 'application/json' }) => fetch(base + p, { method: 'POST', headers: auth(finance, headers), body: typeof body === 'string' ? body : JSON.stringify(body) });

test('pilot status: disabled by default; misconfigured, active or blocked; two-person readiness; never a value', () => {
  const off = createOwnershipService({}).state().pilot;
  assert.equal(off.status, 'disabled');
  assert.match(off.reason, /pilot is disabled \(the default\)/);
  assert.deepEqual(off.settings, { BUDGET_OWNERSHIP_LOG: false, BUDGET_OWNERSHIP_LOG_KEY: false, FINANCE_CONFIG_USERS: false });
  assert.deepEqual([off.users, off.twoPersonReady, off.lastChangeAt, off.mode], [null, null, null, 'pilot']);
  const dir = tmp();
  try {
    const part = createOwnershipService({ BUDGET_OWNERSHIP_LOG: envFor(dir).BUDGET_OWNERSHIP_LOG, BUDGET_OWNERSHIP_LOG_KEY: 'short' }).state().pilot;
    assert.equal(part.status, 'misconfigured');
    assert.deepEqual(part.settings, { BUDGET_OWNERSHIP_LOG: true, BUDGET_OWNERSHIP_LOG_KEY: true, FINANCE_CONFIG_USERS: false });
    assert.equal(createOwnershipService(envFor(dir, { BUDGET_OWNERSHIP_LOG_KEY: 'short' })).state().pilot.status, 'misconfigured');
    // One person holding both roles cannot complete the four-eyes rule alone: active, but not ready.
    const solo = createOwnershipService(envFor(dir, { FINANCE_CONFIG_USERS: `Syn Second|editor+approver|${hash(APPROVER2)}` })).state().pilot;
    assert.deepEqual([solo.status, solo.twoPersonReady, solo.users], ['active', false, { total: 1, editors: 1, approvers: 1 }]);
    const svc = createOwnershipService(envFor(dir), { now: () => new Date('2026-12-02T09:00:00Z') });
    const empty = svc.state().pilot;
    assert.deepEqual([empty.status, empty.twoPersonReady, empty.users, empty.lastChangeAt], ['active', true, { total: 3, editors: 2, approvers: 2 }, null]);
    svc.propose(editor, PROPOSAL);
    assert.equal(svc.state().pilot.lastChangeAt, '2026-12-02T09:00:00.000Z');
    // The status never carries a setting's value: no path, key, token or token hash.
    const text = JSON.stringify(svc.state().pilot);
    for (const secret of [KEY, dir, EDITOR, APPROVER, hash(EDITOR), hash(APPROVER)]) assert.ok(!text.includes(secret));
    const file = envFor(dir).BUDGET_OWNERSHIP_LOG;
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"value":60', '"value":95'));
    const blocked = svc.state().pilot;
    assert.deepEqual([blocked.status, blocked.lastChangeAt], ['blocked', null]);
    assert.equal(pilotStatus({ enabled: false, status: 'disabled', reason: 'x' }, {}).status, 'disabled');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP: reading needs the dashboard token; changing also needs a Finance token and the role; the middleware is never written', async () => {
  const dir = tmp();
  try {
    const calls = await withServer(envFor(dir), async base => {
      const P = '/api/finance-config/budget-ownership';
      assert.equal((await fetch(base + P)).status, 401);
      const read = await (await fetch(base + P, { headers: auth() })).json();
      assert.deepEqual([read.configured, read.rules, read.integrity.ok], [true, [], true]);
      assert.equal((await fetch(base + '/api/finance-config/session', { headers: auth('wrong-token-0123456789abcdefghijklmnop') })).status, 401);
      assert.deepEqual(await (await fetch(base + '/api/finance-config/session', { headers: auth(APPROVER) })).json(), { name: 'Syn Approver', roles: ['approver'] });
      assert.equal((await post(base, P + '/proposals', PROPOSAL, null)).status, 401, 'no Finance token');
      assert.equal((await fetch(base + P + '/proposals', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Finance-Token': EDITOR }, body: JSON.stringify(PROPOSAL) })).status, 401, 'no dashboard token');
      assert.equal((await fetch(base + P + '/proposals', { headers: auth(EDITOR) })).status, 405);
      assert.equal((await fetch(base + P, { method: 'POST', headers: auth(EDITOR) })).status, 405);
      assert.equal((await post(base, P + '/proposals', PROPOSAL, EDITOR, { 'Content-Type': 'text/plain' })).status, 415);
      assert.equal((await post(base, P + '/proposals', '{', EDITOR)).status, 400);
      assert.equal((await post(base, P + '/proposals', { ...PROPOSAL, note: 'x'.repeat(9000) }, EDITOR)).status, 413);
      const created = await post(base, P + '/proposals', PROPOSAL, EDITOR);
      assert.equal(created.status, 201);
      const body = await created.json();
      assert.deepEqual([body.rule.id, body.rule.status, body.rules.length, body.history.length], ['BOM-0001', 'draft', 1, 1]);
      assert.equal((await post(base, P + '/BOM-0001/approve', { reference: 'SYN-1' }, EDITOR)).status, 403);
      assert.equal((await post(base, P + '/BOM-0001/approve', { reference: 'SYN-1' }, APPROVER)).status, 200);
      assert.equal((await post(base, P + '/BOM-0001/delete', {}, APPROVER)).status, 404);
      assert.equal((await post(base, P + '/BOM-0009/revoke', { reference: 'SYN-9' }, APPROVER)).status, 404);
      const after = await (await fetch(base + P, { headers: auth() })).json();
      assert.deepEqual(after.rules.map(r => [r.id, r.status, r.approvedBy, r.reference, r.verified]), [['BOM-0001', 'approved', 'Syn Approver', 'SYN-1', true]]);
      // Every other route stays read-only (GET only).
      assert.equal((await fetch(base + '/api/lines', { method: 'POST', headers: auth() })).status, 405);
      assert.equal((await fetch(base + '/api/budget', { method: 'PUT', headers: auth() })).status, 405);
      const meta = await (await fetch(base + '/api/meta', { headers: auth() })).json();
      assert.deepEqual([meta.financeConfig, meta.financeConfigStatus], [true, 'enabled']);
    });
    assert.deepEqual(calls, [], 'no middleware request at all');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP: without the settings, Financial Configuration is read-only and applies nothing', async () => {
  await withServer({}, async base => {
    const read = await (await fetch(base + '/api/finance-config/budget-ownership', { headers: auth() })).json();
    assert.deepEqual([read.configured, read.rules], [false, []]);
    assert.match(read.reason, /not set up on this server/);
    assert.equal((await post(base, '/api/finance-config/budget-ownership/proposals', PROPOSAL, EDITOR)).status, 503);
    assert.equal(read.pilot.status, 'disabled');
    const meta = await (await fetch(base + '/api/meta', { headers: auth() })).json();
    assert.deepEqual([meta.financeConfig, meta.financeConfigStatus], [false, 'disabled']);
  });
});
