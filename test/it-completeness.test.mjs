// Data completeness and reconciliation: the five data states, PO commitments bounded when a document cannot be read,
// Actuals + Hard Commitments = Total Forecast, lines without a CAD equivalent, and reuse of completed account discovery.
// Synthetic fixtures only: every identifier, name and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { STATES, STATE_LEGEND, budgetSourceState, ledgerStatus } from '../public/it/model.mjs';
import { budgetPosition, commitmentStatus, poCommitments } from '../public/it/payments.mjs';
import { diagnoseMissingCad, diagnosisMemory, missingCadCause, missingCadEvidence, sequenceRanges } from '../public/it/evidence.mjs';
import { addDiscovery, discoveryFreshness, emptyDirectory, restoreDiscovery, storableDiscovery } from '../public/it/scope.mjs';
import { forecastReconciliation } from '../public/it/views.mjs';
import { SYN_ACCOUNTS, synName, syntheticMonth, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();

let n = 0;
const row = (o = {}) => ({
  lineKey: 'K' + (++n), transactionId: String(5000 + n), tranId: 'SYN-' + n, tranDate: '2026-06-10', recordType: 'journalentry', status: 'Approved for Posting',
  subsidiary: 'Synthetic Sub A', accountId: '9104', accountNumber: '7104', accountName: synName('7104'), accountType: 'Expense',
  amount: 100, cadAmount: 100, baseCurrency: 'CAD', glPosting: true, voided: false, isClosed: false, ...o
});
const po = (id, amount, o = {}) => row({ transactionId: id, tranId: 'PO-' + id, lineKey: id + '-1', recordType: 'purchaseorder', status: 'Purchase Order : Pending Receipt', glPosting: false, amount, cadAmount: amount, ...o });
const wholeDoc = (id, unbilled, total) => ({ amountUnbilled: unbilled, baseTotal: total, lines: [{ lineKey: id + '-1', amount: total, mainline: false }] });

test('the five data states: Complete, Partial, Loading, Unavailable, Error (a verified zero is Complete)', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(STATES).map(([k, s]) => [k, s.label])),
    { loading: 'Loading', partial: 'Partial', unavailable: 'Unavailable', zero: 'Complete', complete: 'Complete', error: 'Error' });
  assert.deepEqual(STATE_LEGEND.map(([k]) => STATES[k].label), ['Complete', 'Partial', 'Loading', 'Unavailable', 'Error']);
  assert.equal(budgetSourceState(null), 'loading');
  assert.equal(budgetSourceState({ available: true }), 'complete');
  assert.equal(budgetSourceState({ available: false, httpStatus: 403 }), 'unavailable', 'not authorised: N/A, not an error');
  assert.equal(budgetSourceState({ available: false, httpStatus: 502 }), 'error');
  assert.equal(budgetSourceState({ available: false, httpStatus: null }), 'error');
});

test('a ledger load that stopped on a failed request is Error with the reason, not Partial', () => {
  const base = { actualRows: [row()], health: { completeness: { loadedMonths: 3, months: 9 }, reconciliation: { checkedChains: 3, difference: 0 } } };
  assert.equal(ledgerStatus({ ...base, loadComplete: false, load: { error: null } }).state, 'partial');
  const stopped = ledgerStatus({ ...base, loadComplete: false, load: { error: 'Request failed (HTTP 502).' } });
  assert.equal(stopped.state, 'error');
  assert.match(stopped.text, /Load stopped: Request failed \(HTTP 502\)\. 3 of 9 months loaded/);
});

