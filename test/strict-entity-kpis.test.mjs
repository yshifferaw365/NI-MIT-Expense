// The seven Executive Overview cards with strict entity filtering, end to end on synthetic data: the views are built
// exactly as app.mjs render() builds them (buildItView → budgetFor → paymentPosition), for All subsidiaries and for every
// entity in the data. KPI 1, HQ / Consolidated Budget, never changes with the entity; the six others are the selected
// entity's own figures, reconciling within the entity, and N/A with the reason where the entity has no verified budget.
// Synthetic fixtures only: every entity, account, line and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { budgetEntityEvidence, budgetFor, budgetOfAccounts } from '../public/it/budget.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { NA_LABEL, buildItView, isNA } from '../public/it/model.mjs';
import { applyPayments, commitmentWindow, paymentPosition } from '../public/it/payments.mjs';
import { ALL_ENTITIES, HQ_LABEL } from '../public/it/budget-scope.mjs';
import { budgetConsistency, budgetRows, hqBudgetKpi, kpiExportRows } from '../public/it/views.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();
const HOLD = 'Syn Holding Entity', OPS = 'Syn Operating Entity', OWN = 'Syn Own-Budget Entity';
const TODAY = '2026-06-30';
const idOf = number => IT_MAPPING.accounts.find(a => a.number === number).id;
let seq = 0;
const budgetLine = (number, cad, subsidiary, segments = {}) => ({ lineId: `S${++seq}`, budgetId: 'SB1', budgetName: 'Syn budget', accountId: idOf(number), accountNumber: number, accountName: null,
  from: '2026-04-01', to: '2027-03-31', month: null, granularity: 'span', subsidiary, currency: 'CAD', amount: cad, cad, version: 'Syn version', segments });
const glLine = (number, cad, subsidiary, o = {}) => ({ lineKey: `G${++seq}`, transactionId: String(7000 + seq), tranId: `SYN-${seq}`, tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'journalentry', status: null,
  subsidiary, accountNumber: number, accountName: synName(number), accountType: 'Expense', amount: cad, cadAmount: cad, baseCurrency: 'CAD', glPosting: true, voided: false, isSummaryLine: false, isClosed: false, ...o });
const load = rows => ({ current: ['2026-04', '2026-05', '2026-06'].map(month => ({ set: 'current', month, total: rows.filter(r => r.tranDate.startsWith(month)).length, loaded: rows.filter(r => r.tranDate.startsWith(month)).length, done: true })), prior: [], po: { done: true, total: 0, loaded: 0 } });

