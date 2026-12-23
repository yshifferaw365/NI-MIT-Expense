import test from 'node:test';
import assert from 'node:assert/strict';
import { isNA } from '../public/it/model.mjs';
import {
  APPROVED_BUDGET_NA, SCHEDULED_NA, budgetPosition, classifyInvoice, commitmentDisplay, commitmentStatus, commitmentValue, documentsNeeded, invoiceSettlement, paymentPosition,
  planningPosition, poCommitments, settlementStatus
} from '../public/it/payments.mjs';
import { useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();

// Synthetic fixtures only: invented documents, vendors and amounts.
const TODAY = '2026-06-30';
let n = 0;
const line = (o = {}) => ({
  lineKey: 'L' + (++n), transactionId: 'T' + n, tranId: 'DOC-' + n, tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'vendorbill',
  status: 'AP Invoice : Open', subsidiary: 'Sub A', accountNumber: '7104', accountName: 'Synthetic Expense : Synthetic Technology : Syn Licences',
  accountType: 'Expense', amount: 100, cadAmount: 100, baseCurrency: 'CAD', glPosting: true, voided: false, isSummaryLine: false, isClosed: false, ...o
});
const header = (status, o = {}) => ({ status, dueDate: '2026-06-15', entity: 'Vendor A', recordType: 'vendorbill', ...o });
const doc = (paid, unpaid, o = {}) => ({ total: paid + unpaid, amountPaid: paid, amountUnpaid: unpaid, amountPaidNotPosted: 0, closeDate: null, paymentHold: false, currency: 'CAD', ...o });

test('payment status comes from verified source fields, never from the due date alone', () => {
  assert.equal(classifyInvoice(header('AP Invoice : Paid In Full'), null, TODAY).status, 'paid');
  assert.equal(classifyInvoice(header('AP Invoice : Paid In Full'), null, TODAY).basis, 'Source status “Paid In Full”');
  const unknown = classifyInvoice(header('AP Invoice : Open'), null, TODAY);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.paidShare, null, 'an open bill without settlement fields is not assumed unpaid');
  assert.equal(classifyInvoice(header('AP Invoice : Open'), { error: 'HTTP_403' }, TODAY).status, 'unknown');
  const unpaid = classifyInvoice(header('AP Invoice : Open', { dueDate: '2026-07-31' }), doc(0, 200), TODAY);
  assert.deepEqual([unpaid.status, unpaid.paidShare, unpaid.overdue], ['unpaid', 0, false]);
  const partial = classifyInvoice(header('AP Invoice : Open'), doc(50, 150), TODAY);
  assert.deepEqual([partial.status, partial.paidShare, partial.overdue, partial.daysOverdue], ['partial', 0.25, true, 15]);
  const inProcess = classifyInvoice(header('AP Invoice : Open'), doc(0, 200, { amountPaidNotPosted: 80 }), TODAY);
  assert.deepEqual([inProcess.status, inProcess.inProcessShare], ['inProcess', 0.4]);
  const settled = classifyInvoice(header('AP Invoice : Open'), doc(200, 0, { closeDate: '2026-06-01' }), TODAY);
  assert.deepEqual([settled.status, settled.settledDate, settled.overdue], ['paid', '2026-06-01', false]);
  assert.equal(isNA(SCHEDULED_NA), true, 'scheduled-for-payment has no source and stays N/A');
});

test('IT amounts split exactly for paid and unpaid bills, pro-rata only for partial payments', () => {
  const rows = [line({ transactionId: 'B1', cadAmount: 300, amount: 300 }), line({ transactionId: 'B2', cadAmount: 200, amount: 200 }), line({ transactionId: 'B3', cadAmount: 100, amount: 100 })];
  const headers = new Map([['B1', header('AP Invoice : Paid In Full')], ['B2', header('AP Invoice : Open')], ['B3', header('AP Invoice : Open')]]);
  const documents = new Map([['B2', doc(250, 750)]]);
  const list = invoiceSettlement(rows, { headers, documents, today: TODAY });
  const by = Object.fromEntries(list.map(i => [i.id, i]));
  assert.deepEqual([by.B1.itPaid, by.B1.itUnpaid, by.B1.allocation], [300, 0, 'exact']);
  assert.deepEqual([by.B2.itPaid, by.B2.itUnpaid, by.B2.allocation, by.B2.itOverdue], [50, 150, 'pro-rata', 150]);
  assert.deepEqual([by.B3.itPaid, by.B3.itUnpaid, by.B3.allocation], [null, null, 'unknown']);
});

