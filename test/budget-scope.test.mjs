// Budget consistency across the dashboard: one budget resolution (public/it/budget-scope.mjs) shared by the KPI cards,
// Budget vs Actual by Natural Account Group, the Natural Account Financial Summary, Management Attention, the Budget vs.
// Actual page, the forecast and utilization cards, the Budget Report, the budget-line drill-down and the exports.
// Synthetic fixtures only: every entity, account and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { na, isNA } from '../public/it/model.mjs';
import { budgetPosition, PERIOD_UTILIZATION_NA } from '../public/it/payments.mjs';
import { BUDGET_COLORS, BUDGET_SIDE_KEYS, COMPARE_MODES, HQ_LABEL, budgetSeriesLabels, reconcileBudget, resolveBudgetAlerts, resolveBudgetRow, resolveBudgetScope } from '../public/it/budget-scope.mjs';
import { budgetRows } from '../public/it/views.mjs';

const ENTITY = 'Synthetic Sub A', HOLDER = 'Synthetic HQ Entity';
const NOT_ALLOCATED = na('The approved budget is held at another entity and is not allocated to the selected entity.', 'A Finance-confirmed allocation.');
const ZERO_PO = { low: 0, high: 0, total: 0, unresolved: 0, outstanding: [], pendingApproval: [], settled: [] };

// ---------- a synthetic view: three natural accounts in two groups ----------
const ACCOUNTS = [
  { id: '9001', number: '7001', label: '7001 Synthetic Licences', category: 'Synthetic Software', slot: 0 },
  { id: '9002', number: '7002', label: '7002 Synthetic Cloud', category: 'Synthetic Software', slot: 0 },
  { id: '9003', number: '7003', label: '7003 Synthetic Devices', category: 'Synthetic Hardware', slot: 1 }
];
const MAPPING = {
  parent: 'Synthetic Expense : Synthetic IT', accounts: ACCOUNTS,
  groups: [
    { key: 'Synthetic Software', label: 'Synthetic Software', slot: 0, accounts: ACCOUNTS.slice(0, 2) },
    { key: 'Synthetic Hardware', label: 'Synthetic Hardware', slot: 1, accounts: ACCOUNTS.slice(2) }
  ]
};
const BUDGET = { '9001': 1000, '9002': 500, '9003': 300 }; // Σ 1,800
const budgetResult = (byId = BUDGET) => ({ byAccount: new Map(Object.entries(byId)), total: Object.values(byId).reduce((t, x) => t + x, 0) });

function view({ actual = {}, budget = null, rootBudget, filters = {}, range = { period: 'ytd', label: 'Year to date' }, annual = null }) {
  const total = Object.values(actual).reduce((t, x) => t + x, 0);
  const b = rootBudget !== undefined ? rootBudget : budget ? budget.total : NOT_ALLOCATED;
  const position = budgetPosition({ budget: b, actual: total, commitments: ZERO_PO, basis: 'period' });
  const v = {
    fy: 2026, range, filters, mapping: MAPPING, budget, budgetBasis: 'period', prior: { state: 'notLoaded' },
    actual: { cad: total, accounts: ACCOUNTS.filter(a => actual[a.id] !== undefined).map(a => ({ key: a.number, cad: actual[a.id], lines: 1 })) },
    payments: { position, commitments: ZERO_PO, commitmentStatus: { state: 'zero', text: 'No open purchase orders.' }, poLoaded: true }
  };
  v.annual = annual ? annual(v) : { sameWindow: true, consolidated: null, position };
  return v;
}
const state = filters => ({ poRows: [], documents: new Map(), vendors: new Map(), filters });
const ctxOf = v => ({ view: v, state: state(v.filters), rerender: () => {} });
/** The All-subsidiaries comparison (app.mjs consolidatedOf), built from its own synthetic view. */
function consolidated({ entityActual, allActual, holderOnly = false, ownBudget = null, sameWindow = true }) {
  const all = view({ actual: allActual, budget: budgetResult(), filters: {} });
  const pos = all.payments.position;
  return view({ actual: entityActual, budget: ownBudget, filters: { subsidiary: holderOnly ? HOLDER : ENTITY },
    rootBudget: ownBudget ? ownBudget.total : NOT_ALLOCATED,
    annual: v => ({ sameWindow, position: v.payments.position,
      consolidated: { budget: pos.budget, available: pos.available, availablePct: pos.availablePct, remaining: pos.remaining, totalForecast: pos.totalForecast,
        label: null, holders: [HOLDER], entity: holderOnly ? HOLDER : ENTITY, holderOnly, view: all, payments: all.payments, filters: {} } }) });
}

