import test from 'node:test';
import assert from 'node:assert/strict';
import {
  THRESHOLDS, billStatus, buildExecutiveView, exploreLines, formatCad, lineKind, monthChunks, monthEnd, presetRange
} from '../public/executive.mjs';

// Synthetic vendor bills only: one payable mainline (carries the vendor) plus expense lines.
let seq = 0;
function bill(id, { date, vendor, status = 'AP Invoice : Paid In Full', subsidiary = 'Subsidiary A', lines }) {
  const posts = !/pending approval|rejected/i.test(status);
  const base = {
    transactionId: 'T-' + id, tranId: id, tranDate: date, postingPeriod: date.slice(0, 7), recordType: 'vendorbill', status, subsidiary,
    memo: 'synthetic', isTaxLine: false, isSummaryLine: false, voided: false, glPosting: posts, costCentre: null, expenseCategory: null
  };
  const total = lines.reduce((s, l) => s + l.amount, 0);
  const currency = lines[0].baseCurrency ?? 'CAD';
  return [
    { ...base, lineKey: `${id}-0`, isMainline: true, accountNumber: '2000', accountName: 'Accounts payable', accountType: 'Accounts Payable',
      entity: vendor, amount: -total, baseCurrency: currency, currency, foreignAmount: -total, cadAmount: null },
    ...lines.map(l => ({
      ...base, lineKey: `${id}-${++seq}`, isMainline: false, accountNumber: l.accountNumber ?? '6100', accountName: l.accountName ?? 'Synthetic services',
      accountType: 'Expense', entity: null, baseCurrency: l.baseCurrency ?? 'CAD', currency: l.baseCurrency ?? 'CAD', foreignAmount: l.amount,
      amount: l.amount, cadAmount: l.cadAmount ?? null, ...l.extra
    }))
  ];
}

const TODAY = '2026-12-22';
const RANGE = { fromDate: '2026-09-01', toDate: TODAY };
const rows = [
  ...bill('B1', { date: '2026-09-15', vendor: 'Vendor Alpha', lines: [{ amount: 1000 }] }),
  ...bill('B5', { date: '2026-09-20', vendor: 'Vendor Delta', status: 'AP Invoice : Open', lines: [{ amount: 60_000, accountNumber: '6200', accountName: 'Synthetic equipment' }] }),
  ...bill('B2', { date: '2026-10-10', vendor: 'Vendor Alpha', lines: [{ amount: 1000 }] }),
  ...bill('B7', { date: '2026-10-01', vendor: 'Vendor Zeta', status: 'AP Invoice : Pending Approval', lines: [{ amount: 200 }] }),
  ...bill('B3', { date: '2026-11-05', vendor: 'Vendor Beta', subsidiary: 'Subsidiary B', lines: [{ amount: 1000, baseCurrency: 'USD', cadAmount: 1400 }] }),
  ...bill('B4', { date: '2026-11-20', vendor: 'Vendor Gamma', status: 'AP Invoice : Open', lines: [{ amount: 100 }] }),
  ...bill('B6', { date: '2026-12-01', vendor: 'Vendor Epsilon', status: 'AP Invoice : Pending Approval', lines: [{ amount: 500 }] }),
  ...bill('B8', { date: '2026-12-05', vendor: 'Vendor Beta', subsidiary: 'Subsidiary B', lines: [{ amount: 50, baseCurrency: 'USD' }] }),
  ...bill('B9', { date: '2026-12-10', vendor: 'Vendor Alpha', lines: [{ amount: -100 }] })
];
const loadedChunks = (done = () => true) => monthChunks(RANGE.fromDate, RANGE.toDate).map(c => ({ ...c, done: done(c) }));
const view = (filters = {}, chunks = loadedChunks()) => buildExecutiveView(rows, filters, { ...RANGE, today: TODAY, chunks, totalLines: rows.length });

test('reporting presets resolve to calendar ranges, including across a year boundary', () => {
  assert.deepEqual(presetRange('mtd', TODAY), { fromDate: '2026-12-01', toDate: TODAY });
  assert.deepEqual(presetRange('lastMonth', TODAY), { fromDate: '2026-11-01', toDate: '2026-11-30' });
  assert.deepEqual(presetRange('last3', TODAY), { fromDate: '2026-10-01', toDate: TODAY });
  assert.deepEqual(presetRange('last6', TODAY), { fromDate: '2026-07-01', toDate: TODAY });
  assert.deepEqual(presetRange('lastMonth', '2027-01-15'), { fromDate: '2026-12-01', toDate: '2026-12-31' });
  assert.deepEqual(presetRange('last3', '2027-01-15'), { fromDate: '2026-11-01', toDate: '2027-01-15' });
  assert.equal(monthEnd('2028-02'), '2028-02-29');
});

