import test from 'node:test';
import assert from 'node:assert/strict';
import { hqHeldBudgetKpi, budgetReportCardKpi, hqHeldAvailabilityPrompt, otherEntityBudgetReference, budgetFor } from '../public/it/budget.mjs';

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

test('Budget Report card uses the reconciled HQ amount as an explicitly non-allocated reference', () => {
  const local = budgetFor(budget, params);
  const card = budgetReportCardKpi({ id: 'budget', value: local.total }, otherEntityBudgetReference(budget, params));
  assert.equal(card.value, 2500);
  assert.equal(card.label, 'Budget (HQ-held)');
  assert.match(card.basis.text, /reference, not an allocation to NI Canada/);
  assert.equal(card.reference, true);
  assert.notEqual(typeof local.total, 'number', 'subsidiary availability and allocation cannot be inferred');
});

test('Budget Report does not replace complete local budgets or loading values with a HQ reference', () => {
  const ref = otherEntityBudgetReference(budget, params);
  const local = { id: 'budget', value: 90 };
  const loading = { id: 'budget', value: { na: true, loading: true, reason: 'Reading lines' } };
  assert.equal(budgetReportCardKpi(local, ref), local);
  assert.equal(budgetReportCardKpi(loading, ref), loading);
});

test('Budget Report does not replace N/A when no verified central budget exists', () => {
  const missing = { id: 'budget', value: { na: true, reason: 'Missing budget' } };
  assert.equal(budgetReportCardKpi(missing, null), missing);
});

test('HQ availability prompt keeps local Budget Available N/A and links to consolidated source', () => {
  const ref = otherEntityBudgetReference(budget, params);
  const local = { id: 'available', value: { na: true, reason: 'No NI Canada approved allocation' }, format: 'cad' };
  const out = hqHeldAvailabilityPrompt(local, ref);
  assert.strictEqual(out.value, local.value, 'must never replace unknown Canada availability with HQ amount');
  assert.equal(out.hqBalanceLink, true);
  assert.equal(out.detailsLabel, 'View consolidated balances →');
  assert.match(out.status.text, /NI Canada/);
  assert.match(out.status.text, /NI Global - Consolidated/);
  assert.match(out.note, /NOT NI Canada available budget/);
});

test('HQ available-percent prompt cannot manufacture a Canada percentage', () => {
  const ref = otherEntityBudgetReference(budget, params);
  const local = { id: 'availablePct', value: { na: true, reason: 'No allocation' }, format: 'pct' };
  const out = hqHeldAvailabilityPrompt(local, ref);
  assert.strictEqual(out.value, local.value);
  assert.equal(out.hqBalanceLink, true);
});

test('availability prompt does not replace complete or loading values', () => {
  const ref = otherEntityBudgetReference(budget, params);
  const complete = { value: 90, id: 'available' };
  const loading = { value: { na: true, loading: true, reason: 'Waiting for budget' }, id: 'availablePct' };
  assert.strictEqual(hqHeldAvailabilityPrompt(complete, ref), complete);
  assert.strictEqual(hqHeldAvailabilityPrompt(loading, ref), loading);
  assert.strictEqual(hqHeldAvailabilityPrompt({ value: { na: true } }, null).hqBalanceLink, undefined);
});