test('Actuals + Hard Commitments = Total Forecast: both use the upper bound, and the gap to the lower bound is explained', () => {
  // A: exact (nothing billed). B: mixed IT + other lines, partly billed → bounded 100 … 500. C: unreadable → 0 … 60.
  const rows = [po('A', 1000), po('B', 500), po('C', 60)];
  const documents = new Map([
    ['A', wholeDoc('A', 1000, 1000)],
    ['B', { amountUnbilled: 700, baseTotal: 1100, lines: [{ lineKey: 'B-1', amount: 500 }, { lineKey: 'B-x', amount: 600 }] }],
    ['C', { error: 'HTTP_502', attempts: 4 }]
  ]);
  const commitments = poCommitments(rows, { documents });
  const commitmentState = commitmentStatus(commitments);
  const view = actual => ({ actual: { cad: actual }, loadComplete: true,
    payments: { commitments, commitmentStatus: commitmentState, position: budgetPosition({ budget: undefined, actual, commitments }) } });
  assert.deepEqual([commitments.low, commitments.high, commitments.range], [1100, 1560, 460]);
  const r = forecastReconciliation(view(2000));
  assert.equal(r.agrees, true);
  assert.equal(r.state, 'partial', 'reconciles, but one PO document is unreadable');
  assert.match(r.text, /Actuals CAD 2,000 \+ Hard Commitments CAD 1,560 \(upper bound\) = Total Forecast CAD 3,560 ✓/);
  assert.match(r.text, /At the lower bound: CAD 2,000 \+ CAD 1,100 = CAD 3,100\. The CAD 460 between the bounds comes from 1 PO mixing IT and other lines/);
  assert.match(r.text, /1 PO the middleware would not return after retries/);
  // Once the document is read the figure is complete; a different Total Forecast would be an Error.
  documents.set('C', wholeDoc('C', 60, 60));
  const read = poCommitments(rows, { documents });
  const ok = forecastReconciliation({ actual: { cad: 2000 }, loadComplete: true, payments: { commitments: read, commitmentStatus: commitmentStatus(read), position: budgetPosition({ budget: undefined, actual: 2000, commitments: read }) } });
  assert.deepEqual([ok.state, ok.agrees], ['complete', true]);
  const wrong = forecastReconciliation({ actual: { cad: 2000 }, loadComplete: true, payments: { commitments: read, commitmentStatus: commitmentStatus(read), position: { totalForecast: 3000 } } });
  assert.equal(wrong.state, 'error');
  assert.match(wrong.text, /differs by CAD 560/);
  // Purchase orders still loading: Loading, never a figure.
  const waiting = poCommitments(rows, { documents: new Map() });
  assert.equal(forecastReconciliation({ actual: { cad: 2000 }, loadComplete: true, payments: { commitments: waiting, commitmentStatus: commitmentStatus(waiting), position: budgetPosition({ budget: undefined, actual: 2000, commitments: waiting }) } }).state, 'loading');
});

test('lines without a CAD equivalent: by natural account × source currency, and the cause per transaction (no rate applied)', () => {
  // Journal J: lines 0–9 have CAD, the trailing lines 10–12 do not (3 of them on scope accounts). Deposit D: no CAD on any line.
  const journal = Array.from({ length: 13 }, (_, i) => row({ transactionId: '61', tranId: 'J-61', lineSequence: i, baseCurrency: 'XXA', amount: 10 * (i + 1), cadAmount: i < 10 ? i + 1 : null }));
  const deposit = [0, 1].map(i => row({ transactionId: '62', tranId: 'D-62', recordType: 'deposit', lineSequence: i, baseCurrency: 'XXB', subsidiary: 'Synthetic Sub B', amount: -40, cadAmount: null, accountId: '9106', accountNumber: '7106', accountName: synName('7106') }));
  const inScope = [...journal.slice(10), ...deposit];
  const missing = inScope.filter(r => r.cadAmount === null);
  const e = missingCadEvidence(missing, [...journal, ...deposit]);
  assert.deepEqual(e.byAccountCurrency.map(x => [x.account, x.currency, x.lines, x.transactions, x.subsidiaries.join(), x.recordTypes.join(), x.amount]),
    [['7104', 'XXA', 3, 1, 'Synthetic Sub A', 'journalentry', 360], ['7106', 'XXB', 2, 1, 'Synthetic Sub B', 'deposit', -80]]);
  assert.deepEqual(e.bySubsidiary.map(x => [x.key, x.currency, x.lines]), [['Synthetic Sub A', 'XXA', 3], ['Synthetic Sub B', 'XXB', 2]]);
  assert.deepEqual(e.byRecordType.map(x => [x.key, x.lines]), [['journalentry', 3], ['deposit', 2]]);
  assert.equal(e.cadImpact, null, 'unavailable, never zero or converted');

  const notChecked = diagnoseMissingCad(missing);
  assert.equal(notChecked.checked, false);
  assert.ok(notChecked.transactions.every(t => t.classification === 'not-checked'));
  assert.match(missingCadCause(notChecked), /Cause not checked yet/);

  const voidedLine = row({ transactionId: '61', lineSequence: 99, voided: true, cadAmount: null, baseCurrency: 'XXA' });
  const diag = diagnoseMissingCad(missing, [...journal, ...deposit, voidedLine], { headers: new Map([['61', { exchangeRate: 1 }]]) });
  const byId = Object.fromEntries(diag.transactions.map(t => [t.transactionId, t]));
  assert.deepEqual([byId['61'].classification, byId['61'].postingLines, byId['61'].withCad, byId['61'].withoutCad, byId['61'].missingRanges, byId['61'].withCadRanges, byId['61'].pattern, byId['61'].headerRate],
    ['cad-on-other-lines', 13, 10, 3, '10–12', '0–9', 'trailing', true], 'voided lines are not posting lines');
  assert.deepEqual([byId['62'].classification, byId['62'].withCad, byId['62'].pattern, byId['62'].headerRate], ['no-cad-on-transaction', 0, 'all', null]);
  assert.deepEqual(diag.summary, { transactions: 2, lines: 5, cadOnOtherLines: { transactions: 1, lines: 3, trailing: 1 }, noCad: { transactions: 1, lines: 2 }, notChecked: { transactions: 0, lines: 0 } });
  assert.equal(missingCadCause(diag), 'The middleware left cadAmount empty: 3 lines on 1 transaction where other lines of the same transaction have a CAD equivalent (1 with the gap in a trailing block of lines); 2 lines on 1 transaction with no CAD equivalent on any line.');
  assert.match(diag.remedy, /populate the CAD equivalent \(cadAmount\)/);
  assert.match(diag.remedy, /applies no exchange rate/);
  // The result is remembered by transaction (counts and line numbers only) and reused after the view changes.
  const memory = diagnosisMemory(diag);
  assert.deepEqual(Object.keys(memory.get('61')).sort(), ['classification', 'missingRanges', 'pattern', 'postingLines', 'withCad', 'withCadRanges', 'withoutCad']);
  const again = diagnoseMissingCad(missing, null, { known: memory });
  assert.equal(again.checked, true);
  assert.equal(again.transactions.find(t => t.transactionId === '61').missingRanges, '10–12');
  assert.equal(sequenceRanges([7, 1, 2, 3, 3, 9, 10]), '1–3, 7, 9–10');
});

