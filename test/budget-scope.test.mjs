// Strict entity filtering: one budget resolution (public/it/budget-scope.mjs) shared by the KPI cards, Budget vs Actual
// by Natural Account Group, the Natural Account Financial Summary, Management Attention, the Budget vs. Actual page, the
// forecast and utilization cards, the Budget Report, the budget-line drill-down and the exports. Every figure is the
// selected entity's own (or all subsidiaries' when none is selected); only KPI 1, HQ / Consolidated Budget, ignores the
// entity filter. Synthetic fixtures only: every entity, account and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { na, isNA } from '../public/it/model.mjs';
import { budgetPosition } from '../public/it/payments.mjs';
import { ALL_ENTITIES, BUDGET_COLORS, BUDGET_SIDE_KEYS, HQ_LABEL, budgetSeriesLabels, reconcileBudget, resolveBudgetRow, resolveBudgetScope, scopeName } from '../public/it/budget-scope.mjs';
import { budgetRows } from '../public/it/views.mjs';

const ENTITY = 'Synthetic Sub A';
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
  v.annual = annual ? annual(v) : { sameWindow: true, position };
  return v;
}
const state = filters => ({ poRows: [], documents: new Map(), vendors: new Map(), filters });
const ctxOf = v => ({ view: v, state: state(v.filters), rerender: () => {} });

// ---------- resolveBudgetScope ----------
test('resolveBudgetScope: the selected entity, or All subsidiaries; never a consolidated substitute', () => {
  const all = view({ actual: { 9001: 400 }, budget: budgetResult() });
  assert.deepEqual(resolveBudgetScope(all), { kind: 'all', entity: null, name: ALL_ENTITIES });
  const e = view({ actual: { 9001: 100 }, filters: { subsidiary: ENTITY } });
  assert.deepEqual(resolveBudgetScope(e), { kind: 'entity', entity: ENTITY, name: ENTITY });
  assert.equal(scopeName(e), ENTITY);
  assert.equal(scopeName(all), ALL_ENTITIES);
  for (const k of ['consolidated', 'cons', 'held', 'words']) assert.equal(k in resolveBudgetScope(e), false, `no ${k}: nothing to substitute`);
});

