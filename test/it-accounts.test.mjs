import test from 'node:test';
import assert from 'node:assert/strict';
import { accountPath, categoriesOf, decodeEntities, describeAccount, naturalAccountFields, resolveMapping } from '../public/it/accounts.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { applyFilters, buildItView, currentMapping, itAccount, itAccounts, resolveItMapping, summarize } from '../public/it/model.mjs';

// Synthetic fixtures only: invented account names, ids and amounts in a fictional chart of accounts.
const ROOT = 'Synthetic Expense : Synthetic Technology';
const base = Object.freeze({
  version: 'test', basis: 'test', parent: ROOT, status: 'test',
  accounts: Object.freeze([{ number: '9001', id: '11' }, { number: '9002', id: '12' }, { number: '9003', id: '13' }, { number: '9004', id: '14' }])
});
let n = 0;
const line = o => ({
  lineKey: 'L' + (++n), transactionId: 'T' + n, tranId: 'DOC-' + n, tranDate: '2026-11-10', recordType: 'vendorbill', subsidiary: 'Sub A',
  accountId: '11', accountNumber: '9001', accountName: `${ROOT} : Alpha Services`, accountType: 'Expense',
  baseCurrency: 'CAD', currency: 'CAD', amount: 100, cadAmount: 100, glPosting: true, voided: false, isSummaryLine: false, ...o
});

test('account names are decoded and split along the NetSuite hierarchy', () => {
  assert.equal(decodeEntities('Kit &lt; $5k &amp; more'), 'Kit < $5k & more');
  assert.deepEqual(accountPath(`${ROOT} : Kit &lt; $5k`), ['Synthetic Expense', 'Synthetic Technology', 'Kit < $5k']);
  const d = describeAccount(line({ accountName: `${ROOT} : Platforms : Hosting` }), base);
  assert.deepEqual([d.underRoot, d.category, d.leaf, d.parent, d.depth], [true, 'Platforms', 'Hosting', `${ROOT} : Platforms`, 2]);
  const out = describeAccount(line({ accountName: 'Expense : Office : Hosting' }), base);
  assert.deepEqual([out.underRoot, out.category], [false, null]);
  assert.equal(describeAccount(line({ accountName: `${ROOT}X : Hosting` }), base).underRoot, false, 'a prefix is not a parent');
});

test('categories come from the NetSuite hierarchy, never from typed names', () => {
  const rows = [
    line({}),
    line({ accountNumber: '9002', accountId: '12', accountName: `${ROOT} : Platforms : Hosting` }),
    line({ accountNumber: '9003', accountId: '13', accountName: `${ROOT} : Platforms : Storage` }),
    line({ accountNumber: '9003', accountId: '13', accountName: `${ROOT} : Platforms : Storage` }),
    line({ accountNumber: '9003', accountId: '13', accountName: 'Expense : Moved : Storage' }), // the most common name under the root wins
    line({ accountNumber: '9030', accountId: '13', accountName: `${ROOT} : Platforms : Storage` }), // same internal id, another number: flagged
    line({ accountNumber: '9001', accountId: '99', accountName: `${ROOT} : Not in scope` }),     // same number, another internal id: not this account
    line({ accountNumber: '7777', accountId: '77', accountName: `${ROOT} : Not in scope` })       // outside the scope
  ];
  const m = resolveMapping(base, rows);
  assert.equal(m.resolved, true);
  assert.deepEqual(m.accounts.map(a => a.category), ['Alpha Services', 'Platforms', 'Platforms', 'GL 9004 (name not loaded)']);
  assert.deepEqual(m.accounts.map(a => a.label), ['9001 · Alpha Services', '9002 · Hosting', '9003 · Storage', 'GL 9004 (name not loaded)']);
  assert.deepEqual(m.accounts.map(a => a.idMatches), [true, true, false, null], 'the internal id is the key; a changed number is flagged');
  assert.deepEqual(m.groups.map(g => [g.key, g.accounts.map(a => a.number)]), [['Alpha Services', ['9001']], ['Platforms', ['9002', '9003']], ['GL 9004 (name not loaded)', ['9004']]]);
  assert.deepEqual(categoriesOf(m), ['Alpha Services', 'Platforms', 'GL 9004 (name not loaded)']);
  assert.equal(m.accounts[3].named, false);
});