test('completed discovery months are stored without amounts and reused; recent months are always read again', () => {
  const dir = emptyDirectory();
  addDiscovery(dir, syntheticMonth('2026-12', SYN_ACCOUNTS));
  addDiscovery(dir, { ...syntheticMonth('2026-09', SYN_ACCOUNTS.slice(0, 3)), fetchedAt: '2026-12-20T00:00:00.000Z' });
  addDiscovery(dir, { ...syntheticMonth('2025-05', SYN_ACCOUNTS.slice(0, 2)), fetchedAt: '2026-12-01T00:00:00.000Z' });
  addDiscovery(dir, { ...syntheticMonth('2026-08', SYN_ACCOUNTS), complete: false });
  const stored = storableDiscovery(dir, { savedAt: '2026-12-22T00:00:00.000Z' });
  assert.deepEqual(Object.keys(stored.months).sort(), ['2025-05', '2026-09', '2026-12'], 'incomplete months are not stored');
  assert.deepEqual(stored.accounts['9101'], ['7101', synName('7101'), 'Expense']);
  assert.ok(!/amount|cad/i.test(JSON.stringify(stored)), 'identifiers, names and line counts only');

  const restored = restoreDiscovery(JSON.parse(JSON.stringify(stored)), { today: '2026-12-23', startMonth: 4 });
  const fresh = Object.fromEntries(restored.map(m => [m.month, m.freshness]));
  assert.deepEqual(fresh, { '2026-12': 'reread', '2026-09': 'reuse', '2025-05': 'reuse' });
  assert.ok(restored.every(m => m.source === 'browser' && m.cached && m.complete && m.requests === 0));
  const again = emptyDirectory();
  for (const m of restored) addDiscovery(again, m);
  assert.deepEqual([...again.accounts.keys()].sort(), SYN_ACCOUNTS.map(a => a.id).sort());
  assert.equal(again.months.get('2026-12').stale, true);
  assert.equal(again.months.get('2026-09').source, 'browser');

  // The current and previous months are always re-read; the current year after 7 days; ended years after 30.
  assert.equal(discoveryFreshness('2026-11', '2026-12-22T00:00:00Z', '2026-12-23'), 'reread');
  assert.equal(discoveryFreshness('2026-09', '2026-12-10T00:00:00Z', '2026-12-23'), 'reread');
  assert.equal(discoveryFreshness('2025-05', '2026-11-10T00:00:00Z', '2026-12-23'), 'reread');
  assert.equal(discoveryFreshness('2025-05', '2026-12-10T00:00:00Z', '2026-12-23'), 'reuse');
  assert.equal(discoveryFreshness('2025-05', null, '2026-12-23'), 'reread');
  assert.deepEqual(restoreDiscovery({ ...stored, v: 99 }, { today: '2026-12-23' }), [], 'another store version is ignored');
  assert.deepEqual(restoreDiscovery(null, { today: '2026-12-23' }), []);
});
