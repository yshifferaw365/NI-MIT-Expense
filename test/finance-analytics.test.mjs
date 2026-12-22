import test from 'node:test';
import assert from 'node:assert/strict';
import { attachVendors, cadEquivalent, cadSignCorrected, isExpensePosting, filterLines, deriveSnapshot, formatAmount } from '../public/analytics.mjs';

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

test('expense lines inherit the vendor from their bill mainline for search and vendor totals', () => {
  const data = [
    row({ lineKey: 'M', transactionId: 'T1', isMainline: true, accountType: 'Accounts Payable', amount: -150, entity: 'Vendor A' }),
    row({ lineKey: 'E', transactionId: 'T1', entity: null }),
    row({ lineKey: 'X', transactionId: 'T2', entity: null, amount: 40 })
  ];
  assert.deepEqual(attachVendors(data).map(r => r.vendor), ['Vendor A', 'Vendor A', null]);
  const stats = deriveSnapshot(data);
  assert.deepEqual(stats.vendors.map(v => [v.name, v.amount]), [['Vendor A', 150], ['Vendor not in loaded lines', 40]]);
  assert.equal(stats.bills, 2);
  // Vendor search finds the expense line even though only the mainline carries the vendor.
  assert.equal(deriveSnapshot(data, { search: 'vendor a' }).expenses.length, 1);
  // Filtering by expense account keeps the vendor, which comes from the unfiltered loaded lines.
  assert.deepEqual(deriveSnapshot(data, { account: '6100' }).vendors[0].name, 'Vendor A');
});

test('cross-subsidiary charts use only the middleware CAD equivalent, never an invented rate', () => {
  assert.equal(cadEquivalent(row()), 150); // CAD base: amount is already CAD
  assert.equal(cadEquivalent(row({ baseCurrency: 'INR', amount: 6600, cadAmount: 100 })), 100);
  assert.equal(cadEquivalent(row({ baseCurrency: 'INR', amount: 6600, cadAmount: null })), null);
  const stats = deriveSnapshot([
    row(),
    row({ lineKey: 'L2', subsidiary: 'Subsidiary B', baseCurrency: 'INR', amount: 6600, cadAmount: 100 }),
    row({ lineKey: 'L3', subsidiary: 'Subsidiary C', baseCurrency: 'KES', amount: 900, cadAmount: null })
  ]);
  assert.equal(stats.cadTotal, 250);
  assert.deepEqual(stats.cadCoverage, { withCad: 2, expenses: 3 });
  assert.deepEqual(stats.subsidiaryTotals.map(s => [s.name, s.currency, s.amount, s.baseCurrency]),
    [['Subsidiary A', 'CAD', 150, 'CAD'], ['Subsidiary B', 'CAD', 100, 'INR']]);
  // Base-currency totals stay separate and unconverted.
  assert.deepEqual(stats.totals, [{ currency: 'CAD', amount: 150 }, { currency: 'INR', amount: 6600 }, { currency: 'KES', amount: 900 }]);
  assert.equal(deriveSnapshot([row({ baseCurrency: 'KES', cadAmount: null })]).cadTotal, null);
});

test('subsidiary filter keeps each subsidiary in its base currency', () => {
  const data = [row(), row({ lineKey: 'L2', subsidiary: 'Subsidiary B', baseCurrency: 'INR', amount: 900 })];
  const stats = deriveSnapshot(data);
  assert.deepEqual(stats.subsidiaryOptions, ['Subsidiary A', 'Subsidiary B']);
  assert.deepEqual(deriveSnapshot(data, { subsidiary: 'Subsidiary B' }).totals, [{ currency: 'INR', amount: 900 }]);
});

test('trend is daily for short spans and monthly for long spans', () => {
  const short = deriveSnapshot([row({ tranDate: '2026-11-01' }), row({ lineKey: 'L2', tranDate: '2026-11-03' })]);
  assert.equal(short.trendGranularity, 'day');
  assert.deepEqual(short.periods.map(p => p.period), ['2026-11-01', '2026-11-03']);
  const long = deriveSnapshot([row({ tranDate: '2026-01-15' }), row({ lineKey: 'L2', tranDate: '2026-11-03' })]);
  assert.equal(long.trendGranularity, 'month');
  assert.deepEqual(long.periods.map(p => p.period), ['2026-01', '2026-11']);
});

test('CAD equivalent takes its sign from the ledger amount, because cadAmount is unsigned on journal credit lines', () => {
  // Synthetic balanced reclass journal in a non-CAD subsidiary: its credit line arrives with a positive cadAmount.
  const journal = { recordType: 'journalentry', transactionId: 'J1', tranId: 'JE-1', subsidiary: 'Subsidiary K', baseCurrency: 'KES', currency: 'KES', entity: null };
  const debit = row({ ...journal, lineKey: 'JD', amount: 20_000, foreignAmount: 20_000, cadAmount: 200 });
  const credit = row({ ...journal, lineKey: 'JC', accountNumber: '6200', accountName: 'Travel', amount: -20_000, foreignAmount: -20_000, cadAmount: 200 });
  assert.equal(cadEquivalent(credit), -200);
  assert.equal(cadEquivalent(debit), 200);
  assert.equal(cadSignCorrected(credit), true);
  assert.equal(cadSignCorrected(debit), false);
  // CAD-base lines use the ledger amount itself, whatever cadAmount says.
  assert.equal(cadEquivalent(row({ amount: -75, cadAmount: 75 })), -75);
  assert.equal(cadSignCorrected(row({ amount: -75, cadAmount: 75 })), true);
  // Without a CAD equivalent, or without a ledger amount to sign it, a line is never converted.
  assert.equal(cadEquivalent(row({ baseCurrency: 'KES', amount: 500, cadAmount: null })), null);
  assert.equal(cadEquivalent(row({ baseCurrency: 'KES', amount: null, cadAmount: 5 })), null);
  assert.equal(cadEquivalent(row({ baseCurrency: 'KES', amount: -5, cadAmount: 0 })), 0); // strict: not -0
  assert.equal(cadSignCorrected(row({ baseCurrency: 'KES', amount: -5, cadAmount: 0 })), false);

  // The balanced journal nets to zero in CAD (taken as supplied it would add CAD 400).
  const stats = deriveSnapshot([row(), debit, credit]);
  assert.equal(stats.cadTotal, 150);
  assert.deepEqual(stats.cadCoverage, { withCad: 3, expenses: 3 });
  assert.equal(stats.subsidiaryTotals.find(s => s.name === 'Subsidiary K').amount, 0);
  assert.deepEqual(stats.accounts.map(a => [a.number, a.amount]), [['6100', 350], ['6200', -200]]);
  assert.deepEqual(stats.totals, [{ currency: 'CAD', amount: 150 }, { currency: 'KES', amount: 0 }]);
});
