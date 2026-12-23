import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBudgetLine } from '../lib/budget-source.mjs';
import { budgetFor, budgetLinesByAccount, budgetReport } from '../public/it/budget.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { buildItView, isNA, periodRange } from '../public/it/model.mjs';
import { PERIOD_UTILIZATION_NA, budgetPosition } from '../public/it/payments.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

// Synthetic fixtures only: invented account ids, entities, versions, segments and amounts. No NetSuite or middleware value.
useSyntheticScope();
const idOf = number => IT_MAPPING.accounts.find(a => a.number === number).id;
const okSource = (rows, o = {}) => ({ state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true, rows, ...o });
let seq = 0;
/** One full-year budget line (as NetSuite holds it: one amount per account for the fiscal year), with its segments. */
const yearLine = (number, cad, segments = {}) => ({ lineId: String(++seq), budgetId: 'B1', budgetName: 'Syn budget', accountId: idOf(number), accountNumber: number, accountName: null,
  from: '2026-04-01', to: '2027-03-31', month: null, granularity: 'span', subsidiary: 'Syn Sub A', subsidiaryId: '1', currency: 'CAD', amount: cad, cad, category: null, version: 'Syn version', segments });
const glLine = (number, cad, o = {}) => ({ lineKey: 'L' + (++seq), transactionId: String(seq), tranId: 'SYN-' + seq, tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'journalentry', status: null,
  subsidiary: 'Syn Sub B', accountNumber: number, accountName: synName(number), accountType: 'Expense',
  amount: cad, cadAmount: cad, baseCurrency: 'CAD', glPosting: true, voided: false, isSummaryLine: false, isClosed: false, ...o });
const yearView = (rows, period = 'full') => buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), filters: {}, fy: 2026, period, today: '2026-06-30',
  load: { current: ['2026-04', '2026-05', '2026-06'].map(month => ({ set: 'current', month, total: rows.filter(r => r.tranDate.startsWith(month)).length, loaded: rows.filter(r => r.tranDate.startsWith(month)).length, done: true })), prior: [], po: { done: true, total: 0, loaded: 0 } } });

test('budget report: Σ budget lines = Σ natural accounts = Σ groups = Budget; the NetSuite formulas hold at every level', () => {
  const lines = [yearLine('7101', 600, { project: 'Syn P1' }), yearLine('7101', 400, { project: 'Syn P2' }), yearLine('7104', 1000), yearLine('7104', 1000)]; // two equal lines: distinct line ids, both added
  const view = yearView([glLine('7101', 300), glLine('7104', 1250), glLine('7104', -50)]);
  const result = budgetFor(okSource(lines), { accounts: view.mapping.accounts, range: view.range });
  assert.equal(result.total, 3000);
  const rep = budgetReport(view, { result, total: result.total, basis: 'annual' });
  const voice = rep.accounts.find(a => a.number === '7101'), lic = rep.accounts.find(a => a.number === '7104');
  assert.equal(voice.budgetLines.length, 2);
  assert.equal(lic.budgetLines.length, 2, 'two NetSuite lines with the same account, period and entity are both counted (distinct line ids)');
  assert.deepEqual([voice.budget, voice.actual, voice.totalForecast, voice.remaining, voice.available], [1000, 300, 300, 700, 700]);
  assert.deepEqual([lic.budget, lic.actual, lic.available, lic.availablePct], [2000, 1200, 800, 0.4]);
  assert.equal(rep.total.budget, 3000);
  assert.equal(rep.groups.reduce((t, g) => t + g.budget, 0), 3000, 'Σ groups = Budget');
  assert.equal(rep.total.actual, 1500);
  assert.equal(rep.total.available, 1500, 'Budget Available = Budget − (Actuals + Hard Commitments)');
  for (const k of ['linesOk', 'groupsOk', 'totalOk', 'actualOk']) assert.equal(rep.checks[k], true, k);
  assert.equal(rep.checks.lines, 4);
  assert.equal(rep.checks.distinctLines, 4);
  // Accounts without a budget line have a real zero budget (the complete read says so), never N/A.
  const none = rep.accounts.find(a => a.number === '7105');
  assert.equal(none.budget, 0);
  assert.equal(none.budgetLines.length, 0);
});

test('annual basis: period utilization is N/A (never phased); the annual measures stay exact', () => {
  const annual = budgetPosition({ budget: 1000, actual: 250, commitments: { low: 50, high: 50 }, basis: 'annual' });
  assert.equal(annual.basis, 'annual');
  assert.deepEqual([annual.totalForecast, annual.remaining, annual.available, annual.availablePct], [300, 750, 700, 0.7]);
  assert.equal(annual.utilization, PERIOD_UTILIZATION_NA);
  assert.match(annual.utilization.reason, /never phases/);
  const period = budgetPosition({ budget: 1000, actual: 250, commitments: { low: 50, high: 50 } });
  assert.equal(period.utilization, 0.25, 'a budget for the period itself keeps its utilization');
  // The report on the annual basis carries the same rule into every row.
  const view = yearView([glLine('7101', 10)]);
  const result = budgetFor(okSource([yearLine('7101', 100)]), { accounts: view.mapping.accounts, range: view.range });
  const rep = budgetReport(view, { result, total: result.total, basis: 'annual' });
  assert.ok([rep.total, ...rep.groups, ...rep.accounts].every(x => isNA(x.utilization)));
  assert.equal(budgetReport(view, { result, total: result.total, basis: 'period' }).total.utilization, 0.1);
});

