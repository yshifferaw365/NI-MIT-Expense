import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUDGET_NA, anomalies, applyFilters, buildItView, fiscalYearOf, fyLabel, isItActual, isNA, loadPlan, periodRange,
  possibleDuplicates, priorRange, queryLedger, runRate, stageOf, toCsv, poState, vendorOf, itCad, cadSignCorrected, isBudgetEntry, ledgerStatus
} from '../public/it/model.mjs';

// Synthetic fixtures only. Account numbers follow the IT mapping; every other value is invented for tests.
const TODAY = '2026-12-22';
let n = 0;
// Synthetic account names per number: categories now come from the NetSuite name on the line, not from the number.
const NAMES = { '5151': 'Telephone', '5152': 'Mobile', '5153': 'Hardware', '5154': 'Software Licensing', '5155': 'Consumables', '5156': 'Outsourced Services' };
const named = o => ('accountName' in o || !NAMES[o.accountNumber] ? {} : { accountName: 'Expense : Information Technology : ' + NAMES[o.accountNumber] });
const line = (o = {}) => ({
  lineKey: 'K' + (++n), transactionId: 'T' + n, tranId: 'DOC-' + n, tranDate: '2026-11-10', postingPeriod: 'Nov 2026',
  recordType: 'journalentry', status: 'Journal : Approved for Posting', subsidiary: 'Subsidiary A',
  accountNumber: '5154', accountName: 'Expense : Information Technology : Software Licensing', accountType: 'Expense',
  costCentre: null, expenseCategory: null, project: 'P1 - Synthetic', region: 'KEN - Kenya', location: null, entity: null,
  memo: 'synthetic', currency: 'CAD', foreignAmount: 1000, baseCurrency: 'CAD', amount: 1000, cadAmount: 1000,
  isMainline: true, isTaxLine: false, isSummaryLine: false, voided: false, glPosting: true, lastModifiedDate: '2026-12-21 10:00:00', ledgerCheck: true,
  ...o, ...named(o)
});

const rows = [
  line({ lineKey: 'JE1' }),                                                                            // journal lines are flagged mainline: still counted
  line({ lineKey: 'VB1', transactionId: 'BILL1', recordType: 'vendorbill', isMainline: false, accountNumber: '5151', accountName: 'Expense : Information Technology : Telephone', baseCurrency: 'KES', currency: 'KES', amount: 10000, foreignAmount: 10000, cadAmount: 100, tranDate: '2026-11-15', region: null, project: null }),
  line({ lineKey: 'AP1', transactionId: 'BILL1', recordType: 'vendorbill', accountNumber: '2110', accountName: 'Accounts Payable : OPEX', accountType: 'Accounts Payable', amount: -10000, cadAmount: null }),
  line({ lineKey: 'CR1', accountNumber: '5151', amount: -50, cadAmount: -50, foreignAmount: -50 }),
  line({ lineKey: 'INR', baseCurrency: 'INR', currency: 'INR', amount: 5000, foreignAmount: 5000, cadAmount: null }),
  line({ lineKey: 'MIS', accountNumber: '5155', accountName: 'Expense : Office Admin : Moved account', amount: 10, cadAmount: 10 }),
  line({ lineKey: 'PEN', accountNumber: '5156', glPosting: false, status: 'Journal : Pending Approval', tranDate: '2026-10-01' }),
  line({ lineKey: 'VOID', voided: true }),
  line({ lineKey: 'SUM', isSummaryLine: true }),
  line({ lineKey: 'PO1', recordType: 'purchaseorder', glPosting: false, status: 'Purchase Order : Pending Receipt', accountNumber: '5153' }),
  line({ lineKey: 'OTH', accountNumber: '6100', accountName: 'Expense : Travel : Local', amount: 999, cadAmount: 999 })
];
const priorRows = [line({ lineKey: 'PRI', tranDate: '2025-11-10', amount: 800, cadAmount: 800 })];
const poRows = [
  line({ lineKey: 'P-R', transactionId: 'PO-A', recordType: 'purchaseorder', glPosting: false, status: 'Purchase Order : Pending Receipt', accountNumber: '5156', amount: 500, cadAmount: 500, tranDate: '2026-06-01' }),
  line({ lineKey: 'P-P', transactionId: 'PO-B', recordType: 'purchaseorder', glPosting: false, status: 'Purchase Order : Partially Received', accountNumber: '5154', amount: 300, cadAmount: 300 }),
  line({ lineKey: 'P-B', transactionId: 'PO-C', recordType: 'purchaseorder', glPosting: false, status: 'Purchase Order : Fully Billed', accountNumber: '5151', amount: 200, cadAmount: 200 }),
  line({ lineKey: 'P-X', transactionId: 'PO-D', recordType: 'purchaseorder', glPosting: false, status: 'Purchase Order : Pending Receipt', accountNumber: '5156', amount: 999, cadAmount: 999, isClosed: true })
];
const vendors = new Map([['BILL1', { entity: 'Vendor A', recordType: 'vendorbill' }]]);
const plan = loadPlan(2026, TODAY);
const done = chunks => chunks.map(c => ({ ...c, done: true, total: 1, loaded: 1 }));
const load = { current: done(plan.current), prior: done(plan.prior), lastFetchedAt: '2026-12-22T12:00:00.000Z' };
const view = (extra = {}) => buildItView({ rows, priorRows, poRows, vendors, fy: 2026, period: 'ytd', today: TODAY, load, ...extra });

