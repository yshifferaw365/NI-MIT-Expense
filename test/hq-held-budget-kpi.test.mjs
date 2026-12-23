import test from 'node:test';
import assert from 'node:assert/strict';
import { hqHeldBudgetKpi, otherEntityBudgetReference, budgetFor } from '../public/it/budget.mjs';

const months = Array.from({ length: 12 }, (_, i) => {
  const m = i < 9 ? i + 4 : i - 8, y = i < 9 ? 2026 : 2027;
  return y + '-' + String(m).padStart(2, '0');
});
const range = { period: 'full', months, nominalTo: '2027-03-31' };
const accounts = [{ id: '100', number: '5151', label: 'IT', category: 'Information Technology' }];
const budget = {
  state: 'ok', complete: true, fromDate: '2026-04-01', toDate: '2027-03-31', excludedAccounts: [],
  rows: [{
    lineId: 'line-1', accountId: '100', accountNumber: '5151',
    accountName: 'Expense : Information Technology : IT',
    subsidiary: 'NI Global - Consolidated', currency: 'CAD', version: 'Approved',
    from: '2026-04-01', to: '2027-03-31', cad: 2500
  }]
};
const params = { range, accounts, root: 'Expense : Information Technology', filters: { subsidiary: 'NI Canada', currency: 'CAD' } };

test('central IT budget is visible as full-year reference with correct source holder', () => {
  const ref = otherEntityBudgetReference(budget, params);
  assert.equal(ref?.amount, 2500);
  const original = { id: 'budget', label: 'Budget', value: { na: true, reason: 'entity mismatch' } };
  const kpi = hqHeldBudgetKpi(original, ref);
  assert.equal(kpi.value, 2500);
  assert.match(kpi.label, /HQ-held/);
  assert.match(kpi.basis.text, /NI Global - Consolidated/);
  assert.match(kpi.basis.text, /NI Canada/);
  assert.match(kpi.note, /Budget Available for NI Canada stays N\/A/);
  assert.equal(kpi.reference, true);
  assert.deepEqual(original.value, { na: true, reason: 'entity mismatch' });
});

test('local NI Canada budget remains N/A; HQ card is strictly presentation only', () => {
  const selected = budgetFor(budget, params);
  assert.notEqual(typeof selected.total, 'number');
  const ref = otherEntityBudgetReference(budget, params);
  const kpi = hqHeldBudgetKpi({ id: 'budget', value: selected.total }, ref);
  assert.equal(kpi.value, 2500);
  assert.notEqual(typeof selected.total, 'number', 'the card does not allocate the budget to NI Canada');
  assert.match(kpi.formula, /cannot calculate its available balance/);
});

test('no HQ reference displayed if source is incomplete or already belongs to local entity', () => {
  const base = { id: 'budget', value: { na: true } };
  assert.equal(hqHeldBudgetKpi(base, null), base);
  assert.equal(otherEntityBudgetReference({ ...budget, complete: false }, params), null);
  assert.equal(otherEntityBudgetReference(budget, { ...params, filters: { subsidiary: 'NI Global - Consolidated' } }), null);
});

test('reference never gives a local budget when scoped by unsupported project filter', () => {
  assert.equal(otherEntityBudgetReference(budget, { ...params, filters: { subsidiary: 'NI Canada', project: 'Technology' } }), null);
});