// ---------- resolveBudgetScope ----------
test('resolveBudgetScope: own budget for All subsidiaries and for an entity with its own allocation', () => {
  const all = view({ actual: { 9001: 400 }, budget: budgetResult() });
  assert.equal(resolveBudgetScope(all).kind, 'own');
  assert.equal(resolveBudgetScope(all).consolidated, false);
  const loading = view({ actual: { 9001: 400 }, rootBudget: { ...na('Reading the budget lines…'), loading: true } });
  assert.equal(resolveBudgetScope(loading).kind, 'own', 'a budget still loading is never replaced');
});

test('resolveBudgetScope: HQ / Consolidated where the entity has no allocation of its own, labelled with the holder', () => {
  const v = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 900, 9002: 300, 9003: 200 } });
  const s = resolveBudgetScope(v);
  assert.equal(s.kind, 'consolidated');
  assert.equal(s.label, HQ_LABEL);
  assert.equal(s.entity, ENTITY);
  assert.equal(s.held, `held at “${HOLDER}”`);
  assert.equal(s.cons.budget, 1800);
  assert.match(s.words.notOwn, /not “Synthetic Sub A”’s allocation/);
});

test('resolveBudgetScope: a quarter or month of an annual budget stays own (never phased); the Budget Report (anyPeriod) still resolves', () => {
  const v = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 900 }, sameWindow: false });
  assert.equal(resolveBudgetScope(v).kind, 'own');
  assert.equal(resolveBudgetScope(v, { anyPeriod: true }).kind, 'consolidated');
});

test('resolveBudgetScope: the only holder without postings of its own keeps its own budget and takes the consolidated balances', () => {
  const v = consolidated({ entityActual: {}, allActual: { 9001: 900, 9003: 200 }, holderOnly: true, ownBudget: budgetResult() });
  v.payments.position.available = na('No Total Forecast of its own.');
  const s = resolveBudgetScope(v);
  assert.equal(s.kind, 'consolidated');
  assert.equal(s.holderOnly, true);
  const row = resolveBudgetRow({ budget: 1800, available: na('none of its own'), availablePct: na('x'), remaining: 1800, utilization: 0 }, { budget: 1800, available: 700, availablePct: 700 / 1800, remaining: 700, utilization: 1100 / 1800 }, s);
  assert.equal(row.budget, 1800, 'its own budget stays');
  assert.equal(row.available, 700, 'the balance is the consolidated one');
  assert.equal(row.consolidated, true);
  // a group row whose own balance is a figure (its budget less its own zero spend) takes the consolidated balance too,
  // as the Budget Available KPI does
  const g = resolveBudgetRow({ actual: 0, budget: 900, available: 900, availablePct: 1, remaining: 900, utilization: 0, variance: 900 }, { actual: 600, budget: 900, available: 300, availablePct: 1 / 3, remaining: 300, utilization: 2 / 3 }, s);
  assert.deepEqual([g.actual, g.budget, g.available, g.availablePct, g.remaining, g.variance], [0, 900, 300, 1 / 3, 300, 300]);
  const loading = { na: true, loading: true, reason: 'Reading' };
  assert.equal(resolveBudgetRow({ budget: 900, available: loading }, { budget: 900, available: 300 }, s).available, loading, 'Loading stays Loading');
});

// ---------- resolveBudgetRow ----------
test('resolveBudgetRow: HQ / Consolidated measures replace only N/A ones; expenditure is never touched', () => {
  const s = resolveBudgetScope(consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 900 } }));
  const own = { actual: 100, forecast: 100, budget: NOT_ALLOCATED, available: NOT_ALLOCATED, availablePct: NOT_ALLOCATED, remaining: NOT_ALLOCATED, utilization: NOT_ALLOCATED, variance: NOT_ALLOCATED };
  const cons = { actual: 900, forecast: 900, budget: 1500, available: 600, availablePct: 0.4, remaining: 600, utilization: 0.6 };
  const r = resolveBudgetRow(own, cons, s);
  assert.deepEqual([r.actual, r.forecast], [100, 100], 'the entity’s own expenditure');
  assert.deepEqual([r.budget, r.available, r.availablePct, r.remaining, r.variance, r.utilization], [1500, 600, 0.4, 600, 600, 0.6]);
  assert.equal(resolveBudgetRow({ ...own, budget: 50, available: 10 }, cons, s).budget, 50, 'a budget of its own is never replaced');
  assert.equal(resolveBudgetRow(own, null, s), own, 'no consolidated row: unchanged (N/A stays N/A)');
});

