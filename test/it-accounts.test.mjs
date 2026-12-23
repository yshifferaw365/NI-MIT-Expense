import test from 'node:test';
import assert from 'node:assert/strict';
import { accountPath, categoriesOf, decodeEntities, describeAccount, naturalAccountFields, resolveMapping } from '../public/it/accounts.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { applyFilters, buildItView, currentMapping, itAccount, itAccounts, resolveItMapping, summarize } from '../public/it/model.mjs';

// Synthetic fixtures only: invented account names, ids and amounts in a fictional chart of accounts.
const ROOT = 'Expense : Information Technology';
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
  assert.deepEqual(accountPath(`${ROOT} : Kit &lt; $5k`), ['Expense', 'Information Technology', 'Kit < $5k']);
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
    line({ accountNumber: '9003', accountId: '99', accountName: `${ROOT} : Platforms : Storage` }),
    line({ accountNumber: '9003', accountId: '99', accountName: `${ROOT} : Platforms : Storage` }),
    line({ accountNumber: '9003', accountId: '99', accountName: 'Expense : Moved : Storage' }), // the most common name under the root wins
    line({ accountNumber: '7777', accountName: `${ROOT} : Not approved` })                    // outside the approved identifiers
  ];
  const m = resolveMapping(base, rows);
  assert.equal(m.resolved, true);
  assert.deepEqual(m.accounts.map(a => a.category), ['Alpha Services', 'Platforms', 'Platforms', 'GL 9004 (name not loaded)']);
  assert.deepEqual(m.accounts.map(a => a.label), ['9001 · Alpha Services', '9002 · Hosting', '9003 · Storage', 'GL 9004 (name not loaded)']);
  assert.deepEqual(m.accounts.map(a => a.idMatches), [true, true, false, null], 'internal ids are checked against the approved list');
  assert.deepEqual(m.groups.map(g => [g.key, g.accounts.map(a => a.number)]), [['Alpha Services', ['9001']], ['Platforms', ['9002', '9003']], ['GL 9004 (name not loaded)', ['9004']]]);
  assert.deepEqual(categoriesOf(m), ['Alpha Services', 'Platforms', 'GL 9004 (name not loaded)']);
  assert.equal(m.accounts[3].named, false);
});

test('itAccount names identifier-only accounts from the line, then from the resolution', () => {
  const fresh = Object.freeze({ ...base });
  const row = line({ accountNumber: '9002', accountName: `${ROOT} : Platforms : Hosting` });
  assert.equal(itAccount(row, fresh).category, 'Platforms', 'named from the line before any resolution');
  assert.equal(itAccount(line({ accountNumber: '7777' }), fresh), null, 'not an approved identifier');
  assert.equal(itAccounts(fresh)[1].category, 'GL 9002 (name not loaded)', 'no lines resolved yet');
  resolveItMapping(fresh, [row]);
  assert.equal(currentMapping(fresh).resolved, true);
  // A line carrying another name still groups the way the resolution does, so every view agrees.
  assert.equal(itAccount(line({ accountNumber: '9002', accountName: 'Expense : Elsewhere : Hosting' }), fresh).category, 'Platforms');
  assert.equal(itAccounts(fresh)[1].label, '9002 · Hosting');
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

test('the approved IT scope holds identifiers only, and the field report marks unavailable data', () => {
  for (const a of IT_MAPPING.accounts) {
    assert.deepEqual(Object.keys(a).sort(), ['id', 'number'], 'no hand-typed names or categories in the mapping');
    assert.match(a.number, /^\d+$/);
    assert.match(a.id, /^\d+$/);
  }
  const fields = naturalAccountFields(resolveMapping(base, []));
  const status = Object.fromEntries(fields.map(f => [f.field, f.status]));
  assert.equal(status['Natural Account Group'], 'unavailable');
  assert.equal(status['Approved budget by natural account'], 'unavailable');
  assert.equal(status['Parent account'], 'derived');
  assert.equal(status['Account name'], 'available');
});