test('fiscal calendar runs April to March and never reaches past today', () => {
  assert.equal(fiscalYearOf('2026-03-31'), 2025);
  assert.equal(fiscalYearOf('2026-04-01'), 2026);
  assert.equal(fyLabel(2026), 'FY 2026–27');
  const ytd = periodRange(2026, 'ytd', TODAY);
  assert.deepEqual([ytd.from, ytd.to, ytd.months.length, ytd.partial], ['2026-04-01', TODAY, 9, true]);
  const q3 = periodRange(2026, 'q3', TODAY);
  assert.deepEqual([q3.from, q3.to, q3.months], ['2026-10-01', TODAY, ['2026-10', '2026-11', '2026-12']]);
  assert.equal(periodRange(2026, 'q4', TODAY).future, true);
  assert.deepEqual(periodRange(2026, 'q4', TODAY).months, []);
  assert.deepEqual(periodRange(2026, 'm:2026-11', TODAY).months, ['2026-11']);
});

test('prior-year comparison is unavailable (not zero) before the data start', () => {
  const prior = priorRange(periodRange(2026, 'ytd', TODAY));
  assert.deepEqual([prior.from, prior.to, prior.available], ['2025-04-01', '2025-12-22', true]);
  assert.equal(priorRange(periodRange(2025, 'ytd', TODAY)).available, false);
  const old = loadPlan(2025, TODAY);
  assert.equal(old.prior.length, 0);
  assert.equal(old.priorUnavailable.length, 12);
  assert.equal(plan.current[0].month, '2026-12');
  assert.equal(plan.current[0].to, TODAY);
  assert.equal(plan.current.length, 9);
  assert.equal(plan.prior.length, 12);
  const unavailable = buildItView({ rows, priorRows: [], poRows, vendors, fy: 2025, period: 'ytd', today: TODAY, load: { current: done(old.current), prior: [] } });
  assert.equal(unavailable.prior.state, 'unavailable');
  assert.equal(unavailable.change, null);
  assert.match(unavailable.kpis.find(k => k.id === 'actual').changeLabel, /N\/A/);
});

test('IT actuals are posted GL lines on mapped IT accounts, including journal lines flagged mainline', () => {
  const included = rows.filter(r => isItActual(r)).map(r => r.lineKey);
  assert.deepEqual(included, ['JE1', 'VB1', 'CR1', 'INR', 'MIS']);
  assert.equal(stageOf(rows.find(r => r.lineKey === 'PEN')), 'pending');
  assert.equal(stageOf(rows.find(r => r.lineKey === 'PO1')), 'po');
  assert.equal(stageOf(rows.find(r => r.lineKey === 'VOID')), 'voided');
  assert.equal(poState('Purchase Order : Pending Billing/Partially Received'), 'partial');
});