test('resolveBudgetRow: in an own scope a row budget is N/A wherever the parent budget is (a filter the budget lines cannot carry)', () => {
  const s = resolveBudgetScope(view({ actual: { 9001: 1 }, rootBudget: na('The budget lines carry no project.') }));
  const r = resolveBudgetRow({ budget: 1000, available: 900, availablePct: 0.9, remaining: 999, utilization: 0.001, variance: 999 }, null, s, na('The budget lines carry no project.'));
  for (const k of BUDGET_SIDE_KEYS) assert.ok(isNA(r[k]), `${k} is N/A, never a figure the KPI does not show`);
  assert.match(r.budget.reason, /carry no project/);
  assert.equal(resolveBudgetRow({ budget: 1000 }, null, s, 1000).budget, 1000, 'a readable parent budget leaves the row as it is');
});

// ---------- resolveBudgetAlerts ----------
test('resolveBudgetAlerts: the over-budget alert follows the HQ / Consolidated scope of the KPI cards', () => {
  const notice = { rule: 'overBudget', severity: 'info', title: 'Budget-based alerts unavailable', detail: 'Own budget N/A.', lineKeys: [] };
  const other = { rule: 'overdueInvoice', severity: 'warning', title: 'Synthetic overdue', detail: 'Synthetic.', lineKeys: ['k1'] };
  // over budget: all subsidiaries forecast 2,000 against the 1,800 HQ budget
  const over = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 1500, 9003: 500 } });
  over.alerts = [notice, other];
  const a = resolveBudgetAlerts(over);
  const ob = a.find(x => x.rule === 'overBudget');
  assert.equal(ob.severity, 'critical');
  assert.equal(ob.scope, 'consolidated');
  assert.match(ob.title, /^Consolidated Total Forecast exceeds the full-year HQ \/ Consolidated budget/);
  assert.match(ob.detail, /HQ \/ Consolidated \(all subsidiaries; budget held at “Synthetic HQ Entity”\): not “Synthetic Sub A”’s allocation\./);
  assert.equal(a[0], ob, 'critical first');
  assert.ok(a.includes(other), 'other alerts are kept');
  assert.ok(!a.includes(notice), 'the N/A notice is replaced');
  // near the limit: 100 of 1,800 available (5.6 %)
  const near = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 1700 } });
  near.alerts = [notice];
  assert.equal(resolveBudgetAlerts(near)[0].severity, 'warning');
  assert.match(resolveBudgetAlerts(near)[0].detail, /5\.6% of the full-year HQ \/ Consolidated budget/);
  // within budget: the N/A notice goes and no over-budget alert is raised, as for a budget of its own
  const within = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 900 } });
  within.alerts = [notice, other];
  assert.deepEqual(resolveBudgetAlerts(within), [other]);
  // an own budget, and a quarter (the annual budget is never phased): unchanged
  const own = view({ actual: { 9001: 100 }, budget: budgetResult() });
  own.alerts = [notice];
  assert.equal(resolveBudgetAlerts(own), own.alerts);
  const quarter = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 1900 }, sameWindow: false });
  quarter.alerts = [notice];
  assert.equal(resolveBudgetAlerts(quarter), quarter.alerts);
  assert.match(readFileSync(new URL('../public/it/app.mjs', import.meta.url), 'utf8'), /view\.alerts = resolveBudgetAlerts\(view\);/, 'applied where the view is built');
});

// ---------- reconcileBudget ----------
test('reconcileBudget: Σ groups = parent = KPI, a difference is shown, N/A and Loading are states (never zero)', () => {
  assert.deepEqual(reconcileBudget({ groups: [{ budget: 1500 }, { budget: 300 }], root: 1800, kpi: 1800 }), { state: 'reconciled', groupsSum: 1800, root: 1800, kpi: 1800, difference: 0 });
  const off = reconcileBudget({ groups: [{ budget: 1500 }, { budget: 300 }], root: 1800, kpi: 1900 });
  assert.equal(off.state, 'difference');
  assert.equal(off.difference, -100);
  assert.equal(reconcileBudget({ groups: [{ budget: NOT_ALLOCATED }], root: NOT_ALLOCATED, kpi: NOT_ALLOCATED }).state, 'na');
  assert.equal(reconcileBudget({ groups: [{ budget: { na: true, loading: true, reason: 'Reading' } }], root: null, kpi: null }).state, 'loading');
});