test('PO commitments: unbilled amounts, exact where determinable and bounded where not', () => {
  const po = (id, status, o = {}) => line({ transactionId: id, recordType: 'purchaseorder', status, glPosting: false, ...o });
  const poRows = [
    po('P1', 'Purchase Order : Pending Receipt', { lineKey: 'P1-1', amount: 1000, cadAmount: 1000 }),
    po('P2', 'Purchase Order : Partially Received', { lineKey: 'P2-1', amount: 400, cadAmount: 300, baseCurrency: 'USD' }),
    po('P3', 'Purchase Order : Pending Billing/Partially Received', { lineKey: 'P3-1', amount: 500, cadAmount: 500 }),
    po('P4', 'Purchase Order : Pending Supervisor Approval', { lineKey: 'P4-1', amount: 70, cadAmount: 70 }),
    po('P5', 'Purchase Order : Fully Billed', { lineKey: 'P5-1', amount: 90, cadAmount: 90 }),
    po('P6', 'Purchase Order : Pending Bill', { lineKey: 'P6-1', amount: 60, cadAmount: 60 }),
    po('P7', 'Purchase Order : Partially Received', { lineKey: 'P7-1', amount: 100, cadAmount: 100 }),
    po('P7', 'Purchase Order : Partially Received', { lineKey: 'P7-2', amount: 50, cadAmount: 50, isClosed: true })
  ];
  const docLine = (lineKey, amount, mainline = false) => ({ lineKey, amount, mainline });
  const documents = new Map([
    // whole PO in scope, partly billed: the unbilled amount applies in full
    ['P1', { amountUnbilled: 600, baseTotal: 1000, lines: [docLine('P1-0', -1000, true), docLine('P1-1', 1000)] }],
    // other-currency PO, mixed lines, nothing billed yet: in-scope lines, converted at the PO's own CAD rate (0.75)
    ['P2', { amountUnbilled: 1000, baseTotal: 1000, lines: [docLine('P2-1', 400), docLine('P2-x', 600)] }],
    // mixed and partly billed: bounded between max(0, 700 − 600) and min(500, 700)
    ['P3', { amountUnbilled: 700, baseTotal: 1100, lines: [docLine('P3-1', 500), docLine('P3-x', 600)] }],
    ['P6', { error: 'HTTP_502' }],
    // closed in-scope line excluded and treated as out of scope
    ['P7', { amountUnbilled: 120, baseTotal: 150, lines: [docLine('P7-1', 100), docLine('P7-2', 50)] }]
  ]);
  const c = poCommitments(poRows, { documents });
  const by = Object.fromEntries(c.outstanding.map(g => [g.id, g]));
  assert.deepEqual([by.P1.low, by.P1.high, by.P1.exact, by.P1.basis], [600, 600, true, 'whole PO in scope']);
  assert.deepEqual([by.P2.low, by.P2.high, by.P2.basis], [300, 300, 'nothing billed yet']);
  assert.deepEqual([by.P3.low, by.P3.high, by.P3.exact, by.P3.basis], [100, 500, false, 'bounded']);
  // unreadable after retries: bounded between 0 (all billed) and its open in-scope line CAD (nothing billed), with the error
  assert.deepEqual([by.P6.low, by.P6.high, by.P6.basis, by.P6.unreadable, by.P6.readError], [0, 60, 'unreadable', true, 'HTTP_502']);
  assert.deepEqual([by.P7.low, by.P7.high, by.P7.closedLines], [70, 100, 1]);
  assert.deepEqual(c.pendingApproval.map(g => g.id), ['P4'], 'unapproved POs are not commitments');
  assert.deepEqual(c.settled.map(g => g.id), ['P5']);
  assert.deepEqual([c.exact, c.low, c.high, c.exactCount, c.boundedCount, c.unresolved], [900, 1070, 1560, 2, 3, 0]);
  assert.deepEqual([c.unreadableCount, c.unreadable.map(u => u.id), c.range], [1, ['P6'], 490]);
});