test('executive view totals CAD equivalents once, keeps missing CAD separate and compares to last year', () => {
  const v = view();
  assert.equal(v.actual.cad, 1060);           // 1000 + 100 - 50 + 10; the INR line has no CAD equivalent
  assert.equal(v.actual.lines, 5);
  assert.equal(v.actual.missingCad, 1);
  assert.deepEqual(v.actual.credits, { lines: 1, cad: -50 });
  assert.equal(v.prior.state, 'available');
  assert.equal(v.prior.summary.cad, 800);
  assert.equal(v.change, 0.325);
  assert.deepEqual(v.actual.currencies.map(c => [c.key, c.lines, c.amount, c.cad, c.missingCad]), [['CAD', 3, 960, 960, 0], ['KES', 1, 10000, 100, 0], ['INR', 1, 5000, 0, 1]]);
  assert.equal(v.series.find(p => p.month === '2026-11').cad, 1060);
  assert.equal(v.series.find(p => p.month === '2026-11').prior, 800);
  assert.equal(v.series.find(p => p.month === '2027-01').cad, null);   // future month: unavailable, not zero
  assert.equal(v.series.find(p => p.month === '2026-05').cad, 0);      // loaded month without spend: a real zero
  assert.equal(v.series.find(p => p.month === '2026-12').monthToDate, true);
});

test('vendors come from the transaction header, never from memo text', () => {
  const v = view();
  assert.equal(vendorOf(rows[1], vendors).name, 'Vendor A');
  assert.equal(vendorOf(rows[0], vendors).source, 'journal');
  assert.deepEqual(v.pareto.items.map(i => [i.label, i.cumulative]), [['Vendor A', 1]]);
  assert.ok(v.actual.vendors.some(x => x.label === 'Journal entries (no vendor on line)' && !x.named));
});

test('commitments count only open IT PO lines pending receipt; partially received lines are flagged', () => {
  const c = view().commitments;
  assert.deepEqual([c.pendingReceipt.cad, c.pendingReceipt.lines, c.pendingReceipt.pos], [500, 1, 1]);
  assert.deepEqual([c.partial.cad, c.partial.lines], [300, 1]);
  // The Overview card never shows the line-level figure: until the PO commitment model replaces it, it is loading, not zero.
  const kpi = view().kpis.find(k => k.id === 'commitments');
  assert.equal(kpi.value.loading, true);
  assert.ok(isNA(kpi.value));
  assert.equal(kpi.status.state, 'loading');
});

test('budget-dependent KPIs are N/A with the reason, never zero', () => {
  const k = Object.fromEntries(view().kpis.map(x => [x.id, x]));
  for (const id of ['budget', 'remaining', 'utilization', 'variance']) assert.ok(isNA(k[id].value), id);
  assert.equal(k.budget.value, BUDGET_NA);
  assert.match(BUDGET_NA.needs, /budget:read/);
  assert.ok(isNA(k.forecast.value));
  assert.match(k.forecast.label, /Approved Forecast/);
  assert.match(k.forecast.secondary.label, /^Run-rate projection \(arithmetic, not a forecast\)$/);
  assert.equal(typeof k.forecast.secondary.value, 'number', 'the run-rate is a separate figure, never the forecast value');
  for (const id of ['remaining', 'utilization', 'variance', 'forecast']) assert.equal(k[id].status.state, 'unavailable', id);
  assert.equal(k.budget.status.state, 'loading', 'until the live source check answers');
  const checked = Object.fromEntries(view({ sources: { budget: { path: '/api/v1/budget', available: false, httpStatus: 403, reason: 'Not authorized' } } }).kpis.map(x => [x.id, x]));
  assert.equal(checked.budget.status.state, 'unavailable');
  assert.match(checked.budget.status.text, /HTTP 403/);
  assert.ok(isNA(checked.budget.value));
});

test('KPI data states separate loading, partial, zero, complete and calculation errors', () => {
  const complete = view();
  const actual = complete.kpis.find(k => k.id === 'actual');
  assert.equal(typeof actual.value, 'number');
  assert.ok(['complete', 'partial'].includes(actual.status.state));
  const loading = buildItView({ rows: [], priorRows: [], poRows: [], vendors, fy: 2026, period: 'ytd', today: TODAY, load: { ...load, current: load.current.map(c => ({ ...c, done: false })) } });
  const a = loading.kpis.find(k => k.id === 'actual');
  assert.equal(a.status.state, 'loading');
  assert.equal(a.value.loading, true, 'nothing loaded yet is shown as loading, not as zero');
  const partial = buildItView({ rows, priorRows, poRows, vendors, fy: 2026, period: 'ytd', today: TODAY, load: { ...load, current: [{ ...load.current[0], done: false }, ...load.current.slice(1)] } });
  assert.equal(partial.kpis.find(k => k.id === 'actual').status.state, 'partial');
  const mismatch = buildItView({ rows, priorRows, poRows, vendors, fy: 2026, period: 'ytd', today: TODAY, load: { ...load, current: [{ ...load.current[0], total: (load.current[0].loaded ?? 0) + 3 }, ...load.current.slice(1)] } });
  assert.equal(mismatch.kpis.find(k => k.id === 'actual').status.state, 'error', 'loaded lines that do not match the middleware total are a calculation error');
  const zero = buildItView({ rows: [], priorRows: [], poRows: [], vendors, fy: 2026, period: 'ytd', today: TODAY, load });
  const z = zero.kpis.find(k => k.id === 'actual');
  assert.deepEqual([z.value, z.status.state], [0, 'zero']);
  assert.equal(ledgerStatus(complete, { componentDifference: 12.5 }).state, 'error');
});