// ---------- labels and colours ----------
test('labels: HQ / Consolidated budget named apart from the entity’s own expenditure; one scope in the consolidated comparison', () => {
  const s = resolveBudgetScope(consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 900 } }));
  assert.deepEqual(COMPARE_MODES, ['entity', 'consolidated']);
  assert.equal(budgetSeriesLabels({ consolidated: false }).budget, 'Approved budget');
  const e = budgetSeriesLabels(s, 'entity');
  assert.equal(e.budget, 'Approved budget (HQ / Consolidated)');
  assert.equal(e.actual, 'Actual expenditure (Synthetic Sub A)');
  assert.match(e.scopeNote, /HQ \/ Consolidated figures \(all subsidiaries; budget held at “Synthetic HQ Entity”\)/);
  assert.match(e.scopeNote, /choose the consolidated comparison/);
  const c = budgetSeriesLabels(s, 'consolidated');
  assert.equal(c.actual, 'Actual expenditure (all subsidiaries)');
  assert.match(c.scopeNote, /Budget and expenditure cover the same scope/);
  assert.deepEqual(BUDGET_COLORS, { budget: '#17374b', actual: '#9d2130' });
});

// ---------- budgetRows: the rows every budget table and chart reads ----------
test('budgetRows (own scope): group budgets from the budget lines, reconciling with the parent and the KPI', () => {
  const v = view({ actual: { 9001: 400, 9002: 200, 9003: 350 }, budget: budgetResult() });
  const r = budgetRows(ctxOf(v), { mode: 'entity' });
  assert.equal(r.scope.kind, 'own');
  assert.deepEqual(r.groups.map(g => [g.key, g.budget, g.actual]), [['Synthetic Software', 1500, 600], ['Synthetic Hardware', 300, 350]]);
  const hw = r.groups.find(g => g.key === 'Synthetic Hardware');
  assert.deepEqual([hw.available, hw.variance], [-50, -50], 'over budget: a negative variance, kept as a number (shown in red)');
  assert.equal(r.root.budget, 1800);
  assert.equal(r.reconciliation.state, 'reconciled');
  assert.equal(r.labels.budget, 'Approved budget');
  assert.equal(r.mode, 'entity', 'no consolidated comparison without an HQ / Consolidated budget');
});

test('budgetRows (own scope, root N/A): no group shows a budget the KPI does not', () => {
  const v = view({ actual: { 9001: 400 }, budget: budgetResult(), rootBudget: na('The budget lines carry no project.') });
  const r = budgetRows(ctxOf(v));
  assert.ok(r.groups.every(g => isNA(g.budget) && isNA(g.available) && isNA(g.variance)));
  assert.ok(r.groups.flatMap(g => g.accounts).every(a => isNA(a.budget)));
  assert.equal(r.reconciliation.state, 'na');
});

test('budgetRows (HQ / Consolidated, entity mode): every group gets its approved budget; Σ = the HQ / Consolidated KPI; actuals stay the entity’s', () => {
  const v = consolidated({ entityActual: { 9001: 100, 9003: 20 }, allActual: { 9001: 900, 9002: 300, 9003: 400 } });
  const r = budgetRows(ctxOf(v), { mode: 'entity' });
  assert.equal(r.scope.kind, 'consolidated');
  assert.deepEqual(r.groups.map(g => [g.key, g.budget, g.actual]), [['Synthetic Software', 1500, 100], ['Synthetic Hardware', 300, 20]]);
  const hw = r.groups.find(g => g.key === 'Synthetic Hardware');
  assert.equal(hw.available, -100, 'Budget Available against the Total Forecast of all subsidiaries (300 − 400)');
  assert.equal(hw.consolidated, true);
  assert.deepEqual(r.groups.flatMap(g => g.accounts).map(a => a.budget), [1000, 500, 300], 'every natural account');
  assert.equal(r.root.budget, 1800);
  assert.equal(r.root.actual, 120, 'the entity’s own actuals');
  assert.equal(r.reconciliation.state, 'reconciled');
  assert.equal(r.reconciliation.kpi, 1800);
  assert.equal(r.labels.actual, 'Actual expenditure (Synthetic Sub A)');
});