test('itAccount names identifier-only accounts from the line, then from the resolution', () => {
  const fresh = Object.freeze({ ...base });
  const row = line({ accountNumber: '9002', accountId: '12', accountName: `${ROOT} : Platforms : Hosting` });
  assert.equal(itAccount(row, fresh).category, 'Platforms', 'named from the line before any resolution');
  assert.equal(itAccount(line({ accountNumber: '7777', accountId: '77' }), fresh), null, 'not an account in scope');
  assert.equal(itAccount(line({ accountNumber: '9002', accountId: '77' }), fresh), null, 'matched by internal id, not by number');
  assert.equal(itAccount({ accountNumber: '9002', accountName: `${ROOT} : Platforms : Hosting` }, fresh).number, '9002', 'by number only when the line has no id');
  assert.equal(itAccounts(fresh)[1].category, 'GL 9002 (name not loaded)', 'no lines resolved yet');
  resolveItMapping(fresh, [row]);
  assert.equal(currentMapping(fresh).resolved, true);
  // A line carrying another name still groups the way the resolution does, so every view agrees.
  assert.equal(itAccount(line({ accountNumber: '9002', accountId: '12', accountName: 'Expense : Elsewhere : Hosting' }), fresh).category, 'Platforms');
  assert.equal(itAccounts(fresh)[1].label, '9002 · Hosting');
});

test('lines posted to the scope root itself count, in their own group', () => {
  const withRoot = Object.freeze({ ...base, accounts: Object.freeze([...base.accounts, { number: '9000', id: '10' }]) });
  const rows = [line({}), line({ accountNumber: '9000', accountId: '10', accountName: ROOT, amount: 5, cadAmount: 5 })];
  const v = buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), fy: 2026, period: 'ytd', today: '2026-12-22', mapping: withRoot, load: {} });
  assert.deepEqual(v.actual.categories.map(c => [c.key, c.cad]), [['Alpha Services', 100], ['Synthetic Technology (posted to parent)', 5]]);
  assert.equal(v.actual.cad, 105);
  assert.equal(v.health.categories.reconciled, true);
});

test('category totals reconcile with posted IT expenditure; filters use NetSuite categories and ledger currency', () => {
  const rows = [
    line({ amount: 100, cadAmount: 100 }),
    line({ accountNumber: '9002', accountId: '12', accountName: `${ROOT} : Platforms : Hosting`, amount: 250, cadAmount: 250 }),
    line({ accountNumber: '9003', accountId: '13', accountName: `${ROOT} : Platforms : Storage`, amount: -40, cadAmount: -40 }),
    line({ accountNumber: '9003', accountId: '13', accountName: `${ROOT} : Platforms : Storage`, baseCurrency: 'KES', currency: 'KES', amount: 5000, cadAmount: 50 })
  ];
  const v = buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), fy: 2026, period: 'ytd', today: '2026-12-22', mapping: base, load: {} });
  assert.deepEqual(v.actual.categories.map(c => [c.key, c.cad, c.accounts]), [['Alpha Services', 100, ['9001']], ['Platforms', 260, ['9002', '9003']]]);
  assert.equal(v.actual.cad, 360);
  assert.deepEqual([v.health.categories.sum, v.health.categories.total, v.health.categories.reconciled], [360, 360, true]);
  assert.deepEqual(v.heat.rows.map(r => r.key), ['Alpha Services', 'Platforms']);
  const platforms = buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), fy: 2026, period: 'ytd', today: '2026-12-22', mapping: base, load: {}, filters: { category: 'Platforms' } });
  assert.equal(platforms.actual.cad, 260);
  assert.deepEqual(applyFilters(rows, { currency: 'KES' }, new Map(), base).map(r => r.cadAmount), [50]);
  const s = summarize(rows, new Map(), v.mapping);
  assert.deepEqual(s.accounts.map(a => [a.key, a.category]).sort(), [['9001', 'Alpha Services'], ['9002', 'Platforms'], ['9003', 'Platforms']]);
});

test('the code holds no natural account: the scope starts empty, and the field report marks unavailable data', () => {
  assert.equal(IT_MAPPING.parent, null, 'no scope root until one is chosen from the discovered hierarchy');
  assert.deepEqual([...IT_MAPPING.accounts], []);
  const fields = naturalAccountFields(resolveMapping(base, []));
  const status = Object.fromEntries(fields.map(f => [f.field, f.status]));
  assert.equal(status['Natural Account Group'], 'unavailable');
  assert.equal(status['Approved budget by natural account, fiscal year, period and version'], 'unavailable');
  assert.equal(status['Monthly budget phasing'], 'unavailable');
  assert.equal(status['Approved forecast'], 'unavailable');
  assert.equal(status['Natural account list (chart of accounts)'], 'derived');
  assert.equal(status['Parent account'], 'derived');
  assert.equal(status['Account name'], 'available');
  assert.equal(status['Hard commitments (open PO unbilled)'], 'available');
});