test('an annual budget is never phased into a quarter: the quarter is N/A, the full year carries the figure', () => {
  const lines = [yearLine('7101', 1200)];
  const q = budgetFor(okSource(lines), { accounts: IT_MAPPING.accounts, range: periodRange(2026, 'q1', '2026-12-23') });
  assert.ok(isNA(q.total));
  const full = budgetFor(okSource(lines), { accounts: IT_MAPPING.accounts, range: periodRange(2026, 'full', '2026-12-23') });
  assert.equal(full.total, 1200);
});

test('budget report states: N/A without budget:read, Loading while read, never zero; a filter the lines do not carry blocks it', () => {
  const view = yearView([glLine('7101', 300)]);
  const refused = budgetFor({ state: 'error', httpStatus: 403, missingScope: 'budget:read' }, { accounts: view.mapping.accounts, range: view.range });
  const na = budgetReport(view, { result: refused, total: refused.total });
  for (const x of [na.total, ...na.groups, ...na.accounts]) {
    assert.ok(isNA(x.budget) && !x.budget.loading, 'N/A');
    assert.ok(isNA(x.available) && isNA(x.availablePct) && isNA(x.remaining), 'every budget measure N/A, never zero');
  }
  assert.equal(na.total.actual, 300, 'actuals stay stated');
  assert.equal(na.checks.totalOk, false);
  const loading = budgetFor(null, { accounts: view.mapping.accounts, range: view.range });
  const ld = budgetReport(view, { result: loading, total: loading.total });
  assert.ok([ld.total, ...ld.accounts].every(x => x.budget?.loading), 'Loading');
  // A project filter: budget lines carry no project link the dashboard reads, so the budget is N/A, not a partial sum.
  const ok = budgetFor(okSource([yearLine('7101', 100)]), { accounts: view.mapping.accounts, range: view.range });
  const blockedTotal = { na: true, reason: 'Synthetic: the project filter cannot be applied to budget lines.', needs: null };
  const blocked = budgetReport(view, { result: ok, total: blockedTotal, filters: { project: 'Syn P1' } });
  assert.ok([blocked.total, ...blocked.accounts].every(x => isNA(x.budget)));
});

test('budget lines are grouped by natural account id (or number); lines on other accounts are not in the report', () => {
  const lines = [yearLine('7101', 5), yearLine('7102', 7)];
  const view = yearView([]);
  const result = budgetFor(okSource([...lines, { ...yearLine('7101', 9), accountId: '9900', accountNumber: '7900' }]), { accounts: view.mapping.accounts, range: view.range });
  const by = budgetLinesByAccount(result, view.mapping.accounts);
  assert.deepEqual(by.get(idOf('7101')).map(r => r.cad), [5]);
  assert.deepEqual(by.get(idOf('7102')).map(r => r.cad), [7]);
  assert.equal([...by.values()].flat().length, 2);
});

test('budget line segments are kept by name for display; dashes, “- None -” and ids alone are ignored', () => {
  const r = normalizeBudgetLine({ lineId: '1', budgetId: 'B', budgetName: 'Syn budget', account: { id: '9101', number: '7101' }, period: { startDate: '04/01/2026', endDate: '03/31/2027' },
    currency: 'CAD', amount: 10, project: { id: '4', name: 'Syn project' }, restriction: { id: '2', name: 'Syn restricted' }, region: { id: '-', name: '- None -' }, costCentre: { id: '7' }, fundCode: { id: '1', name: '-' } });
  assert.equal(r.ok, true);
  assert.equal(r.row.budgetName, 'Syn budget');
  assert.deepEqual(r.row.segments, { project: 'Syn project', restriction: 'Syn restricted' });
});

test('the budget source check states what was answered: readable is not “unconfirmed”, HTTP 403 is a source-access limitation', async () => {
  const { budgetStatus } = await import('../public/it/model.mjs');
  const readable = budgetStatus({ budget: { path: '/api/v1/budget', available: true, httpStatus: 200 } });
  assert.equal(readable.state, 'complete');
  assert.match(readable.text, /readable \(HTTP 200/);
  assert.doesNotMatch(readable.text, /not yet confirmed/);
  const refused = budgetStatus({ budget: { path: '/api/v1/budget', available: false, httpStatus: 403 } });
  assert.equal(refused.state, 'unavailable');
  assert.match(refused.text, /HTTP 403/);
  assert.equal(budgetStatus({}).state, 'loading');
});