test('unresolved purchase orders are never shown as zero: loading, unavailable, partial, zero and complete are distinct', () => {
  const rows = ['Q1', 'Q2', 'Q3'].map((id, i) => ({ ...line({ recordType: 'purchaseorder', transactionId: id, tranId: id, status: 'Purchase Order : Pending Receipt', glPosting: false }), lineKey: id + '-1', amount: 100 * (i + 1), cadAmount: 100 * (i + 1) }));
  const full = id => [id, { amountUnbilled: Number(id.slice(1)) * 100, baseTotal: Number(id.slice(1)) * 100, lines: [{ lineKey: id + '-1', amount: Number(id.slice(1)) * 100, mainline: false }] }];
  // 1. nothing read yet: loading, and the value is Loading, not 0
  const loading = poCommitments(rows, { documents: new Map() });
  assert.deepEqual([loading.total, loading.resolvedCount, loading.low, loading.high], [3, 0, null, null]);
  const ls = commitmentStatus(loading);
  assert.equal(ls.state, 'loading');
  assert.equal(commitmentValue(loading, ls).loading, true);
  // 2. every document unreadable after retries: each PO bounded by its open lines (0 … line CAD); Partial, with the
  //    errors named, and the upper bound is the figure (as in Total Forecast), never a silent 0
  const failed = poCommitments(rows, { documents: new Map(rows.map(r => [r.transactionId, { error: 'HTTP_502', attempts: 4 }])) });
  const fs = commitmentStatus(failed);
  assert.equal(fs.state, 'partial');
  assert.match(fs.text, /3 PO documents could not be read \(HTTP_502 after 4 attempts\)/);
  assert.deepEqual([failed.low, failed.high, failed.unreadableCount, commitmentValue(failed, fs)], [0, 600, 3, 600]);
  assert.deepEqual(commitmentDisplay(failed, String, fs), { text: '0 – 600', value: 600, low: 0, high: 600, status: fs, drawable: true });
  // 2b. unreadable and no CAD equivalent on the open lines either: nothing can be bounded → Error (N/A), never 0
  const noCad = rows.map(r => ({ ...r, cadAmount: null, baseCurrency: 'USD' }));
  const broken = poCommitments(noCad, { documents: new Map(rows.map(r => [r.transactionId, { error: 'HTTP_502' }])) });
  const bs = commitmentStatus(broken);
  assert.equal(bs.state, 'error');
  assert.ok(isNA(commitmentValue(broken, bs)));
  assert.equal(broken.low, null);
  // 3. some still loading: partial, counting only what was read or bounded
  const partial = poCommitments(rows, { documents: new Map([full('Q1'), ['Q2', { error: 'HTTP_502' }]]) });
  const ps = commitmentStatus(partial);
  assert.equal(ps.state, 'partial');
  assert.match(ps.text, /2 of 3 open POs counted; 1 still loading/);
  assert.equal(commitmentValue(partial, ps), 300, 'Q1 exact 100 + Q2 bounded up to 200; Q3 not in the figure');
  // 4. all read: complete; and genuinely nothing unbilled is a verified zero
  const done = poCommitments(rows, { documents: new Map([full('Q1'), full('Q2'), full('Q3')]) });
  assert.deepEqual([commitmentStatus(done).state, commitmentValue(done)], ['complete', 600]);
  const billed = poCommitments(rows, { documents: new Map(['Q1', 'Q2', 'Q3'].map(id => [id, { amountUnbilled: 0, baseTotal: 100, lines: [{ lineKey: id + '-1', amount: 100 }] }])) });
  assert.deepEqual([commitmentStatus(billed).state, commitmentValue(billed)], ['zero', 0]);
  // 5. purchase-order lines not loaded at all: loading, not "no POs"
  assert.equal(commitmentStatus(poCommitments([], {}), { poLoaded: false }).state, 'loading');
  // Before any PO line arrives the partial sum is 0: it must still read as loading, never as CAD 0.
  const none = poCommitments([], {}), early = commitmentStatus(none, { poLoaded: false });
  assert.equal(none.low, 0);
  assert.equal(commitmentValue(none, early).loading, true);
  assert.deepEqual([commitmentDisplay(none, String, early).text, commitmentDisplay(none, String, early).drawable], ['Loading…', false]);
  assert.equal(commitmentValue(none, commitmentStatus(none, { poLoaded: true })), 0, 'all PO lines loaded and none open: a genuine zero');
  assert.equal(commitmentStatus(poCommitments([], {}), { poLoaded: true }).state, 'zero');
});

test('settlement figures are loading or partial while bills are unclassified, never a silent zero', () => {
  const bills = [line({ transactionId: 'S1' }), line({ transactionId: 'S2' })];
  const view = { actualRows: bills, actual: { cad: 200 }, today: TODAY };
  const headers = new Map([['S1', header('AP Invoice : Open')], ['S2', header('AP Invoice : Open')]]);
  const none = paymentPosition(view, { headers, documents: new Map() });
  assert.equal(settlementStatus(none, none.totals.paid).state, 'loading');
  const half = paymentPosition(view, { headers, documents: new Map([['S1', doc(100, 0)]]) });
  assert.equal(settlementStatus(half, half.totals.paid).state, 'partial');
  const all = paymentPosition(view, { headers, documents: new Map([['S1', doc(100, 0)], ['S2', doc(0, 100)]]) });
  assert.equal(settlementStatus(all, all.totals.paid).state, 'complete');
  assert.equal(settlementStatus(all, all.totals.inProcess).state, 'zero', 'a classified zero is a verified zero');
});

