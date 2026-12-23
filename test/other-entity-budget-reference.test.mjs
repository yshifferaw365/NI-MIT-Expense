import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetFor, otherEntityBudgetReference } from '../public/it/budget.mjs';

const months = Array.from({ length: 12 }, (_, i) => {
  const year = i < 9 ? 2026 : 2027, month = i < 9 ? i + 4 : i - 8;
  return `${year}-${String(month).padStart(2, '0')}`;
});
const accounts = [{ id: '101', number: '5151', label: 'IT Software', category: 'IT' }];
const range = { months, period: 'full', nominalTo: '2027-03-31' };
const row = (subsidiary, lineId = 'b1', cad = 1000) => ({
  lineId, accountId: '101', accountNumber: '5151', accountName: 'Expense : Information Technology : IT Software',
  from: '2026-04-01', to: '2027-03-31', cad, subsidiary, currency: 'CAD', version: 'Version 1'
});
const source = (rows = [row('NI Global - Consolidated')]) => ({
  state: 'ok', complete: true, fromDate: '2026-04-01', toDate: '2027-03-31',
  rows, excludedAccounts: []
});
const opts = (src, filters = { subsidiary: 'NI Canada' }) => [src, {
  accounts, range, filters, version: null, root: 'Expense : Information Technology'
}];

test('NI Canada sees a separately labelled HQ-held budget source reference', () => {
  const src = source();
  const selected = budgetFor(...opts(src));
  assert.notEqual(typeof selected.total, 'number', 'HQ budget must not become a Canada allocation');
  const ref = otherEntityBudgetReference(...opts(src));
  assert.equal(ref?.holder, 'NI Global - Consolidated');
  assert.equal(ref?.selectedEntity, 'NI Canada');
  assert.equal(ref?.amount, 1000);
  assert.equal(ref?.lineCount, 1);
});
test('all subsidiaries and the budget holding entity never show a misleading other-entity reference', () => {
  assert.equal(otherEntityBudgetReference(...opts(source(), { subsidiary: '' })), null);
  assert.equal(otherEntityBudgetReference(...opts(source(), { subsidiary: 'NI Global - Consolidated' })), null);
});
test('never display an incomplete or ambiguous annual budget as a verified reference', () => {
  assert.equal(otherEntityBudgetReference(...opts({ ...source(), complete: false })), null);
  assert.equal(otherEntityBudgetReference(...opts(source([
    row('NI Global - Consolidated'), row('NI Kenya', 'b2', 200)
  ]))), null);
});
test('unsupported project filters do not silently re-label a broader budget as project-specific', () => {
  assert.equal(otherEntityBudgetReference(...opts(source(), { subsidiary: 'NI Canada', project: 'Project X' })), null);
});