test('budgetRows (HQ / Consolidated, consolidated comparison): budget and expenditure of all subsidiaries, one scope', () => {
  const v = consolidated({ entityActual: { 9001: 100 }, allActual: { 9001: 900, 9002: 300, 9003: 400 } });
  const r = budgetRows(ctxOf(v), { mode: 'consolidated' });
  assert.equal(r.mode, 'consolidated');
  assert.deepEqual(r.groups.map(g => [g.key, g.budget, g.actual]), [['Synthetic Software', 1500, 1200], ['Synthetic Hardware', 300, 400]]);
  assert.equal(r.root.actual, 1600);
  assert.equal(r.root.available, 200);
  assert.ok(isNA(r.root.utilization) && r.root.utilization.reason === PERIOD_UTILIZATION_NA.reason, 'Year to date: annual basis, utilization N/A (never phased)');
  assert.equal(r.reconciliation.state, 'reconciled');
  assert.equal(r.view, v.annual.consolidated.view, 'drill-downs open the consolidated scope');
});

// ---------- wiring: every budget reader uses the shared resolution ----------
test('every budget chart, table, report, drill-down and export reads the shared resolution', () => {
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/it/app.mjs', import.meta.url), 'utf8');
  const report = readFileSync(new URL('../public/it/report.mjs', import.meta.url), 'utf8');
  const charts = readFileSync(new URL('../public/it/charts.mjs', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  const body = name => { const i = views.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return views.slice(i, views.indexOf('\n}\n', i)); };
  assert.match(body('groupBudgetPanel'), /const rows = budgetRows\(ctx\);/, 'Budget vs Actual by Natural Account Group');
  assert.match(body('groupBudgetPanel'), /budgetLabel: labels\.budget, actualLabel: labels\.actual/);
  assert.match(body('categorySummary'), /const summaryRows = budgetRows\(ctx, \{ mode: 'entity' \}\);/, 'Natural Account Financial Summary');
  assert.match(body('attentionPanel'), /const rows = budgetRows\(ctx, \{ mode: 'entity' \}\);/, 'Management Attention');
  assert.match(body('utilizationCard'), /budgetRows\(ctx, \{ mode: 'entity' \}\)/, 'utilization card');
  assert.match(body('forecastCard'), /resolveBudgetScope\(v, \{ anyPeriod: true, position: v\.annual\?\.position \}\)/, 'forecast card');
  assert.match(body('monthlyTrendPanel'), /resolveBudgetScope\(v, \{ anyPeriod: true/, 'monthly trend names the resolved full-year budget');
  assert.doesNotMatch(body('monthlyTrendPanel'), /values: v\.series\.map\(\(\) => /, 'no monthly budget is drawn (never phased)');
  assert.match(body('renderBudget'), /const compare = budgetRows\(ctx\);/, 'Budget vs. Actual page');
  assert.match(body('renderBudget'), /color: BUDGET_COLORS\.budget/);
  assert.match(body('allocationParts'), /resolveBudgetScope\(ctx\.view\)/, 'allocation bar names the consolidated balance, never draws it around entity components');
  assert.match(body('annualReferencePanel'), /resolveBudgetScope\(v, \{ anyPeriod: true, position: pos \}\)/, 'Annual Budget Reference');
  assert.match(body('consolidatedCard'), /resolveBudgetScope\(ctx\.view, anyPeriod \?/, 'KPI cards');
  assert.match(body('renderBudgetReport'), /const reportScope = resolveBudgetScope\(v, \{ anyPeriod: true, position: t \}\);/, 'Budget Report');
  assert.match(body('renderBudgetReport'), /const y = resolveBudgetRow\(x, c, reportScope\);/, 'Budget Report rows: the same row rule');
  assert.match(body('budgetDrillSpec'), /budgetScope: 'consolidated'/, 'budget-line drill-down follows the figure it opens from');
  assert.match(app, /scope === 'consolidated' \? consolidatedReportOf\(ctx\) \?\? budgetReportOf\(ctx\)/);
  assert.match(report, /ctx\.budgetReport\(R\.spec\.basis, consolidated \? 'consolidated' : null\)/);
  assert.match(report, /\['Budget scope', /, 'the drill-down export states the scope');
  assert.match(app, /const k = kpiExportRows\(ctx\); downloadCsv/, 'KPI export: the cards as shown');
  assert.match(views, /export function budgetConsistency\(ctx\)/, 'Data Health: one figure for one scope');
  assert.match(charts, /const BUDGET = '#17374b';/);
  assert.match(charts, /color: BUDGET, na: !anyBudget \}, \{ label: actualLabel, color: CARMINE \}/);
  assert.match(html, /--budget:#17374b;/);
  assert.match(html, /\.gb-bar\.budget\{background:var\(--budget\)\}/);
  assert.match(html, /\.gb-meta dd\.negative\{color:var\(--critical\)/);
});