test('month chunks run newest first and flag months the range only partly covers', () => {
  assert.deepEqual(monthChunks('2026-10-15', '2026-12-22'), [
    { month: '2026-12', from: '2026-12-01', to: '2026-12-22', fullMonth: false },
    { month: '2026-11', from: '2026-11-01', to: '2026-11-30', fullMonth: true },
    { month: '2026-10', from: '2026-10-15', to: '2026-10-31', fullMonth: false }
  ]);
  assert.deepEqual(monthChunks('2026-12-22', '2026-12-01'), []);
  assert.deepEqual(monthChunks('bad', '2026-12-01'), []);
});

test('bill statuses and line kinds follow the middleware status names and line flags', () => {
  assert.equal(billStatus('AP Invoice : Paid In Full'), 'paid');
  assert.equal(billStatus('AP Invoice : Open'), 'open');
  assert.equal(billStatus('AP Invoice : Pending Approval'), 'pending');
  assert.equal(billStatus('AP Invoice : Rejected'), 'rejected');
  assert.equal(billStatus(null), 'other');
  const [payable, expense] = bill('K1', { date: '2026-11-01', vendor: 'Vendor', lines: [{ amount: 10 }] });
  const [, notPosted] = bill('K2', { date: '2026-11-01', vendor: 'Vendor', status: 'AP Invoice : Pending Approval', lines: [{ amount: 10 }] });
  assert.equal(lineKind(payable), 'Payable');
  assert.equal(lineKind(expense), 'Expense');
  assert.equal(lineKind(notPosted), 'Expense (not posted)');
  assert.equal(lineKind({ ...expense, isTaxLine: true }), 'Tax');
  assert.equal(lineKind({ ...expense, accountType: 'Income' }), 'Other');
});

test('executive totals use posted expense lines and the CAD equivalent only', () => {
  const v = view();
  assert.equal(v.granularity, 'month');
  assert.equal(v.totals.cad, 63_400);            // 61,000 Sep + 1,000 Oct + 1,500 Nov - 100 Dec credit
  assert.equal(v.totals.expenseLines, 7);         // pending-approval lines do not post
  assert.equal(v.totals.withCad, 6);
  assert.equal(v.totals.missingCad, 1);           // USD line without a CAD equivalent is never converted here
  assert.equal(v.totals.bills, 7);
  assert.equal(v.totals.vendors, 4);
  assert.deepEqual(v.totals.credits, { lines: 1, cad: -100 });
  assert.equal(v.vendors[0].name, 'Vendor Delta');
  assert.equal(v.vendors.find(x => x.name === 'Vendor Alpha').cad, 1900);
  assert.equal(v.accounts[0].name, '6200 · Synthetic equipment');
  assert.equal(v.subsidiaries.find(s => s.name === 'Subsidiary B').baseCurrency, 'USD');
  assert.equal(v.largePostings.length, 1);
});

test('currency reporting keeps each base currency separate', () => {
  const [cad, usd] = view().currencies;
  assert.deepEqual({ currency: cad.currency, lines: cad.lines, amount: cad.amount, cad: cad.cad, missingCad: cad.missingCad }, { currency: 'CAD', lines: 5, amount: 62_000, cad: 62_000, missingCad: 0 });
  assert.deepEqual({ currency: usd.currency, lines: usd.lines, amount: usd.amount, cad: usd.cad, missingCad: usd.missingCad, subsidiaries: usd.subsidiaries }, { currency: 'USD', lines: 2, amount: 1050, cad: 1400, missingCad: 1, subsidiaries: ['Subsidiary B'] });
  const filtered = view({ subsidiary: 'Subsidiary B' });
  assert.deepEqual(filtered.currencies.map(c => c.currency), ['USD']);
  assert.equal(filtered.totals.cad, 1400);
});

test('monthly trend flags month-to-date and incompletely loaded months; month over month uses complete months', () => {
  const v = view();
  assert.deepEqual(v.periods.map(p => [p.period, p.cad, p.partial, p.monthToDate]), [
    ['2026-09', 61_000, false, false], ['2026-10', 1000, false, false], ['2026-11', 1500, false, false], ['2026-12', -100, true, true]
  ]);
  assert.deepEqual(v.mom, { current: { month: '2026-11', cad: 1500 }, previous: { month: '2026-10', cad: 1000 }, change: 0.5 });

  const partial = view({}, loadedChunks(c => c.month !== '2026-11'));
  assert.equal(partial.coverage.complete, false);
  assert.equal(partial.periods.find(p => p.period === '2026-11').partial, true);
  assert.deepEqual(partial.mom.current.month, '2026-10');  // Sep -> Oct, the latest consecutive complete pair
  assert.equal(partial.attention[0].level, 'action');
  assert.ok(partial.attention.some(a => a.title === 'Figures are partial'));

  const daily = buildExecutiveView(rows, {}, { fromDate: '2026-11-01', toDate: '2026-11-30', today: TODAY, chunks: [{ ...monthChunks('2026-11-01', '2026-11-30')[0], done: true }] });
  assert.equal(daily.granularity, 'day');
  assert.equal(daily.periods.length, 30);
  assert.equal(daily.periods.find(p => p.period === '2026-11-05').cad, 1400);
  assert.equal(daily.mom, null);
});

