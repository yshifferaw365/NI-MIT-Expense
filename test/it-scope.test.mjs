import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { accountsUnder, addDiscovery, buildScope, emptyDirectory, isExpenseType, resolveRoot, savedScope, scopeCandidates } from '../public/it/scope.mjs';
import { EMPTY_SCOPE, IT_MAPPING, setItScope } from '../public/it/mapping.mjs';
import { itAccountIds } from '../public/it/model.mjs';
import { budgetPosition } from '../public/it/payments.mjs';
import { isNA } from '../public/it/model.mjs';
import { SYN_ACCOUNTS, SYN_ROOT, syntheticMonth } from './fixtures/synthetic-scope.mjs';

// Synthetic only: the directory is built from invented /api/accounts results, as the dashboard builds it at run time.
const other = (id, number, path, type = 'Expense', lines = 1) => ({ id, number, name: path, type, lines });
const directory = () => {
  const dir = emptyDirectory();
  addDiscovery(dir, syntheticMonth('2026-10', SYN_ACCOUNTS.slice(0, 4), [other('9900', '7900', 'Synthetic Expense : Synthetic Travel : Syn Local')]));
  addDiscovery(dir, syntheticMonth('2026-11', SYN_ACCOUNTS, [other('9800', '1800', 'Synthetic Assets : Syn Bank', 'Bank')]));
  return dir;
};

test('expense types: Expense and Other Expense only', () => {
  for (const t of ['Expense', 'Other Expense', 'OthExpense', ' expense ']) assert.equal(isExpenseType(t), true, t);
  for (const t of ['Deferred Expense', 'DeferExpense', 'Bank', 'Accounts Payable', null]) assert.equal(isExpenseType(t), false, String(t));
});

test('the directory merges months, takes names from the newest month, and a re-read month replaces its earlier reading', () => {
  const dir = directory();
  assert.equal(dir.accounts.size, 8);
  const voice = dir.accounts.get('9101');
  assert.deepEqual([voice.lines, [...voice.months].sort()], [2, ['2026-10', '2026-11']]);
  // A rename in the newer month wins; reading the month again does not double-count.
  const renamed = syntheticMonth('2026-11', SYN_ACCOUNTS.map(a => (a.id === '9101' ? { ...a, leaf: 'Syn Voice Renamed' } : a)));
  assert.deepEqual(addDiscovery(dir, renamed), []);
  assert.equal(dir.accounts.get('9101').name, `${SYN_ROOT} : Syn Voice Renamed`);
  assert.equal(dir.accounts.get('9101').lines, 2);
  assert.equal(dir.accounts.has('9800'), false, 'an account only seen in the earlier reading of the month is gone');
  // An older month read later does not overwrite the newer name.
  addDiscovery(dir, syntheticMonth('2026-09', SYN_ACCOUNTS.slice(0, 1)));
  assert.equal(dir.accounts.get('9101').name, `${SYN_ROOT} : Syn Voice Renamed`);
});

test('scope candidates are the parents of expense accounts; a scope holds every account under its root, including the root', () => {
  const dir = directory();
  const paths = scopeCandidates(dir).map(c => [c.path, c.accounts, c.groups]);
  assert.deepEqual(paths, [['Synthetic Expense', 7, 2], ['Synthetic Expense : Synthetic Technology', 6, 6], ['Synthetic Expense : Synthetic Travel', 1, 1]]);
  assert.deepEqual(accountsUnder(dir, SYN_ROOT).map(a => a.number), ['7101', '7102', '7103', '7104', '7105', '7106']);
  addDiscovery(dir, syntheticMonth('2026-12', [], [other('9100', '7100', SYN_ROOT)]));
  assert.equal(accountsUnder(dir, SYN_ROOT)[0].id, '9100', 'a parent account that carries postings is in scope');
  assert.equal(scopeCandidates(dir).find(c => c.path === SYN_ROOT).accounts, 7);
});

test('the scope root: remembered, followed after a rename, server default, otherwise asked', () => {
  const dir = directory();
  assert.deepEqual(resolveRoot(dir, { root: SYN_ROOT, ids: [] }), { root: SYN_ROOT, how: 'saved' });
  const ids = SYN_ACCOUNTS.map(a => a.id);
  const moved = resolveRoot(dir, { root: 'Synthetic Expense : Old Technology Name', ids });
  assert.equal(moved.root, SYN_ROOT);
  assert.equal(moved.how, 'renamed');
  assert.match(moved.note, /Old Technology Name/);
  assert.deepEqual(resolveRoot(dir, null, SYN_ROOT), { root: SYN_ROOT, how: 'config' });
  assert.equal(resolveRoot(dir, null, 'Not In The Hierarchy').root, null);
  assert.equal(resolveRoot(dir, null).root, null);
});

test('the scope is built from the directory, remembered as identifiers only, and drives the account ids loaded', () => {
  assert.equal(IT_MAPPING, EMPTY_SCOPE);
  assert.deepEqual(itAccountIds(), [], 'no scope: nothing is loaded');
  const scope = buildScope(directory(), SYN_ROOT, { how: 'chosen' });
  assert.equal(scope.parent, SYN_ROOT);
  assert.equal(scope.version, 'discovered 2026-11');
  assert.deepEqual(scope.accounts.map(a => [a.id, a.number, a.firstMonth, a.lastMonth]), SYN_ACCOUNTS.map((a, i) => [a.id, a.number, i < 4 ? '2026-10' : '2026-11', '2026-11']));
  assert.ok(Object.isFrozen(scope) && Object.isFrozen(scope.accounts));
  assert.deepEqual(savedScope(scope), { root: SYN_ROOT, ids: SYN_ACCOUNTS.map(a => a.id) });
  setItScope(scope);
  assert.equal(IT_MAPPING, scope, 'the live binding follows the chosen scope');
  assert.deepEqual(itAccountIds(), SYN_ACCOUNTS.map(a => a.id));
  setItScope(EMPTY_SCOPE);
});

test('report measures: Total Forecast = Actuals + Hard Commitments; Budget Available and % are N/A without a budget', () => {
  const none = budgetPosition({ budget: undefined, actual: 1000, commitments: { low: 200, high: 250 } });
  assert.deepEqual([none.totalForecast, none.totalForecastLow], [1250, 1200]);
  for (const k of ['budget', 'remaining', 'available', 'availablePct', 'utilization']) assert.ok(isNA(none[k]), k + ' is N/A, never zero');
  const loading = budgetPosition({ budget: undefined, actual: 1000, commitments: null });
  assert.ok(isNA(loading.totalForecast), 'no forecast while commitments are unknown');
  const funded = budgetPosition({ budget: 5000, actual: 1000, commitments: { low: 250, high: 250 } });
  assert.deepEqual([funded.totalForecast, funded.remaining, funded.available, funded.availablePct, funded.utilization], [1250, 4000, 3750, 0.75, 0.2]);
  const over = budgetPosition({ budget: 1000, actual: 900, commitments: { low: 300, high: 300 } });
  assert.deepEqual([over.available, over.availablePct], [-200, -0.2]);
});

test('no natural account identifier or name is written in the dashboard code', () => {
  const files = ['public/it', 'public', 'server', 'lib'].flatMap(dir => readdirSync(dir).filter(f => /\.(mjs|js|html)$/.test(f)).map(f => `${dir}/${f}`));
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\b51[0-9]{2}\b(?![-–]?\d)/, `${file}: a 51xx account number`);
    assert.doesNotMatch(text, /Information Technology/, `${file}: a NetSuite account name`);
  }
});