/** The views for one entity selection, as app.mjs render() builds them (full fiscal year: its own annual basis). */
function render(filters, { rows, source, ownership = null }) {
  const entities = budgetEntityEvidence({ rows, poRows: [], mapping: IT_MAPPING, window: commitmentWindow(2026), complete: true });
  const build = f => {
    const v = buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), filters: f, fy: 2026, period: 'full', today: TODAY, load: load(rows) });
    const result = budgetFor(source, { accounts: v.mapping.accounts, range: v.range, filters: f, entities, ownership });
    v.budget = result;
    v.budgetBasis = 'period';
    // app.mjs budgetOfView: the accounts shown, and N/A for a filter the budget lines cannot carry.
    const other = ['project', 'region', 'source', 'search'].filter(k => f[k]);
    const shown = v.mapping.accounts.filter(a => (!f.category || a.category === f.category) && (!f.account || a.number === f.account));
    const budget = other.length && typeof result.total === 'number' ? { na: true, reason: `The budget lines carry no ${other.join(', ')}.` }
      : result.state === 'ok' || result.state === 'partial' ? budgetOfAccounts(result, shown.map(a => a.id)) : result.total;
    applyPayments(v, paymentPosition(v, { poRows: [], filters: f, budget, basis: 'period' }));
    v.annual = { view: v, sameWindow: true, basis: 'period', fy: v.fy, from: v.range.from, to: v.range.nominalTo, actualsTo: v.range.to,
      budget: v.payments.position.budget, result, position: v.payments.position, payments: v.payments, actual: v.actual.cad };
    return v;
  };
  const view = build(filters);
  // app.mjs hqBudgetOf: the same filters without the entity filter.
  const hqFilters = { ...filters, subsidiary: '' };
  const all = filters.subsidiary ? build(hqFilters) : view;
  view.hq = { budget: all.payments.position.budget, result: all.budget, view: all, payments: all.payments, filters: hqFilters, from: all.range.from, to: all.range.nominalTo };
  return { view, state: { filters, poRows: [], documents: new Map(), vendors: new Map() }, rerender: () => {} };
}
const BLANK = { subsidiary: '', currency: '', category: '', account: '', project: '', region: '', source: '', search: '' };
const DATA = () => {
  // HOLD holds the shared budget lines; OWN has its own lines on other accounts; OPS and OWN post IT spend; HOLD none.
  const source = { state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true,
    rows: [budgetLine('7101', 1200, HOLD), budgetLine('7104', 800, HOLD), budgetLine('7102', 300, OWN), budgetLine('7105', 200, OWN)] };
  const rows = [glLine('7101', 900, OPS), glLine('7104', 150, OPS), glLine('7102', 250, OWN), glLine('7105', 320, OWN)];
  return { source, rows };
};
const ENTITIES = ['', HOLD, OPS, OWN];
const rowsOf = ctx => Object.fromEntries(kpiExportRows(ctx).rows.map(r => [r[0], { value: r[1], scope: r[3], status: r[5] }]));
const SEVEN = ['HQ / Consolidated Budget', 'Selected Entity Budget', 'Actuals', 'Hard Commitments', 'Total Forecast', 'Budget Available', 'Budget Available %'];

test('seven cards, in order; KPI 1 is the same for every entity and equals the All subsidiaries budget', () => {
  const d = DATA();
  const all = render({ ...BLANK }, d);
  const allBudget = all.view.payments.position.budget;
  assert.equal(allBudget, 2500, 'All subsidiaries: every budget line counted once');
  for (const e of ENTITIES) {
    const ctx = render({ ...BLANK, subsidiary: e }, d);
    const rows = kpiExportRows(ctx).rows;
    assert.deepEqual(rows.map(r => r[0]), SEVEN, `${e || ALL_ENTITIES}: the seven cards`);
    assert.equal(rows[0][1], 2500, `${e || ALL_ENTITIES}: KPI 1 unchanged`);
    assert.equal(rows[0][3], `${HQ_LABEL} (all subsidiaries; not filtered by entity)`);
    const k = hqBudgetKpi(ctx);
    assert.equal(k.value, allBudget);
    assert.deepEqual([k.id, k.label, k.entity.scope], ['hqBudget', `${HQ_LABEL} Budget`, 'independent']);
    for (const r of rows.slice(1)) assert.equal(r[3], e ? `Entity: ${e}` : 'All subsidiaries', `${r[0]}: the selected entity in its scope`);
  }
});