test('bill status aging drives management attention, most severe first', () => {
  const v = view();
  assert.deepEqual(v.statusSummary.open, { bills: 2, cad: 60_100, aged: 1, agedCad: 60_000 });
  assert.deepEqual(v.statusSummary.pending, { bills: 2, cad: 700, aged: 1, agedCad: 200 });
  const titles = v.attention.map(a => `${a.level}: ${a.title}`);
  assert.deepEqual(titles.slice(0, 2), [
    `action: 1 open bill older than ${THRESHOLDS.openBillAgeDays} days`,
    `action: 1 bill pending approval over ${THRESHOLDS.pendingAgeDays} days`
  ]);
  assert.ok(titles.includes('review: Spending up 50%, November 2026 vs October 2026'));
  assert.ok(titles.some(t => t.startsWith('review: Vendor concentration: 95%')));
  assert.ok(titles.includes('review: 1 expense line without a CAD equivalent'));
  assert.ok(titles.includes('note: 1 posting of CAD 50K or more'));
  assert.ok(titles.includes('note: IM/IT spend cannot be isolated yet'));
  assert.ok(!titles.some(t => t.includes('partial')));
  const levels = v.attention.map(a => a.level);
  assert.deepEqual(levels, [...levels].sort((a, b) => ['action', 'review', 'note', 'ok'].indexOf(a) - ['action', 'review', 'note', 'ok'].indexOf(b)));
  assert.ok(v.summary[0].includes('CAD 63.4K of expense postings on 7 vendor bills from 4 vendors across 2 subsidiaries'));
});

test('steady spending is reported as OK and classified lines remove the IM/IT note', () => {
  const steady = [
    ...bill('S1', { date: '2026-10-03', vendor: 'Vendor One', lines: [{ amount: 1000, extra: { costCentre: 'Synthetic IT' } }] }),
    ...bill('S2', { date: '2026-11-03', vendor: 'Vendor Two', lines: [{ amount: 1100 }] })
  ];
  const chunks = monthChunks('2026-10-01', '2026-11-30').map(c => ({ ...c, done: true }));
  const v = buildExecutiveView(steady, {}, { fromDate: '2026-10-01', toDate: '2026-11-30', today: '2026-12-01', chunks });
  assert.ok(Math.abs(v.mom.change - 0.1) < 1e-9);
  assert.ok(v.attention.some(a => a.level === 'ok' && a.title.startsWith('Spending steady')));
  assert.ok(!v.attention.some(a => a.title.startsWith('IM/IT')));
  assert.equal(buildExecutiveView([], {}, { fromDate: '2026-10-01', toDate: '2026-11-30', chunks }).totals.cad, null);
});

test('transaction explorer filters line kinds, sorts and clamps pages', () => {
  const { visible } = view();
  assert.equal(exploreLines(visible, { kind: 'expense' }).total, 7);
  assert.equal(exploreLines(visible, { kind: 'payable' }).total, 9);
  assert.equal(exploreLines(visible, { kind: 'other' }).total, 2);
  assert.equal(exploreLines(visible, { kind: 'all' }).total, rows.length);
  assert.equal(exploreLines(visible, { kind: 'expense', sort: 'cad', dir: 'desc' }).rows[0].tranId, 'B5');
  assert.equal(exploreLines(visible, { kind: 'expense', sort: 'cad', dir: 'asc' }).rows[0].tranId, 'B8'); // a line without a CAD equivalent sorts lowest
  assert.equal(exploreLines(visible, { kind: 'expense', sort: 'tranDate', dir: 'desc' }).rows[0].tranId, 'B9');
  assert.equal(exploreLines(visible, { kind: 'expense', sort: 'vendor', dir: 'asc' }).rows[0].vendor, 'Vendor Alpha');
  const page = exploreLines(visible, { kind: 'expense', page: 10, pageSize: 3 });
  assert.deepEqual([page.page, page.pages, page.rows.length], [2, 3, 1]);
});

test('CAD formatting is explicit about currency', () => {
  assert.equal(formatCad(63_400, { compact: true }), 'CAD 63.4K');
  assert.equal(formatCad(1234.56), 'CAD 1,235');
  assert.equal(formatCad(null), '—');
});
