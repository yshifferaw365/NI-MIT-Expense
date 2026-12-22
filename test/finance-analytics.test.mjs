import test from 'node:test';
import assert from 'node:assert/strict';
import { isExpensePosting, filterLines, deriveSnapshot, formatAmount } from '../public/analytics.mjs';

const row = (overrides = {}) => ({
  lineKey: 'L1', tranDate: '2026-06-02', tranId: 'B1', accountNumber: '6100',
  accountName: 'Professional services', accountType: 'Expense', subsidiary: 'Subsidiary A',
  entity: 'Example vendor', amount: 150, baseCurrency: 'CAD', foreignAmount: 150,
  currency: 'CAD', isMainline: false, isTaxLine: false, isSummaryLine: false, voided: false,
  glPosting: true, ...overrides
});

test('expense classification excludes vendor bill payable mainline and nonposting data', () => {
  assert.equal(isExpensePosting(row()), true);
  for (const excluded of [
    { isMainline: true, amount: -150, accountType: 'Accounts Payable' },
    { isTaxLine: true }, { isSummaryLine: true }, { voided: true },
    { glPosting: false }, { accountType: 'Accounts Payable' },
    { accountType: 'Income' }, { amount: null }, { baseCurrency: null }
  ]) assert.equal(isExpensePosting(row(excluded)), false);
});

test('isolates amount totals by subsidiary base currency and does not net against payable mainline', () => {
  const data = [
    row(), row({ lineKey: 'L2', amount: 50 }),
    row({ lineKey: 'L3', isMainline: true, amount: -200, accountType: 'Accounts Payable' }),
    row({ lineKey: 'L4', baseCurrency: 'USD', amount: 80, subsidiary: 'Subsidiary B' })
  ];
  const stats = deriveSnapshot(data);
  assert.equal(stats.visible.length, 4);
  assert.equal(stats.expenses.length, 3);
  assert.deepEqual(stats.totals, [{ currency: 'CAD', amount: 200 }, { currency: 'USD', amount: 80 }]);
});

test('filtered sample affects all KPIs consistently', () => {
  const data = [row(), row({ lineKey: 'L2', accountNumber: '6200', accountName: 'Travel', tranDate: '2026-01-04' })];
  assert.equal(filterLines(data, { search: 'Travel' }).length, 1);
  assert.equal(deriveSnapshot(data, { start: '2026-05-01', account: '6100' }).expenses.length, 1);
  assert.equal(deriveSnapshot(data, { end: '2026-02-01' }).expenses.length, 1);
});

test('empty or unsuitable page shows no expense totals rather than inventing spend', () => {
  const stats = deriveSnapshot([row({ isMainline: true, accountType: 'Accounts Payable' })]);
  assert.equal(stats.expenses.length, 0);
  assert.deepEqual(stats.totals, []);
  assert.deepEqual(stats.periods, []);
});

test('mixed signs remain signed within their currency', () => {
  const stats = deriveSnapshot([row(), row({ amount: -20 })]);
  assert.deepEqual(stats.totals, [{ currency: 'CAD', amount: 130 }]);
});

test('number formatting is tolerant of unknown currency codes', () => {
  assert.match(formatAmount(12.5, 'CAD'), /CAD/);
  assert.equal(formatAmount(null, 'CAD'), '—');
});