test('the six entity cards are the selected entity’s own figures and reconcile within it; never consolidated', () => {
  const d = DATA();
  const expected = {
    '': { budget: 2500, actual: 1620, forecast: 1620, available: 880, pct: 35.2 },
    [HOLD]: { budget: 2000, actual: 0, forecast: 0, available: 2000, pct: 100 }, // no IT postings: zero once every month is loaded
    [OWN]: { budget: 500, actual: 570, forecast: 570, available: -70, pct: -14 },
    [OPS]: { budget: null, actual: 1050, forecast: 1050, available: null, pct: null }
  };
  for (const e of ENTITIES) {
    const k = rowsOf(render({ ...BLANK, subsidiary: e }, d)), x = expected[e];
    const got = { budget: k['Selected Entity Budget'].value, actual: k.Actuals.value, forecast: k['Total Forecast'].value, available: k['Budget Available'].value, pct: k['Budget Available %'].value };
    for (const [key, want] of Object.entries(x)) {
      if (want === null) assert.equal(got[key], '', `${e}: ${key} N/A, never a figure`);
      else assert.equal(got[key], want, `${e || ALL_ENTITIES}: ${key}`);
    }
    if (x.budget !== null) {
      assert.equal(got.forecast, got.actual + k['Hard Commitments'].value, 'Total Forecast = Actuals + Hard Commitments');
      assert.equal(got.available, got.budget - got.forecast, 'Budget Available = Budget − Total Forecast');
      assert.equal(got.pct, Math.round(got.available / got.budget * 10000) / 100, 'Budget Available % = Available ÷ Budget');
    }
    if (x.available !== null && x.available < 0) assert.equal(k['Budget Available'].status, 'Over budget');
  }
  // The entity without a verified budget: N/A with the reason (where the budget is held), never the HQ figure.
  const ops = rowsOf(render({ ...BLANK, subsidiary: OPS }, d));
  assert.match(ops['Selected Entity Budget'].status, new RegExp(`^${NA_LABEL}: .*held at “${HOLD}”`));
  assert.match(ops['Budget Available'].status, new RegExp(`^${NA_LABEL}: `));
  for (const id of ['Selected Entity Budget', 'Budget Available', 'Budget Available %']) assert.notEqual(ops[id].value, 2500 - 1050, `${id}: never the consolidated balance`);
});

test('Σ natural account groups = Selected Entity Budget within every entity; KPI 1 = Σ of the all-subsidiaries report', () => {
  const d = DATA();
  for (const e of ENTITIES) {
    const ctx = render({ ...BLANK, subsidiary: e }, d);
    const rows = budgetRows(ctx);
    assert.equal(rows.scope.entity, e || null);
    assert.equal(rows.reconciliation.state, e === OPS ? 'na' : 'reconciled', `${e || ALL_ENTITIES}: groups against the card`);
    if (e === OPS) assert.ok(rows.groups.every(g => isNA(g.budget)), 'no group shows a budget the entity does not own');
    assert.equal(rows.root.actual ?? 0, ctx.view.payments.position.totalForecast, 'the summary parent: the entity’s own actuals');
    const c = budgetConsistency(ctx);
    assert.equal(c.state, e === OPS ? 'na' : 'consistent', `${e || ALL_ENTITIES}: one budget figure for the entity`);
    assert.equal(c.entity, e || null);
    assert.equal(c.hq.state, 'consistent', 'KPI 1 against the Σ of the all-subsidiaries budget report');
    assert.deepEqual(c.hq.items.map(i => i.value), [2500, 2500]);
  }
});

test('a Finance-confirmed allocation resolves the entity’s budget; KPI 1 and All subsidiaries are unchanged (counted once)', () => {
  // Every budget line held at the holding entity (the Finance mapping covers the lines it allocates; any other entity's
  // lines in the period would leave the entity's budget N/A, as a separate test of budget.mjs shows).
  const base = DATA();
  const d = { ...base, source: { ...base.source, rows: base.source.rows.filter(l => l.subsidiary === HOLD) } };
  const FY = { label: 'FY 2026–27', from: '2026-04-01', to: '2027-03-31' };
  const ownership = [{ id: 'BOM-0001', fiscalYear: FY, holder: HOLD, target: OPS, account: { id: idOf('7101'), number: '7101', name: 'Syn Voice' }, basis: 'share', value: 60,
    status: 'approved', verified: true, proposedBy: 'Syn Editor', proposedAt: '2026-12-01T10:00:00.000Z', approvedBy: 'Syn Approver', approvedAt: '2026-12-02T09:00:00.000Z', reference: 'SYN-MEMO-1' }];
  const ops = render({ ...BLANK, subsidiary: OPS }, { ...d, ownership });
  const k = rowsOf(ops);
  assert.equal(ops.view.budget.entity.state, 'finance');
  assert.equal(k['Selected Entity Budget'].value, 720, '60 % of the 1,200 held at the holding entity on that account');
  assert.equal(k['Budget Available'].value, 720 - 1050);
  assert.equal(k['Budget Available'].status, 'Over budget');
  assert.equal(k['HQ / Consolidated Budget'].value, 2000);
  assert.equal(rowsOf(render({ ...BLANK }, { ...d, ownership }))['Selected Entity Budget'].value, 2000, 'All subsidiaries: allocations + retained = the budget');
  assert.equal(rowsOf(render({ ...BLANK, subsidiary: HOLD }, { ...d, ownership }))['Selected Entity Budget'].value, 1280, 'the holder keeps the rest');
  // Without the approved mapping the same entity's budget is N/A with the reason; KPI 1 does not change.
  const none = rowsOf(render({ ...BLANK, subsidiary: OPS }, d));
  assert.equal(none['Selected Entity Budget'].value, '');
  assert.equal(none['HQ / Consolidated Budget'].value, 2000);
  assert.equal(budgetRows(ops).reconciliation.state, 'reconciled');
});