test('filters scope every figure, including commitments', () => {
  const v = view({ filters: { category: 'Software Licensing' } });
  assert.equal(v.actual.cad, 1000);
  assert.equal(v.commitments.pendingReceipt.lines, 0);
  assert.equal(v.commitments.partial.lines, 1);
  assert.equal(applyFilters(rows, { search: 'vendor a' }, vendors).map(r => r.lineKey).join(), 'VB1,AP1');
});

test('data health separates unavailable fields from zero and reconciles loaded lines', () => {
  const h = view().health;
  assert.deepEqual(h.fields.costCentre.populated, 0);
  assert.ok(h.fields.costCentre.total > 0);
  assert.equal(h.mapping.mismatched.length, 1);
  assert.equal(h.reconciliation.difference, 0);
  assert.ok(isNA(h.reconciliation.financeControl));
  assert.equal(h.cad.withCad, 4);
  assert.equal(h.vendors.unresolved, 0);
  assert.ok(Math.abs(h.freshness.ageHours - 26) < 0.01);
});

test('alerts are ordered by severity and cover mapping, missing CAD and pending approval', () => {
  const a = view().alerts;
  assert.equal(a[0].severity, 'critical');
  assert.equal(a[0].rule, 'mapping');
  const rules = a.map(x => x.rule);
  for (const rule of ['missingCad', 'pending', 'yoy', 'vendor', 'overBudget']) assert.ok(rules.includes(rule), rule);
  assert.equal(rules.includes('partialPo'), false, 'bounded POs are raised by the payment model, not the line model');
  const sev = { critical: 0, warning: 1, info: 2, ok: 3 };
  assert.deepEqual(a.map(x => sev[x.severity]), [...a.map(x => sev[x.severity])].sort());
  const partial = buildItView({ rows, priorRows, poRows, vendors, fy: 2026, period: 'ytd', today: TODAY, load: { ...load, current: [{ ...load.current[0], done: false }, ...load.current.slice(1)] } });
  assert.equal(partial.alerts[0].rule, 'load');
});

test('run-rate, anomalies and duplicates are arithmetic on loaded lines', () => {
  const r = runRate(1000, 2026, '2026-05-01');
  assert.deepEqual([r.elapsedDays, r.totalDays, Math.round(r.projection)], [31, 365, 11774]);
  assert.equal(runRate(1000, 2025, TODAY).complete, true);
  assert.equal(runRate(null, 2026, TODAY), null);
  const flagged = anomalies([100, 100, 100, 300, 120].map((cad, i) => ({ month: '2026-0' + (i + 4), cad, partial: false })));
  assert.deepEqual(flagged.map(f => f.month), ['2026-07']);
  const dup = possibleDuplicates([
    line({ recordType: 'vendorbill', transactionId: 'X1', isMainline: false, tranDate: '2026-11-01', amount: 42 }),
    line({ recordType: 'vendorbill', transactionId: 'X2', isMainline: false, tranDate: '2026-11-01', amount: 42 }),
    line({ recordType: 'vendorbill', transactionId: 'X3', isMainline: false, tranDate: '2026-11-02', amount: 42 })
  ], new Map([['X1', { entity: 'V' }], ['X2', { entity: 'V' }], ['X3', { entity: 'V' }]]));
  assert.equal(dup.length, 1);
  assert.deepEqual(dup[0].transactions, ['X1', 'X2']);
});