// ---------- resolveBudgetRow ----------
test('resolveBudgetRow: a row budget is N/A wherever the selection’s own budget is N/A (never another scope’s)', () => {
  const r = resolveBudgetRow({ actual: 100, forecast: 100, budget: 1000, available: 900, availablePct: 0.9, remaining: 999, utilization: 0.001, variance: 999 }, NOT_ALLOCATED);
  for (const k of BUDGET_SIDE_KEYS) assert.ok(isNA(r[k]), `${k} is N/A, never a figure the KPI does not show`);
  assert.match(r.budget.reason, /not allocated to the selected entity/);
  assert.deepEqual([r.actual, r.forecast], [100, 100], 'expenditure is never touched');
  const row = { budget: 1000 };
  assert.equal(resolveBudgetRow(row, 1000), row, 'a readable budget leaves the row as it is');
  assert.equal(resolveBudgetRow(row, null), row);
  const loading = { ...na('Reading the budget lines…'), loading: true };
  assert.equal(resolveBudgetRow(row, loading).budget, loading, 'Loading stays Loading, never zero');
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
test('labels: budget and expenditure named with the selected entity (or All subsidiaries); NI colours', () => {
  const e = budgetSeriesLabels(resolveBudgetScope(view({ actual: {}, filters: { subsidiary: ENTITY } })));
  assert.equal(e.budget, `Approved budget (${ENTITY})`);
  assert.equal(e.actual, `Actual expenditure (${ENTITY})`);
  assert.match(e.scopeNote, new RegExp(`Selected entity “${ENTITY}”`));
  assert.match(e.scopeNote, /HQ \/ Consolidated budget is shown only in the first Executive Overview card/);
  const a = budgetSeriesLabels(resolveBudgetScope(view({ actual: {}, budget: budgetResult() })));
  assert.equal(a.budget, `Approved budget (${ALL_ENTITIES})`);
  assert.equal(a.actual, `Actual expenditure (${ALL_ENTITIES})`);
  assert.equal(HQ_LABEL, 'HQ / Consolidated');
  assert.deepEqual(BUDGET_COLORS, { budget: '#17374b', actual: '#9d2130' });
});

// ---------- budgetRows: the rows every budget table and chart reads ----------
test('budgetRows (All subsidiaries): group budgets from the budget lines, reconciling with the parent and the KPI', () => {
  const v = view({ actual: { 9001: 400, 9002: 200, 9003: 350 }, budget: budgetResult() });
  const r = budgetRows(ctxOf(v));
  assert.equal(r.scope.kind, 'all');
  assert.deepEqual(r.groups.map(g => [g.key, g.budget, g.actual]), [['Synthetic Software', 1500, 600], ['Synthetic Hardware', 300, 350]]);
  const hw = r.groups.find(g => g.key === 'Synthetic Hardware');
  assert.deepEqual([hw.available, hw.variance], [-50, -50], 'over budget: a negative variance, kept as a number (shown in red)');
  assert.equal(r.root.budget, 1800);
  assert.equal(r.reconciliation.state, 'reconciled');
  assert.equal(r.labels.budget, `Approved budget (${ALL_ENTITIES})`);
});

test('budgetRows (an entity with its own verified budget): every figure is the entity’s, reconciling within the entity', () => {
  const own = budgetResult({ '9001': 600, '9002': 0, '9003': 100 }); // Σ 700 (every account has a value, as budgetFor gives)
  const v = view({ actual: { 9001: 250, 9003: 120 }, budget: own, filters: { subsidiary: ENTITY } });
  const r = budgetRows(ctxOf(v));
  assert.equal(r.scope.kind, 'entity');
  assert.deepEqual(r.groups.map(g => [g.key, g.budget, g.actual]), [['Synthetic Software', 600, 250], ['Synthetic Hardware', 100, 120]]);
  assert.equal(r.root.budget, 700);
  assert.equal(r.reconciliation.state, 'reconciled');
  assert.equal(r.reconciliation.kpi, 700, 'Σ groups = the Selected Entity Budget card');
  assert.equal(r.groups.find(g => g.key === 'Synthetic Hardware').available, -20);
  assert.equal(r.labels.actual, `Actual expenditure (${ENTITY})`);
});

test('budgetRows (an entity without a verified budget): N/A with the reason at every level; its own actuals; nothing consolidated', () => {
  // the budget lines are readable (all subsidiaries'), but none is verified as the entity's: its budget is N/A
  const v = view({ actual: { 9001: 100, 9003: 20 }, budget: budgetResult(), rootBudget: NOT_ALLOCATED, filters: { subsidiary: ENTITY } });
  const r = budgetRows(ctxOf(v));
  assert.ok(r.groups.every(g => isNA(g.budget) && isNA(g.available) && isNA(g.variance)));
  assert.ok(r.groups.flatMap(g => g.accounts).every(a => isNA(a.budget)));
  assert.match(r.groups[0].budget.reason, /not allocated to the selected entity/);
  assert.equal(r.root.actual, 120, 'the entity’s own actuals');
  assert.equal(r.reconciliation.state, 'na');
  assert.ok(!JSON.stringify(r.groups).includes('consolidated'), 'no row is marked or filled as consolidated');
});

test('budgetRows (root N/A from a filter the budget lines cannot carry): no group shows a budget the KPI does not', () => {
  const v = view({ actual: { 9001: 400 }, budget: budgetResult(), rootBudget: na('The budget lines carry no project.') });
  const r = budgetRows(ctxOf(v));
  assert.ok(r.groups.every(g => isNA(g.budget) && isNA(g.available) && isNA(g.variance)));
  assert.equal(r.reconciliation.state, 'na');
});

// ---------- wiring: every budget reader uses the shared resolution ----------
test('every budget chart, table, report, drill-down and export reads the selection’s own budget', () => {
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/it/app.mjs', import.meta.url), 'utf8');
  const report = readFileSync(new URL('../public/it/report.mjs', import.meta.url), 'utf8');
  const charts = readFileSync(new URL('../public/it/charts.mjs', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  const body = name => { const i = views.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return views.slice(i, views.indexOf('\n}\n', i)); };
  for (const name of ['groupBudgetPanel', 'attentionPanel', 'renderBudget', 'budgetConsistency']) assert.match(body(name), /budgetRows\(ctx\)/, name);
  assert.match(body('categorySummary'), /const summaryRows = budgetRows\(ctx\);/, 'Natural Account Financial Summary');
  assert.match(body('groupBudgetPanel'), /budgetLabel: labels\.budget, actualLabel: labels\.actual/);
  assert.doesNotMatch(body('monthlyTrendPanel'), /values: v\.series\.map\(\(\) => /, 'no monthly budget is drawn (never phased)');
  assert.match(body('renderBudget'), /color: BUDGET_COLORS\.budget/);
  // No substitution of consolidated figures for an entity's, anywhere a figure is drawn.
  for (const name of ['categorySummary', 'attentionPanel', 'annualReferencePanel', 'allocationParts', 'renderBudget', 'renderBudgetReport', 'groupBudgetPanel', 'forecastCard', 'utilizationCard', 'monthlyTrendPanel']) {
    const code = body(name).replace(/^\s*\/\/.*$/gm, ''); // comments may name it; the code may not use it
    assert.doesNotMatch(code, /consolidated|showBudgetHoldingEntity|otherEntityBudget/i, `${name}: no consolidated substitute`);
  }
  assert.doesNotMatch(views + app, /otherEntityBudgetNotice|consolidatedCard|consolidatedOf|showBudgetHoldingEntity|annual\?\.consolidated/);
  assert.match(body('budgetDrillSpec'), /if \(hq\) return \{ kind: 'budget', title, basis: 'annual', start, compare: null, budgetScope: 'hq', scopeLabel: HQ_LABEL \};/, 'KPI 1 opens the all-subsidiaries budget lines');
  assert.match(app, /: scope === 'hq' \? hqReportOf\(ctx\) : budgetReportOf\(ctx\)\),/, 'never the entity’s report in place of the HQ one, nor the reverse');
  assert.match(report, /const rep = ctx\.budgetReport\(R\.spec\.basis, hq \? 'hq' : null\);/);
  assert.match(report, /\['Budget scope', hq \? /, 'the drill-down export states the scope');
  assert.match(report, /applyFilters\(st\.poRows, st\.filters, st\.vendors/, 'vendor PO evidence follows the entity filter');
  assert.match(app, /const k = kpiExportRows\(ctx\); downloadCsv/, 'KPI export: the cards as shown');
  assert.match(charts, /const BUDGET = '#17374b';/);
  assert.match(html, /--budget:#17374b;/);
  assert.match(html, /\.gb-bar\.budget\{background:var\(--budget\)\}/);
  assert.match(html, /\.gb-meta dd\.negative\{color:var\(--critical\)/);
});