test('KPI 1 follows the natural account scope and the filters the budget lines carry, never the entity', () => {
  const d = DATA();
  const cat = IT_MAPPING.accounts.find(a => a.number === '7101').category;
  const expected = IT_MAPPING.accounts.filter(a => a.category === cat).reduce((t, a) => t + ({ 7101: 1200, 7102: 300, 7104: 800, 7105: 200 }[a.number] ?? 0), 0);
  for (const e of ENTITIES) {
    assert.equal(rowsOf(render({ ...BLANK, subsidiary: e, category: cat }, d))['HQ / Consolidated Budget'].value, expected, `${e || ALL_ENTITIES}: one natural account group`);
    const p = rowsOf(render({ ...BLANK, subsidiary: e, project: 'Syn Project' }, d))['HQ / Consolidated Budget'];
    assert.equal(p.value, '', 'a project filter the budget lines cannot carry: N/A, not zero');
    assert.match(p.status, /carry no project/);
  }
});

test('wiring: KPI 1 from the all-subsidiaries view; seven cards; scope on every card and heading; no consolidated substitute', () => {
  const app = readFileSync(new URL('../public/it/app.mjs', import.meta.url), 'utf8');
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../public/it/ui.mjs', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  assert.match(app, /function hqBudgetOf\(v, full\) \{\n  const filters = \{ \.\.\.state\.filters, subsidiary: '' \};/, 'the same filters without the entity filter');
  assert.match(app, /view\.hq = hqBudgetOf\(view, b\.full\);/);
  assert.doesNotMatch(app, /consolidated: consolidatedOf|annual\.consolidated|showBudgetHoldingEntity/);
  assert.match(views, /return v\.payments \? \[hqBudgetKpi\(ctx\), \.\.\.cards\] : cards;/, 'KPI 1 first');
  assert.match(views, /label: id === 'budget' \? `Selected Entity \$\{label\}` : label/);
  assert.match(views, /el\('div', \{ class: 'kpi-grid ' \+ \(cards\.length === 7 \? 'seven' : 'six'\), id: 'overview-kpis'/);
  assert.match(views, /onDetails: \(\) => ctx\.openReport\(primarySpec\(ctx, k\)\),/, 'every card opens its own source, the filter unchanged');
  assert.match(views, /if \(k\.id === 'hqBudget'\) return budgetDrillSpec\(ctx, \{ title: k\.label, hq: true \}\);/);
  assert.match(ui, /kpi\.entity \? el\('div', \{ class: 'kpi-entity', 'data-entity-scope': kpi\.entity\.scope/, 'the entity name under every card label');
  assert.match(ui, /spec\.scope === false \? null : scopeChip\(ctx\)/, 'the entity name in every panel heading');
  assert.match(html, /\.kpi-grid\.seven\{grid-auto-rows:1fr;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)\}/);
  assert.match(html, /@media\(min-width:1500px\)\{\.kpi-grid\.seven\{grid-template-columns:repeat\(7,minmax\(0,1fr\)\)\}\}/);
  assert.match(html, /\.kpi\[data-kpi="hqBudget"\]\{--kpi-bg:#eef2f5;--kpi-accent:var\(--budget\)\}/, 'KPI 1 in Charcoal');
  assert.match(html, /\.scope-chip\.is-entity\{color:#fff;background:var\(--carmine\)/);
});
