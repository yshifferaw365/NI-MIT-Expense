import test from 'node:test';
import assert from 'node:assert/strict';
import { anomalyEvidence, duplicateEvidence, missingCadEvidence, pendingEvidence } from '../public/it/evidence.mjs';
import { possibleDuplicates } from '../public/it/model.mjs';
import { useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();

// Synthetic fixtures only: invented documents, vendors and amounts.
let n = 0;
const line = (o = {}) => ({
  lineKey: 'L' + (++n), transactionId: String(1000 + n), tranId: 'DOC-' + n, tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'vendorbill',
  status: 'AP Invoice : Open', subsidiary: 'Sub A', accountNumber: '7104', accountName: 'Synthetic Expense : Synthetic Technology : Syn Licences',
  accountType: 'Expense', amount: 100, cadAmount: 100, baseCurrency: 'CAD', glPosting: true, voided: false, isSummaryLine: false, isClosed: false, ...o
});
const headers = entries => new Map(entries.map(([id, h]) => [id, { recordType: 'vendorbill', ...h }]));

test('duplicate evidence lists every bill and an unverified exposure, never deducting anything', () => {
  const rows = [
    line({ transactionId: '11', tranId: 'B-11', amount: 250, cadAmount: 250 }),
    line({ transactionId: '12', tranId: 'B-12', amount: 250, cadAmount: 250, accountNumber: '7105', accountName: 'Synthetic Expense : Synthetic Technology : Syn Devices' }),
    line({ transactionId: '13', tranId: 'B-13', amount: 250, cadAmount: 250 }),
    line({ transactionId: '21', tranId: 'B-21', amount: 40, cadAmount: null, baseCurrency: 'USD' }),
    line({ transactionId: '22', tranId: 'B-22', amount: 40, cadAmount: null, baseCurrency: 'USD' }),
    line({ transactionId: '31', tranId: 'B-31', amount: 99, cadAmount: 99 })
  ];
  const vendors = headers([['11', { entity: 'Vendor A' }], ['12', { entity: 'Vendor A' }], ['13', { entity: 'Vendor A' }], ['21', { entity: 'Vendor B' }], ['22', { entity: 'Vendor B' }], ['31', { entity: 'Vendor A' }]]);
  const groups = possibleDuplicates(rows, vendors);
  const before = JSON.stringify(rows);
  const d = duplicateEvidence(groups, vendors);
  assert.equal(JSON.stringify(rows), before, 'the source lines are not changed');
  assert.equal(d.verified, false);
  assert.equal(d.groupCount, 2);
  assert.equal(d.transactionCount, 5);
  const a = d.groups.find(g => g.vendor === 'Vendor A');
  assert.deepEqual(a.transactions.map(t => t.tranId), ['B-11', 'B-12', 'B-13'], 'bills in entry order');
  assert.equal(a.original, '11');
  assert.equal(a.groupCad, 750, 'the whole group stays in totals');
  assert.equal(a.exposure, 500, 'exposure = bills after the first-entered one');
  assert.deepEqual(a.accounts, ['7104', '7105']);
  const b = d.groups.find(g => g.vendor === 'Vendor B');
  assert.equal(b.exposure, null, 'no CAD equivalent: exposure unknown, not zero');
  assert.equal(d.exposure, null);
  assert.equal(d.exposureKnown, 500);
  assert.equal(d.exposureUnknown, 1);
});

test('anomaly evidence: month actual, trailing average, CAD difference, % deviation and contributors', () => {
  const series = [
    { month: '2026-01', cad: 100, partial: false }, { month: '2026-02', cad: 200, partial: false }, { month: '2026-03', cad: 300, partial: false },
    { month: '2026-04', cad: 1000, partial: false }
  ];
  const rows = [
    line({ tranDate: '2026-01-05', amount: 100, cadAmount: 100 }), line({ tranDate: '2026-02-05', amount: 200, cadAmount: 200 }), line({ tranDate: '2026-03-05', amount: 300, cadAmount: 300 }),
    line({ transactionId: '501', tranDate: '2026-04-02', amount: 200, cadAmount: 200 }),
    line({ transactionId: '502', tranDate: '2026-04-20', amount: 800, cadAmount: 800, accountNumber: '7105', accountName: 'Synthetic Expense : Synthetic Technology : Syn Devices' })
  ];
  const vendors = headers([['501', { entity: 'Vendor A' }], ['502', { entity: 'Vendor C' }]]);
  const e = anomalyEvidence({ series, rows, month: '2026-04', vendors });
  assert.equal(e.complete, true);
  assert.equal(e.cad, 1000);
  assert.deepEqual(e.window.map(w => w.month), ['2026-01', '2026-02', '2026-03']);
  assert.equal(e.average, 200);
  assert.equal(e.difference, 800);
  assert.equal(e.deviation, 4);
  assert.equal(e.direction, 'above');
  assert.equal(e.transactions[0].transactionId, '502', 'largest transaction first');
  const hw = e.accounts.find(c => c.key === '7105');
  assert.deepEqual([hw.cad, hw.average, hw.difference, hw.share], [800, 0, 800, 1]);
  const sw = e.accounts.find(c => c.key === '7104');
  assert.deepEqual([sw.cad, sw.average, sw.difference], [200, 200, 0]);
  assert.equal(e.categories.reduce((s, c) => s + c.difference, 0), e.difference, 'contributions add up to the difference');
  const short = anomalyEvidence({ series: series.slice(1), rows, month: '2026-04', vendors });
  assert.equal(short.complete, false, 'fewer than three trailing months: no average');
  assert.equal(short.average, null);
});

test('pending evidence: total pending, status, age and posted actuals kept separate', () => {
  const rows = [
    line({ transactionId: '71', tranId: 'P-71', tranDate: '2026-01-10', status: 'AP Invoice : Pending Approval', amount: 300, cadAmount: 300 }),
    line({ transactionId: '72', tranId: 'P-72', tranDate: '2026-06-20', status: 'AP Invoice : Pending Approval', amount: 100, cadAmount: 100 }),
    line({ transactionId: '73', tranId: 'P-73', tranDate: '2026-06-25', status: 'AP Invoice : Pending Approval', amount: 50, cadAmount: null, baseCurrency: 'USD' })
  ];
  const h = headers([['71', { entity: 'Vendor A', approvalStatus: 'Pending Approval' }], ['72', { entity: 'Vendor B', approvalStatus: 'Pending Approval' }], ['73', { entity: 'Vendor B' }]]);
  const e = pendingEvidence({ rows, headers: h, today: '2026-06-30', postedCad: 5000, ageDays: 30 });
  assert.equal(e.count, 3);
  assert.equal(e.cad, 400, 'pending total from the documents with a CAD equivalent');
  assert.equal(e.complete, false);
  assert.equal(e.missingCadTransactions, 1);
  assert.equal(e.transactions[0].tranId, 'P-71', 'oldest first');
  assert.equal(e.transactions[0].age, 171);
  assert.equal(e.transactions[0].approvalStatus, 'Pending Approval');
  assert.equal(e.transactions.find(t => t.tranId === 'P-73').approvalStatus, null, 'not provided stays null');
  assert.equal(e.aged.length, 1);
  assert.equal(e.postedCad, 5000, 'posted actuals reported separately, not added');
  assert.equal(e.buckets.find(b => b.label === 'Over 90 days').transactions, 1);
  assert.equal(e.byVendor.find(v => v.key === 'Vendor B').missingCad, 1);
  assert.equal(pendingEvidence({ rows: [], headers: h, today: '2026-06-30' }).cad, 0, 'genuinely nothing pending is zero');
});

test('missing CAD evidence: original amounts by currency, accounts, exception list; CAD impact unavailable', () => {
  const rows = [
    line({ transactionId: '81', amount: 120, cadAmount: null, baseCurrency: 'USD', currency: 'EUR', foreignAmount: 110 }),
    line({ transactionId: '81', amount: 30, cadAmount: null, baseCurrency: 'USD', currency: 'EUR', foreignAmount: 28, accountNumber: '7105', accountName: 'Synthetic Expense : Synthetic Technology : Syn Devices' }),
    line({ transactionId: '82', amount: 900, cadAmount: null, baseCurrency: 'KES' }),
    line({ transactionId: '83', amount: 75, cadAmount: 75 })
  ];
  const e = missingCadEvidence(rows, rows);
  assert.equal(e.lines, 3);
  assert.equal(e.transactionCount, 2);
  assert.equal(e.cadImpact, null, 'unavailable, not zero');
  assert.deepEqual(e.byBaseCurrency.map(c => [c.key, c.lines, c.amount]), [['USD', 2, 150], ['KES', 1, 900]]);
  assert.deepEqual(e.byTransactionCurrency.map(c => [c.key, c.amount]), [['EUR', 138]]);
  assert.deepEqual(e.accounts.map(a => a.account), ['7104', '7105']);
  assert.equal(e.transactions.length, 2);
  assert.equal(e.transactions.every(t => t.cad === null), true);
  assert.deepEqual(e.reconciliation, { scopeLines: 4, withCad: 1, withoutCad: 3, cadOfIncluded: 75 });
});