test('remaining = budget − posted actuals; available = remaining − commitments; payments never deducted again', () => {
  const na = budgetPosition({ budget: APPROVED_BUDGET_NA, actual: 500, commitments: { low: 100, high: 100 } });
  assert.equal(isNA(na.budget) && isNA(na.remaining) && isNA(na.available) && isNA(na.utilization), true);
  assert.match(na.budget.reason, /HTTP 403/);
  const p = budgetPosition({ budget: 1000, actual: 400, commitments: { low: 150, high: 250 } });
  assert.deepEqual([p.remaining, p.available, p.availableHigh, p.utilization], [600, 350, 450, 0.4]);
  const plan = planningPosition({ label: 'Budget FY27', value: 2000 }, 400, { low: 100, high: 100 });
  assert.deepEqual([plan.remaining, plan.available], [1600, 1500]);
});

test('every posted IT dollar reconciles: bills (paid + unpaid) + credits + journals + other documents', () => {
  const rows = [
    line({ transactionId: 'B1', cadAmount: 300, amount: 300 }),
    line({ transactionId: 'B2', cadAmount: 200, amount: 200 }),
    line({ transactionId: 'C1', recordType: 'vendorcredit', cadAmount: 20, amount: -20 }),
    line({ transactionId: 'J1', recordType: 'journalentry', cadAmount: 50, amount: 50 }),
    line({ transactionId: 'J1', recordType: 'journalentry', cadAmount: 50, amount: -50 }),
    line({ transactionId: 'J2', recordType: 'journalentry', cadAmount: 40, amount: 40 }),
    line({ transactionId: 'D1', recordType: 'deposit', cadAmount: 5, amount: -5 })
  ];
  const pendingRow = line({ transactionId: 'B9', glPosting: false, status: 'AP Invoice : Pending Approval', cadAmount: 70, amount: 70 });
  const view = { today: TODAY, actualRows: rows, notPosted: { rows: [pendingRow] }, actual: { cad: 515 }, filters: {} };
  const headers = new Map([['B1', header('AP Invoice : Paid In Full')], ['B2', header('AP Invoice : Open')], ['B9', header('AP Invoice : Pending Approval', { dueDate: '2026-06-01' })]]);
  const documents = new Map([['B2', doc(0, 200, { amountPaidNotPosted: 50 })]]);
  const p = paymentPosition(view, { headers, documents });
  assert.deepEqual([p.totals.paid, p.totals.unpaid, p.totals.inProcess, p.totals.overdue, p.totals.overdueCount], [300, 200, 50, 200, 1]);
  assert.ok(p.totals.inProcess <= p.totals.unpaid, 'payments in process are a subset of unpaid');
  assert.deepEqual(p.reconciliation.map(r => [r.key, r.cad]), [['paid', 300], ['unpaid', 200], ['credits', -20], ['journals', 40], ['other', -5]]);
  assert.equal(p.reconciled, 515);
  assert.equal(p.reconciliationDifference, 0);
  assert.deepEqual([p.pending.length, p.totals.pendingPastDue, p.totals.pendingCad], [1, 1, 70]);
  assert.equal(p.statusTotals.find(s => s.key === 'scheduled').value, SCHEDULED_NA);
  assert.equal(isNA(p.position.available), true);
});

test('settlement fields are requested only for open bills and approved open purchase orders', () => {
  const rows = [line({ transactionId: '11' }), line({ transactionId: '12' }), line({ transactionId: '13', glPosting: false }), line({ transactionId: '14' })];
  const poRows = [line({ transactionId: '21', recordType: 'purchaseorder', status: 'Purchase Order : Partially Received' }), line({ transactionId: '22', recordType: 'purchaseorder', status: 'Purchase Order : Fully Billed' })];
  const headers = new Map([['11', header('AP Invoice : Open')], ['12', header('AP Invoice : Paid In Full')], ['13', header('AP Invoice : Pending Approval')]]);
  assert.deepEqual(documentsNeeded({ rows, poRows, headers, documents: new Map() }), ['11', '21']);
  assert.deepEqual(documentsNeeded({ rows, poRows, headers, documents: new Map([['11', {}]]) }), ['21']);
});