test('transaction explorer filters by stage, sorts and pages', () => {
  const all = queryLedger(rows, { vendors, sort: 'cad', dir: 'desc' });
  assert.equal(all.total, rows.length);
  assert.equal(queryLedger(rows, { stage: 'posted', vendors }).total, 5);
  assert.equal(queryLedger(rows, { stage: 'po', vendors }).total, 1);
  assert.equal(queryLedger(rows, { stage: 'posted', sort: 'cad', dir: 'desc', vendors }).rows[0].lineKey, 'JE1');
  assert.equal(queryLedger(rows, { lineKeys: new Set(['VB1']), vendors }).rows[0].lineKey, 'VB1');
  const paged = queryLedger(rows, { page: 99, pageSize: 4, vendors });
  assert.deepEqual([paged.page, paged.pages, paged.rows.length], [2, 3, 3]);
});

test('CSV export quotes text and neutralises spreadsheet formulas', () => {
  assert.equal(toCsv(['a', 'b'], [['=SUM(A1)', -5], ['x,"y"', null], ['@cmd', 1.5]]), 'a,b\r\n\'=SUM(A1),-5\r\n"x,""y""",\r\n\'@cmd,1.5');
});

test('CAD equivalent takes its sign from the ledger amount, because cadAmount is unsigned on journal credit lines', () => {
  // A balanced reclass journal in a non-CAD subsidiary: the credit line arrives with a positive cadAmount.
  const debit = line({ lineKey: 'RD', transactionId: 'RJ', baseCurrency: 'KES', currency: 'KES', amount: 20000, foreignAmount: 20000, cadAmount: 200 });
  const credit = line({ lineKey: 'RC', transactionId: 'RJ', baseCurrency: 'KES', currency: 'KES', amount: -20000, foreignAmount: -20000, cadAmount: 200 });
  assert.equal(itCad(debit), 200);
  assert.equal(itCad(credit), -200);
  assert.equal(cadSignCorrected(credit), true);
  assert.equal(cadSignCorrected(debit), false);
  // CAD-base lines use the ledger amount itself, whatever cadAmount says.
  assert.equal(itCad(line({ amount: -75, cadAmount: 75 })), -75);
  assert.equal(itCad(line({ baseCurrency: 'INR', amount: 500, cadAmount: null })), null);
  assert.equal(itCad(line({ baseCurrency: 'KES', amount: 0, cadAmount: 5 })), 0);

  const base = view();
  const withJournal = view({ rows: [...rows, debit, credit] });
  assert.equal(withJournal.actual.cad, base.actual.cad, 'a balanced journal nets to zero');
  const alert = withJournal.alerts.find(a => a.rule === 'cadSign');
  assert.ok(alert, 'the correction is disclosed');
  assert.deepEqual(alert.lineKeys, ['RC']);
  assert.equal(withJournal.health.cad.signCorrected.length, 1);
});

test('budget records in the transaction feed are never spend, never pending spend and never the approved budget', () => {
  const budgetLine = o => line({ recordType: 'customtransaction_bm_budget_transaction', status: 'Custom Budget : Pending Approval', glPosting: false, isMainline: false, ...o });
  const entries = [budgetLine({ lineKey: 'B1', transactionId: 'BUD1', amount: 4000, cadAmount: null }), budgetLine({ lineKey: 'B2', transactionId: 'BUD1', accountNumber: '5151', amount: 1000, cadAmount: null }),
    budgetLine({ lineKey: 'B3', transactionId: 'BUD2', amount: 4500, cadAmount: null, tranDate: '2026-12-11' })];
  assert.equal(isBudgetEntry(entries[0]), true);
  assert.equal(stageOf(entries[0]), 'budget');
  const base = view();
  const withBudget = view({ rows: [...rows, ...entries] });
  assert.equal(withBudget.actual.cad, base.actual.cad);
  assert.equal(withBudget.notPosted.pending.lines, base.notPosted.pending.lines);
  assert.ok(isNA(withBudget.kpis.find(k => k.id === 'budget').value), 'pending budget entries do not become the approved budget');
  assert.equal(withBudget.budgetEntries.list.length, 2);
  assert.deepEqual(withBudget.budgetEntries.list.map(e => [e.transactionId, e.lines, e.cad, e.approved]), [['BUD2', 1, 4500, false], ['BUD1', 2, 5000, false]]);
  assert.equal(queryLedger([...rows, ...entries], { stage: 'budget' }).total, 3);
  assert.equal(queryLedger([...rows, ...entries], { stage: 'notposted' }).all.some(isBudgetEntry), false);
});
