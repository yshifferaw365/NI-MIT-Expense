// The seven modules of the NI-MIT IT Budget & Transaction Dashboard.
// Every figure comes from the view built by model.mjs over live middleware lines in memory. Every amount, chart mark,
// table row and exception opens a drill-down report (report.mjs) that traces it to its source GL lines.
import {
  BUDGET_NA, COST_CENTRE_NA, FORECAST_NA, NA_LABEL, RULES, STAGES, STATES, STATE_LEGEND, THRESHOLDS, budgetLoadState, budgetSourceState, dataStatus, itCad, fyLabel, isItActual, isNA, na,
  itAccount, monthLabel, monthLong, monthShort, monthEnd, monthOf, daysBetween, fiscalRange, queryLedger, stageOf, vendorOf, formatDate,
  addMonths, fiscalMonths
} from './model.mjs';
import { CATEGORY_COLORS, DATA_START, FISCAL, IT_MAPPING } from './mapping.mjs';
import { DIMENSIONS, RECOMMENDATIONS, exceptionImpact, fiscalQuarterOf, priorKey, quarterMonths, recordLabel, totals } from './drill.mjs';
import { budgetReference, detectColumns, MEASURES, TEXT_ROLES, measureLabel, readXlsx, writeXlsx } from './workbook.mjs';
import { BREAKDOWNS, BUDGET_NA_BELOW, breakdownGroups, breakdownLabel, breakdownOf, bucketRecords, recordText } from './hierarchy.mjs';
import {
  COLORS, allocationBar, columnChart, donut, dotMap, gauge, groupedBars, hbarList, heatmapChart, lineChart, paretoChart, smallMultiples, sparkline, treemap
} from './charts.mjs';
import { anomalyEvidence, diagnoseMissingCad, duplicateEvidence, missingCadCause, missingCadEvidence, pendingEvidence } from './evidence.mjs';
import { PAYMENT_STATUS, PERIOD_UTILIZATION_NA, SCHEDULED_NA, budgetPosition, commitmentDisplay, commitmentStatus, outsideFyText, paymentKpis, poCommitments } from './payments.mjs';
import { BUDGET_CONFIGURATION, SEGMENT_LABELS, budgetOfAccounts, budgetProgressText, budgetReport, otherEntityBudgetReference, hqHeldBudgetKpi, budgetReportCardKpi, hqHeldAvailabilityPrompt, consolidatedBudgetKpi, consolidatedWording } from './budget.mjs';
import { cad, chip, dataTable, dateTime, downloadCsv, el, icon, kpiCard, meter, money, naBlock, num, overBudgetChip, panel, pct, signedPct } from './ui.mjs';
import { renderFinConfig } from './finconfig.mjs';
import { BUDGET_COLORS, HQ_LABEL, budgetSeriesLabels, reconcileBudget, resolveBudgetRow, resolveBudgetScope } from './budget-scope.mjs';

const C = v => cad(v, true);
const NO_MAP = 'This analysis has no geographic dimension. Use “Spend by region” in Vendors › Spend Analysis for the map.';
const ALREADY_TREND = 'This analysis is already shown over time.';
const catColor = slot => CATEGORY_COLORS[slot % CATEGORY_COLORS.length];
const ACTUAL_PATH = ['account', 'product', 'vendor', 'transaction'];
const ANALYTICS_PATH = ['category', 'product', 'vendor', 'month', 'transaction'];
const PERIOD_PATH = ['year', 'quarter', 'month', 'category', 'transaction'];
const FORECAST_ASSUMPTIONS = [
  `Approved forecast: ${NA_LABEL}. ${FORECAST_NA.reason}`,
  'Run-rate projection = fiscal-year actual ÷ days elapsed × days in the fiscal year. It assumes spend continues at the year-to-date daily average; it ignores seasonality, renewals, timing of invoices and one-off items, and it is not an approved forecast.',
  'Prior-year comparisons use the same months one year earlier. The prior fiscal year is read only on request (Load prior-year comparison); until then it shows “Comparison not loaded”. Months before the middleware data start are N/A. Neither is ever shown as zero.'
];

// ---------- shared helpers ----------
function monthlyBy(rows, keyFn, months) {
  const out = new Map();
  for (const row of rows) {
    const value = itCad(row);
    if (value === null) continue;
    const i = months.indexOf(row.tranDate.slice(0, 7));
    if (i === -1) continue;
    const key = keyFn(row);
    if (!out.has(key)) out.set(key, months.map(() => 0));
    out.get(key)[i] += value;
  }
  return out;
}
function multiples(ctx, body, items, keyFn, onSelect = null) {
  const months = ctx.view.range.months;
  if (!months.length) return el('p', { class: 'empty', text: 'The selected period has not started.' });
  const series = monthlyBy(ctx.view.actualRows, keyFn, months);
  return smallMultiples({
    width: body.clientWidth, labels: months.map(monthShort), format: C, onSelect,
    items: items.slice(0, 6).map(i => ({ ...i, label: i.label, color: i.color, total: i.cad, values: series.get(i.key) ?? months.map(() => 0) }))
  });
}
const vendorName = (ctx, row) => { const v = vendorOf(row, ctx.state.vendors); return v.name ?? (v.source === 'journal' ? '(journal entry)' : '(not resolved)'); };
const stageTone = r => (isItActual(r) ? 'ok' : stageOf(r) === 'po' ? 'info' : stageOf(r) === 'budget' ? 'na' : 'warning');
const stageChip = r => ({ node: chip(stageTone(r), STAGES[stageOf(r)]), text: STAGES[stageOf(r)] });
/** A table cell holding a chip, exported to CSV as its text. */
const chipCell = (tone, text) => ({ node: chip(tone, text), text });
/** A data-state chip with one of the five labels (Complete, Partial, Loading, Unavailable, Error) and an optional note. */
const stateChip = (state, note = '') => chip(STATES[state].tone, STATES[state].label + (note ? ` · ${note}` : ''));
const stateCell = (state, note = '') => { const node = stateChip(state, note); return { node, text: node.textContent }; };
let searchTimer = null;

// ---------- drill-down report specs ----------
/** Months whose every chain (one per natural account) is read, across the selected and prior fiscal years. */
function loadedMonths(v) {
  const by = new Map();
  for (const c of [...(v.load.current ?? []), ...(v.load.prior ?? [])]) by.set(c.month, (by.get(c.month) ?? true) && Boolean(c.done));
  return new Set([...by].filter(([, done]) => done).map(([m]) => m));
}
const PRIOR_NOT_LOADED = 'Comparison not loaded. The prior fiscal year is read only on request so the selected year loads first; select “Load prior-year comparison”.';
const PRIOR_LOADING = 'Prior-year comparison is loading.';
const PRIOR_BEFORE_START = `${NA_LABEL}: the same period last year starts before the middleware data start.`;
/** Why a prior-year figure is missing: not loaded (on request), loading, or before the data start. Never zero. */
const priorReason = (state, beforeStart = PRIOR_BEFORE_START) => (state === 'notLoaded' ? PRIOR_NOT_LOADED : state === 'loading' ? PRIOR_LOADING : beforeStart);
/** The same period last year, aligned to the selected period; N/A (with reason) where it is not available. */
export function priorCompare(v) {
  if (v.priorActualRows) return { rows: v.priorActualRows, label: 'Same period last year' };
  return { rows: null, reason: priorReason(v.prior.state), loadPrior: v.prior.state === 'notLoaded', pending: v.prior.state === 'loading' };
}
/** The calendar months of a time drill key (fiscal year, fiscal quarter or month). */
function periodMonths(dim, key) {
  if (dim === 'month') return [key];
  if (dim === 'quarter') return quarterMonths(Number(key.slice(0, 4)), Number(key.slice(6)));
  if (dim === 'year') return fiscalMonths(Number(key));
  return null;
}
/**
 * For fiscal-year rows: compare a selected month, quarter or year with the same period one year earlier.
 * The earlier period counts only once all its months are read: a month before the data start is N/A, a month of the
 * prior fiscal year not yet requested is “Comparison not loaded”. Neither shows as zero or as a percentage change.
 */
export function fyCompare(v, rows = v.priorFyActualRows) {
  return {
    rows, label: 'Same period one year earlier', shiftOnly: true,
    missingFor(crumbs) {
      const sets = crumbs.filter(c => DIMENSIONS[c.dim]?.time).map(c => periodMonths(c.dim, priorKey(c.dim, c.key))).filter(Boolean);
      if (!sets.length) return null;
      const months = sets.reduce((a, b) => (b.length < a.length ? b : a)).filter(m => m + '-01' <= v.today);
      if (months.some(m => m + '-01' < DATA_START)) return { reason: `${NA_LABEL}: the same period one year earlier starts before the middleware data start.` };
      const loaded = loadedMonths(v);
      if (months.every(m => loaded.has(m))) return null;
      const state = v.priorFy?.requested === false ? 'notLoaded' : 'loading';
      return { reason: priorReason(state), loadPrior: state === 'notLoaded', pending: state === 'loading' };
    }
  };
}
/** A prior-year amount as a table cell: the figure, or Not loaded / Loading… / N/A with the reason (never zero). */
function priorCell(amount, state, beforeStart) {
  if (typeof amount === 'number') return { text: cad(amount), value: amount };
  return { text: state === 'notLoaded' ? 'Not loaded' : state === 'loading' ? 'Loading…' : 'N/A', value: null, title: priorReason(state, beforeStart) };
}
/** Change against a prior-year amount: a percentage only when the prior figure is read and non-zero. */
const priorChange = (current, prior, state) => (typeof prior !== 'number' ? (state === 'notLoaded' ? 'Not loaded' : state === 'loading' ? 'Loading…' : 'N/A')
  : prior && typeof current === 'number' ? signedPct((current - prior) / Math.abs(prior)) : '—');
/** The prior-year state of one month of the fiscal-year series (the same month one year earlier). */
const seriesPriorState = (v, month) => (addMonths(month, -12) + '-01' < DATA_START ? 'unavailable' : v.priorFy?.requested === false ? 'notLoaded' : 'loading');
/** Chart legend suffix while the prior year is not loaded or loading. */
const priorSeriesName = (v, name) => name + (v.priorFy?.state === 'notLoaded' ? ' — comparison not loaded' : v.priorFy?.state === 'loading' ? ' — loading' : '');
/** The on-demand control: reads the prior fiscal year (bounded, after the selected year's figures). */
export const loadPriorButton = ctx => el('button', { type: 'button', class: 'btn small load-prior', 'data-action': 'load-prior',
  onclick: e => { e.stopPropagation(); ctx.loadPrior(); } }, icon('download', 14), el('span', { text: 'Load prior-year comparison' }));
/** A panel body for a missing prior-year comparison: not loaded (with the control), loading, or N/A with the reason. */
function priorNa(ctx, state, beforeStart) {
  if (state !== 'notLoaded') return naBlock({ reason: priorReason(state, beforeStart) });
  return el('div', { class: 'na prior-na', title: PRIOR_NOT_LOADED },
    el('span', { class: 'na-label', text: 'Comparison not loaded' }), el('span', { class: 'na-reason', text: PRIOR_NOT_LOADED }), loadPriorButton(ctx));
}
/**
 * Prior-year comparison status and control (Trends & Forecast, Overview): what is read, what is not, and a button that
 * reads the prior fiscal year on request. Never a zero: until it is read, every comparison says “Comparison not loaded”.
 */
function priorControl(ctx, { compact = false } = {}) {
  const v = ctx.view, p = v.priorFy;
  if (!p) return null;
  const label = fyLabel(p.fy);
  const months = `${p.loaded} of ${p.months} month${p.months === 1 ? '' : 's'}`;
  const [badge, text] = p.state === 'available' ? [stateChip('complete'), `${label} comparison loaded (${months}).`]
    : p.state === 'loading' ? [stateChip('loading', months), `Loading the ${label} comparison after the ${fyLabel(v.fy)} figures.`]
      : p.state === 'unavailable' ? [stateChip('unavailable'), `${label} comparison: ${NA_LABEL}. It is before the middleware data start.`]
        : [chip('na', 'Not loaded'), compact ? `${label} comparison not loaded: ${fyLabel(v.fy)} figures load first.`
          : `Comparison not loaded. ${label} transactions are read only on request, so ${fyLabel(v.fy)} Actuals, Hard Commitments and Total Forecast load first. Until then prior-year figures and changes show “Not loaded”, never zero.`];
  return el('div', { class: 'prior-control' + (compact ? ' compact' : ''), id: compact ? 'prior-control-overview' : 'prior-control', 'data-state': p.state, role: 'status' },
    el('span', { class: 'prior-control-title', text: 'Prior-year comparison' }), badge, el('span', { class: 'prior-control-text', text }),
    p.state === 'notLoaded' ? loadPriorButton(ctx) : null);
}
const fyScope = v => `${fyLabel(v.fy)} · ${FISCAL.noun} to date · ${formatDate(fiscalRange(v.fy).from)} – ${formatDate(v.today)}`;
const runRateOf = v => (v.projection && !v.projection.complete ? { value: v.projection.projection, note: `Arithmetic: ${C(v.fyActual)} ÷ ${v.projection.elapsedDays} days × ${v.projection.totalDays} days. Not an approved forecast.` } : null);
const crumb = (dim, key, label) => ({ dim, key, label: label ?? (DIMENSIONS[dim].display ? DIMENSIONS[dim].display(key, []) : key) });
const accountKey = (v, number) => { const sample = [...v.fyActualRows, ...v.actualRows].find(r => String(r.accountNumber) === String(number)); return sample ? DIMENSIONS.account.key(sample) : String(number); };

/** Report spec for a panel or KPI. Defaults to posted IT actuals in the selected period, compared with last year. */
export function detailsSpec(ctx, { title, formula, supporting, rules = null, availability = [], path = ACTUAL_PATH, compare, context, start, explain, measure, inclusion, scope, runRate, amountLabel, empty, recommendation, impact, headline, evidence, kpi, sources, refresh }) {
  const v = ctx.view;
  const rows = supporting ?? v.actualRows;
  const isActual = rows === v.actualRows;
  return {
    title, formula, rows, rules, notes: availability, path, start, explain, inclusion, scope, runRate, amountLabel, empty, recommendation, impact, headline, evidence, kpi, sources, refresh,
    measure: measure ?? (isActual ? 'Actual expenditure (posted GL)' : undefined),
    context: context ?? (isActual ? v.inPeriod : undefined),
    compare: compare === undefined ? (isActual ? priorCompare : undefined) : compare
  };
}
const open = (ctx, opts) => ctx.openReport(detailsSpec(ctx, opts));
/** A month of the fiscal-year series, opened at that month with year-earlier comparison. */
function openMonth(ctx, month, title = 'Monthly IT spend') {
  const v = ctx.view;
  if (month + '-01' > v.today) return openFutureMonth(ctx, month);
  open(ctx, { title, supporting: v.fyActualRows, start: [crumb('month', month)], path: ['month', 'category', 'product', 'vendor', 'transaction'], compare: fyCompare, scope: fyScope(v), explain: FORECAST_ASSUMPTIONS.slice(2),
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines dated in the month.' });
}
function openFutureMonth(ctx, month) {
  const v = ctx.view, proj = v.projection;
  const value = proj && !proj.complete ? proj.perDay * (daysBetween(month + '-01', monthEnd(month)) + 1) : null;
  ctx.openReport({ title: `Run-rate projection — ${monthLong(month)}`, rows: [], measure: 'Run-rate projection (arithmetic)', scope: fyScope(v),
    runRate: value === null ? null : { value, note: `Daily run-rate ${C(proj.perDay)} × ${daysBetween(month + '-01', monthEnd(month)) + 1} days.` },
    formula: 'Future month = fiscal-year daily run-rate × days in the month.', explain: FORECAST_ASSUMPTIONS,
    empty: 'This month has not started: no transactions contribute. The projection below is arithmetic, not a forecast.' });
}
function openPlanning(ctx, start = []) {
  ctx.openReport({ kind: 'planning', title: 'Planning reference (workbook)', rows: ctx.view.fyActualRows, start });
}
export function planningTotal(ctx, prefix = 'budget') {
  const ref = ctx.state.workbook?.reference;
  if (!ref) return null;
  const tag = String((ctx.view.fy + 1) % 100).padStart(2, '0');
  const key = ref.measureKeys.find(k => k === `${prefix}:${tag}`) ?? ref.measureKeys.find(k => k.startsWith(prefix + ':'));
  if (!key) return null;
  return { key, label: measureLabel(key), value: ref.lines.reduce((s, l) => s + (l.values[key] ?? 0), 0) };
}

// ---------- reusable panels ----------
function categoryPanel(ctx, kind = 'donut') {
  const v = ctx.view;
  const items = v.mapping.groups.map(g => {
    const found = v.actual.categories.find(c => c.key === g.key);
    return { key: g.key, label: g.label, value: found?.cad ?? 0, cad: found?.cad ?? 0, lines: found?.lines ?? 0, color: catColor(g.slot), account: g.accounts.map(a => a.number).join(', ') };
  });
  const priorCats = v.prior.summary?.categories ?? [];
  const select = item => open(ctx, { title: 'IT Spend by Category', start: [crumb('category', item.key)], path: ['category', 'product', 'vendor', 'transaction'],
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines on the category’s mapped GL account.' });
  return panel(ctx, {
    id: 'category-' + kind, icon: kind === 'donut' ? 'gauge' : 'chart', title: kind === 'donut' ? 'IT Spend by Natural Account Group' : 'Natural Account Group Treemap',
    subtitle: 'Groups from the NetSuite account hierarchy below the scope root · CAD equivalent · select a group to drill down',
    chart: (c, body) => kind === 'donut'
      ? donut({ items, format: C, centerTop: C(v.actual.cad), centerBottom: 'IT spend', onSelect: select })
      : treemap({ width: body.clientWidth, items, format: C, onSelect: select }),
    table: () => ({
      headers: ['Natural account group', 'Natural accounts', 'CAD equivalent', 'Share', 'Lines', 'Same period last year', 'Change'], numeric: [2, 3, 4, 5, 6],
      rows: items.map(i => {
        const p = priorCats.find(x => x.key === i.key);
        const prior = v.prior.state === 'available' ? (p?.cad ?? 0) : null;
        return Object.assign([i.label, i.account, { text: cad(i.cad), value: i.cad }, v.actual.cad ? pct(i.cad / v.actual.cad, 1) : '—', i.lines,
          priorCell(prior, v.prior.state), priorChange(i.cad, prior, v.prior.state)], { item: i });
      }),
      onRow: cells => select(cells.item)
    }),
    trend: (c, body) => multiples(c, body, items, r => itAccount(r, v.mapping).category, select), map: NO_MAP,
    details: c => detailsSpec(c, { title: 'IT Spend by Natural Account Group', path: ['category', 'account', 'product', 'vendor', 'transaction'], formula: 'Σ CAD equivalent of posted IT GL lines grouped by natural account group (NetSuite hierarchy below the scope root). Colours follow the group, not the rank.' })
  });
}

function vendorPanel(ctx, mode = 'pareto') {
  const v = ctx.view;
  const p = v.pareto;
  const items = mode === 'pareto' ? p.items : p.all;
  // Vendor → its invoices and other documents → each document's GL accounts and lines (transaction report).
  const select = item => open(ctx, { title: 'IT Vendors', start: [crumb('vendor', item.key, item.label)], path: ['vendor', 'transaction'], rules: ['vendor', 'duplicate'],
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines whose transaction header (or line) names the vendor.' });
  const top = p.all.slice(0, 10).reduce((t, i) => t + i.cad, 0);
  return panel(ctx, {
    id: 'vendors-' + mode, icon: 'list', title: mode === 'pareto' ? 'Top 10 IT Vendors (Pareto)' : 'All IT Vendors by Spend',
    subtitle: `Vendor-attributed spend ${C(p.total)} · top 10 = ${p.total ? pct(top / p.total, 1) : '—'} · bars = vendor CAD, line = cumulative share, dashed = 80% · journals without a vendor (${C(p.unattributed)}) kept separate`,
    chart: (c, body) => (mode === 'pareto' ? paretoChart({ width: body.clientWidth, items: p.items, format: C, onSelect: select }) : hbarList({ items: p.all, format: C, onSelect: select })),
    table: () => ({
      headers: ['Rank', 'Vendor', 'CAD equivalent', 'Share', 'Cumulative', 'Lines'], numeric: [2, 3, 4, 5],
      rows: p.all.map((i, k) => Object.assign([k + 1, i.label, { text: cad(i.cad), value: i.cad }, pct(i.share, 1), pct(i.cumulative, 1), i.lines], { item: i })),
      onRow: cells => select(cells.item)
    }),
    trend: (c, body) => multiples(c, body, items, r => vendorOf(r, c.state.vendors).name ?? '__none', select),
    footer: () => el('p', { class: 'caption', text: `${p.toEighty ? `Concentration: ${p.toEighty} of ${p.count} vendors make up 80% of vendor-attributed spend. ` : ''}Vendors come from verified transaction headers (or the line entity), never memo text. Unattributed journal lines: ${cad(p.unattributed)} (not a vendor).` }),
    details: c => detailsSpec(c, { title: 'Top IT Vendors', path: ['vendor', 'product', 'month', 'transaction'], formula: 'Vendor = entity on the transaction header (GET /api/v1/transactions), else on the line. Share = vendor CAD ÷ vendor-attributed CAD; cumulative share is the running total in rank order.', rules: ['vendor', 'vendorUnresolved', 'duplicate'] })
  });
}

function cumulativePanel(ctx) {
  const v = ctx.view;
  return panel(ctx, {
    id: 'burn', icon: 'trend', title: 'Cumulative Budget Burn vs. Planned', subtitle: `${fyLabel(v.fy)} cumulative actual vs prior year (dashed) · planned burn needs approved monthly budgets (N/A, never phased by the dashboard)`,
    chart: (c, body) => lineChart({
      width: body.clientWidth, labels: v.series.map(p => monthShort(p.month)), format: C,
      series: [{ name: 'Actual cumulative', color: COLORS.CARMINE, values: v.series.map(p => p.cumulative) }, { name: priorSeriesName(v, 'Prior year cumulative'), color: COLORS.CONTEXT, values: v.series.map(p => p.priorCumulative), dashed: true }],
      naSeries: ['Planned burn — N/A, data required'], onSelect: i => openMonth(c, v.series[i].month, 'Cumulative Burn')
    }),
    table: () => ({ headers: ['Month', 'Actual cumulative', 'Prior-year cumulative', 'Planned (approved monthly budget)'], numeric: [1, 2], rows: v.series.map(p => Object.assign([monthLong(p.month), p.cumulative === null ? 'N/A' : { text: cad(p.cumulative), value: p.cumulative }, priorCell(p.priorCumulative, seriesPriorState(v, p.month), 'N/A: the prior-year running total needs every earlier month, and some are before the middleware data start.'), NA_LABEL], { month: p.month })), onRow: cells => openMonth(ctx, cells.month, 'Cumulative Burn') }),
    trend: ALREADY_TREND,
    details: c => detailsSpec(c, { title: 'Cumulative Burn', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare, scope: fyScope(v), formula: 'Running total of monthly actuals across the fiscal year. Planned burn = budget phased by month (needs budget data).' })
  });
}

function heatPanel(ctx, by = 'category') {
  const v = ctx.view;
  const source = by === 'account' ? v.heatAccount : v.heat;
  const months = source.months, max = source.max;
  const rows = source.rows.map(r => ({ ...r, label: by === 'account' ? v.mapping.accounts.find(a => a.number === r.key)?.label ?? r.key : r.key }));
  const title = by === 'account' ? 'Spending Intensity (Natural Account × Month)' : 'Spending Intensity Heatmap (Natural Account Group × Month)';
  // A cell opens its natural accounts, then vendors and transactions.
  const select = (row, j) => open(ctx, { title, supporting: v.fyActualRows, compare: fyCompare, scope: fyScope(v),
    start: [by === 'account' ? crumb('account', accountKey(v, row.key)) : crumb('category', row.key), crumb('month', months[j])], path: by === 'account' ? ['month', 'vendor', 'product', 'transaction'] : ['month', 'account', 'vendor', 'transaction'],
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines in the cell (row × fiscal month).' });
  return panel(ctx, {
    id: 'heat-' + by, icon: 'table', title,
    subtitle: `Spending intensity: posted CAD per ${by === 'account' ? 'natural account' : 'natural account group'} and fiscal month, in six bands set from these cells (green lower → red higher). Not budget utilization, which needs approved monthly budgets · hatched = not loaded · select a cell for its natural accounts and transactions`,
    chart: (c, body) => heatmapChart({ width: body.clientWidth, rows, columns: months.map(monthShort), max, format: C, rowLabel: r => r.label ?? r.key, onSelect: select }),
    table: () => ({ headers: [by === 'account' ? 'Natural account' : 'Natural account group', ...months.map(monthLabel)], numeric: months.map((_, i) => i + 1), rows: rows.map(r => [r.label ?? r.key, ...r.values.map(x => (x === null ? 'Not loaded' : { text: cad(x), value: x }))]) }),
    trend: (c, body) => multiples(c, body, rows.map(r => ({ key: r.key, label: r.label, cad: r.values.reduce((s, x) => s + (x ?? 0), 0), color: catColor(by === 'account' ? (v.mapping.accounts.find(a => a.number === r.key)?.slot ?? 0) : (v.mapping.groups.find(g => g.key === r.key)?.slot ?? 0)) })), by === 'account' ? r => itAccount(r, v.mapping).number : r => itAccount(r, v.mapping).category),
    details: c => detailsSpec(c, { title, supporting: v.fyActualRows, compare: fyCompare, scope: fyScope(v), path: [by, 'month', 'account', 'transaction'], formula: 'Spending intensity, not budget utilization: Σ CAD equivalent (ledger sign) of posted IT GL lines per cell. The six colour bands (green lower → red higher) are the sextiles of the cells shown, so they follow the data, never fixed amounts. Budget utilization would need approved monthly budgets per natural account. Hatched cells are months not loaded.' })
  });
}

function breakdownPanel(ctx, { id, title, subtitle, items, keyFn, map, dim, drillKey = i => i.label, path }) {
  const select = item => open(ctx, { title, start: [crumb(dim, drillKey(item), item.label)], path: path ?? [dim, 'category', 'product', 'vendor', 'transaction'], formula: `Σ CAD equivalent (ledger sign) of posted IT GL lines grouped by ${DIMENSIONS[dim].label.toLowerCase()}.` });
  return panel(ctx, {
    id, icon: 'list', title, subtitle,
    chart: () => hbarList({ items, format: C, onSelect: select }),
    table: () => ({ headers: ['Rank', title.replace('Spend by ', ''), 'CAD equivalent', 'Share', 'Lines'], numeric: [2, 3, 4], rows: items.map((i, k) => Object.assign([k + 1, i.label, { text: cad(i.cad), value: i.cad }, pct(i.share, 1), i.lines], { item: i })), onRow: cells => select(cells.item) }),
    trend: (c, body) => multiples(c, body, items, keyFn, select),
    map: typeof map === 'function' ? (c, body) => map(c, body, select) : map ?? NO_MAP,
    details: c => detailsSpec(c, { title, path: path ?? [dim, 'category', 'product', 'vendor', 'transaction'], formula: `Σ CAD equivalent of posted IT GL lines grouped by ${title.replace('Spend by ', '').toLowerCase()}.` })
  });
}

// ---------- cards ----------
function summaryCard(ctx) {
  const s = ctx.view.summary;
  return el('section', { class: 'card tinted summary' },
    el('div', { class: 'summary-icon' }, icon('actual', 26)),
    el('div', {}, el('h2', { class: 'card-title', text: 'Executive Summary' }), el('p', { class: 'summary-headline', text: s.headline }),
      el('ul', { class: 'bullets' }, ...s.points.map(text => el('li', { text }))),
      el('button', { type: 'button', class: 'link-btn', text: 'Break down IT spend →', onclick: () => open(ctx, { title: 'Actual Expenditure', formula: ctx.view.kpis.find(k => k.id === 'actual').formula }) })));
}
function forecastSpec(ctx, kpi = null) {
  const v = ctx.view, rr = runRateOf(v);
  return detailsSpec(ctx, { title: kpi?.label ?? 'Approved Forecast (Year-End)', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare, scope: fyScope(v), runRate: rr, kpi,
    headline: { label: 'Approved forecast (year-end)', value: NA_LABEL, detail: rr ? `Run-rate projection, shown separately (arithmetic, not a forecast): ${cad(rr.value)}` : 'Run-rate projection: N/A for this period.', tone: 'na', state: 'Data required', stateText: FORECAST_NA.reason },
    measure: 'Fiscal-year actual (basis of the run-rate)', formula: 'Approved year-end forecast: N/A (no approved forecast source). Run-rate projection, reported separately = fiscal-year actual ÷ days elapsed × days in the fiscal year.', explain: FORECAST_ASSUMPTIONS });
}
function forecastCard(ctx) {
  const v = ctx.view;
  const proj = v.projection;
  // The full-year approved budget (the annual reference), whatever the reporting period; N/A or Loading with its reason.
  const ownAnnual = v.annual?.budget ?? v.payments?.position?.budget ?? BUDGET_NA;
  // Resolved as everywhere else (budget-scope.mjs): the HQ / Consolidated full-year budget, labelled, where the entity has none of its own.
  const scope = resolveBudgetScope(v, { anyPeriod: true, position: v.annual?.position });
  const hqBudget = scope.consolidated && typeof ownAnnual !== 'number';
  const annualBudget = hqBudget ? scope.cons.budget : ownAnnual;
  const variance = na('Needs an approved year-end forecast; none is available from the middleware. The run-rate projection is arithmetic, not a forecast, and is never compared with the budget as a variance.', FORECAST_NA.needs);
  return el('section', { class: 'card side-card' },
    el('h3', { class: 'side-title' }, icon('forecast', 18), el('span', { text: 'IT Forecast & Budget Status' })),
    el('dl', { class: 'facts' },
      el('dt', { text: `Approved Budget (full year ${fyLabel(v.fy)})${hqBudget ? ` · ${HQ_LABEL}` : ''}` }), el('dd', { 'data-scope': hqBudget ? 'consolidated' : null }, typeof annualBudget === 'number'
        ? el('button', { type: 'button', class: 'link-btn cell-link strong', id: 'forecast-annual-budget', text: C(annualBudget), title: hqBudget ? `${HQ_LABEL}: all subsidiaries, the budget ${scope.held}; ${scope.words.notOwn}. Open its budget lines` : 'Open the NetSuite budget lines behind this figure', onclick: () => ctx.openReport(budgetDrillSpec(ctx, { title: 'Approved Budget (full year)' })) })
        : annualBudget.loading ? el('span', { class: 'muted', text: 'Loading…', title: annualBudget.reason }) : naBlock(annualBudget, true)),
      el('dt', { text: 'Forecast (Year-End)' }), el('dd', {}, naBlock(FORECAST_NA, true)),
      el('dt', { text: 'Projected Variance' }), el('dd', {}, naBlock(variance, true)),
      el('dt', { text: 'Run-rate projection' }), el('dd', { class: 'strong', text: proj ? C(proj.projection) : '—', title: 'Arithmetic: fiscal-year actual ÷ days elapsed × days in year. Not a forecast.' })),
    el('h4', { class: 'side-sub', text: 'Monthly Forecast vs. Actual' }),
    el('div', { class: 'side-chart', 'data-chart': 'forecast' }),
    el('p', { class: 'caption', text: 'Dashed: run-rate projection (arithmetic, not an approved forecast).' }),
    el('button', { type: 'button', class: 'link-btn', text: 'View details →', onclick: () => ctx.openReport(forecastSpec(ctx)) }));
}
function drawSideCharts(ctx, root) {
  const v = ctx.view, proj = v.projection;
  const box = root.querySelector('[data-chart="forecast"]');
  if (!box) return;
  const perMonth = v.series.map(p => (p.future && proj && !proj.complete ? proj.perDay * (daysBetween(p.month + '-01', monthEnd(p.month)) + 1) : null));
  box.replaceChildren(columnChart({ width: box.clientWidth, height: 170, labels: v.series.map(p => monthShort(p.month)[0]), format: C,
    series: [{ name: 'Actual', color: COLORS.CARMINE, values: v.series.map(p => p.cad), partial: v.series.map(p => p.partial) }],
    overlays: [{ name: 'Run-rate', color: '#c47f00', values: perMonth, dashed: true }], naSeries: ['Forecast — N/A'], onSelect: i => openMonth(ctx, v.series[i].month, 'Monthly Forecast vs. Actual') }));
}
/** The live check of the budget endpoint, as KPI Details explain it. */
const budgetCheckText = v => {
  const b = v.sources?.budget;
  if (!b) return 'Budget endpoint check: still running.';
  const when = `${b.httpStatus ? 'HTTP ' + b.httpStatus : 'no status'}${b.checkedAt ? ' at ' + new Date(b.checkedAt).toLocaleString('en-CA') : ''}`;
  if (b.available) return `Budget endpoint check: GET ${b.path} answered ${when}. ${b.reason ?? ''}`;
  return `Budget endpoint check: GET ${b.path} answered ${when}. ${b.reason ?? ''} This is a source-access limitation, not a zero budget; the dashboard does not request or expand its own access.`;
};
function budgetSpec(ctx, kpi, entriesOnly = false) {
  const v = ctx.view;
  const b = v.payments?.position?.budget ?? BUDGET_NA;
  const budgetText = typeof b === 'number' ? `Approved budget: ${cad(b)} from the authorised middleware budget lines (${num(v.budget?.matched?.length ?? 0)} line(s) matched by natural account, period, entity, currency and version).`
    : `Approved budget: ${NA_LABEL}. ${b.reason}${b.needs ? ' ' + b.needs : ''}`;
  if (ctx.state.workbook && !entriesOnly) return { kind: 'planning', title: 'Planning reference (workbook)', rows: v.fyActualRows };
  return detailsSpec(ctx, { title: kpi?.label ?? 'Approved Budget', supporting: v.budgetEntries.list.flatMap(e => e.rows), path: ['transaction', 'account'], compare: null,
    measure: 'Budget entries in the transaction feed (not spend, not used)', amountLabel: 'Budget entries (CAD, as recorded)', formula: kpi?.formula ?? 'Σ approved IT budget for the fiscal year.',
    kpi: entriesOnly ? null : kpi, explain: [budgetText, budgetCheckText(v), 'The budget transactions below arrive with the transaction lines. None is used as the approved budget unless approved and confirmed by Finance.', 'Load the budget review workbook in Budget vs. Actual › Budget & Payments to see the planning reference (session only, unverified).'],
    empty: `No budget transactions on IT accounts in the loaded year. ${typeof b === 'number' ? 'The approved budget comes from the budget lines, not from transactions.' : `Approved budget: ${NA_LABEL}.`}` });
}
function utilizationCard(ctx) {
  // The resolved parent row (budgetRows): the entity's own position, or the HQ / Consolidated one where the budget is.
  const rows = budgetRows(ctx, { mode: 'entity' });
  const own = ctx.view.payments?.position;
  const pos = rows.scope.consolidated && own ? { ...own, budget: rows.root.budget, available: rows.root.available, availablePct: rows.root.availablePct, remaining: rows.root.remaining, utilization: rows.root.utilization } : own;
  const util = typeof pos?.utilization === 'number' ? pos.utilization : isNA(pos?.budget) ? pos.budget : BUDGET_NA;
  const cons = rows.scope.consolidated ? rows.scope.cons : null;
  const consText = cons && typeof pos?.available === 'number' ? ` ${HQ_LABEL} Budget Available: ${cad(pos.available)}${typeof pos.availablePct === 'number' ? ` (${pct(pos.availablePct, 1)})` : ''} of the budget ${cad(pos.budget)} ${rows.scope.held}, against the Total Forecast of all subsidiaries; ${rows.scope.words.notOwn}.` : '';
  const reason = isNA(util) ? `${util.reason}${util.needs ? ' ' + util.needs : ''}${!cons && pos?.basis === 'annual' && typeof pos.available === 'number' ? ` Full-year Budget Available: ${cad(pos.available)} (${pct(pos.availablePct, 1)} of the full-year budget ${cad(pos.budget)}).` : ''}${consText}`
    : cons ? `${HQ_LABEL}: posted actuals of all subsidiaries ${cad(cons.view.actual.cad ?? 0)} ÷ approved budget ${cad(pos.budget)} ${rows.scope.held}; ${rows.scope.words.notOwn}.`
      : `Posted actuals ${cad(ctx.view.actual.cad ?? 0)} ÷ approved budget ${cad(pos.budget)} (authorised budget lines).`;
  return el('section', { class: 'card side-card' },
    el('h3', { class: 'side-title' }, icon('gauge', 18), el('span', { text: `Overall Budget Utilization${rows.scope.consolidated ? ` · ${HQ_LABEL}` : ''}` })),
    el('div', { class: 'gauge-wrap' }, gauge({ value: util, label: 'Overall budget utilization', naText: pos?.basis === 'annual' ? 'Period budget required' : 'Budget data required' }),
      el('ul', { class: 'thresholds' }, ...[['ok', '< 70%', 'Normal'], ['warning', '70–89%', 'Monitor'], ['serious', '90–99%', 'Critical'], ['critical', '≥ 100%', 'Exceeded']]
        .map(([cls, range, label]) => el('li', {}, el('i', { class: 'dot ' + cls }), el('span', { text: range }), el('span', { class: 'muted', text: label }))))),
    el('p', { class: 'na-reason', text: reason }),
    el('button', { type: 'button', class: 'link-btn', text: 'View details →', onclick: () => open(ctx, { title: 'Budget Utilization', measure: 'Actual expenditure (utilization numerator)', formula: 'Posted actuals ÷ approved budget (committed utilization adds outstanding PO commitments to the numerator). The actual component is analysed here.', explain: [reason] }) }));
}
export function ledgerTable(ctx, rows) {
  return {
    headers: ['Txn ID', 'Txn date', 'Posting period', 'Vendor', 'Description', 'Natural account group', 'GL', 'Cost centre', 'Project', 'Amount (base)', 'Amount (CAD)', 'Status'],
    numeric: [9, 10],
    rows: rows.map(r => Object.assign([r.tranId ?? '—', r.tranDate ?? '—', r.postingPeriod ?? '—', vendorName(ctx, r), { text: r.memo ?? '', cls: 'memo', title: r.memo ?? '' }, itAccount(r)?.category ?? '—', r.accountNumber ?? '—',
      { text: '—', title: COST_CENTRE_NA.reason }, r.project ?? '—', { text: money(r.amount, r.baseCurrency), value: r.amount, cls: r.amount < 0 ? 'negative' : '' },
      { text: money(itCad(r), 'CAD'), value: itCad(r), cls: (itCad(r) ?? 0) < 0 ? 'negative' : '' }, stageChip(r)], { row: r })),
    onRow: cells => ctx.openTransaction(cells.row)
  };
}

// ---------- 1. Executive Overview (Natural Account driven) ----------
// Display state kept across re-renders (filters and data reloads redraw the page).
// Session-only view state (this browser tab): nothing is stored. summary.by is the level-3 breakdown of the Natural
// Account Financial Summary, summary.open its expanded rows (null = parent and groups open) and summary.more the
// rows shown beyond the first page of a level.
// budgetCompare: the comparison of HQ / Consolidated budget panels (budget-scope.mjs COMPARE_MODES), for this browser tab.
const ui = { groupsExpanded: false, budgetCompare: 'entity', summary: { q: '', status: '', sort: 'actual', dir: 'desc', by: 'account', open: null, more: {} } };
// The NetSuite budget-vs-actual report structure: Budget, Actuals, Hard Commitments, Total Forecast, Budget Available,
// Budget Available %. Each card is the same calculation as Budget & Payments (payments.mjs), never recomputed here.
const PRIMARY = { budget: 'Budget', actual: 'Actuals', commitments: 'Hard Commitments', totalForecast: 'Total Forecast', available: 'Budget Available', availablePct: 'Budget Available %' };
const ANNUAL_LABEL = { budget: 'Budget (full year)', available: 'Budget Available (annual)', availablePct: 'Budget Available % (annual)' };
const BUDGET_SIDE = ['budget', 'available', 'availablePct'];
const yearSpan = v => (v.annual ? `${fyLabel(v.fy)} · ${formatDate(v.annual.from)} – ${formatDate(v.annual.to)}` : fyLabel(v.fy));
const spanOf = v => `${formatDate(v.range.from)} – ${formatDate(v.range.to)}`;
/**
 * Where the budget of a result is held (budget.mjs budgetEntityMapping), short, for card notes. Null when the mapping
 * did not apply a budget (N/A, loading) or no line names an entity.
 */
export function budgetHeld(result) {
  const m = result?.entity;
  if (!m) return null;
  if (m.state === 'held' || m.state === 'own') return `budget held at “${m.holder}”`;
  if (m.state === 'applied') return `budget held at “${m.holder}”, applied to “${m.entity}”`;
  if (m.state === 'attributed') return `budget held at ${m.holders.map(h => `“${h}”`).join(', ')}; ${m.attribution?.parts?.mine?.lines ?? ''} line${m.attribution?.parts?.mine?.lines === 1 ? '' : 's'} attributed to “${m.entity}” by NetSuite dimensions`;
  if (m.state === 'separate') return `budget held at ${m.holders.length} entities`;
  if (m.state === 'finance') {
    const ids = (m.summary?.rules ?? m.finance?.rules ?? []).map(r => r.id);
    if (!m.entity) return `budget held at ${m.holders.map(h => `“${h}”`).join(', ')}; Finance-confirmed allocations to ${m.finance.targets.map(t => `“${t}”`).join(', ')}`;
    if (m.holders.includes(m.entity)) return `budget held at “${m.entity}”, less Finance-confirmed allocations to other entities`;
    return `budget held at ${m.holders.map(h => `“${h}”`).join(', ')}, allocated to “${m.entity}” by Finance-confirmed mapping ${ids.join(', ')}`;
  }
  return null;
}
/**
 * The source of a budget's ownership, for the cards: Finance-confirmed (approved mappings, Administration → Financial
 * Configuration) or NetSuite-derived (dimension attribution, or all of the entity's IT spend). Null for a budget the
 * entity holds itself or the consolidated budget without mappings.
 */
export function budgetOwnershipSource(result) {
  const m = result?.entity;
  if (!m) return null;
  if (m.state === 'finance') {
    const rules = m.summary?.rules?.length ? m.summary.rules : m.finance?.rules ?? [];
    const who = [...new Set(rules.map(r => r.approvedBy).filter(Boolean))];
    return { kind: 'finance', tone: 'info', label: 'Finance-confirmed',
      text: `${rules.map(r => r.id).join(', ')}${who.length ? ` · approved by ${who.join(', ')}` : ''}`, title: m.label ?? '' };
  }
  if (m.state === 'attributed') return { kind: 'netsuite', tone: 'na', label: 'NetSuite-derived', text: 'budget lines attributed by NetSuite dimensions', title: m.label ?? '' };
  if (m.state === 'applied') return { kind: 'netsuite', tone: 'na', label: 'NetSuite-derived', text: 'all in-scope IT spend is at this entity', title: m.label ?? '' };
  return null;
}
/** The budget source line (where the budget is held and what it is compared with), or null. */
export const budgetSourceText = result => result?.entity?.label ?? null;
const overText = annual => (annual ? 'Total Forecast exceeds the full-year approved budget' : 'Total Forecast exceeds the approved budget');
/** The NetSuite budgets (name · version) whose lines make up a budget result. */
export const budgetNames = result => [...new Set((result?.matched ?? []).map(r => [r.budgetName, r.version].filter(Boolean).join(' · ')).filter(Boolean))].join(', ');
/**
 * The reporting basis of each Overview card, shown under its label: the period its figure covers. The full-year budget
 * and year-to-date actuals are different bases and are labelled as such, never merged into a phased figure.
 */
export function cardBasis(v, id) {
  const annual = v.budgetBasis === 'annual', full = v.range.period === 'full';
  const tag = full ? 'Full fiscal year' : v.range.label;
  switch (id) {
    case 'budget': return annual || full ? { tag: 'Full-year budget', text: `${yearSpan(v)} · annual, not phased` } : { tag: `${v.range.label} budget`, text: spanOf(v) };
    case 'actual': return { tag, text: spanOf(v) + (full && v.range.partial ? ' (to date)' : '') };
    case 'commitments': return v.payments?.commitments?.fyRestricted
      ? { tag: 'Open POs', text: `dated in ${fyLabel(v.fy)} · unbilled at ${formatDate(v.today)}`, title: 'Approved, open purchase orders dated in the selected fiscal year; open POs dated outside it are listed separately and not counted.' }
      : { tag: 'Open POs', text: `unbilled at ${formatDate(v.today)}` };
    case 'totalForecast': return { tag, text: 'actuals + open POs' };
    case 'available': return { tag: annual ? 'Annual' : tag, text: annual ? 'full-year budget − Total Forecast' : 'budget − Total Forecast' };
    case 'availablePct': return { tag: annual ? 'Annual' : tag, text: annual ? 'Budget Available ÷ full-year budget' : 'Budget Available ÷ budget' };
    default: return null;
  }
}
/**
 * Why a period shorter than the fiscal year (a quarter, a month) has no budget figure when NetSuite holds the budget as
 * one full-year amount: the dashboard never phases it. The full-year figure is named, and compared on the annual basis.
 */
function periodBudgetNa(v, id) {
  const a = v.annual;
  if (!a || a.sameWindow || v.budgetBasis !== 'period' || typeof a.budget !== 'number') return null;
  const base = `NetSuite holds the ${fyLabel(v.fy)} budget as one full-year amount per natural account (${cad(a.budget)} for the scope), and the dashboard never phases it into a ${v.range.label} budget.`;
  const where = 'The annual comparison is in Annual Budget Reference below and in the Budget Report.';
  if (id === 'budget') return na(`No ${v.range.label} budget: ${base} ${where}`, 'Choose Year to date or Full fiscal year for the full-year budget on the annual basis.');
  const annualValue = id === 'available' ? a.position.available : a.position.availablePct;
  const shown = typeof annualValue === 'number' ? ` On the annual basis (full-year budget − actuals to date − open POs) it is ${id === 'available' ? cad(annualValue) : pct(annualValue, 1)}.` : '';
  return na(`${PRIMARY[id]} for ${v.range.label} needs a ${v.range.label} budget: ${base}${shown} ${where}`, 'Choose Year to date or Full fiscal year for the annual basis.');
}
function primaryKpis(ctx) {
  const v = ctx.view;
  const list = v.payments ? paymentKpis(v.payments) : v.kpis;
  const annual = v.budgetBasis === 'annual';
  // Compact cards: the status line carries the data state; the note states the calculation.
  const NOTE = {
    budget: annual ? `Full-year approved budget for the natural accounts in scope, compared with ${v.range.label.toLowerCase()} actuals (not phased)` : 'Approved budget for the natural accounts in scope',
    commitments: (v.payments?.commitments?.range ? 'Unbilled amount of approved, open purchase orders · upper bound (bounded POs), lower bound beneath' : 'Unbilled amount of approved, open purchase orders')
      + (v.payments?.commitments?.outsideFy?.count ? ` · ${v.payments.commitments.outsideFy.count} open PO${v.payments.commitments.outsideFy.count === 1 ? '' : 's'} dated outside ${v.payments.commitments.outsideFy.window.label} ${v.payments.commitments.fyRestricted ? 'listed separately, not counted' : 'included (current policy; fiscal-year restriction pending Finance confirmation)'}` : ''),
    totalForecast: v.payments?.commitments?.range ? 'Total Forecast = Actuals + Hard Commitments (both at the upper bound)' : 'Total Forecast = Actuals + Hard Commitments',
    available: annual ? 'Budget Available = full-year budget − Total Forecast' : 'Budget Available = Budget − Total Forecast',
    availablePct: annual ? 'Budget Available ÷ full-year budget × 100' : 'Budget Available ÷ Budget × 100'
  };
  return Object.keys(PRIMARY).map(id => {
    const k = list.find(x => x.id === id);
    if (!k) return null;
    const out = { ...k, label: annual ? ANNUAL_LABEL[id] ?? PRIMARY[id] : PRIMARY[id], note: NOTE[id] ?? k.note, icon: KPI_ICONS[id] ?? k.icon, basis: cardBasis(v, id) };
    if (annual && id === 'budget' && typeof k.value === 'number') {
      out.status = dataStatus('complete', `Full-year approved budget${budgetNames(v.budget) ? ` (${budgetNames(v.budget)})` : ''}: NetSuite budget lines, read completely and reconciled.${budgetSourceText(v.budget) ? ' ' + budgetSourceText(v.budget) : ''}`);
    }
    // The budget's source entity stays on every budget-side figure (held at, applied to), so the basis is never hidden.
    if (BUDGET_SIDE.includes(id) && typeof k.value === 'number' && budgetHeld(v.budget)) out.note = `${out.note} · ${budgetHeld(v.budget)}`;
    if (BUDGET_SIDE.includes(id) && typeof k.value === 'number' && budgetOwnershipSource(v.budget)) out.source = budgetOwnershipSource(v.budget);
    if ((id === 'available' || id === 'availablePct') && typeof k.value === 'number' && k.value < 0) Object.assign(out, { over: true, overText: overText(annual) });
    const why = BUDGET_SIDE.includes(id) && isNA(k.value) && !k.value.loading ? periodBudgetNa(v, id) : null;
    if (why) Object.assign(out, { value: why, status: dataStatus('unavailable', why.reason), note: null });
    // An entity filter whose budget is held centrally, with no allocation to the entity: the calculated HQ / Consolidated
    // figure (the whole budget against every entity's Total Forecast, one scope) is the card's value, labelled as such,
    // and the entity's own allocation stays N/A beside it (likewise the balances of the only holder without IT postings
    // or open POs of its own, whose budget covers the other entities). Year to date and the full year only: a shorter period has no
    // budget of its own (never phased), as with All subsidiaries.
    const consKpi = consolidatedCard(ctx, out, id);
    if (consKpi) return consKpi;
    if (isNA(out.value) && !out.value.loading && (id === 'budget' || id === 'available' || id === 'availablePct')) {
      const other = otherEntityBudgetForView(ctx);
      if (other) {
        if (id === 'budget') Object.assign(out, hqHeldBudgetKpi(out, other));
        else Object.assign(out, hqHeldAvailabilityPrompt(out, other));
      }
    }
    // An entity filter whose budget is held at another entity and not verified as its own: N/A for the entity, with the
    // budget's own scope (All subsidiaries, the budget counted once) beside it, labelled as the consolidated comparison.
    // (The Budget card already shows the HQ-held amount as a labelled reference, so it gets no second copy.)
    const cons = v.annual?.consolidated;
    if (cons && BUDGET_SIDE.includes(id) && isNA(out.value) && !out.value.loading) {
      const x = id === 'budget' ? cons.budget : id === 'available' ? cons.available : cons.availablePct;
      if (typeof x === 'number') {
        out.secondary = { label: 'All subsidiaries (consolidated)', ...(id === 'availablePct' ? { text: pct(x, 1) } : { value: x }), negative: id !== 'budget' && x < 0,
          title: `Consolidated comparison, not the filtered entity’s figure: the whole approved budget (${cad(cons.budget)}) against the Total Forecast of every entity it covers${typeof cons.totalForecast === 'number' ? ` (${cad(cons.totalForecast)})` : ''}. ${cons.label ?? ''}` };
      }
    }
    return out;
  }).filter(Boolean);
}
/**
 * The KPI export (Reports & Export and the Export menu): the Executive Overview cards as shown, from the shared budget
 * resolution, so the CSV states the same figures and scope as the screen. N/A stays N/A with its reason, never zero.
 */
export function kpiExportRows(ctx) {
  const v = ctx.view;
  const headers = ['KPI', 'Value', 'Unit', 'Scope', 'Basis', 'Status', 'Formula'];
  const list = v.payments ? primaryKpis(ctx) : v.kpis;
  const scopeOf = k => (k.consolidated ? `${HQ_LABEL} (all subsidiaries)` : ctx.state?.filters?.subsidiary ? `Entity: ${ctx.state.filters.subsidiary}` : 'All subsidiaries');
  const statusOf = k => (typeof k.value === 'number' ? (k.over ? 'Over budget' : 'Live') : k.value?.loading ? 'Loading' : `${NA_LABEL}: ${k.value?.reason ?? ''}`);
  const rows = list.map(k => [k.label, typeof k.value === 'number' ? Math.round(k.value * (k.format === 'pct' ? 10000 : 100)) / 100 : '', k.format === 'pct' ? '%' : 'CAD', scopeOf(k),
    k.basis ? [k.basis.tag, k.basis.text].filter(Boolean).join(' · ') : '', statusOf(k), k.formula ?? '']);
  return { headers, rows };
}
// Card icons (display only): wallet, receipt, clipboard, forecast line, piggy bank, percent.
const KPI_ICONS = { budget: 'wallet', actual: 'receipt', commitments: 'clipboard', totalForecast: 'forecast', available: 'piggy', availablePct: 'percent' };
const periodText = v => `${fyLabel(v.fy)} · ${v.range.label} · ${formatDate(v.range.from)} – ${formatDate(v.range.to)}`;
/**
 * The scope's natural accounts and their groups with the report measures. Actuals per account come from the view;
 * hard commitments are recomputed per account and per group from the PO lines (exact, or a low–high range where a
 * PO spans several accounts and is partly billed). Budget per natural account comes from the authorised budget lines
 * (v.budget, budget.mjs); where they are not readable or not matched exactly, budget, budget available, remaining,
 * utilization and variance are N/A objects with the reason, never zero.
 */
/** The summary's commitment calculation on a set of PO lines: payments.mjs poCommitments with the view's filters. */
function commitmentsFn(ctx) {
  const v = ctx.view;
  const poLoaded = v.payments?.poLoaded ?? true;
  return rows => {
    const cm = poCommitments(rows, { documents: ctx.state?.documents ?? new Map(), filters: ctx.state?.filters ?? v.filters ?? {}, vendors: ctx.state?.vendors ?? new Map(), fy: v.fy ?? null });
    return { cm, status: commitmentStatus(cm, { poLoaded }) };
  };
}
const groupsMemo = new WeakMap();
function naturalGroups(ctx, basis = ctx.view.budgetBasis) {
  const v = ctx.view;
  const memoOf = groupsMemo.get(v) ?? new Map();
  groupsMemo.set(v, memoOf);
  const memo = memoOf.get(basis ?? '');
  if (memo) return memo;
  const total = v.actual.cad ?? 0;
  const f = v.filters ?? {};
  const prior = v.prior.state === 'available' ? v.prior.summary : null;
  const poRows = ctx.state?.poRows ?? [];
  const commitmentsOf = commitmentsFn(ctx);
  const poByAccount = new Map();
  for (const r of poRows) { const a = itAccount(r, v.mapping); if (a) { const list = poByAccount.get(a.id) ?? []; list.push(r); poByAccount.set(a.id, list); } }
  const budgetOf = ids => (v.budget ? budgetOfAccounts(v.budget, ids) : BUDGET_NA);
  const measures = (actual, c, ids) => {
    const exact = c.cm.low !== null && c.status.state !== 'loading';
    const pos = budgetPosition({ budget: budgetOf(ids), actual, commitments: exact ? c.cm : { low: null, high: null }, basis });
    return { commitments: c, forecast: exact ? Math.round((actual + c.cm.high) * 100) / 100 : null, forecastLow: exact ? Math.round((actual + c.cm.low) * 100) / 100 : null,
      budget: pos.budget, available: pos.available, availablePct: pos.availablePct, remaining: pos.remaining, utilization: pos.utilization, variance: pos.remaining };
  };
  const accounts = v.mapping.accounts.map(a => {
    const found = v.actual.accounts.find(x => x.key === a.number);
    const actual = found?.cad ?? 0;
    return { ...a, key: a.label, group: a.category, actual, lines: found?.lines ?? 0, share: total ? actual / total : null, ...measures(actual, commitmentsOf(poByAccount.get(a.id) ?? []), [a.id]) };
  });
  const out = (v.mapping.groups ?? [])
    .filter(g => (!f.category || g.key === f.category) && (!f.account || g.accounts.some(a => a.number === f.account)))
    .map(g => {
      const list = accounts.filter(a => a.category === g.key && (!f.account || a.number === f.account));
      const actual = Math.round(list.reduce((t, a) => t + a.actual, 0) * 100) / 100;
      const priorCad = prior ? (prior.categories.find(c => c.key === g.key)?.cad ?? 0) : null;
      const c = commitmentsOf(list.flatMap(a => poByAccount.get(a.id) ?? []));
      return { key: g.key, label: g.label, slot: g.slot, accounts: list, actual, lines: list.reduce((t, a) => t + a.lines, 0), share: total ? actual / total : null, ...measures(actual, c, list.map(a => a.id)),
        prior: priorCad, change: priorCad ? (actual - priorCad) / Math.abs(priorCad) : null };
    })
    .sort((a, b) => b.actual - a.actual || a.slot - b.slot);
  memoOf.set(basis ?? '', out);
  return out;
}
/**
 * The budget rows of a view: natural account groups, their natural accounts and the parent, each with its expenditure
 * (Actuals, Hard Commitments, Total Forecast) and its budget measures (Budget, Budget Available, %, Remaining or
 * variance, Utilization), resolved by the one shared rule (budget-scope.mjs resolveBudgetScope / resolveBudgetRow).
 * Every budget table, chart and export of the Overview, the Budget vs. Actual page, Management Attention and the
 * Natural Account Financial Summary reads these rows, so one scope gives one set of figures everywhere.
 * - own scope: the view's own rows. A row budget is N/A wherever the parent's is (for example a filter the budget lines
 *   cannot carry), so groups never show a budget that the Budget KPI does not.
 * - consolidated scope, entity mode: the entity's own expenditure, with the HQ / Consolidated budget measures of All
 *   subsidiaries (same fiscal year, natural accounts and filters) in place of its N/A ones.
 * - consolidated scope, consolidated mode: budget and expenditure of All subsidiaries (one scope).
 * reconciliation: Σ group budgets against the parent and the Budget KPI.
 */
const rowsMemo = new WeakMap();
function rootRowOf(view) {
  const p = view.payments, pos = p?.position ?? {};
  return { accounts: view.mapping.accounts.length, actual: view.actual.cad ?? 0, commitments: { cm: p?.commitments, status: p?.commitmentStatus },
    forecast: typeof pos.totalForecast === 'number' ? pos.totalForecast : null, forecastLow: pos.totalForecastLow ?? null,
    budget: pos.budget ?? BUDGET_NA, available: pos.available ?? BUDGET_NA, availablePct: pos.availablePct ?? BUDGET_NA, remaining: pos.remaining ?? BUDGET_NA, utilization: pos.utilization ?? BUDGET_NA, variance: pos.remaining ?? BUDGET_NA };
}
export function budgetRows(ctx, { mode = ui.budgetCompare } = {}) {
  const v = ctx.view, p = v.payments;
  const scope = resolveBudgetScope(v);
  const m = scope.consolidated && mode === 'consolidated' ? 'consolidated' : 'entity';
  const memoOf = rowsMemo.get(v) ?? new Map();
  rowsMemo.set(v, memoOf);
  if (memoOf.has(m)) return memoOf.get(m);
  let groups, root, used = ctx;
  if (scope.consolidated) {
    const cons = scope.cons;
    // The basis All subsidiaries would use for this period: annual for Year to date, the period's own for the full year.
    const basis = v.range.period === 'full' ? 'period' : 'annual';
    const consCtx = { ...ctx, view: cons.view, state: { ...ctx.state, filters: cons.filters } };
    const consGroups = naturalGroups(consCtx, basis);
    const consRoot = { ...rootRowOf(cons.view), utilization: basis === 'annual' ? PERIOD_UTILIZATION_NA : cons.payments.position.utilization };
    if (m === 'consolidated') {
      groups = consGroups;
      root = { ...consRoot, consolidated: true };
      used = consCtx;
    } else {
      const byGroup = new Map(consGroups.map(g => [g.key, g]));
      const byAccount = new Map(consGroups.flatMap(g => g.accounts).map(x => [String(x.id), x]));
      groups = naturalGroups(ctx).map(g => ({ ...resolveBudgetRow(g, byGroup.get(g.key), scope), accounts: g.accounts.map(x => resolveBudgetRow(x, byAccount.get(String(x.id)), scope)) }));
      root = resolveBudgetRow(rootRowOf(v), consRoot, scope);
    }
  } else {
    const rootBudget = p?.position?.budget ?? BUDGET_NA;
    groups = naturalGroups(ctx).map(g => ({ ...resolveBudgetRow(g, null, scope, rootBudget), accounts: g.accounts.map(x => resolveBudgetRow(x, null, scope, rootBudget)) }));
    root = rootRowOf(v);
  }
  const accounts = new Map(groups.flatMap(g => g.accounts).map(x => [String(x.id), x]));
  // The Budget KPI of this scope: the consolidated budget where the scope is (the holder's own, the same lines, where it holds them).
  const kpi = scope.consolidated && !scope.holderOnly ? scope.cons.budget : p?.position?.budget ?? BUDGET_NA;
  const out = { scope, mode: m, groups, root, accounts, ctx: used, view: used.view, labels: budgetSeriesLabels(scope, m), reconciliation: reconcileBudget({ groups, root: root.budget, kpi }) };
  memoOf.set(m, out);
  return out;
}
/** The comparison switch of a budget panel, shown only where the budget is HQ / Consolidated (two scopes to choose from). */
function budgetCompareControl(ctx, rows, id) {
  if (!rows.scope.consolidated) return null;
  const set = mode => { if (ui.budgetCompare === mode) return; ui.budgetCompare = mode; ctx.rerender?.(); };
  const button = (mode, text, title) => el('button', { type: 'button', 'data-compare': mode, 'aria-pressed': String(rows.mode === mode), title, text, onclick: () => set(mode) });
  return el('div', { class: 'scope-switch', role: 'group', id, 'aria-label': 'Budget comparison scope' },
    button('entity', `${rows.scope.entity} actuals · ${HQ_LABEL} budget`, `“${rows.scope.entity}”’s own expenditure beside the ${HQ_LABEL} budget (all subsidiaries; two scopes, labelled)`),
    button('consolidated', `Consolidated comparison`, `Budget and expenditure of all subsidiaries: the ${HQ_LABEL} budget against every entity’s actuals and open POs (one scope)`));
}
/** Σ group budgets against the parent and the Budget KPI, as a caption (figures at run time only). */
function reconciliationText(rows) {
  const r = rows.reconciliation;
  if (r.state === 'reconciled') return `Σ natural account group budgets ${cad(r.groupsSum)} = approved budget KPI ${cad(r.kpi)} ✓${rows.scope.consolidated ? ` (${HQ_LABEL})` : ''}`;
  if (r.state === 'loading') return 'Approved budget loading…';
  if (r.state === 'na') return `Approved budget: ${NA_LABEL} for this scope; no group budget is shown.`;
  return `Σ natural account group budgets ${r.groupsSum === null ? NA_LABEL : cad(r.groupsSum)} · approved budget KPI ${r.kpi === null ? NA_LABEL : cad(r.kpi)}${r.difference ? ` · difference ${cad(r.difference)}` : ''} — check`;
}
function budgetScopeBar(ctx, rows, id) {
  const r = rows.reconciliation;
  const control = budgetCompareControl(ctx, rows, id + '-compare');
  return el('div', { class: 'scope-bar', id, 'data-scope': rows.scope.kind, 'data-mode': rows.mode, 'data-recon': r.state },
    control, el('span', { class: 'scope-recon' + (r.state === 'difference' ? ' bad' : ''), id: id + '-recon', text: reconciliationText(rows) }),
    rows.labels.scopeNote ? el('p', { class: 'cons-note', role: 'note', id: id + '-note', text: rows.labels.scopeNote }) : null);
}
const GROUP_PATH = ['category', 'account', 'vendor', 'product', 'transaction'];
/** A group opens at its natural accounts; a group of one account opens directly at that account. */
function openGroup(ctx, g, title = 'Budget vs Actual by Natural Account Group') {
  const start = [crumb('category', g.key, g.label)];
  if (g.accounts.length === 1) start.push(crumb('account', g.accounts[0].key, g.accounts[0].label));
  open(ctx, { title, start, path: GROUP_PATH, formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines on the group’s natural accounts.', ...accountEvidence(ctx) });
}
/** Contributing natural accounts, shown in every KPI and group report (source, calculation, period, accounts). */
function accountEvidence(ctx) {
  const v = ctx.view;
  const groups = naturalGroups(ctx);
  const accounts = groups.flatMap(g => g.accounts);
  const sum = accounts.reduce((t, a) => t + a.actual, 0);
  return {
    evidence: { kind: 'accounts', data: {
      accounts, groups: groups.length, sum, total: v.actual.cad ?? 0, reconciled: Math.abs(sum - (v.actual.cad ?? 0)) < 0.005, period: periodText(v), budgetText: NA_LABEL,
      scope: `${v.mapping.accounts.length} natural account(s) under “${v.mapping.parent}”, discovered from NetSuite GL lines (${v.coverage?.text ?? v.mapping.status})`,
      grouping: `NetSuite account hierarchy: the level directly below “${v.mapping.parent}”. The middleware has no Natural Account Group field, so no other grouping is applied. Each line belongs to exactly one account and each account to one group, so groups add back to the parent without double counting.`
    } },
    sources: true
  };
}
/**
 * The budget line report (report.mjs, kind 'budget'): natural account groups → natural accounts → their NetSuite budget
 * lines, with the six report measures. On the annual basis (the full-year budget against actuals to date) unless the
 * reporting period has an exact budget of its own. start: [{ bud: 'group'|'account', key, label }].
 */
export function budgetDrillSpec(ctx, { start = [], title = 'NetSuite budget lines' } = {}) {
  const v = ctx.view;
  const basis = v.budgetBasis === 'period' && typeof v.payments?.position?.budget === 'number' ? 'period' : 'annual';
  // The same resolution as the figure it opens from: an HQ / Consolidated budget opens the budget lines of the
  // consolidated report (All subsidiaries, same fiscal year, natural accounts and filters), labelled as such.
  const scope = basis === 'annual' ? resolveBudgetScope(v, { anyPeriod: true, position: v.annual?.position }) : null;
  return { kind: 'budget', title, basis, start, compare: null, ...(scope?.consolidated ? { budgetScope: 'consolidated', scopeLabel: HQ_LABEL, scopeEntity: scope.entity, scopeHeld: scope.held } : {}) };
}
/** A budget figure as a table cell that opens its budget lines (the row itself keeps its own drill-down). */
export function budgetCell(ctx, x, start = []) {
  const m = measure(x);
  if (typeof x !== 'number') return m;
  return { ...m, node: el('button', { type: 'button', class: 'link-btn cell-link', text: m.text, title: 'Open the NetSuite budget lines behind this figure',
    onclick: e => { e.stopPropagation(); ctx.openReport(budgetDrillSpec(ctx, { start })); } }) };
}
function primarySpec(ctx, k) {
  const v = ctx.view;
  // Budget, Budget Available and Budget Available % open the budget report: groups → natural accounts → budget lines,
  // with actuals and commitments beside each budget and their own drill-downs from there.
  if (BUDGET_SIDE.includes(k.id)) return budgetDrillSpec(ctx, { title: k.label });
  // Hard commitments open the commitment report (open POs → GL accounts → transactions).
  if (k.id === 'commitments') return { ...paymentSpec(ctx, 'commitments'), title: k.label };
  const budgetSide = !['actual', 'totalForecast'].includes(k.id);
  const source = `Period: ${periodText(v)}. Source: NetSuite GL lines on the ${v.mapping.accounts.length} natural account(s) under “${v.mapping.parent}”, discovered from the general ledger (GET /api/v1/transactions/lines via the read-only dashboard server).`;
  return detailsSpec(ctx, {
    title: k.label, formula: k.formula, kpi: k, path: GROUP_PATH, ...accountEvidence(ctx),
    rules: budgetSide ? null : ['yoy', 'large', 'cadSign', 'missingCad'],
    measure: budgetSide ? 'Actuals (the available component)' : undefined,
    explain: [
      source,
      k.id === 'totalForecast' ? `Total Forecast = Actuals + Hard Commitments (${commitmentDisplay(v.payments.commitments, cad, v.payments.commitmentStatus).text}). It is the NetSuite budget report's forecast column, not an approved forecast (none is exposed by the middleware).`
        : budgetSide ? `${k.label}: ${isNA(k.value) ? `${NA_LABEL}. ${k.value.reason}${k.value.needs ? ' ' + k.value.needs : ''}` : 'from the authorised middleware budget lines (matched by natural account, period, entity, currency and version).'}` : 'Actuals = Σ CAD equivalent (ledger sign: debit − credit) of posted, non-voided lines dated in the period. Purchase orders, pending documents and budget records are excluded.',
      ...(budgetSide ? [budgetCheckText(v), 'Budget Available = Budget − Total Forecast; Budget Available % = Budget Available ÷ Budget × 100; Remaining = Budget − Actuals. None is shown as zero when the budget is unavailable. Before comparing, the budget must match the period, entity, currency, budget version and natural-account scope.'] : [])
    ]
  });
}
function groupBudgetPanel(ctx) {
  const v = ctx.view;
  // One shared resolution (budgetRows): the same budget figures as the KPI cards, the summary and the Budget Report.
  const rows = budgetRows(ctx);
  const { groups, scope, labels } = rows;
  const rv = rows.view, rctx = rows.ctx;
  const cons = scope.consolidated;
  const hq = x => (cons ? `${x} (${HQ_LABEL})` : x);
  // The user's own period (the consolidated comparison covers the same window, Year to date or the full year).
  const annual = cons ? v.range.period !== 'full' : v.budgetBasis === 'annual';
  const utilNa = g => (isNA(g.utilization) ? g.utilization.reason : null);
  const items = groups.map(g => ({ key: g.key, label: g.label, sub: `${g.accounts.length} natural account${g.accounts.length === 1 ? '' : 's'} · ${g.share === null ? '—' : pct(g.share, 1)} of actual`,
    budget: g.budget, actual: g.actual, available: typeof g.available === 'number' ? g.available : null, availableNa: isNA(g.available) ? g.available.reason : null,
    utilization: typeof g.utilization === 'number' ? g.utilization : null, utilizationNa: utilNa(g), variance: typeof g.variance === 'number' ? g.variance : null, share: g.share, period: periodText(v), g }));
  const select = item => openGroup(rctx, item.g);
  const neg = x => (typeof x === 'number' && x < 0 ? 'negative' : '');
  const m = (x, fmt = cad) => ({ ...measure(x, fmt), cls: neg(x) });
  const scopeText = !cons ? '' : rows.mode === 'consolidated' ? ` · ${HQ_LABEL}: budget and expenditure of all subsidiaries (one scope)` : ` · budget: ${HQ_LABEL} (all subsidiaries) · actuals: “${scope.entity}”`;
  return panel(ctx, {
    id: 'group-bva', icon: 'chart', title: 'Budget vs Actual by Natural Account Group',
    subtitle: `${periodText(v)}${annual ? ' · budget: full year (annual basis, not phased)' : ''}${scopeText} · CAD equivalent · groups from the NetSuite account hierarchy, sorted by actual · select a group for its accounts, vendors and transactions; a budget figure for its budget lines`,
    lead: () => budgetScopeBar(ctx, rows, 'group-bva-scope'),
    chart: (c, body) => groupedBars({ items, format: C, limit: 8, expanded: ui.groupsExpanded, onSelect: select, budgetLabel: labels.budget, actualLabel: labels.actual,
      budgetNaTitle: isNA(rows.root.budget) ? rows.root.budget.reason : undefined,
      onToggle: expanded => { ui.groupsExpanded = expanded; body.parentElement.redraw(); } }),
    table: () => ({
      headers: ['Natural account group', 'Natural accounts', hq(annual ? 'Budget (full year)' : 'Budget'), labels.actualShort + ' (CAD)', 'Hard Commitments', 'Total Forecast', hq(annual ? 'Budget Available (annual)' : 'Budget Available'), hq('Budget Available %'), hq('Remaining (variance)'), hq('Utilization'), 'Share', 'Same period last year', 'Change'], numeric: [2, 3, 4, 5, 6, 7, 8, 10, 11, 12],
      rows: groups.map(g => {
        const cm = commitmentDisplay(g.commitments.cm, cad, g.commitments.status);
        const forecast = g.forecast === null ? (cm.status.state === 'loading' ? 'Loading…' : NA_LABEL)
          : { text: g.forecastLow !== null && g.forecastLow !== g.forecast ? `${cad(g.forecastLow)} – ${cad(g.forecast)}` : cad(g.forecast), value: g.forecast };
        const prior = rows.mode === 'consolidated' ? { text: '—', title: 'The consolidated comparison compares budget and expenditure of all subsidiaries; the prior year is compared on the entity view.' } : priorCell(g.prior, v.prior.state);
        const change = rows.mode === 'consolidated' ? '—' : g.prior === null ? priorChange(null, null, v.prior.state) : g.change === null ? '—' : signedPct(g.change);
        return Object.assign([g.label, g.accounts.map(a => a.label).join('; '), budgetCell(ctx, g.budget, [{ bud: 'group', key: g.key, label: g.label }]), { text: cad(g.actual), value: g.actual }, { text: cm.text, value: cm.value, title: cm.status.text }, forecast,
          m(g.available), m(g.availablePct, x => pct(x, 1)), m(g.variance), measure(g.utilization, x => pct(x, 1)), g.share === null ? '—' : pct(g.share, 1), prior, change], { g });
      }),
      onRow: cells => openGroup(rctx, cells.g)
    }),
    trend: (c, body) => multiples(rctx, body, groups.map(g => ({ key: g.key, label: g.label, cad: g.actual, color: catColor(g.slot), g })), r => itAccount(r, rv.mapping).category, item => openGroup(rctx, item.g)),
    details: c => detailsSpec(rctx, { title: 'Budget vs Actual by Natural Account Group', path: GROUP_PATH, ...accountEvidence(rctx),
      formula: 'Per group: Actuals = Σ CAD equivalent (ledger sign) of posted GL lines on its natural accounts; Hard Commitments = unbilled amount of approved, open POs on them; Total Forecast = Actuals + Hard Commitments; Budget = Σ approved budget lines of its natural accounts; Budget Available = Budget − Total Forecast; Budget Available % = Budget Available ÷ Budget; Remaining (variance) = Budget − Actuals; Utilization = Actuals ÷ Budget (N/A on the annual basis: the budget is never phased). Budget-based measures are N/A, never zero, where no approved budget applies.',
      explain: [budgetCheckText(v), reconciliationText(rows), ...(labels.scopeNote ? [labels.scopeNote] : []), `Groups are the NetSuite hierarchy level below “${rv.mapping.parent}”; vendor names are never used to classify spend.`] })
  });
}
function monthlyTrendPanel(ctx) {
  const v = ctx.view;
  return panel(ctx, {
    id: 'trend-bva', icon: 'trend', title: 'Monthly Budget vs Actual Trend',
    subtitle: `${fyLabel(v.fy)} posted actual by fiscal month, prior year dashed · monthly budget needs approved phasing (N/A; the dashboard never spreads an annual budget)`,
    chart: (c, body) => lineChart({ width: body.clientWidth, labels: v.series.map(p => monthShort(p.month)), format: C,
      series: [{ name: `${fyLabel(v.fy)} actual`, color: COLORS.CARMINE, values: v.series.map(p => p.cad) }, { name: priorSeriesName(v, `${fyLabel(v.fy - 1)} actual`), color: COLORS.CONTEXT, values: v.series.map(p => p.prior), dashed: true }],
      naSeries: ['Approved monthly budget — N/A, data required'], onSelect: i => openMonth(c, v.series[i].month, 'Monthly Budget vs Actual Trend') }),
    table: () => ({
      headers: ['Month', 'Approved budget', 'Actual (CAD)', 'Variance', 'Prior year (CAD)', 'Change', 'Coverage'], numeric: [2, 4],
      rows: v.series.map(p => Object.assign([monthLong(p.month), NA_LABEL, p.cad === null ? 'N/A' : { text: cad(p.cad), value: p.cad }, NA_LABEL, priorCell(p.prior, seriesPriorState(v, p.month)),
        p.prior === null ? priorChange(null, null, seriesPriorState(v, p.month)) : p.cad !== null && p.prior ? signedPct((p.cad - p.prior) / Math.abs(p.prior)) : '—', p.future ? 'Future' : p.monthToDate ? 'Month to date' : p.partial ? 'Partial' : 'Complete'], { month: p.month })),
      onRow: cells => openMonth(ctx, cells.month, 'Monthly Budget vs Actual Trend')
    }),
    trend: ALREADY_TREND,
    // The full-year approved budget, resolved as on the cards (own or HQ / Consolidated), named but never phased into months.
    footer: () => {
      const own = v.annual?.budget ?? BUDGET_NA;
      const scope = resolveBudgetScope(v, { anyPeriod: true, position: v.annual?.position });
      const hqBudget = scope.consolidated && typeof own !== 'number' && typeof scope.cons.budget === 'number';
      const fy = hqBudget ? scope.cons.budget : own;
      return el('p', { class: 'caption', id: 'trend-bva-budget', 'data-scope': hqBudget ? 'consolidated' : scope.kind, text: typeof fy === 'number'
        ? `Approved monthly budget: ${NA_LABEL}. The ${fyLabel(v.fy)} approved budget is one full-year amount per natural account, ${cad(fy)} for the scope${hqBudget ? ` (${HQ_LABEL}: all subsidiaries, budget ${scope.held}; ${scope.words.notOwn})` : ''}; the dashboard never phases or estimates it by month.`
        : `Approved monthly budget: ${NA_LABEL}. ${fy?.loading ? 'The approved budget is loading.' : fy?.reason ?? ''}` });
    },
    details: c => detailsSpec(c, { title: 'Monthly Budget vs Actual Trend', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'account', 'transaction'], compare: fyCompare, scope: fyScope(v), rules: ['anomaly', 'load', 'yoy'],
      formula: 'Actual = Σ CAD equivalent of posted IT GL lines per fiscal month. Monthly budget needs approved monthly phasing from the budget source (N/A).', explain: FORECAST_ASSUMPTIONS.slice(2) })
  });
}
/** Compact Management Attention and Data Health: each item opens its evidence report. */
function attentionPanel(ctx) {
  const v = ctx.view, h = v.health;
  const alertOf = rule => v.alerts.find(a => a.rule === rule);
  const items = [];
  const add = (key, tone, title, detail, onOpen) => items.push({ key, tone, title, detail, onOpen });
  const budgetKpi = primaryKpis(ctx).find(k => k.id === 'budget');
  // The shared budget rows (budgetRows, entity mode): the same budget, and the same over-budget groups, as the cards and
  // the Budget vs Actual chart; an HQ / Consolidated budget is named as such.
  const rows = budgetRows(ctx, { mode: 'entity' });
  const budget = rows.root.budget ?? BUDGET_NA;
  const hq = rows.scope.consolidated ? ` (${HQ_LABEL})` : '';
  if (typeof budget !== 'number') {
    add('budget', budget.loading ? 'info' : 'warning', budget.loading ? 'Approved budget loading…' : 'Approved budget unavailable', `${budget.reason} Budget Available and Budget Available % are N/A, not zero.`, () => ctx.openReport(primarySpec(ctx, budgetKpi)));
    add('overBudget', 'na', 'Over-budget accounts: not determinable', 'Needs approved budgets by natural account; no account is reported as over or under budget.', () => ctx.openReport(primarySpec(ctx, { ...budgetKpi, label: 'Over-budget natural accounts' })));
  } else {
    const over = rows.groups.filter(g => typeof g.available === 'number' && g.available < 0);
    add('overBudget', over.length ? 'critical' : 'ok', over.length ? `${over.length} natural account group(s) over budget${hq}` : `No natural account group over budget${hq}`,
      (over.length ? over.slice(0, 3).map(g => `${g.label}: ${cad(g.available)} available`).join(' · ') : `Total forecast (actuals + hard commitments${rows.scope.consolidated ? ' of all subsidiaries' : ''}) is within the approved budget for every group in scope.`)
        + (rows.scope.consolidated ? ` ${HQ_LABEL}: the budget ${rows.scope.held} against the Total Forecast of all subsidiaries, ${rows.scope.words.notOwn}.` : ''),
      () => ctx.openReport(primarySpec(ctx, { ...budgetKpi, label: 'Budget by natural account group' })));
  }
  const unmapped = h.mapping.mismatched.length, idDiff = h.mapping.idMismatch.length;
  if (unmapped || idDiff) {
    add('mapping', 'critical', 'Natural account scope needs a refresh', `${unmapped ? `${num(unmapped)} line(s) on scope accounts now outside “${v.mapping.parent}”` : ''}${unmapped && idDiff ? ' · ' : ''}${idDiff ? `${idDiff} account(s) whose lines carry a different id or number` : ''}.`,
      () => (alertOf('mapping') ? ctx.openReport(alertSpec(ctx, alertOf('mapping'))) : ctx.setTab('health')));
  }
  const cov = v.coverage;
  if (cov && cov.state !== 'none') {
    add('coverage', cov.state === 'complete' ? 'ok' : cov.state === 'checking' ? 'info' : 'warning',
      cov.state === 'complete' ? 'Natural accounts discovered for every month' : cov.state === 'checking' ? 'Discovering natural accounts…' : `Account discovery: ${cov.read.length} of ${cov.months.length} months read`,
      `${num(v.mapping.accounts.length)} natural account(s) under “${v.mapping.parent}”. ${cov.text}`, () => ctx.setTab('health'));
  }
  for (const rule of ['anomaly', 'yoy', 'duplicate', 'large']) {
    const a = alertOf(rule);
    if (a) add(rule, a.severity, a.title, a.detail, () => ctx.openReport(alertSpec(ctx, a)));
  }
  const missing = alertOf('missingCad');
  add('missingCad', missing ? 'warning' : 'ok', missing ? missing.title : 'CAD equivalents complete', missing ? missing.detail : 'Every posted IT line in scope has a CAD equivalent.', () => (missing ? ctx.openReport(alertSpec(ctx, missing)) : ctx.setTab('health')));
  const recon = h.reconciliation.difference !== 0 || !h.categories.reconciled;
  add('load', !v.loadComplete ? 'warning' : recon ? 'critical' : 'ok',
    !v.loadComplete ? 'Data still loading' : recon ? 'Reconciliation difference' : 'Loaded and reconciled',
    !v.loadComplete ? `${h.completeness.loadedMonths} of ${h.completeness.months} fiscal-year months loaded; figures are partial.` : `Line counts match the middleware totals (${num(h.reconciliation.checkedChains)} month chains); natural account groups add back to posted actual${h.categories.reconciled ? '' : ' — CHECK'}.`,
    () => (alertOf('load') ? ctx.openReport(alertSpec(ctx, alertOf('load'))) : ctx.setTab('health')));
  const order = { critical: 0, warning: 1, info: 2, na: 3, ok: 4 };
  items.sort((a, b) => order[a.tone] - order[b.tone]);
  return el('section', { class: 'card panel attention' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('alert', 16), el('span', { text: 'Management Attention & Data Health' })),
      el('p', { class: 'panel-sub', text: `${periodText(v)} · select an item for its evidence` }))),
    el('ul', { class: 'att-list' }, ...items.map(i => el('li', {}, el('button', { type: 'button', class: 'att-item', 'data-rule': i.key, title: 'Open the evidence for this item', onclick: i.onOpen },
      chip(i.tone), el('span', {}, el('strong', { text: i.title }), el('span', { class: 'muted', text: i.detail })), el('span', { class: 'att-go', text: 'Details →' }))))),
    el('div', { class: 'panel-foot' }, el('button', { type: 'button', class: 'link-btn', text: `All alerts and exceptions (${v.alerts.length}) →`, onclick: () => ctx.setTab('alerts') })));
}
// ---------- Natural Account Financial Summary: inline hierarchy ----------
const SUMMARY_TITLE = 'Natural Account Financial Summary';
const L3_STEP = 25, L4_STEP = 10, ROW_BATCH = 150;
const breakdownMemo = new WeakMap();
/** Level 3 of every group by one breakdown (hierarchy.mjs): computed once per view and breakdown, when first needed. */
function summaryBreakdown(ctx, by) {
  const v = ctx.view;
  let memo = breakdownMemo.get(v);
  if (!memo) { memo = new Map(); breakdownMemo.set(v, memo); }
  if (!memo.has(by)) {
    const context = { ...ctx.drillContext(), mapping: v.mapping };
    memo.set(by, { context, groups: breakdownGroups({ groups: naturalGroups(ctx), rows: v.actualRows ?? [], poRows: ctx.state?.poRows ?? [], by, context, commitmentsOf: commitmentsFn(ctx) }) });
  }
  return memo.get(by);
}
const recordsMemo = new WeakMap();
/** Level 4 of one breakdown row or natural account: computed when the row is first expanded or searched. */
const recordsOf = (item, context) => {
  if (!item) return [];
  if (!recordsMemo.has(item)) recordsMemo.set(item, bucketRecords(item, { context }));
  return recordsMemo.get(item);
};
/** .xlsx download of the given sheets (workbook.mjs: numbers stay numbers, text is never a formula). */
async function downloadXlsx(filename, sheets) {
  const bytes = await writeXlsx(sheets);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = el('a', { href: url, download: filename.replace(/[^\w.-]+/g, '-') });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
/**
 * Natural Account Financial Summary in the NetSuite budget-report structure, as an inline tree in one table:
 *   Level 1  the scope parent total (the same figures as the KPI cards)
 *   Level 2  natural account groups
 *   Level 3  each group by natural account (default), vendor, entity, project, transaction type or fiscal month
 *   Level 4  the records: posted transactions (vendor bills, journals, vendor credits, …) and open purchase orders
 * Columns: Budget, Actuals, Hard Commitments, Total Forecast, Budget Available, Budget Available %, Remaining (variance)
 * and Utilization %, with status and View details. Every level shows its own subtotal; children add back to it (see
 * hierarchy.mjs). Rows expand with the chevron (or ArrowRight/ArrowLeft), Expand all / Collapse all, and a figure opens
 * its supporting records. Sortable at every level (children stay under their parent), searchable down to the records,
 * filterable by status, and exportable as CSV or Excel. Rows are built only when expanded and drawn in batches.
 */
function categorySummary(ctx) {
  const v = ctx.view, st = ui.summary;
  // With an entity filter whose budget is held centrally and not allocated to it: the budget-based columns of the
  // parent, group and natural-account rows are the HQ / Consolidated figures, labelled (columns, cells and note);
  // Actuals, Hard Commitments and Total Forecast stay the entity's own.
  // The shared budget rows (budgetRows, entity mode): the summary keeps the entity's own records at every level.
  const summaryRows = budgetRows(ctx, { mode: 'entity' });
  const cons = summaryRows.scope.consolidated ? summaryRows.scope : null;
  const groups = summaryRows.groups;
  const consWords = cons ? cons.words : null;
  // Column headings say HQ / Cons. (spelled out in their tooltip, the note above the table and the export).
  const consLabel = (label, short = false) => (cons ? `${label} (${short ? 'HQ / Cons.' : 'HQ / Consolidated'})` : label);
  const p = v.payments;
  // Over budget when actuals reach the budget or the Total Forecast exceeds it (Budget Available < 0). On the annual
  // basis period utilization is N/A, so the near-limit test uses Budget Available % (under 10%) instead.
  const isNum = x => typeof x === 'number';
  const numOrNull = x => (isNum(x) ? x : null);
  const statusOf = g => (typeof g.budget !== 'number' ? 'Budget N/A' : g.budget === 0 ? (g.actual > 0 ? 'Over budget' : 'Within budget')
    : (isNum(g.utilization) && g.utilization >= 1) || (isNum(g.available) && g.available < 0) ? 'Over budget'
      : isNum(g.utilization) ? (g.utilization >= 0.9 ? 'Near limit' : 'Within budget') : isNum(g.availablePct) && g.availablePct < 0.1 ? 'Near limit' : 'Within budget');
  const statusChip = g => chip(typeof g.budget !== 'number' ? 'na' : statusOf(g) === 'Over budget' ? 'critical' : statusOf(g) === 'Near limit' ? 'warning' : 'ok', statusOf(g));
  const naCell = (title, cls = 'num', loading = false) => el('td', { class: cls + ' na-cell', title, text: loading ? 'Loading…' : 'N/A' });
  // A budget measure: the number, or N/A (Loading…) with the reason as the tooltip.
  const measureCell = (x, fmt, fallback) => (typeof x === 'number' ? el('td', { class: 'num' + (x < 0 ? ' negative' : ''), text: fmt(x) }) : naCell(isNA(x) ? x.reason : fallback, 'num', Boolean(x?.loading)));
  const csvMeasure = (x, f = y => Math.round(y * 100) / 100) => (typeof x === 'number' ? f(x) : x?.loading ? 'Loading…' : NA_LABEL);
  const commitText = c => commitmentDisplay(c.cm, cad, c.status);
  const forecastText = r => (r.forecast === null ? (r.commitments?.status?.state === 'loading' || r.po?.loading ? 'Loading…' : 'N/A')
    : r.forecastLow !== null && r.forecastLow !== undefined && r.forecastLow !== r.forecast ? `${cad(r.forecastLow)} – ${cad(r.forecast)}` : cad(r.forecast));
  // Actuals of a row: null where there is none (a purchase order) or where no line has a CAD equivalent (never zero).
  const cadNa = r => r.lines > 0 && r.missingCad === r.lines;
  const actualOf = r => (r.kind === 'po' || cadNa(r) ? null : numOrNull(r.actual));
  const countOf = r => (Array.isArray(r.accounts) ? r.accounts.length : isNum(r.accounts) ? r.accounts : 1);
  const COLS = [
    { key: 'label', label: 'Natural account', get: r => (r.na ? null : r.dim === 'month' ? r.key : r.tranId ?? r.label) }, // N/A rows last
    { key: 'accounts', label: 'Accounts', get: countOf, num: true },
    { key: 'budget', label: 'Budget', get: r => numOrNull(r.budget), num: true },
    { key: 'actual', label: 'Actuals', get: actualOf, num: true },
    { key: 'commitments', label: 'Hard Commitments', get: r => numOrNull(r.commitments?.cm?.high), num: true },
    { key: 'forecast', label: 'Total Forecast', get: r => numOrNull(r.forecast), num: true },
    { key: 'available', label: 'Budget Available', get: r => numOrNull(r.available), num: true },
    { key: 'availablePct', label: 'Budget Available %', get: r => numOrNull(r.availablePct), num: true },
    { key: 'remaining', label: 'Remaining (variance)', get: r => numOrNull(r.remaining), num: true },
    { key: 'utilization', label: 'Utilization %', get: r => numOrNull(r.utilization), num: true },
    { key: 'status', label: 'Status', get: statusOf }
  ];
  // HQ / Consolidated: the budget-based column headings say so.
  if (cons) for (const c of COLS) if (['budget', 'available', 'availablePct', 'remaining', 'utilization'].includes(c.key)) Object.assign(c, { label: consLabel(c.label, true), title: `${consLabel(c.label)}: all subsidiaries, the budget ${cons.held}; ${consWords.notOwn}.` });
  const compare = (x, y) => {
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    const d = typeof x === 'number' ? x - y : String(x).localeCompare(String(y));
    return st.dir === 'asc' ? d : -d;
  };
  const sortBy = (list, rOf = x => x) => { const col = COLS.find(c => c.key === st.sort) ?? COLS[3]; return [...list].sort((a, b) => compare(col.get(rOf(a)), col.get(rOf(b)))); };
  const b = breakdownOf(st.by);
  const byAccount = b.key === 'account';
  // A group that is itself one natural account (same name) is one row; otherwise its accounts follow, indented.
  const single = g => g.accounts.length === 1 && (g.accounts[0].leaf === g.label || g.accounts[0].name === v.mapping.parent);
  const openAccount = (a, title) => open(ctx, { title, start: [crumb('category', a.category, a.category), crumb('account', a.key, a.label)], path: GROUP_PATH, formula: 'Σ CAD equivalent (ledger sign) of posted GL lines on the natural account.', ...accountEvidence(ctx) });
  const rootForecast = () => ({ forecast: typeof p.position.totalForecast === 'number' ? p.position.totalForecast : null, forecastLow: p.position.totalForecastLow ?? null });
  // The parent row: the scope as a whole, with the same budget measures as the KPI cards (payments position).
  const rootRow = () => ({ ...summaryRows.root, ...rootForecast(), share: null });
  const parentName = v.mapping.parent?.split(' : ').at(-1) ?? 'Scope';
  const summarySpec = () => detailsSpec(ctx, { title: SUMMARY_TITLE, path: GROUP_PATH, ...accountEvidence(ctx),
    formula: 'Per row: Actuals = Σ CAD equivalent (ledger sign) of posted lines on its natural accounts; Hard Commitments = unbilled amount of approved, open POs on them; Total Forecast = Actuals + Hard Commitments; Budget Available = Budget − Total Forecast; Budget Available % = Budget Available ÷ Budget; Remaining (variance) = Budget − Actuals; Utilization = Actuals ÷ Budget. Budget-based columns are N/A while the budget source is unreadable.', explain: [budgetCheckText(v), ...(cons ? [consNoteText()] : [])] });
  // What the HQ / Consolidated columns are, and are not (shown above the table, in the details and in the export).
  function consNoteText() {
    return `HQ / Consolidated budget columns: ${consWords.why}, so ${consWords.ownNa} are ${NA_LABEL}. The Budget, Budget Available, Budget Available %, Remaining and Utilization columns of the parent, group and natural-account rows show the HQ / Consolidated figures: the approved budget ${cons.held} against the actuals and open purchase orders of all subsidiaries (the budget counted once), for the same fiscal year, natural accounts and filters. They are ${consWords.notOwn}. Actuals, Hard Commitments and Total Forecast are “${cons.entity}”’s own.`;
  }
  const commitmentsSpec = slices => ({ ...paymentSpec(ctx, 'commitments'), title: 'Hard Commitments', start: [PAY_START.commitments, ...slices.map(s => ({ pay: 'slice', ...s }))] });
  const openRecord = r => ctx.openTransaction({ transactionId: r.transactionId, tranId: r.tranId, recordType: r.recordType });

  // ----- expansion state (memory only, for this browser tab). null = as the table first appears: the parent and its
  // groups open, so each group shows its natural accounts (a one-account group stays one row) or its breakdown rows.
  const openSet = () => st.open ?? new Set(['root', ...groups.filter(g => !byAccount || !single(g)).map(g => 'g:' + g.key)]);
  const isOpen = id => openSet().has(id);
  const setOpen = (id, on) => { const s = new Set(openSet()); if (on) s.add(id); else s.delete(id); st.open = s; };

  // ----- levels 3 and 4, built on demand
  const bd = () => summaryBreakdown(ctx, b.key);
  const accountBd = () => summaryBreakdown(ctx, 'account');
  const accountItem = (g, a) => accountBd().groups.get(g.key)?.items.find(it => it.key === a.key) ?? null;
  const childrenOf = g => (byAccount
    ? (single(g) ? [] : g.accounts.map(a => ({ type: 'account', id: `a:${g.key}:${a.id}`, r: a, g, item: () => accountItem(g, a) })))
    : (bd().groups.get(g.key)?.items ?? []).map(it => ({ type: 'item', id: `i:${it.id}`, r: it, g, item: () => it })));
  const ctxOf = () => (byAccount ? accountBd() : bd()).context;
  const groupRecords = g => recordsOf(accountItem(g, g.accounts[0]), accountBd().context); // a one-account group, by natural account
  const nodeRecords = n => recordsOf(n.item(), ctxOf());

  // ----- search: groups, accounts, level-3 rows and records; ancestors of a match open, subtotals stay full totals
  const query = () => st.q.trim().toLowerCase();
  let matchMemo = null;
  const matchTree = () => {
    const q = query();
    if (!q) return null;
    const key = `${b.key}\u0000${q}`;
    if (matchMemo?.key === key) return matchMemo.tree;
    const has = t => String(t ?? '').toLowerCase().includes(q);
    const recMatch = r => has(r.label) || has(recordText(r));
    const tree = new Map();
    for (const g of groups) {
      const one = single(g);
      const gSelf = has(g.label) || ((one || !byAccount) && g.accounts.some(a => has(a.label)));
      const entry = { gSelf, any: gSelf, kids: new Map(), records: null };
      if (byAccount && one) {
        entry.records = gSelf ? null : groupRecords(g).filter(recMatch);
        if (entry.records?.length) entry.any = true;
      } else {
        for (const n of childrenOf(g)) {
          const self = gSelf || has(n.r.label);
          const matched = self ? null : nodeRecords(n).filter(recMatch);
          if (self || matched.length) { entry.kids.set(n.id, { self, matched }); entry.any = true; }
        }
      }
      tree.set(g.key, entry);
    }
    matchMemo = { key, tree };
    return tree;
  };
  const visibleGroups = () => {
    const tree = matchTree();
    return sortBy(groups.filter(g => (!tree || tree.get(g.key).any) && (!st.status || statusOf(g) === st.status)));
  };
  const openMatches = () => {
    const tree = matchTree();
    if (!tree) return;
    const s = new Set([...openSet(), 'root']);
    for (const g of groups) {
      const e = tree.get(g.key);
      if (!e.any || e.gSelf) continue;
      s.add('g:' + g.key);
      for (const [id, k] of e.kids) if (!k.self) s.add(id);
    }
    st.open = s;
  };

  // ----- the visible rows, in order (descriptors only; DOM rows are made in batches)
  const sumOf = list => Math.round(list.reduce((t, r) => t + (actualOf(r) ?? 0), 0) * 100) / 100;
  const itemSub = it => [`${num(it.lines)} line${it.lines === 1 ? '' : 's'}`, `${num(it.transactions)} transaction${it.transactions === 1 ? '' : 's'}`,
    it.commitments.cm.total ? `${num(it.commitments.cm.total)} open PO${it.commitments.cm.total === 1 ? '' : 's'}` : null,
    it.missingCad ? `${num(it.missingCad)} without a CAD equivalent (excluded)` : null].filter(Boolean).join(' · ');
  // A record's date, vendor and entity (the dimension of its level-3 row is not repeated).
  const recordSub = r => (r.kind === 'po'
    ? [r.date ? formatDate(r.date) : null, b.dim === 'vendor' ? null : breakdownLabel('vendor', r.vendor), r.status, r.po.low === null ? null : r.po.exact || r.po.low === r.po.high ? 'exact' : 'range (PO split or partly billed)'].filter(Boolean).join(' · ')
    : [r.date ? formatDate(r.date) : null, b.dim === 'vendor' ? null : breakdownLabel('vendor', r.vendor), b.dim === 'subsidiary' ? null : breakdownLabel('subsidiary', r.entity ?? 'Unassigned'),
      r.partial ? `${num(r.lines)} of ${num(r.linesInScope)} lines in this row` : null, r.missingCad ? `${num(r.missingCad)} line(s) without a CAD equivalent` : null].filter(Boolean).join(' · '));
  const pushLevel = (rows, parentId, depth, list, step, hidden, emit) => {
    const limit = st.more[parentId] ?? step;
    list.slice(0, limit).forEach(emit);
    if (list.length > limit) {
      const rest = list.slice(limit).map(x => x.r ?? x);
      rows.push({ kind: 'more', id: `${parentId}|more`, parentId, depth, count: rest.length, actual: sumOf(rest), step, noun: depth === 3 && !byAccount ? b.plural : depth === 3 ? 'natural accounts' : 'records' });
    }
    if (hidden.length) rows.push({ kind: 'hidden', id: `${parentId}|hidden`, parentId, depth, count: hidden.length, actual: sumOf(hidden) });
  };
  const pushRecords = (rows, parentId, depth, all, shown, g) => {
    const list = sortBy(shown);
    const hidden = shown === all ? [] : all.filter(r => !shown.includes(r));
    if (!all.length) { rows.push({ kind: 'empty', id: `${parentId}|empty`, parentId, depth, text: 'No posted lines or open purchase orders in the period.' }); return; }
    pushLevel(rows, parentId, depth, list, L4_STEP, hidden, r => rows.push({ kind: 'record', id: `${parentId}|r:${r.kind}:${r.id}`, parentId, depth, r, g, label: r.label, sub: recordSub(r) }));
  };
  const buildRows = () => {
    const tree = matchTree();
    const list = visibleGroups();
    const rows = [{ kind: 'root', id: 'root', depth: 1, r: rootRow(), label: `${parentName} (parent total)`,
      sub: `${num(groups.length)} natural account group${groups.length === 1 ? '' : 's'}${list.length !== groups.length ? ` · ${num(list.length)} shown (search or status filter)` : ''}`, expandable: groups.length > 0 }];
    if (!isOpen('root')) return { rows, list };
    for (const g of list) {
      const gid = 'g:' + g.key, one = single(g), e = tree?.get(g.key);
      const title = one ? g.accounts[0].label : g.label;
      rows.push({ kind: 'group', id: gid, parentId: 'root', depth: 2, r: g, g, label: title, sub: one ? null : `${g.accounts.length} natural account${g.accounts.length === 1 ? '' : 's'}`, expandable: true });
      if (!isOpen(gid)) continue;
      if (byAccount && one) {
        const all = groupRecords(g);
        pushRecords(rows, gid, 3, all, e && !e.gSelf ? e.records : all, g);
        continue;
      }
      const kids = childrenOf(g);
      const shown = e && !e.gSelf ? kids.filter(n => e.kids.has(n.id)) : kids;
      const hidden = shown === kids ? [] : kids.filter(n => !e.kids.has(n.id)).map(n => n.r);
      if (!kids.length) { rows.push({ kind: 'empty', id: `${gid}|empty`, parentId: gid, depth: 3, text: 'No posted lines or open purchase orders in the period.' }); continue; }
      pushLevel(rows, gid, 3, sortBy(shown, n => n.r), L3_STEP, hidden, n => {
        const r = n.r;
        const expandable = n.type === 'item' || r.lines > 0 || r.commitments.cm.total > 0;
        rows.push({ kind: n.type, id: n.id, parentId: gid, depth: 3, r, g, n, label: r.label, sub: n.type === 'item' ? itemSub(r) : null, expandable });
        if (!expandable || !isOpen(n.id)) return;
        const all = nodeRecords(n), k = e?.kids.get(n.id);
        pushRecords(rows, n.id, 4, all, k && !k.self ? k.matched : all, g);
      });
    }
    return { rows, list };
  };

  // ----- one table row
  const td = (cls, text, title) => el('td', { class: cls, text, title });
  const linkTd = (cls, text, title, act) => el('td', { class: cls }, el('button', { type: 'button', class: 'link-btn cell-link', text, title, 'data-act': act }));
  const budgetStartOf = d => (d.kind === 'root' ? [] : d.kind === 'group' ? [{ bud: 'group', key: d.g.key, label: d.g.label }]
    : d.kind === 'account' ? [{ bud: 'group', key: d.g.key, label: d.g.label }, { bud: 'account', key: d.r.id, label: d.r.label }] : null);
  const measureTds = d => {
    const r = d.r, start = budgetStartOf(d);
    const consTd = (x, fmt) => el('td', { class: 'num cons-cell' + (x < 0 ? ' negative' : '') }, el('button', { type: 'button', class: 'link-btn cell-link', text: fmt(x), 'data-act': 'consolidated',
      title: `HQ / Consolidated (all subsidiaries): the approved budget ${cons.held} against every entity’s actuals and open POs. Not “${cons.entity}”’s allocation (${NA_LABEL}). Open the consolidated Budget Report.` }));
    const bcell = (x, fmt, fallback) => (r.consolidated && isNum(x) ? consTd(x, fmt)
      : isNum(x) && start ? linkTd('num' + (x < 0 ? ' negative' : ''), fmt(x), 'Open the NetSuite budget lines behind this figure', 'budget') : measureCell(x, fmt, fallback));
    const actual = actualOf(r);
    const share = r.share === null || r.share === undefined ? '' : `${pct(r.share, 1)} of posted actuals in scope`;
    const missing = r.missingCad ? ` Excludes ${num(r.missingCad)} line(s) without a CAD equivalent.` : '';
    const drillable = d.kind === 'root' || d.kind === 'group' || r.lines > 0;
    const actualTd = actual === null
      ? (r.kind === 'po' ? td('num muted', '—', 'A purchase order is a commitment, not a posted actual.') : naCell(`No CAD equivalent on ${num(r.missingCad ?? 0)} line(s): N/A, not zero.`))
      : drillable ? linkTd('num' + (actual < 0 ? ' negative' : ''), cad(actual), `${share ? share + '. ' : ''}Open the posted lines behind this figure.${missing}`, 'actual')
        : td('num' + (actual < 0 ? ' negative' : ''), cad(actual), (share || 'No posted lines in the period.') + missing);
    let commitTd;
    if (r.kind === 'transaction') commitTd = td('num muted', '—', 'A posted transaction: not an open purchase-order commitment.');
    else if (r.kind === 'po') {
      const po = r.po;
      const text = po.low === null ? (po.loading ? 'Loading…' : 'N/A') : po.exact || Math.abs(po.high - po.low) < 0.01 ? cad(po.high) : `${cad(po.low)} – ${cad(po.high)}`;
      commitTd = linkTd('num', text, `${po.note || (po.exact ? 'Unbilled amount of the purchase order.' : 'Range: the PO is split across rows or partly billed, so its unbilled amount cannot be attributed exactly.')} Open the purchase order.`, 'record');
    } else {
      const c = commitText(r.commitments);
      commitTd = c.drawable && r.commitments.cm.total > 0 ? linkTd('num', c.text, `${c.status.text} Open the purchase orders behind this figure.`, 'commitments')
        : td(c.drawable ? 'num' : 'num wrap na-cell', c.text, c.status.text);
    }
    return [
      bcell(r.budget, cad, BUDGET_NA.reason), actualTd, commitTd,
      td('num', forecastText(r), 'Total Forecast = Actuals + Hard Commitments (a range where commitments are a range). Open Actuals or Hard Commitments for the records.'),
      bcell(r.available, cad, 'Budget − total forecast: needs the approved budget.'),
      bcell(r.availablePct, x => pct(x, 1), 'Budget available ÷ budget: needs the approved budget.'),
      bcell(r.remaining, cad, 'Budget − actuals: needs the approved budget.'),
      bcell(r.utilization, x => pct(x, 1), 'Actuals ÷ budget: needs the approved budget.')
    ];
  };
  const NCOLS = COLS.length + 1;
  const ROW_CLASS = { root: 'root-row', group: 'clickable group-row', account: 'clickable child-row', item: 'clickable child-row', record: 'clickable record-row' };
  const rowEl = (d, i) => {
    if (d.kind === 'more' || d.kind === 'hidden' || d.kind === 'empty') {
      const label = d.kind === 'empty' ? el('span', { class: 'muted', text: d.text })
        : d.kind === 'hidden' ? el('span', { class: 'muted', text: `${num(d.count)} row${d.count === 1 ? '' : 's'} not matching the search` })
          : el('span', {}, el('button', { type: 'button', class: 'link-btn', 'data-more': 'step', text: `Show ${num(Math.min(d.step, d.count))} more` }), d.count > d.step ? el('button', { type: 'button', class: 'link-btn', 'data-more': 'all', text: `Show all ${num(d.count)}` }) : null,
            el('span', { class: 'muted', text: ` ${num(d.count)} more ${d.noun}` }));
      return el('tr', { class: `tree-row tree-note lvl-${d.depth}`, 'data-i': i, 'data-level': d.depth },
        el('td', { class: 'tree-cell' }, el('div', { class: 'tree-label' }, el('span', { class: 'tree-spacer', 'aria-hidden': 'true' }), label)),
        td('num', ''), td('num', ''),
        d.kind === 'empty' ? td('num', '') : td('num muted', cad(d.actual), 'Subtotal of the rows not shown, so the rows shown and this line add back to the parent.'),
        el('td', { colspan: NCOLS - 4 }));
    }
    const expanded = d.expandable && isOpen(d.id);
    const chevron = d.expandable
      ? el('button', { type: 'button', class: 'tree-toggle', 'aria-expanded': String(expanded), 'aria-label': `${expanded ? 'Collapse' : 'Expand'} ${d.label}`, title: expanded ? 'Collapse' : 'Expand', 'data-toggle': '1' }, icon('chevron', 14))
      : el('span', { class: 'tree-spacer', 'aria-hidden': 'true' });
    const strong = d.kind === 'root' || d.kind === 'group';
    const tr = el('tr', { class: `tree-row lvl-${d.depth} ${ROW_CLASS[d.kind]}`, tabindex: 0, 'data-i': i, 'data-level': d.depth, 'aria-expanded': d.expandable ? String(expanded) : null },
      el('td', { class: 'tree-cell' }, el('div', { class: 'tree-label' }, chevron,
        el('div', { class: 'tree-text' }, strong ? el('strong', { text: d.label }) : el('span', { text: d.label }), d.sub ? el('div', { class: 'muted', text: d.sub }) : null))),
      td('num', num(countOf(d.r))),
      ...measureTds(d),
      d.kind === 'record' ? td('na-cell', 'Budget N/A', BUDGET_NA_BELOW.record)
        : el('td', { title: d.r.consolidated ? 'Status against the HQ / Consolidated budget (all subsidiaries), not an allocation to the filtered entity.' : null }, statusChip(d.r), d.r.consolidated ? el('span', { class: 'cons-tag', text: 'HQ / Cons.' }) : null),
      el('td', {}, el('button', { type: 'button', class: 'link-btn', text: 'View details', 'data-act': 'details' })));
    return tr;
  };

  // ----- what a row and its figures open (View details is the row's own report, as before)
  const sliceOf = d => (d.kind === 'group' ? [{ dim: 'category', key: d.g.key, label: d.g.label }]
    : d.kind === 'account' ? [{ dim: 'category', key: d.g.key, label: d.g.label }, { dim: 'account', key: d.r.key, label: d.r.label }]
      : d.kind === 'item' ? [{ dim: 'category', key: d.g.key, label: d.g.label }, { dim: d.r.dim, key: d.r.key, label: d.r.label }] : []);
  const details = d => {
    if (d.kind === 'root') ctx.openReport(summarySpec());
    else if (d.kind === 'group') openGroup(ctx, d.g, SUMMARY_TITLE);
    else if (d.kind === 'account') openAccount(d.r, SUMMARY_TITLE);
    else if (d.kind === 'item') open(ctx, { title: SUMMARY_TITLE, start: sliceOf(d).map(s => crumb(s.dim, s.key, s.label)), path: GROUP_PATH, formula: `Σ CAD equivalent (ledger sign) of posted GL lines on the group’s natural accounts, ${b.label.toLowerCase()}: ${d.r.label}.`, ...accountEvidence(ctx) });
    else if (d.kind === 'record') openRecord(d.r);
  };
  const act = (d, what) => {
    if (what === 'details' || (what === 'actual' && d.kind !== 'root')) return details(d);
    if (what === 'actual') return open(ctx, { title: `${SUMMARY_TITLE} · Actuals`, path: GROUP_PATH, formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines on every natural account in scope.', ...accountEvidence(ctx) });
    if (what === 'record') return openRecord(d.r);
    if (what === 'commitments') return ctx.openReport(commitmentsSpec(sliceOf(d)));
    if (what === 'budget') return ctx.openReport(budgetDrillSpec(ctx, { start: budgetStartOf(d) ?? [] }));
    if (what === 'consolidated') return ctx.showBudgetHoldingEntity();
  };

  // ----- drawing: the tree's rows in batches as the table scrolls (all rows remain reachable and exportable)
  const body = el('div', { class: 'panel-body' });
  let flat = [], rendered = 0, tbody = null, sentinel = null, observer = null;
  const renderMore = upTo => {
    const end = Math.min(flat.length, Math.max(upTo ?? 0, rendered + ROW_BATCH));
    sentinel?.remove();
    sentinel = null;
    const frag = document.createDocumentFragment();
    for (let i = rendered; i < end; i++) frag.append(rowEl(flat[i], i));
    tbody.append(frag);
    rendered = end;
    if (rendered < flat.length) {
      sentinel = el('tr', { class: 'tree-sentinel' }, el('td', { colspan: NCOLS }, el('span', { class: 'muted', text: `${num(rendered)} of ${num(flat.length)} rows drawn; more are drawn as you scroll. ` }),
        el('button', { type: 'button', class: 'link-btn', text: 'Draw all rows', onclick: () => renderMore(flat.length) })));
      tbody.append(sentinel);
      observer?.observe(sentinel);
    }
  };
  const toggle = d => { setOpen(d.id, !isOpen(d.id)); draw(d.id); };
  const focusRow = i => { if (i >= rendered) renderMore(i + 1); tbody.querySelector(`tr[data-i="${i}"]`)?.focus(); };
  const onClick = e => {
    const tr = e.target.closest('tr[data-i]');
    const d = tr ? flat[Number(tr.dataset.i)] : null;
    if (!d) return;
    const t = e.target.closest('[data-toggle],[data-act],[data-more]');
    if (t?.dataset.toggle) { e.stopPropagation(); toggle(d); return; }
    if (t?.dataset.more) { st.more = { ...st.more, [d.parentId]: t.dataset.more === 'all' ? Infinity : (st.more[d.parentId] ?? d.step) + d.step }; draw(); return; }
    if (t?.dataset.act) { e.stopPropagation(); act(d, t.dataset.act); return; }
    if (e.target.closest('button,a,input,select')) return;
    if (d.kind !== 'more' && d.kind !== 'hidden' && d.kind !== 'empty') details(d);
  };
  const onKey = e => {
    const tr = e.target.closest('tr[data-i]');
    if (!tr || e.target !== tr) return; // keys on buttons inside the row keep their own meaning
    const i = Number(tr.dataset.i), d = flat[i];
    if (!d) return;
    if (e.key === 'Enter') { details(d); return; }
    if (e.key === 'ArrowRight' && d.expandable) { e.preventDefault(); if (!isOpen(d.id)) toggle(d); else focusRow(i + 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (d.expandable && isOpen(d.id)) toggle(d); else if (d.parentId) { const pi = flat.findIndex(x => x.id === d.parentId); if (pi >= 0) focusRow(pi); } }
    else if (e.key === 'ArrowDown' && i + 1 < flat.length) { e.preventDefault(); focusRow(i + 1); }
    else if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); focusRow(i - 1); }
  };
  const captionText = list => {
    const sumActual = Math.round(list.reduce((t, g) => t + g.actual, 0) * 100) / 100;
    const root = rootRow();
    const filtered = list.length !== groups.length;
    const parts = [`Σ groups shown ${cad(sumActual)} · parent actuals ${cad(root.actual)}${filtered ? ' (search or status filter applied)' : Math.abs(sumActual - root.actual) < 0.005 ? ' · reconciled: every posted line counts once, in one account and one group' : ' · CHECK: groups do not add back to the parent'}. Hard commitments per group are exact unless a PO spans groups and is partly billed (then a range).`];
    const memo = breakdownMemo.get(v)?.get(b.key);
    if (memo && !byAccount) {
      const res = list.map(g => [g, memo.groups.get(g.key)]).filter(([, x]) => x);
      const off = res.filter(([, x]) => !x.reconciled).map(([g]) => g.label);
      const dup = res.reduce((t, [, x]) => t + x.duplicates, 0), miss = res.reduce((t, [, x]) => t + x.missingCad, 0), split = res.reduce((t, [, x]) => t + x.splitPos, 0);
      parts.push(off.length ? `CHECK: by ${b.label.toLowerCase()}, ${off.join(', ')} ${off.length === 1 ? 'does' : 'do'} not add back to the group.` : `By ${b.label.toLowerCase()}: the rows of every group add back to its Actuals (${num(res.length)} group${res.length === 1 ? '' : 's'} checked; lines without the ${b.label.toLowerCase()} are an N/A row, never dropped).`);
      if (split) parts.push(`${num(split)} PO${split === 1 ? '' : 's'} span several ${b.plural}: their commitments are shown as low–high ranges per row, never split by the dashboard.`);
      parts.push(`Budget columns are N/A below the natural account: ${BUDGET_NA_BELOW[b.key]}`);
      if (dup) parts.push(`${num(dup)} line(s) read twice were counted once.`);
      if (miss) parts.push(`${num(miss)} line(s) without a CAD equivalent are excluded from Actuals, as in the groups, and flagged on their rows.`);
    }
    if (query()) parts.push('The search hides rows only: every subtotal is the full total of its row, and a muted line gives the subtotal of rows not shown.');
    if (!v.loadComplete) parts.push('Data still loading: figures are partial until every month is read.');
    return parts.join(' ');
  };
  const draw = focusId => {
    const keepScroll = body.querySelector('.table-scroll')?.scrollTop ?? 0;
    const before = rendered;
    const { rows, list } = buildRows();
    flat = rows;
    observer?.disconnect();
    if (!list.length && (query() || st.status)) {
      rendered = 0;
      body.replaceChildren(el('p', { class: 'empty', text: 'No natural account group matches the search or status filter.' }), el('p', { class: 'caption', text: captionText(list) }));
      return;
    }
    const head = el('tr', {}, ...COLS.map(c => el('th', { scope: 'col', class: c.num ? 'num' : '', 'aria-sort': st.sort === c.key ? (st.dir === 'asc' ? 'ascending' : 'descending') : null },
      el('button', { type: 'button', class: 'sort', 'data-dir': st.sort === c.key ? st.dir : null, text: c.key === 'label' ? (byAccount ? 'Natural account' : `Natural account › ${b.label}`) : c.label, title: c.title ?? null,
        onclick: () => { st.dir = st.sort === c.key && st.dir === 'desc' ? 'asc' : 'desc'; st.sort = c.key; draw(); } }))),
    el('th', { scope: 'col', text: 'View details' }));
    tbody = el('tbody', { onclick: onClick, onkeydown: onKey });
    const scroll = el('div', { class: 'table-scroll tall' }, el('table', { class: 'report-table sum-tree' }, el('caption', { class: 'sr', text: `${SUMMARY_TITLE}: parent total, natural account groups, ${byAccount ? 'natural accounts' : b.plural} and records` }), el('thead', {}, head), tbody));
    observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => { if (entries.some(x => x.isIntersecting)) renderMore(); }, { root: scroll, rootMargin: '240px' }) : null;
    rendered = 0;
    const focusIndex = focusId ? flat.findIndex(d => d.id === focusId) : -1;
    renderMore(Math.max(before, ROW_BATCH, focusIndex + 1));
    body.replaceChildren(...(cons ? [el('p', { class: 'cons-note', id: 'summary-cons-note', role: 'note', text: consNoteText() })] : []), scroll, el('p', { class: 'caption', text: captionText(list) }));
    scroll.scrollTop = keepScroll;
    if (focusIndex >= 0) tbody.querySelector(`tr[data-i="${focusIndex}"]`)?.focus({ preventScroll: true });
  };

  // ----- export: the whole tree for the selected breakdown (every level and record), with the search and status filter
  const CSV_HEADERS = ['Level', 'Natural account', 'Accounts', 'Budget', 'Actuals (CAD)', 'Hard Commitments (CAD)', 'Hard Commitments, lower bound (CAD)', 'Total Forecast (CAD)', 'Total Forecast, lower bound (CAD)',
    'Budget Available', 'Budget Available %', 'Remaining (variance)', 'Utilization %', 'Status', 'Commitments data state',
    'Breakdown', 'Tree level', 'Natural account group', 'Record ID', 'Record type', 'Date', 'Vendor', 'Entity', 'Lines', 'Notes'];
  // HQ / Consolidated: the budget-based export columns say so (the same columns, in the same order).
  const exportHeaders = () => (cons ? CSV_HEADERS.map(h => (['Budget', 'Budget Available', 'Budget Available %', 'Remaining (variance)', 'Utilization %'].includes(h) ? consLabel(h) : h)) : CSV_HEADERS);
  const exportRows = () => {
    const out = [];
    const r2 = x => Math.round(x * 100) / 100;
    const tree = matchTree();
    // Numbers stay numbers; an unknown value is written as its state (Loading… or N/A), never as zero.
    const line = (level, depth, name, n, r, g, extra = {}) => {
      const d = r.kind === 'transaction' || r.kind === 'po' ? null : commitText(r.commitments);
      const actual = actualOf(r);
      const cm = r.kind === 'transaction' ? ['—', '—'] : r.kind === 'po' ? (r.po.low === null ? [r.po.loading ? 'Loading…' : NA_LABEL, r.po.loading ? 'Loading…' : NA_LABEL] : [r2(r.po.high), r2(r.po.low)])
        : d.drawable ? [r2(r.commitments.cm.high), r2(r.commitments.cm.low)] : [d.text, d.text];
      out.push([level, name, n, csvMeasure(r.budget), actual === null ? (r.kind === 'po' ? '—' : 'N/A') : r2(actual), ...cm,
        r.forecast === null ? forecastText(r) : r2(r.forecast), r.forecast === null ? forecastText(r) : r2(r.forecastLow ?? r.forecast),
        csvMeasure(r.available), csvMeasure(r.availablePct, y => Math.round(y * 10000) / 100), csvMeasure(r.remaining), csvMeasure(r.utilization, y => Math.round(y * 10000) / 100), r.budget === undefined ? '' : statusOf(r),
        r.kind === 'transaction' ? '' : r.kind === 'po' ? (r.po.low === null ? (r.po.loading ? 'loading' : 'unavailable') : r.po.exact || r.po.low === r.po.high ? 'exact' : 'range') : d.status.state,
        b.label, depth, g?.label ?? '', extra.id ?? '', extra.type ?? '', extra.date ?? '', extra.vendor ?? '', extra.entity ?? '', extra.lines ?? '', extra.note ?? '']);
    };
    const recordLine = (r, g) => line('Record', 4, r.label, r.accounts, r, g, { id: r.tranId, type: r.type, date: r.date ?? '', vendor: breakdownLabel('vendor', r.vendor), entity: breakdownLabel('subsidiary', r.entity ?? 'Unassigned'), lines: r.lines,
      note: [r.partial ? `${r.lines} of ${r.linesInScope} lines of this transaction fall in this row` : null, r.missingCad ? `${r.missingCad} line(s) without a CAD equivalent` : null, r.po?.note || null].filter(Boolean).join('; ') });
    line('Parent', 1, v.mapping.parent, v.mapping.accounts.length, rootRow(), null);
    for (const g of visibleGroups()) {
      const e = tree?.get(g.key);
      line('Group', 2, g.label, g.accounts.length, g, g);
      if (byAccount && single(g)) { for (const r of sortBy(e && !e.gSelf ? e.records : groupRecords(g))) recordLine(r, g); continue; }
      for (const n of sortBy(childrenOf(g).filter(n => !e || e.gSelf || e.kids.has(n.id)), x => x.r)) {
        const r = n.r, k = e?.kids.get(n.id);
        line(byAccount ? 'Natural account' : b.label, 3, r.label, byAccount ? 1 : r.accounts, r, g, n.type === 'item' ? { lines: r.lines, note: r.missingCad ? `${r.missingCad} line(s) without a CAD equivalent (excluded)` : '' } : {});
        for (const rec of sortBy(k && !k.self ? k.matched : nodeRecords(n))) recordLine(rec, g);
      }
    }
    return out;
  };
  const fileBase = () => `ni-mit-it-category-summary-${b.key}-${v.today}`;
  const exportCsv = () => downloadCsv(`${fileBase()}.csv`, exportHeaders(), exportRows());
  const exportExcel = () => downloadXlsx(`${fileBase()}.xlsx`, [
    { name: 'Summary', rows: [exportHeaders(), ...exportRows()] },
    { name: 'Scope', rows: [['Field', 'Value'], ['Report', SUMMARY_TITLE], ['Period', periodText(v)], ['Parent', v.mapping.parent ?? ''], ['Level 3 breakdown', b.label], ['Search', st.q.trim() || '—'], ['Status filter', st.status || 'All statuses'],
      ['Data', v.loadComplete ? 'All months loaded' : 'Still loading: figures are partial'], ['Budget', cons ? consNoteText() : v.budget?.state === 'ok' ? 'Authorised NetSuite budget lines, per natural account' : NA_LABEL],
      ['Budget below the natural account', byAccount ? BUDGET_NA_BELOW.record : BUDGET_NA_BELOW[b.key]], ['Unavailable values', 'Written as N/A or Loading…, never as zero; — means not applicable (a purchase order has no actuals, a posted transaction no open commitment).'],
      ['Commitments', 'Exact where a row holds all of a PO’s open lines; otherwise the low–high range is kept (lower-bound columns).'], ['Generated', dateTime(new Date())]] }
  ]);

  // ----- tools
  const search = el('input', { type: 'search', class: 'input', placeholder: 'Search groups, accounts, vendors, records…', 'aria-label': 'Search natural account groups, accounts, breakdown rows and records', value: st.q });
  let searchTimer = null;
  search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { st.q = search.value; openMatches(); draw(); }, 160); });
  const status = el('select', { class: 'input', 'aria-label': 'Filter by status' }, ...[['', 'All statuses'], ['Budget N/A', 'Budget N/A'], ['Over budget', 'Over budget'], ['Near limit', 'Near limit (90–99% used; annual basis: under 10% available)'], ['Within budget', 'Within budget']].map(([value, text]) => el('option', { value, text })));
  status.value = st.status;
  status.addEventListener('change', () => { st.status = status.value; draw(); });
  const breakdown = el('select', { class: 'input', 'data-tree': 'breakdown', 'aria-label': 'Level 3 breakdown: break each natural account group down by', title: 'Level 3: break each natural account group down by this dimension' },
    ...BREAKDOWNS.map(x => el('option', { value: x.key, text: `By ${x.label.toLowerCase()}` })));
  breakdown.value = b.key;
  breakdown.addEventListener('change', () => {
    st.by = breakdown.value;
    st.more = {};
    const next = categorySummary(ctx);
    body.parentElement?.replaceWith(next);
    next.querySelector('select[data-tree="breakdown"]')?.focus();
  });
  const expandAll = () => {
    const s = new Set(['root']);
    for (const g of groups) { s.add('g:' + g.key); for (const n of childrenOf(g)) s.add(n.id); }
    st.open = s;
    draw();
  };
  const collapseAll = () => { st.open = new Set(['root']); st.more = {}; draw(); };
  draw();
  return el('section', { class: 'card panel', id: 'panel-category-summary' },
    el('div', { class: 'panel-head' },
      el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('table', 16), el('span', { text: SUMMARY_TITLE })),
        el('p', { class: 'panel-sub', text: `${periodText(v)} · NetSuite parent “${v.mapping.parent}” → groups → ${byAccount ? 'natural accounts' : b.plural} → records · responds to year, period, entity and currency filters · ${cons ? `budget columns HQ / Consolidated (all subsidiaries; budget ${cons.held}): ${consWords.why}` : v.budget?.state === 'ok' ? `budget from the authorised budget lines (matched by natural account, period, entity, currency and version)${budgetHeld(v.budget) ? ` · ${budgetHeld(v.budget)}` : ''}` : `budget columns N/A: ${(isNA(p.position.budget) ? p.position.budget.reason : 'budget not matched').replace(/\.$/, '')}`}` })),
      el('div', { class: 'panel-tools' },
        el('button', { type: 'button', class: 'tool', title: 'Export this table as CSV (every level and record for the selected breakdown)', 'aria-label': 'Export Natural Account Financial Summary as CSV', onclick: exportCsv }, icon('download', 14), el('span', { class: 'tool-label', text: 'Export' })),
        el('button', { type: 'button', class: 'tool', title: 'Export this table as Excel (every level and record for the selected breakdown)', 'aria-label': 'Export Natural Account Financial Summary as Excel', onclick: exportExcel }, icon('download', 14), el('span', { class: 'tool-label', text: 'Excel' })),
        el('button', { type: 'button', class: 'tool details-btn', title: 'View details', onclick: () => ctx.openReport(summarySpec()) }, icon('info', 14), el('span', { text: 'View details' })))),
    el('div', { class: 'sum-tools' }, search, status, breakdown,
      el('button', { type: 'button', class: 'tool', 'data-tree': 'expand', title: 'Expand every group and level-3 row (records are drawn as you scroll)', onclick: expandAll }, el('span', { text: 'Expand all' })),
      el('button', { type: 'button', class: 'tool', 'data-tree': 'collapse', title: 'Collapse to the parent and its groups', onclick: collapseAll }, el('span', { text: 'Collapse all' }))),
    body);
}
/**
 * The line under the KPI cards that reconciles them: Actuals + Hard Commitments = Total Forecast, at the bound the
 * cards show (upper) and at the lower bound, with the source of any difference between the bounds.
 */
export function forecastReconciliation(v) {
  const p = v.payments;
  if (!p) return null;
  const c = p.commitments, pos = p.position, a = typeof v.actual.cad === 'number' ? v.actual.cad : null;
  const cs = p.commitmentStatus;
  if (a === null || typeof pos.totalForecast !== 'number' || c.high === null) {
    return { state: cs.state === 'loading' || (a === null && !v.loadComplete) ? 'loading' : cs.state === 'error' ? 'error' : 'unavailable', text: `Total Forecast = Actuals + Hard Commitments: ${cs.state === 'loading' ? 'waiting for the open purchase orders' : cs.text}` };
  }
  const r2 = x => Math.round(x * 100) / 100;
  const agrees = Math.abs(r2(a + c.high) - pos.totalForecast) < 0.005;
  const mixed = c.boundedCount - (c.unreadableCount ?? 0);
  const parts = [`Actuals ${cad(a)} + Hard Commitments ${cad(c.high)}${c.range ? ' (upper bound)' : ''} = Total Forecast ${cad(pos.totalForecast)}${agrees ? ' ✓' : ` — differs by ${cad(r2(a + c.high - pos.totalForecast))}`}.`];
  if (c.range) parts.push(`At the lower bound: ${cad(a)} + ${cad(c.low)} = ${cad(r2(a + c.low))}. The ${cad(c.range)} between the bounds comes from ${[mixed ? `${mixed} PO${mixed === 1 ? '' : 's'} mixing IT and other lines that ${mixed === 1 ? 'is' : 'are'} partly billed (billed amounts per line are not exposed)` : null, c.unreadableCount ? `${c.unreadableCount} PO${c.unreadableCount === 1 ? '' : 's'} the middleware would not return after retries (bounded by ${c.unreadableCount === 1 ? 'its' : 'their'} open IT lines)` : null].filter(Boolean).join(' and ')}.`);
  if (c.unresolved) parts.push(`${c.unresolved} open PO${c.unresolved === 1 ? '' : 's'} not in either figure (${cs.text})`);
  // Complete only when the arithmetic agrees and every input is complete; a bounded PO is complete (its range is shown).
  const state = !agrees ? 'error' : cs.state === 'partial' || !v.loadComplete ? 'partial' : 'complete';
  if (!v.loadComplete) parts.push('Actuals are still loading.');
  return { state, text: parts.join(' '), agrees, actual: a, high: c.high, low: c.low, range: c.range ?? 0 };
}
/**
 * The approved-budget line under the KPI cards: lines read of the lines NetSuite states (with progress while loading),
 * the budget records read and whether they reconcile, the scope check, and why a budget figure is N/A. When the budget
 * is held as annual lines and the period is shorter, it offers the full fiscal year (the dashboard never phases).
 */
export function budgetStatusLine(ctx, { id = 'budget-status', annual = false } = {}) {
  const b = ctx.budgetSource?.();
  // annual: the full-year budget of the selected fiscal year (Annual Budget Reference, Budget Report), whatever the period.
  const a = annual ? ctx.view.annual : null;
  const r = a ? a.result : ctx.view.budget;
  if (!b) return null;
  const records = (b.budgets ?? []).map(x => `${x.financialYear ?? x.name ?? 'budget ' + x.budgetId}${x.version ? ' · ' + x.version : ''}`);
  let state, text, action = null;
  if (b.state === 'loading') {
    state = 'loading';
    text = `Approved budget: loading — ${budgetProgressText(b) ?? 'reading the budget records'}.`;
  } else if (b.state === 'error') {
    state = budgetLoadState(b);
    text = `Approved budget: ${NA_LABEL}. ${b.error}`;
  } else if (!b.complete) {
    state = 'partial';
    text = `Approved budget: ${NA_LABEL} — read incompletely (${num(b.received)} of ${b.total === null ? '?' : num(b.total)} lines). ${b.problems?.[0] ?? ''} A partial budget is not shown; the incomplete read was not kept.`;
  } else {
    const reconciled = (b.budgets ?? []).every(x => x.reconciled !== false);
    const read = `${num(b.received)} of ${num(b.total)} budget lines read (${num(b.pages)} page${b.pages === 1 ? '' : 's'}${b.retries ? `, ${b.retries} retried` : ''})${records.length ? ` from ${records.join(', ')}` : ''}${b.budgets?.length ? reconciled ? ' · line totals reconcile to the NetSuite budget records ✓' : ' · line totals do not reconcile' : ''}`;
    const rc = r?.reconciliation;
    const scope = rc ? ` · ${num(rc.matched)} line${rc.matched === 1 ? '' : 's'} on the scope’s natural accounts${rc.lines ? `, ${num(rc.lines)} counted once for ${a ? 'the fiscal year' : 'this period'} (Σ accounts = Σ lines ${rc.ok ? '✓' : '✗'})` : ''}` : '';
    const total = r?.total;
    const annualBasis = Boolean(a) || ctx.view.budgetBasis === 'annual';
    state = typeof total === 'number' ? 'complete' : total?.loading ? 'loading' : 'unavailable';
    text = `Approved budget: ${read}${scope}.${annualBasis && typeof total === 'number' ? ` Shown as the full-year budget (annual basis): NetSuite holds it as one amount per natural account for ${yearSpan(ctx.view)}, compared with ${a ? 'fiscal year to date' : ctx.view.range.label.toLowerCase()} actuals and never phased.` : typeof total === 'number' ? '' : ` Budget ${NA_LABEL} for ${a ? 'the full fiscal year' : 'this view'}: ${total?.reason ?? ''}`}${typeof total === 'number' && budgetSourceText(r) ? ' ' + budgetSourceText(r) : ''}`;
    const full = !annualBasis && r?.spans?.length === 1 && ctx.state?.period !== 'full' && ctx.setPeriod;
    if (full) action = el('button', { type: 'button', class: 'link-btn', id: id + '-full', text: 'Show the full fiscal year', title: `The approved budget is held for ${r.spans[0].from} – ${r.spans[0].to}; the full fiscal year contains it.`, onclick: () => ctx.setPeriod('full') });
    // The budget is held at another entity and is not verified as the filtered entity's own: compare it on its own scope.
    // Only where the HQ-held budget notice (with its own link to the source budget) is not already shown.
    if (r?.entity?.state === 'not-applicable' && ctx.state?.filters?.subsidiary && ctx.setFilter && !otherEntityBudgetForView(ctx)) {
      action = el('button', { type: 'button', class: 'link-btn', id: id + '-all', text: 'Compare on All subsidiaries (the budget’s own scope)', title: 'Clears the entity filter: the whole approved budget, counted once, against every entity it covers.', onclick: () => ctx.setFilter('subsidiary', '') });
    }
  }
  return el('p', { class: 'caption budget-status', id, 'data-state': state }, stateChip(state, state === 'complete' ? 'budget read' : ''), el('span', { text: ' ' + text + ' ' }), action);
}
/**
 * Annual Budget Reference: the selected fiscal year's full-year approved budget against the actuals posted in the year to
 * date and the open purchase orders (the Full fiscal year view, same rules), whatever the reporting period. Remaining
 * annual budget = budget − actuals; Budget Available = budget − (actuals + hard commitments). Each figure opens its
 * source: the budget lines, the posted GL lines, or the open purchase orders. Never a phased or pro-rated budget.
 */
/** The real approved annual budget may be held centrally rather than on the selected subsidiary. */
function otherEntityBudgetForView(ctx) {
  const v = ctx.view, annual = v.annual;
  if (!annual) return null;
  // The verified budget-to-entity mapping decides first: a budget confirmed as the entity's own (or applied to it in
  // full), or a mapping still being verified, is not shown as a reference to another entity's budget.
  // Finance-confirmed mappings (applied, or not reconciling) decide too: their reason is shown instead.
  if (['own', 'applied', 'attributed', 'verifying', 'finance', 'finance-blocked'].includes(annual.result?.entity?.state)) return null;
  return otherEntityBudgetReference(ctx.budgetSource?.(), {
    accounts: annual.view.mapping.accounts, range: annual.view.range,
    filters: ctx.state.filters, version: ctx.budgetVersion?.(), root: annual.view.mapping.parent
  });
}
/**
 * The HQ / Consolidated card (budget.mjs consolidatedBudgetKpi) for an entity filter whose approved budget is held
 * centrally with no allocation to the entity (app.mjs consolidatedOf), or null. The Overview uses it where the period's
 * window is the fiscal year's (Year to date or the full year), as All subsidiaries does; the Budget Report (anyPeriod) is
 * always on the annual basis. The figure is the consolidated calculation (whole budget − every entity's Total Forecast).
 */
const consStatusMemo = new WeakMap();
function consolidatedCard(ctx, card, id, { anyPeriod = false } = {}) {
  // The shared resolution (budget-scope.mjs): the Overview on its own position; the Budget Report (anyPeriod) on the annual one.
  const scope = resolveBudgetScope(ctx.view, anyPeriod ? { anyPeriod, position: ctx.view.annual?.position } : {});
  const cons = scope.cons;
  if (!scope.consolidated || !BUDGET_SIDE.includes(id)) return null;
  if (!consStatusMemo.has(cons)) consStatusMemo.set(cons, cons.payments ? Object.fromEntries(paymentKpis(cons.payments).map(k => [k.id, k.status])) : {});
  const out = consolidatedBudgetKpi(card, { id, consolidated: cons, entity: cons.entity ?? ctx.state?.filters?.subsidiary, status: consStatusMemo.get(cons)[id] ?? null });
  return out === card ? null : out;
}
/** An independently labelled reference: never used to calculate selected-entity availability. */
function otherEntityBudgetNotice(ctx, id) {
  const ref = otherEntityBudgetForView(ctx);
  if (!ref) return null;
  const isHq = /global|consolidat|head.?office|\bhq\b/i.test(ref.holder);
  return el('section', { class: 'card hq-budget-notice', id, role: 'note' },
    el('div', { class: 'hq-budget-copy' },
      el('strong', { text: (isHq ? 'HQ-held approved budget' : 'Other-entity approved budget') + ' — ' + ref.holder }),
      el('p', { text: 'Selected entity: ' + ref.selectedEntity + '. NetSuite holds this budget under ' + ref.holder + ', not as a separate allocation to ' + ref.selectedEntity + '. The selected entity’s actuals and commitments remain filtered. Where the consolidated balance is calculated, the budget cards show it labelled HQ / Consolidated: this budget against the Total Forecast of all subsidiaries, never ' + ref.selectedEntity + '’s figure. ' + ref.selectedEntity + '’s own Budget Available and Budget Available % remain N/A until an approved allocation exists.' }),
      el('span', { class: 'muted', text: fyLabel(ctx.view.fy) + ' · full-year source reference · ' + num(ref.lineCount) + ' budget lines' + (ref.version ? ' · ' + ref.version : '') })),
    el('div', { class: 'hq-budget-side' },
      el('strong', { class: 'hq-budget-amount', text: cad(ref.amount) }),
      el('span', { class: 'muted', text: 'Annual reference · CAD · not a ' + ref.selectedEntity + ' allocation' }),
      el('button', { type: 'button', class: 'btn ghost small', text: 'Open source budget (All subsidiaries) →', onclick: () => ctx.showBudgetHoldingEntity() })));
}

export function annualReferencePanel(ctx) {
  const v = ctx.view, a = v.annual;
  if (!a) return null;
  const pos = a.position;
  const kp = Object.fromEntries(paymentKpis(a.payments).map(k => [k.id, k]));
  const actualsSpan = `${formatDate(a.view.range.from)} – ${formatDate(a.actualsTo)}`;
  const drill = () => ctx.openReport(budgetDrillSpec(ctx, { title: 'Annual Budget Reference' }));
  // The entity's own budget unavailable (held centrally, not allocated to it): the budget-based tiles show the
  // HQ / Consolidated figures, labelled, as the cards above do; the actuals and commitments tiles stay the entity's.
  // The same for the only holder without IT postings or open POs of its own: its own budget stays, its N/A balances
  // (no Total Forecast of its own) show the HQ / Consolidated ones.
  const scope = resolveBudgetScope(v, { anyPeriod: true, position: pos });
  const cons = scope.consolidated ? scope.cons : null;
  const consDrill = () => ctx.showBudgetHoldingEntity();
  const tileWords = cons ? scope.words.tile : '';
  const ct = (id, label, own, basis, open) => (cons && isNA(own) && !own.loading && (typeof cons[id] === 'number' || cons[id]?.loading)
    ? { id, label: `${label} · HQ / Consolidated`, value: cons[id], basis: `${basis} · ${tileWords}`, open: consDrill, consolidated: true }
    : { id, label, value: own, basis, open });
  const items = [
    ct('budget', 'Full-year approved budget', kp.budget.value, `${yearSpan(v)} · not phased`, drill),
    { id: 'actual', label: 'Actuals to date', value: kp.actual.value, basis: `posted ${actualsSpan}`, open: () => ctx.openReport(detailsSpec(ctx, { title: 'Actuals to date (annual basis)', supporting: a.view.actualRows, compare: null, scope: `${fyLabel(v.fy)} · ${actualsSpan} (fiscal year to date)`, path: GROUP_PATH, formula: 'Σ CAD equivalent (ledger sign) of posted GL lines on the natural accounts in scope, dated in the fiscal year to date.' })) },
    { id: 'commitments', label: 'Hard Commitments', value: kp.commitments.value, basis: kp.commitments && a.payments?.commitments?.fyRestricted ? `open POs of ${fyLabel(v.fy)} at ${formatDate(v.today)}` : `open POs at ${formatDate(v.today)}`, open: () => ctx.openReport(paymentSpec(ctx, 'commitments')) },
    { id: 'totalForecast', label: 'Total Forecast', value: kp.totalForecast.value, basis: 'actuals to date + open POs', open: drill },
    ct('remaining', 'Remaining annual budget', pos.remaining, 'full-year budget − actuals to date', drill),
    ct('available', 'Budget Available (annual)', pos.available, 'full-year budget − Total Forecast', drill),
    { ...ct('availablePct', 'Budget Available % (annual)', pos.availablePct, 'Budget Available ÷ full-year budget', drill), pct: true }
  ];
  const valueText = i => (typeof i.value === 'number' ? (i.pct ? pct(i.value, 1) : cad(i.value)) : i.value?.loading ? 'Loading…' : NA_LABEL);
  const state = isNA(pos.budget) ? (pos.budget.loading ? 'loading' : cons ? 'partial' : 'unavailable') : kp.totalForecast.status?.state === 'complete' && kp.actual.status?.state === 'complete' ? 'complete' : kp.totalForecast.status?.state === 'loading' ? 'loading' : 'partial';
  const tiles = () => el('div', { class: 'report-strip annual-strip' }, ...items.map(i => {
    const over = (i.id === 'available' || i.id === 'availablePct' || i.id === 'remaining') && typeof i.value === 'number' && i.value < 0;
    const tile = el('button', { type: 'button', class: 'strip-item strip-link' + (typeof i.value === 'number' && i.value < 0 ? ' negative' : '') + (i.consolidated ? ' cons-cell' : ''), 'data-annual': i.id, 'data-over': over ? 'true' : null, 'data-scope': i.consolidated ? 'consolidated' : null, title: isNA(i.value) ? i.value.reason : `${i.label}: ${valueText(i)}${over ? ' — over budget' : ''} — open its source` , onclick: i.open },
      el('span', { class: 'kpi-label', text: i.label }), el('strong', { text: valueText(i) }), over ? overBudgetChip() : null, el('span', { class: 'muted', text: i.basis }));
    return tile;
  }));
  const allocation = () => {
    if (typeof pos.budget !== 'number') return el('p', { class: 'na-reason', text: `${cons ? `Full-year approved budget of “${cons.entity}” (local allocation)` : 'Full-year approved budget'}: ${NA_LABEL}. ${pos.budget?.reason ?? ''}${pos.budget?.needs ? ' ' + pos.budget.needs : ''}${cons ? ' The tiles marked HQ / Consolidated are the consolidated balances of all subsidiaries, not an allocation to this entity.' : ''}` });
    const act = typeof kp.actual.value === 'number' ? kp.actual.value : null, com = typeof kp.commitments.value === 'number' ? kp.commitments.value : null;
    const over = typeof pos.available === 'number' && pos.available < 0;
    return allocationBar({ format: C, segments: [
      { label: 'Actuals to date', value: act, color: COLORS.CARMINE, onSelect: items[1].open },
      { label: 'Hard Commitments', value: com, color: '#257de0', onSelect: items[2].open },
      { label: over ? 'Budget Available (overspent: not drawn)' : 'Budget Available', value: typeof pos.available === 'number' ? pos.available : null, color: '#00b894', onSelect: drill }],
      naSegments: typeof pos.available === 'number' ? [] : [{ label: 'Budget Available', reason: pos.available?.reason ?? '' }],
      caption: `Share of the full-year approved budget ${cad(pos.budget)}${over ? `; Total Forecast exceeds it by ${cad(-pos.available)}` : ''}. Nothing is phased: the budget is compared with what has been posted and committed so far.` });
  };
  return panel(ctx, {
    id: 'annual-budget', icon: 'budget', title: `Annual Budget Reference — ${fyLabel(v.fy)} full fiscal year`,
    subtitle: `Full-year approved budget (${formatDate(a.from)} – ${formatDate(a.to)}${budgetNames(a.result) ? ` · ${budgetNames(a.result)}` : ''}) against actuals posted ${actualsSpan} and open purchase orders · a different basis from the ${v.range.label.toLowerCase()} cards above where they differ · select a figure for its source`,
    chart: () => el('div', { class: 'annual-ref', 'data-state': state }, tiles(), allocation()),
    table: () => ({ headers: ['Measure', 'Basis', 'CAD', 'Status'], numeric: [2],
      rows: items.map(i => Object.assign([i.label, i.basis, typeof i.value === 'number' ? { text: valueText(i), value: i.value } : { text: valueText(i), value: null, title: i.value?.reason ?? '' },
        typeof i.value === 'number' ? 'Complete' : i.value?.loading ? 'Loading' : `N/A: ${i.value?.reason ?? ''}`], { i })), onRow: cells => cells.i.open() }),
    trend: (c, body) => {
      const s = a.view.series;
      // The resolved full-year budget (the entity's own, or HQ / Consolidated, labelled), drawn as a level: never phased.
      const level = typeof pos.budget === 'number' ? pos.budget : cons && typeof cons.budget === 'number' ? cons.budget : null;
      const budgetLine = s.map(() => level);
      return lineChart({ width: body.clientWidth, labels: s.map(p => monthShort(p.month)), format: C,
        series: [{ name: cons ? `Cumulative actuals to date (“${scope.entity}”)` : 'Cumulative actuals to date', color: BUDGET_COLORS.actual, values: s.map(p => p.cumulative) },
          { name: `Full-year approved budget${cons && typeof pos.budget !== 'number' ? ` (${HQ_LABEL}, all subsidiaries)` : ''} (a level, not phased)`, color: BUDGET_COLORS.budget, values: budgetLine, dashed: true }],
        naSeries: level !== null ? [] : ['Full-year approved budget — N/A'], onSelect: i => openMonth(c, s[i].month, 'Cumulative actuals against the full-year budget') });
    },
    details: () => budgetDrillSpec(ctx, { title: 'Annual Budget Reference' }),
    footer: () => el('div', { class: 'panel-foot' }, budgetStatusLine(ctx, { annual: true }),
      el('a', { class: 'link-btn', href: '#budgetreport', id: 'open-budget-report', text: 'Open the Budget Report →' }))
  });
}
export function renderOverview(root, ctx) {
  const v = ctx.view;
  const sparkValues = v.series.filter(p => !p.future).map(p => p.cad);
  const cards = primaryKpis(ctx).map(k => kpiCard(k, { spark: k.id === 'actual' ? sparkline(sparkValues) : null,
    // On a missing subsidiary allocation, navigate to the accurately scoped consolidated
    // report rather than an empty local drill-down. Never change the entity's value.
    onDetails: () => k.reference || k.hqBalanceLink ? ctx.showBudgetHoldingEntity() : ctx.openReport(primarySpec(ctx, k)),
    detailsLabel: k.detailsLabel
  }));
  const recon = forecastReconciliation(v);
  root.replaceChildren(
    el('div', { class: 'kpi-grid six' }, ...cards),
    otherEntityBudgetNotice(ctx, 'hq-budget-overview'),
    v.priorFy?.state === 'notLoaded' || v.priorFy?.state === 'loading' ? priorControl(ctx, { compact: true }) : null,
    recon ? el('p', { class: 'caption forecast-recon', id: 'forecast-recon' }, stateChip(recon.state, recon.agrees ? 'reconciled' : recon.state === 'error' ? 'does not reconcile' : ''), el('span', { text: ' ' + recon.text })) : null,
    annualReferencePanel(ctx),
    el('div', { class: 'row two-one stretch' }, groupBudgetPanel(ctx), attentionPanel(ctx)),
    el('div', { class: 'row two stretch' }, monthlyTrendPanel(ctx), cumulativePanel(ctx)),
    el('div', { class: 'row two stretch' }, heatPanel(ctx), vendorPanel(ctx, 'pareto')),
    categorySummary(ctx));
}

// ---------- IT Budget & Payment Monitoring ----------
/** Outstanding commitment cell: exact, a low–high range, or loading. */
const commitCell = (cm, st) => { const d = commitmentDisplay(cm, cad, st); return { text: d.text, value: d.value, title: d.status.text }; };
/** A budget measure as a table cell: the number, or Loading… / N/A with the reason (never zero for a missing budget). */
const measure = (x, fmt = cad) => (typeof x === 'number' ? { text: fmt(x), value: x } : { text: x?.loading ? 'Loading…' : NA_LABEL, value: null, title: isNA(x) ? x.reason : '' });
const PAY_COLORS = { paid: '#257de0', unpaid: '#9D2130', other: '#6a4ce2', commitments: '#f2a600', available: '#00b894', unknown: '#8a9bab' };
const PAY_START = {
  paid: { pay: 'invoices', key: 'paid', label: 'Paid / Settled' },
  unpaid: { pay: 'invoices', key: 'outstanding', label: 'Unpaid balance' },
  inProcess: { pay: 'invoices', key: 'inProcess', label: 'Payment in Process' },
  overdue: { pay: 'invoices', key: 'overdue', label: 'Overdue' },
  partial: { pay: 'invoices', key: 'partial', label: 'Partially Paid' },
  unpaidOnly: { pay: 'invoices', key: 'unpaid', label: 'Unpaid (no payment yet)' },
  hold: { pay: 'invoices', key: 'hold', label: 'On payment hold' },
  unknown: { pay: 'invoices', key: 'unknown', label: 'Settlement not loaded' },
  invoices: { pay: 'invoices', key: 'all', label: 'All posted IT vendor bills' },
  commitments: { pay: 'commitments', key: 'outstanding', label: 'Outstanding PO commitments' },
  journals: { pay: 'documents', key: 'journals', label: 'Related journal entries' },
  credits: { pay: 'documents', key: 'credits', label: 'Vendor credits' },
  other: { pay: 'documents', key: 'other', label: 'Other posted documents' },
  pending: { pay: 'documents', key: 'pending', label: 'Awaiting approval' }
};
function paymentExplain(p, id) {
  const reason = p?.position.budget?.reason ?? BUDGET_NA.reason;
  const needsBudget = `Approved budget: ${NA_LABEL}. ${reason}`;
  const base = {
    budget: [needsBudget, /HTTP 40[13]|budget:read/.test(reason) ? 'This is a technical source-access limitation, not a zero budget. The dashboard does not expand its own access: the middleware owner would grant the read-only budget:read scope.'
      : 'Not a zero budget: the approved budget lines were read, but they cannot be stated for this period or filter, for the reason above. The dashboard never phases, allocates or partially totals a budget.',
      'Budget transactions in the transaction feed are listed in Budget vs. Actual › Budget & Payments but never used as the approved budget without Finance confirmation. A loaded planning workbook appears only as an unverified planning reference.'],
    actual: ['Posted actuals = paid vendor bills + unpaid vendor bills + vendor credits + journal entries + other posted documents. The reconciliation below shows the components adding back to the KPI.',
      'A cash payment is not expenditure: the expense posts when the bill or journal posts, and the payment only settles the payable. Payments are therefore never added to actuals.'],
    paid: ['“Paid In Full” is NetSuite’s own bill status. For bills still open, amount paid and amount unpaid come from the bill itself (read-only GET of the source document).', 'A partly paid bill’s IT share is allocated pro-rata, because NetSuite applies payments to whole bills, not to GL lines; such bills are labelled “Pro-rata”.'],
    unpaid: ['Unpaid = the IT share of each posted bill’s amount unpaid. Payments in process are part of this figure, not an addition to it.', 'Bills still awaiting approval are not posted and are not payable; they are listed separately, with their due dates.'],
    inProcess: ['Payments entered against a bill but not yet posted (NetSuite: amount paid by unposted payments), capped at the unpaid balance. A subset of unpaid posted invoices, never a separate deduction.', `Scheduled for payment: ${NA_LABEL}. ${SCHEDULED_NA.reason}`],
    commitments: ['Approved, open purchase orders (pending receipt, partially received, pending billing) contribute their unbilled amount. POs awaiting approval are not commitments; fully billed, closed and rejected POs carry none.',
      'Partially received or partly billed POs: the unbilled amount is read from the PO. Where a PO also has non-IT lines and is partly billed, the IT share can only be bounded, because billed and received quantities per line are not exposed; the lower bound is used in the allocation and the range is shown.',
      'No double counting: a billed amount leaves the PO’s unbilled balance when the bill posts and enters actuals, so each dollar is in one place only.'],
    remaining: [needsBudget, 'Outstanding commitments are not deducted here; they are deducted in Available Budget.'],
    available: [needsBudget, 'Paid, unpaid and in-process amounts are already inside posted actuals and are not deducted again.'],
    utilization: [needsBudget],
    overdue: ['Overdue = a posted bill with an unpaid balance whose due date (bill header) is before today. The amount is the IT share of the unpaid balance.', 'Bills awaiting approval past their due date are shown separately: they are not posted and not payable yet.']
  };
  return base[id] ?? ['Approved budget − posted actuals = remaining budget; remaining − outstanding commitments = available budget. Paid and unpaid split posted vendor bills; payments in process are part of unpaid.', needsBudget];
}
/** A drill-down report of the payment position, opened at the level matching a KPI. */
export function paymentSpec(ctx, id = null) {
  const p = ctx.view.payments;
  const k = p && id ? paymentKpis(p).find(x => x.id === id) : null;
  return {
    kind: 'payments', title: k?.label ?? 'IT Budget & Payment Monitoring', measure: k?.label ?? null, kpi: k,
    formula: k?.formula ?? 'Available = approved budget − posted actuals − outstanding PO commitments.',
    explain: paymentExplain(p, id), start: PAY_START[id] ? [PAY_START[id]] : []
  };
}
const payScope = v => `${fyLabel(v.fy)} · ${v.range.label} · ${formatDate(v.range.from)} – ${formatDate(v.range.to)}`;
function allocationParts(ctx) {
  const p = ctx.view.payments, t = p.totals, c = p.commitments, pos = p.position;
  const go = id => () => ctx.openReport(paymentSpec(ctx, id));
  const other = p.reconciliation.filter(r => ['credits', 'journals', 'other'].includes(r.key)).reduce((s, r) => s + r.cad, 0);
  const segments = [
    { key: 'paid', label: 'Paid (settled bills)', value: t.paid, color: PAY_COLORS.paid, onSelect: go('paid') },
    { key: 'unpaid', label: 'Unpaid posted invoices', value: t.unpaid, color: PAY_COLORS.unpaid, sub: { label: 'payments in process', value: t.inProcess }, onSelect: go('unpaid') },
    t.unknownCount ? { key: 'unknown', label: 'Bills, settlement not loaded', value: t.unknownCad, color: PAY_COLORS.unknown, onSelect: go('unknown') } : null,
    { key: 'other', label: 'Other posted: journals, credits, other', value: Math.round(other * 100) / 100, color: PAY_COLORS.other, onSelect: go('journals') },
    !commitmentDisplay(c, C, p.commitmentStatus).drawable ? null : { key: 'commitments', label: (c.range ? 'Outstanding PO commitments (upper bound)' : 'Outstanding PO commitments') + (c.unresolved ? ` — partial, ${c.resolvedCount} of ${c.total} POs` : ''), value: c.high, color: PAY_COLORS.commitments, onSelect: go('commitments') },
    typeof pos.available === 'number' ? { key: 'available', label: pos.available < 0 ? 'Over budget' : 'Available budget', value: pos.available, color: PAY_COLORS.available, onSelect: go('available') } : null
  ].filter(Boolean);
  // An HQ / Consolidated budget (budget-scope.mjs) is never drawn as a frame around the entity's own components: the
  // consolidated balance belongs to all subsidiaries, so it is named beside the bar instead.
  const scope = resolveBudgetScope(ctx.view);
  const consAvail = scope.consolidated && typeof scope.cons.available === 'number' ? scope.cons.available : null;
  const consText = consAvail === null ? '' : ` The ${HQ_LABEL} Budget Available, ${cad(consAvail)} (all subsidiaries; budget ${scope.held}), is not drawn here: these components are “${scope.entity}”’s own and the consolidated balance is ${scope.words.notOwn}. Budget vs Actual by Natural Account Group shows it, with a consolidated comparison.`;
  const naSegments = [!commitmentDisplay(c, C, p.commitmentStatus).drawable ? { label: 'Outstanding PO commitments', reason: p.commitmentStatus.text } : null, typeof pos.available === 'number' ? null : { label: 'Available budget', reason: pos.available.reason + consText }].filter(Boolean);
  const caption = ['Components sit end to end and never overlap: paid + unpaid + other posted = posted actuals; payments in process are drawn inside unpaid.',
    c.range ? `Commitments at the upper bound, as in Total Forecast; ${c.boundedCount} bounded PO${c.boundedCount === 1 ? '' : 's'} could resolve up to ${C(c.range)} lower.` : null,
    typeof pos.available === 'number' ? null : consAvail !== null ? `The approved budget is ${HQ_LABEL}, not “${scope.entity}”’s, so there is no budget frame around its components and available budget is not drawn.${consText}` : 'Approved budget is N/A, so there is no budget frame and available budget is not drawn.'].filter(Boolean).join(' ');
  return { segments, naSegments, caption };
}
function paymentMonitoring(ctx) {
  const v = ctx.view, p = v.payments;
  if (!p) return null;
  const t = p.totals, c = p.commitments, d = ctx.state.docLoad;
  const count = (n, word) => (n ? `${num(n)} ${word}${n === 1 ? '' : 's'}` : null);
  const waiting = [count(t.unknownLoading, 'bill'), count(c.unresolvedLoading, 'PO')].filter(Boolean);
  const failed = [count(t.unknownFailed, 'bill'), count(c.unresolvedFailed, 'PO')].filter(Boolean);
  const loadText = [waiting.length ? `settlement fields still loading for ${waiting.join(' and ')}` : `settlement fields of ${num(d.loaded)} open document${d.loaded === 1 ? '' : 's'} loaded`,
    failed.length ? `unavailable for ${failed.join(' and ')} (middleware errors; shown as not loaded, never as paid or unpaid)` : null].filter(Boolean).join(' · ');
  const head = el('div', { class: 'pay-head' },
    el('div', {}, el('h2', { id: 'pay-title', text: 'IT Budget & Payment Monitoring' }), el('p', { class: 'panel-sub', text: `${payScope(v)} · CAD equivalent, ledger sign · ${loadText}` })),
    el('div', { class: 'pay-actions' },
      failed.length && ctx.retryDocuments ? el('button', { type: 'button', class: 'btn small ghost', text: `Retry ${failed.join(' and ')}`, title: 'Ask the middleware again (read-only) for the documents it could not return',
        onclick: async ev => { ev.currentTarget.disabled = true; ev.currentTarget.textContent = 'Retrying…'; await ctx.retryDocuments(); } }) : null,
      el('button', { type: 'button', class: 'btn small', text: 'Open payment report', onclick: () => ctx.openReport(paymentSpec(ctx)) })));
  const cards = el('div', { class: 'pay-kpis' }, ...paymentKpis(p).map(k => kpiCard(k, { onDetails: () => ctx.openReport(paymentSpec(ctx, k.id)) })));
  const allocation = panel(ctx, {
    id: 'pay-allocation', icon: 'chart', title: 'Budget Allocation & Payment Status', subtitle: 'Paid, unpaid, other posted, outstanding commitments and available budget, without overlap · select a part for its records',
    chart: () => allocationBar({ ...allocationParts(ctx), format: C }),
    table: () => {
      const { segments, naSegments } = allocationParts(ctx);
      const rows = segments.flatMap(s => [Object.assign([s.label, { text: cad(s.value), value: s.value }], { s }), ...(s.sub ? [[`  of which ${s.sub.label}`, { text: cad(s.sub.value), value: s.sub.value }]] : [])]);
      rows.push(['Posted actuals (KPI)', { text: cad(t.actual), value: t.actual }], ...(c.boundedCount ? [['Outstanding commitments, upper bound', { text: cad(c.high), value: c.high }]] : []), ...naSegments.map(n => [n.label, NA_LABEL]));
      return { headers: ['Component', 'CAD equivalent'], numeric: [1], rows, onRow: cells => cells.s?.onSelect?.() };
    },
    trend: 'Payment status is a position at the time of loading; the middleware exposes no payment history by month.', map: NO_MAP,
    details: () => paymentSpec(ctx)
  });
  const statusRows = () => {
    const rows = p.statusTotals.map(s => s.key === 'scheduled'
      ? Object.assign([chipCell('na', s.label), '—', NA_LABEL, NA_LABEL, { text: SCHEDULED_NA.reason, cls: 'muted' }], { s })
      : Object.assign([chipCell(s.tone, s.label), num(s.count), { text: cad(s.cad), value: s.cad }, { text: cad(s.itUnpaid), value: s.itUnpaid }, s.key === 'unknown' ? { text: 'Not yet classified: never counted as paid or unpaid', cls: 'muted' } : ''], { s }));
    const overdue = p.invoices.filter(i => i.overdue);
    rows.push(Object.assign([chipCell('critical', 'Overdue'), num(overdue.length), { text: cad(overdue.reduce((s, i) => s + (i.cad ?? 0), 0)), value: null }, { text: cad(t.overdue), value: t.overdue }, { text: 'Unpaid past the due date; overlaps the statuses above', cls: 'muted' }], { id: 'overdue' }));
    if (t.onHold) rows.push(Object.assign([chipCell('warning', 'On payment hold'), num(t.onHold), '—', '—', { text: 'NetSuite payment hold', cls: 'muted' }], { id: 'hold' }));
    if (p.pending.length) rows.push(Object.assign([chipCell('na', 'Awaiting approval (not posted)'), num(p.pending.length), { text: cad(t.pendingCad), value: t.pendingCad }, '—', { text: `${num(t.pendingPastDue)} past due; not in actuals`, cls: 'muted' }], { id: 'pending' }));
    return rows;
  };
  const statusId = { paid: 'paid', inProcess: 'inProcess', partial: 'partial', unpaid: 'unpaidOnly', unknown: 'unknown' };
  const status = panel(ctx, {
    id: 'pay-status', icon: 'list', title: 'Payment Status of Posted IT Invoices', subtitle: 'From bill status, amount paid, amount unpaid and unposted payments · select a status for its invoices',
    table: () => ({ headers: ['Status', 'Bills', 'IT amount (CAD)', 'IT unpaid (CAD)', 'Basis'], numeric: [1, 2, 3], rows: statusRows(),
      onRow: cells => { const id = cells.id ?? statusId[cells.s?.key]; if (id) ctx.openReport(paymentSpec(ctx, id)); } }),
    trend: 'Payment status is a position at the time of loading; the middleware exposes no payment history by month.', map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: 'Payment status applies to posted vendor bills. Journals and credits have no payment of their own. Settlement date: NetSuite close date of a bill paid in full; dates of partial payments are not exposed.' }),
    details: () => paymentSpec(ctx, 'unpaid')
  });
  const openInvoices = p.invoices.filter(i => i.itUnpaid > 0.005 || i.status === 'unknown')
    .sort((a, b) => Number(b.overdue) - Number(a.overdue) || (b.itUnpaid ?? 0) - (a.itUnpaid ?? 0));
  const invoices = panel(ctx, {
    id: 'pay-invoices', icon: 'table', title: 'Unpaid and In-Process IT Invoices', wide: true,
    subtitle: 'Posted IT vendor bills with an unpaid balance (overdue first) · select a bill for its GL lines and settlement fields',
    table: () => ({
      headers: ['Invoice', 'Vendor', 'Invoice date', 'Due date', 'Source status', 'Payment status', 'Invoice total', 'Paid', 'Outstanding', 'IT amount (CAD)', 'IT unpaid (CAD)', 'Allocation'], numeric: [6, 7, 8, 9, 10],
      rows: openInvoices.map(i => Object.assign([i.tranId ?? i.id, i.vendor ?? '(not resolved)', i.tranDate ?? '—', i.dueDate ?? '—', String(i.sourceStatus ?? '—').replace('AP Invoice : ', ''),
        chipCell(i.overdue ? 'critical' : PAYMENT_STATUS[i.status]?.tone ?? 'na', (PAYMENT_STATUS[i.status]?.label ?? '—') + (i.overdue ? ` · ${i.daysOverdue} d overdue` : '')),
        typeof i.total === 'number' ? { text: money(i.total, i.currency ?? 'CAD'), value: i.total } : '—', typeof i.paid === 'number' ? { text: money(i.paid, i.currency ?? 'CAD'), value: i.paid } : '—',
        typeof i.unpaid === 'number' ? { text: money(i.unpaid, i.currency ?? 'CAD'), value: i.unpaid } : '—', { text: cad(i.cad), value: i.cad }, { text: cad(i.itUnpaid), value: i.itUnpaid },
        i.allocation === 'pro-rata' ? 'Pro-rata' : i.allocation === 'exact' ? 'Exact' : 'Not loaded'], { i })),
      empty: 'No posted IT vendor bills with an unpaid balance in the current scope.',
      onRow: cells => ctx.openTransaction({ transactionId: cells.i.id, tranId: cells.i.tranId, recordType: 'vendorbill' })
    }),
    trend: 'Point-in-time list.', map: NO_MAP,
    footer: () => el('div', { class: 'panel-foot' }, el('button', { type: 'button', class: 'link-btn', text: `All ${num(p.invoices.length)} posted IT vendor bills, paid and unpaid →`, onclick: () => ctx.openReport(paymentSpec(ctx, 'invoices')) })),
    details: () => paymentSpec(ctx, 'invoices')
  });
  return el('section', { class: 'pay-section stack', 'aria-labelledby': 'pay-title' }, head, cards, el('div', { class: 'row two' }, allocation, status), invoices);
}

// ---------- 2. Budget vs. Actual › Budget & Payments ----------
const ROLE_OPTIONS = [['', 'Ignore'], ...Object.entries(TEXT_ROLES), ...Object.entries(MEASURES).map(([k, label]) => ['m:' + k, label])];
async function readWorkbookFile(ctx, file) {
  if (!/\.xlsx$/i.test(file.name)) throw new Error('Choose an Excel .xlsx file.');
  if (file.size > 30 * 1024 * 1024) throw new Error('The file is larger than 30 MB.');
  const sheets = await readXlsx(await file.arrayBuffer());
  const mappings = {};
  for (const s of sheets) { const m = detectColumns(s.rows); if (m) mappings[s.name] = m; }
  ctx.state.workbookDraft = {
    fileName: file.name, sheets, mappings,
    lineSheet: sheets.find(s => /line\s*analysis/i.test(s.name))?.name ?? sheets.find(s => mappings[s.name])?.name ?? null,
    summarySheet: sheets.find(s => /summary/i.test(s.name))?.name ?? null
  };
}
function mappingEditor(ctx, draft, sheetName, role) {
  const sheet = draft.sheets.find(s => s.name === sheetName);
  if (!sheet) return el('p', { class: 'muted', text: `No ${role} sheet selected.` });
  const m = draft.mappings[sheetName];
  const headerInput = el('input', { type: 'number', class: 'input', min: 1, max: Math.min(sheet.rows.length, 60), value: m ? m.headerRow + 1 : 1, 'aria-label': `${sheetName} header row`, style: 'width:80px' });
  headerInput.addEventListener('change', () => { draft.mappings[sheetName] = detectColumns(sheet.rows, { headerRow: Number(headerInput.value) - 1 }); ctx.rerender(); });
  if (!m) return el('div', {}, el('p', { class: 'muted', text: `No header row detected on “${sheetName}”. Enter the header row number:` }), headerInput);
  const sample = col => sheet.rows.slice(m.headerRow + 1, m.headerRow + 40).map(r => r?.[col.index]).filter(x => x !== null && x !== undefined).slice(0, 2).map(x => (typeof x === 'number' ? x.toLocaleString('en-CA') : String(x).slice(0, 24))).join(' · ');
  const rows = m.columns.map(col => {
    const roleSelect = el('select', { class: 'input', 'aria-label': `Role of column ${col.label}` }, ...ROLE_OPTIONS.map(([value, label]) => el('option', { value, text: label, selected: value === (col.measure ? 'm:' + col.measure : col.role ?? '') })));
    roleSelect.addEventListener('change', () => { const val = roleSelect.value; col.role = val && !val.startsWith('m:') ? val : null; col.measure = val.startsWith('m:') ? val.slice(2) : null; ctx.rerender(); });
    const fy = el('input', { type: 'number', class: 'input', min: 20, max: 40, value: col.fy ?? '', placeholder: 'FY', disabled: !col.measure, 'aria-label': `Fiscal year of column ${col.label}`, style: 'width:64px' });
    fy.addEventListener('change', () => { col.fy = fy.value ? Number(fy.value) : null; });
    return [col.label, { text: sample(col), cls: 'muted' }, { node: roleSelect, text: col.role ?? col.measure ?? '' }, { node: fy, text: String(col.fy ?? '') }];
  });
  return el('div', { class: 'workbook-map' },
    el('div', { class: 'report-controls' }, el('label', { class: 'field' }, el('span', { text: 'Header row' }), headerInput)),
    dataTable({ headers: ['Column (as in the workbook)', 'Sample values', 'Role', 'FY (e.g. 27)'], rows }));
}
function workbookCard(ctx) {
  const wb = ctx.state.workbook, draft = ctx.state.workbookDraft;
  const status = el('p', { class: 'caption', role: 'status' });
  const input = el('input', { type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', class: 'sr', id: 'workbook-file', 'aria-label': 'Budget review workbook (.xlsx)' });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    status.textContent = 'Reading the workbook in this browser tab…';
    try { await readWorkbookFile(ctx, file); ctx.rerender(); } catch (error) { status.textContent = 'The workbook could not be read: ' + error.message; }
    input.value = '';
  });
  const pickButton = el('button', { type: 'button', class: 'btn ghost small', onclick: () => input.click() }, icon('download', 14), el('span', { text: wb || draft ? 'Load another workbook' : 'Load workbook (session only)' }));
  const remove = el('button', { type: 'button', class: 'btn ghost small', text: 'Remove workbook', onclick: () => { ctx.state.workbook = null; ctx.state.workbookDraft = null; ctx.rerender(); } });
  const intro = 'Optional planning reference: the budget review workbook (Summary and Line Analysis sheets). It is read in this browser tab only — never uploaded to the server, stored or committed — and is treated as a dated planning reference, not the approved budget or an authoritative transaction mapping.';
  const head = el('div', { class: 'panel-head' }, el('div', {}, el('h3', { class: 'panel-title' }, icon('budget', 16), el('span', { text: 'Planning Reference Workbook (Session Only)' })), el('p', { class: 'panel-sub', text: intro })),
    el('div', { class: 'panel-tools' }, pickButton, wb || draft ? remove : null));
  const card = el('section', { class: 'card panel wide' }, head, input, status);
  if (draft) {
    const sheetSelect = (key, label) => {
      const s = el('select', { class: 'input', 'aria-label': label }, el('option', { value: '', text: '(none)' }), ...draft.sheets.map(x => el('option', { value: x.name, text: x.name, selected: draft[key] === x.name })));
      s.addEventListener('change', () => { draft[key] = s.value || null; ctx.rerender(); });
      return el('label', { class: 'field' }, el('span', { text: label }), s);
    };
    const apply = el('button', { type: 'button', class: 'btn small', text: 'Apply planning reference', onclick: () => {
      const reference = budgetReference({ fileName: draft.fileName, sheets: draft.sheets, mappings: draft.mappings, lineSheetName: draft.lineSheet, summarySheetName: draft.summarySheet });
      if (!reference.lines.length) { status.textContent = 'No budget lines found with this mapping: assign at least a licence/activity column and one Budget or Outlook column on the line sheet.'; return; }
      ctx.state.workbook = { fileName: draft.fileName, reference };
      ctx.state.workbookDraft = null;
      ctx.rerender();
    } });
    card.append(el('p', { class: 'caption', text: `${draft.fileName}: ${draft.sheets.length} sheets read. Confirm the sheets and column roles (detected automatically), then apply.` }),
      el('div', { class: 'report-controls' }, sheetSelect('summarySheet', 'Summary sheet'), sheetSelect('lineSheet', 'Line Analysis sheet')),
      el('div', { class: 'report-grid' },
        el('div', {}, el('h4', { class: 'side-sub', text: `Summary: ${draft.summarySheet ?? '(none)'}` }), mappingEditor(ctx, draft, draft.summarySheet, 'Summary')),
        el('div', {}, el('h4', { class: 'side-sub', text: `Line Analysis: ${draft.lineSheet ?? '(none)'}` }), mappingEditor(ctx, draft, draft.lineSheet, 'Line Analysis'))),
      el('div', {}, apply));
  } else if (wb) {
    const ref = wb.reference;
    const differs = ref.checks.filter(k => Math.abs(k.difference) >= 0.5).length;
    card.append(el('dl', { class: 'facts' },
      el('dt', { text: 'File' }), el('dd', { text: `${ref.fileName} · imported ${dateTime(ref.importedAt)} · held in this tab only` }),
      el('dt', { text: 'Structure' }), el('dd', { text: `${ref.groups.length} groups · ${num(ref.lines.length)} budget lines · measures: ${ref.measureKeys.map(measureLabel).join(', ') || 'none'}` }),
      el('dt', { text: 'Consistency' }), el('dd', { text: ref.checks.length ? `${ref.checks.length - differs} of ${ref.checks.length} Summary figures agree with the sum of their lines${differs ? `; ${differs} differ` : ''}` : 'No Summary figure could be matched to a group' }),
      el('dt', { text: 'Status' }), el('dd', {}, chip('info', 'Planning reference, unverified — not the approved budget'))),
      el('button', { type: 'button', class: 'link-btn', text: 'Open the planning drill-down (group → licence/activity → line → actuals) →', onclick: () => openPlanning(ctx) }));
  } else {
    card.append(el('p', { class: 'muted', text: `Not loaded. Budget figures stay ${NA_LABEL} without it.` }));
  }
  return card;
}
function planningPanel(ctx) {
  const ref = ctx.state.workbook.reference;
  const keys = ref.measureKeys;
  const main = planningTotal(ctx) ?? (keys[0] ? { key: keys[0], label: measureLabel(keys[0]) } : null);
  const select = g => openPlanning(ctx, [{ plan: 'group', key: g.group, label: g.group }]);
  return panel(ctx, {
    id: 'planning-groups', icon: 'budget', title: 'Planning Reference by Group (Workbook, Unverified)', wide: true,
    subtitle: `${ref.fileName} · ${main ? main.label : 'no measure'} by group · select a group for licences/activities, lines and suggested actual transactions`,
    chart: () => hbarList({ items: ref.groups.map(g => ({ label: g.group, cad: main ? g.totals[main.key] ?? 0 : 0, group: g.group, lines: g.items.reduce((s, i) => s + i.lines.length, 0) })), format: C, limit: 15, onSelect: i => select({ group: i.group }) }),
    table: () => ({ headers: ['Group', 'Licences / activities', ...keys.map(measureLabel)], numeric: keys.map((_, i) => i + 2), rows: ref.groups.map(g => Object.assign([g.group, g.items.length, ...keys.map(k => ({ text: cad(g.totals[k]), value: g.totals[k] ?? null }))], { g })), onRow: cells => select(cells.g) }),
    trend: 'The workbook holds annual planning figures, not monthly phasing.', map: NO_MAP,
    details: () => ({ kind: 'planning', title: 'Planning reference (workbook)', rows: ctx.view.fyActualRows })
  });
}
export function renderBudget(root, ctx) {
  const v = ctx.view;
  const budget = v.sources.budget;
  const pc = v.payments?.commitments ?? null;
  const pos = v.payments?.position ?? null;
  const priorAcc = v.prior.summary?.accounts ?? [];
  const ref = ctx.state.workbook?.reference;
  const plan = planningTotal(ctx);
  // The shared budget rows (budgetRows): budget measures per natural account resolved as on the Overview (own, or
  // HQ / Consolidated, labelled), and, in the consolidated comparison, the expenditure of all subsidiaries beside them.
  const rowsE = budgetRows(ctx, { mode: 'entity' });
  const compare = budgetRows(ctx);
  const consMode = compare.mode === 'consolidated';
  const hqScope = compare.scope.consolidated;
  const hq = x => (hqScope ? `${x} (${HQ_LABEL})` : x);
  // The basis of the resolved budget: an HQ / Consolidated budget is the full-year one (annual basis) for Year to date.
  const bAnnual = hqScope ? v.range.period !== 'full' : v.budgetBasis === 'annual';
  const pick = r => ({ budget: r.budget, available: r.available, availablePct: r.availablePct, remaining: r.remaining, utilization: r.utilization });
  const accounts = v.mapping.accounts.map(a => {
    const found = v.actual.accounts.find(x => x.key === a.number);
    // Each account's in-scope PO lines, bounded against everything else on the same PO (see poCommitments).
    const cm = poCommitments(ctx.state.poRows.filter(r => itAccount(r)?.id === a.id), { documents: ctx.state.documents, filters: ctx.state.filters, vendors: ctx.state.vendors, fy: v.fy ?? null });
    const commitStatus = commitmentStatus(cm, { poLoaded: v.payments?.poLoaded ?? false }), known = commitmentDisplay(cm, cad, commitStatus).drawable;
    const commit = known ? cm.high : null, commitLow = known ? cm.low : null, commitOpen = cm.total; // upper bound, as in Total Forecast
    const planned = plan ? ref.lines.filter(l => l.account === a.number).reduce((s, l) => s + (l.values[plan.key] ?? 0), 0) : null;
    // Budget measures per natural account from the authorised budget lines (budget.mjs); N/A with the reason otherwise.
    const own = budgetPosition({ budget: v.budget ? budgetOfAccounts(v.budget, [a.id]) : BUDGET_NA, actual: found?.cad ?? 0, commitments: known ? cm : { low: null, high: null }, basis: v.budgetBasis });
    const r = compare.accounts.get(String(a.id));
    if (consMode && r) {
      const cs = r.commitments.status, kn = commitmentDisplay(r.commitments.cm, cad, cs).drawable;
      return { ...a, actual: r.actual, lines: r.lines, commit: kn ? r.commitments.cm.high : null, commitLow: kn ? r.commitments.cm.low : null, commitOpen: r.commitments.cm.total, commitUnresolved: r.commitments.cm.unresolved,
        cm: r.commitments.cm, commitStatus: cs, planned, position: { ...own, ...pick(r) }, prior: null, consolidated: true };
    }
    const re = rowsE.accounts.get(String(a.id));
    const position = re ? { ...own, ...pick(re) } : rowsE.scope.consolidated ? own : resolveBudgetRow(own, null, rowsE.scope, pos?.budget ?? BUDGET_NA);
    return { ...a, actual: found?.cad ?? 0, lines: found?.lines ?? 0, commit, commitLow, commitOpen, commitUnresolved: cm.unresolved, cm, commitStatus, planned, position, prior: v.prior.state === 'available' ? (priorAcc.find(x => x.key === a.number)?.cad ?? 0) : null };
  });
  // The resolved parent (the KPI's budget): what the banner, the waterfall and the gauge show.
  const wpos = compare.root;
  const budgetReadable = typeof wpos.budget === 'number';
  // Expenditure of the comparison: the entity's own, or all subsidiaries' in the consolidated comparison.
  const wv = consMode ? compare.view : v;
  const wpc = wv.payments?.commitments ?? null, wStatus = wv.payments?.commitmentStatus, wActual = wv.actual.cad;
  const openAccount = a => open(ctx, { title: 'IT Budget Lines', start: [crumb('account', accountKey(v, a.number), a.label)], path: ['account', 'product', 'vendor', 'transaction'],
    formula: 'Per IT account: Actual = Σ posted CAD (ledger sign); Outstanding commitments = unbilled amount of approved, open IT POs on the account (bounded where a PO is mixed and partly billed); Remaining = Budget − Actual; Available = Remaining − Commitments' + (budgetReadable ? ' (budget from the authorised budget lines).' : ' (budget N/A).') });
  const linesRead = ctx.budgetSource?.();
  const readable = linesRead?.state === 'ok' && linesRead.complete;
  const annual = v.budgetBasis === 'annual';
  // A quarter or month of an annually budgeted year: the period has no budget of its own; the full-year one is named.
  const periodWhy = periodBudgetNa(v, 'budget');
  const why = periodWhy ?? pos?.budget;
  const banner = el('section', { class: 'card banner na-banner' }, icon('budget', 22),
    el('div', {}, el('strong', { text: periodWhy ? `${v.range.label} budget: ${NA_LABEL} — the approved budget is annual` : `Budgets: ${NA_LABEL}` }),
      readable || linesRead?.state === 'loading'
        ? el('p', {}, el('span', { text: `${why?.reason ?? 'The approved budget is loading.'}${why?.needs ? ' ' + why.needs : ''} Budget, remaining budget and utilization stay N/A for this period; actuals and commitments are live. ` }),
          el('a', { class: 'link-btn', href: '#budgetreport', text: 'Open the Budget Report (annual basis) →' }))
        : el('p', { text: (budget ? `Live check of ${budget.path}: ${budget.httpStatus ? 'HTTP ' + budget.httpStatus + ' — ' : ''}${budget.reason} ` : '') + BUDGET_NA.needs + ` The transaction feed carries ${v.budgetEntries.list.length} IT budget transaction${v.budgetEntries.list.length === 1 ? '' : 's'} (${v.budgetEntries.approved} approved), listed below but not used. Until an approved budget is available, budget, remaining budget, utilization and budget alerts stay N/A; actuals and commitments are live.` }),
      budgetStatusLine(ctx, { id: 'budget-status-page' })));
  const lines = panel(ctx, {
    id: 'budget-lines', icon: 'table', title: 'IT Budget Lines', subtitle: `One line per natural account in scope (named from NetSuite) · CAD equivalent${hqScope ? (consMode ? ` · ${HQ_LABEL}: budget and expenditure of all subsidiaries` : ` · budget: ${HQ_LABEL} · actuals: “${compare.scope.entity}”`) : ''} · select an account to drill down`,
    lead: () => budgetScopeBar(ctx, compare, 'budget-lines-scope'),
    chart: (cx, body) => columnChart({ width: body.clientWidth, labels: accounts.map(a => a.number), format: C,
      series: [...(budgetReadable ? [{ name: compare.labels.budget, color: BUDGET_COLORS.budget, values: accounts.map(a => (typeof a.position.budget === 'number' ? a.position.budget : null)) }] : []),
        { name: compare.labels.actual, color: BUDGET_COLORS.actual, values: accounts.map(a => a.actual) }, { name: 'Outstanding commitments (upper bound where bounded)', color: '#257de0', values: accounts.map(a => a.commit) }], naSeries: budgetReadable ? [] : ['Budget — N/A'],
      onSelect: i => openAccount(accounts[i]) }),
    table: () => ({
      headers: ['Natural account', 'Group', hq(bAnnual ? 'Approved budget (full year)' : 'Approved budget'), ...(plan ? [`Planning ref. ${plan.label} (unverified)`] : []), compare.labels.actualShort, 'Outstanding commitments', hq(bAnnual ? 'Remaining (annual)' : 'Remaining'), hq('Utilization'), 'Same period last year', 'Change'], numeric: plan ? [2, 3, 4, 5, 6, 8, 9] : [2, 3, 4, 5, 7, 8],
      rows: [...accounts.map(a => Object.assign([a.label, a.category, budgetCell(ctx, a.position.budget, [{ bud: 'account', key: a.id, label: a.label }]), ...(plan ? [a.planned ? { text: cad(a.planned), value: a.planned } : '—'] : []), { text: cad(a.actual), value: a.actual }, commitCell(a.cm, a.commitStatus), { ...measure(a.position.remaining), cls: typeof a.position.remaining === 'number' && a.position.remaining < 0 ? 'negative' : '' }, measure(a.position.utilization, x => pct(x, 1)),
        consMode ? '—' : priorCell(a.prior, v.prior.state), consMode ? '—' : a.prior === null ? priorChange(null, null, v.prior.state) : a.prior ? signedPct((a.actual - a.prior) / Math.abs(a.prior)) : '—'], { a })),
      ['Total', '', budgetCell(ctx, wpos.budget ?? BUDGET_NA), ...(plan ? [{ text: cad(plan.value), value: plan.value, title: 'All workbook lines, including those without a GL account' }] : []), { text: cad(wActual), value: wActual }, wpc ? commitCell(wpc, wStatus) : NA_LABEL, { ...measure(wpos.remaining ?? BUDGET_NA), cls: typeof wpos.remaining === 'number' && wpos.remaining < 0 ? 'negative' : '' }, measure(wpos.utilization ?? BUDGET_NA, x => pct(x, 1)),
        consMode ? '—' : priorCell(v.prior.state === 'available' ? v.prior.summary.cad : null, v.prior.state), consMode ? '—' : v.prior.state === 'available' ? signedPct(v.change) : priorChange(null, null, v.prior.state)]],
      onRow: cells => (cells.a ? openAccount(cells.a) : open(ctx, { title: 'IT Budget Lines', formula: 'All natural accounts in scope.' }))
    }),
    trend: (cx, body) => multiples(cx, body, accounts.map((a, i) => ({ key: a.number, label: a.label, cad: a.actual, color: catColor(a.slot ?? i), a })), r => itAccount(r).number, item => openAccount(item.a)),
    map: NO_MAP,
    footer: plan ? () => el('p', { class: 'caption', text: `Planning reference column: workbook lines that name the GL account (${plan.label}); lines without a GL account appear only in the total. Unverified planning figures, not the approved budget.` }) : undefined,
    details: cx => detailsSpec(cx, { title: 'IT Budget Lines', formula: 'Per IT account: Actual = Σ posted CAD; Outstanding commitments = unbilled amount of approved, open IT POs on the account; Remaining = Budget − Actual; Available = Remaining − Commitments (budget N/A).' })
  });
  const commitSpec = () => paymentSpec(ctx, 'commitments');
  // Unresolved commitments stay Loading…/N/A here: never 0, and committed spend is not computed from an unknown.
  const pcDisplay = wpc ? commitmentDisplay(wpc, C, wStatus) : { text: 'Loading…', value: null, drawable: false };
  // Drawn at the upper bound, the figure Total Forecast uses, so the waterfall ends on the Total Forecast.
  const low = pcDisplay.drawable ? wpc.high : null, committed = low === null || typeof wActual !== 'number' ? null : Math.round((wActual + low) * 100) / 100;
  const naOr = (value, label) => (typeof value === 'number' ? { text: cad(value), value, cls: value < 0 ? 'negative' : '' } : label);
  const waterfall = panel(ctx, {
    id: 'commit-waterfall', icon: 'chart', title: 'Commitments Waterfall', subtitle: `Posted actuals + outstanding PO commitments = committed spend${consMode ? ' (all subsidiaries)' : hqScope ? ` (“${compare.scope.entity}”)` : ''} · available balance needs a budget${hqScope ? ` · budget and available balance: ${HQ_LABEL}` : ''}`,
    chart: () => {
      const items = [
        { label: 'Posted actuals', cad: wActual ?? 0, share: undefined, go: () => ctx.openReport(paymentSpec(ctx, 'actual')) },
        low === null ? null : { label: '+ Outstanding PO commitments' + (wpc?.range ? ' (upper bound)' : '') + (wpc?.unresolved ? ' — partial' : ''), cad: low, color: '#257de0', go: () => ctx.openReport(commitSpec()) },
        committed === null ? null : { label: '= Total Forecast (committed spend)', cad: committed, color: COLORS.INK, noSelect: true }
      ].filter(Boolean);
      const notes = [wpc?.range ? `Lower bound of commitments: ${C(wpc.low)}, Total Forecast ${C(Math.round(((wActual ?? 0) + wpc.low) * 100) / 100)} (${wpc.boundedCount} bounded PO${wpc.boundedCount === 1 ? '' : 's'}).` : null,
        wpc?.unresolved ? `${wpc.unresolved} open PO${wpc.unresolved === 1 ? '' : 's'} loading or unavailable, not counted.` : null,
        low === null ? `Outstanding PO commitments: ${pcDisplay.text} — ${pcDisplay.status?.text ?? 'purchase orders still loading'} Committed spend is not computed until they are read.` : null, wpc?.pendingApproval.length ? `${wpc.pendingApproval.length} PO${wpc.pendingApproval.length === 1 ? '' : 's'} awaiting approval are not commitments.` : null].filter(Boolean);
      return el('div', {}, hbarList({ items, format: C, caption: notes.join(' ') || null, onSelect: i => i.go() }),
        low === null ? el('div', { class: 'na-row' }, el('span', { text: 'Outstanding PO commitments' }), pcDisplay.text === 'Loading…' ? el('strong', { text: 'Loading…' }) : naBlock(na(pcDisplay.status?.text ?? 'Not read', 'Retry the load when the middleware answers.'), true)) : null,
        el('div', { class: 'na-row' }, el('span', { text: hq(bAnnual ? 'Approved budget (full year)' : 'Approved budget') }), typeof wpos.budget === 'number' ? el('strong', { text: cad(wpos.budget) }) : naBlock(periodWhy ?? wpos.budget ?? BUDGET_NA, true)),
        el('div', { class: 'na-row' }, el('span', { text: hq(bAnnual ? 'Available balance (annual)' : 'Available balance'), title: hqScope && !consMode ? `${HQ_LABEL}: the budget ${compare.scope.held} against the Total Forecast of all subsidiaries; ${compare.scope.words.notOwn}.` : null }), typeof wpos.available === 'number' ? el('strong', { class: wpos.available < 0 ? 'negative' : null, text: cad(wpos.available) }) : naBlock(periodBudgetNa(v, 'available') ?? wpos.available ?? BUDGET_NA, true)));
    },
    table: () => ({ headers: ['Step', 'CAD equivalent'], numeric: [1], rows: [['Posted actuals', { text: cad(wActual), value: wActual }], ['Outstanding PO commitments' + (wpc?.range ? ' (upper bound)' : ''), low === null ? { text: pcDisplay.text, value: null, title: pcDisplay.status?.text } : { text: cad(low), value: low }],
      ...(wpc?.range ? [['Outstanding PO commitments (lower bound)', { text: cad(wpc.low), value: wpc.low }]] : []), ['Total Forecast (committed spend)', committed === null ? { text: low === null ? 'Not computed: commitments unresolved' : NA_LABEL, value: null } : { text: cad(committed), value: committed }],
      [hq(bAnnual ? 'Approved budget (full year)' : 'Approved budget'), naOr(wpos.budget, NA_LABEL)], [hq('Remaining = approved budget − posted actuals'), naOr(wpos.remaining, NA_LABEL)], [hq('Available = remaining − commitments'), naOr(wpos.available, NA_LABEL)]] }),
    trend: 'Commitments are a point-in-time balance; no monthly history is available.', map: NO_MAP,
    details: () => commitSpec()
  });
  const poGroups = pc ? [...pc.outstanding.map(g => [g, 'Outstanding commitment']), ...pc.pendingApproval.map(g => [g, 'Not a commitment: awaiting approval'])] : [];
  const poPanel = panel(ctx, {
    id: 'po-lines', icon: 'list', title: 'Open IT Purchase Orders & Outstanding Commitments', wide: true,
    subtitle: 'One row per purchase order with IT lines · outstanding = unbilled amount of the IT lines · select a PO for all its lines, billing and contract fields',
    table: () => ({
      headers: ['PO', 'Date', 'Vendor', 'Status', 'Contract', 'PO total (base)', 'Unbilled, whole PO (base)', 'IT lines (CAD)', 'Outstanding IT (CAD)', 'Basis', 'Treatment'], numeric: [5, 6, 7, 8],
      rows: poGroups.map(([g, t]) => Object.assign([g.tranId ?? g.id, g.tranDate ?? '—', g.vendor ?? '(not resolved)', String(g.status ?? '').replace('Purchase Order : ', ''),
        [g.contract?.code, g.contract?.title].filter(Boolean).join(' · ') || '—',
        typeof g.baseTotal === 'number' ? { text: money(g.baseTotal, g.baseCurrency ?? 'CAD'), value: g.baseTotal } : '—', typeof g.unbilledBase === 'number' ? { text: money(g.unbilledBase, g.baseCurrency ?? 'CAD'), value: g.unbilledBase } : '—',
        { text: cad(g.lineCad), value: g.lineCad }, t.startsWith('Not') ? '—' : g.low === null ? { text: g.basis === 'loading' ? 'Loading…' : NA_LABEL, value: null, title: g.note ?? '' } : { text: g.exact ? cad(g.high) : `${cad(g.low)} – ${cad(g.high)}`, value: g.high, title: g.note ?? '' }, g.unreadable ? { node: chip('critical', 'Error'), text: `Unreadable: ${g.readError} (bounded by open lines)`, title: g.note ?? '' } : { text: g.basis ?? '—', title: g.note ?? '' }, t], { g })),
      empty: 'No approved, open IT purchase orders in the current scope.',
      onRow: cells => ctx.openTransaction({ transactionId: cells.g.id, tranId: cells.g.tranId, recordType: 'purchaseorder' })
    }),
    trend: 'Point-in-time list.', map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: `${pc ? `${pc.settled.length} other IT PO${pc.settled.length === 1 ? '' : 's'} are fully billed, closed or rejected: no outstanding commitment. ` : ''}Received and billed quantities per line, and bill-to-PO links, are not exposed by the middleware; mixed, partly billed POs are therefore bounded, as are POs whose document the middleware would not return after retries (between 0 and their open IT lines). Outstanding amounts sort by the upper bound, the figure Hard Commitments and Total Forecast use.` }),
    details: () => commitSpec()
  });
  const be = v.budgetEntries;
  const entriesPanel = panel(ctx, {
    id: 'budget-entries', icon: 'budget', title: 'Budget Transactions in the Middleware Feed', wide: true,
    subtitle: 'Budget records on IT accounts that arrive with the transaction lines. Listed per transaction and never added together: they can be alternative versions.',
    table: () => ({
      headers: ['Transaction', 'Date', 'Posting period', 'Status', 'IT lines', 'IT amount (CAD)', 'Subsidiaries', 'Treatment'], numeric: [4, 5],
      rows: be.list.map(e => Object.assign([e.tranId ?? e.transactionId ?? '—', e.tranDate ?? '—', e.postingPeriod ?? '—', e.status ?? '—', e.lines, { text: cad(e.cad), value: e.cad }, e.subsidiaries.join(', '),
        e.approved ? chipCell('info', 'Approved: needs Finance confirmation before use') : chipCell('na', 'Not used: pending approval')], { row: e.rows[0] })),
      empty: 'No budget transactions on IT accounts in the loaded fiscal year.', onRow: cells => cells.row && ctx.openTransaction(cells.row)
    }),
    trend: 'Budget transactions are listed individually; they have no monthly history here.', map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: be.list.length ? `${be.list.length} transaction${be.list.length === 1 ? '' : 's'} · ${num(be.lines)} IT lines · ${be.approved} approved, ${be.pending} pending. Approved Budget stays ${NA_LABEL} until an approved budget source is confirmed.` : 'Approved Budget stays N/A until an approved budget source is available.' }),
    details: () => budgetSpec(ctx, { label: 'Budget transactions', formula: 'Budget records (record type containing “budget”) on the natural accounts in scope, grouped by transaction. They are not GL postings, never count as spend and are not summed across transactions.' }, true)
  });
  // The resolved parent (budgetRows): the gauge reads the same budget, available balance and utilization as the KPI cards.
  const gAnnual = bAnnual;
  const gaugeCard = el('section', { class: 'card panel', id: 'budget-gauge', 'data-scope': compare.scope.kind }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('gauge', 16), el('span', { text: hq('Available Balance') }))),
    el('div', { class: 'gauge-wrap center' }, gauge({ value: typeof wpos.utilization === 'number' ? wpos.utilization : isNA(wpos.utilization) ? wpos.utilization : BUDGET_NA, label: typeof wpos.utilization === 'number' ? hq('Budget utilization (posted actuals)') : hq('Available budget balance'), naText: gAnnual ? 'Period budget required' : 'Budget data required' })),
    el('p', { class: 'na-reason', text: 'Available balance = approved budget − posted actuals − outstanding PO commitments. ' + (hqScope ? `${HQ_LABEL}: the budget ${compare.scope.held} against the actuals and open POs of all subsidiaries; ${compare.scope.words.notOwn}. ` : '') + (gAnnual && typeof wpos.available === 'number'
      ? `Utilization of ${v.range.label.toLowerCase()} is N/A: ${wpos.utilization?.reason ?? ''} Annual basis: ${cad(wpos.available)} available of the full-year budget ${cad(wpos.budget)}${typeof wpos.availablePct === 'number' ? ` (${pct(wpos.availablePct, 1)})` : ''}.`
      : typeof wpos.available === 'number' ? (typeof wpos.utilization === 'number' ? `${cad(wpos.available)} available of the budget ${cad(wpos.budget)}${typeof wpos.availablePct === 'number' ? ` (${pct(wpos.availablePct, 1)})` : ''}.` : '') : (periodBudgetNa(v, 'available') ?? wpos.available ?? BUDGET_NA).needs ?? '') }),
    el('button', { type: 'button', class: 'link-btn', text: 'View details →', onclick: () => ctx.openReport(paymentSpec(ctx, 'available')) }));
  root.replaceChildren(otherEntityBudgetNotice(ctx, 'hq-budget-bva'), ...(budgetReadable ? [] : [banner]), ...(v.payments ? [paymentMonitoring(ctx)] : []), workbookCard(ctx), ...(ref ? [planningPanel(ctx)] : []), el('div', { class: 'row two-one' }, lines, el('div', { class: 'stack' }, waterfall, gaugeCard)), heatPanel(ctx, 'account'), poPanel, entriesPanel);
}

// ---------- Budget Report (the NetSuite budget report, on the annual basis) ----------
// Display state kept across re-renders: expanded groups and natural accounts.
const br = { groups: new Set(), accounts: new Set(), touched: false, detailsOpen: false };
const BR_INLINE_LINES = 12;
const reportMemo = new WeakMap();
/**
 * The report model on the annual basis: the full-year approved budget (the selected fiscal year's NetSuite budget lines),
 * actuals posted in the fiscal year to date and open purchase orders, by natural account group and natural account
 * (budget.mjs budgetReport). The reporting period's own actuals are kept beside it when the period is shorter.
 */
export function budgetReportOf(ctx) {
  const v = ctx.view, a = v.annual;
  if (!a) return null;
  const memo = reportMemo.get(a.view);
  if (memo && memo.filters === JSON.stringify(ctx.state.filters)) return memo.report;
  const report = budgetReport(a.view, { result: a.result, total: a.budget, basis: 'annual', poRows: ctx.state.poRows, documents: ctx.state.documents, vendors: ctx.state.vendors,
    filters: ctx.state.filters, poLoaded: a.payments.poLoaded });
  reportMemo.set(a.view, { filters: JSON.stringify(ctx.state.filters), report });
  return report;
}
/** Data state of one report row: N/A, Loading, Partial or Complete, with the reason. */
function rowState(x, ledger) {
  if (x.budget?.loading) return { state: 'loading', text: x.budget.reason };
  if (isNA(x.budget)) return { state: 'unavailable', text: x.budget.reason };
  const cs = x.commitmentStatus;
  if (cs?.state === 'loading' || ledger?.state === 'loading') return { state: 'loading', text: cs?.state === 'loading' ? cs.text : ledger.text };
  if (cs?.state === 'partial' || cs?.state === 'error' || ledger?.state === 'partial' || x.commitments?.range) return { state: 'partial', text: cs?.state === 'partial' || cs?.state === 'error' ? cs.text : x.commitments?.range ? 'Hard commitments bounded (upper bound used, lower bound kept).' : ledger.text };
  return { state: 'complete', text: 'Budget, actuals and commitments read completely.' };
}
const cellOf = (x, fmt = cad) => (typeof x === 'number' ? { text: fmt(x), value: x } : { text: x?.loading ? 'Loading…' : NA_LABEL, value: null, title: x?.reason ?? '' });
/**
 * The Budget Report of the consolidated scope (All subsidiaries, the same fiscal year, natural accounts and filters):
 * the HQ / Consolidated budget columns where the entity's own budget is held centrally and not allocated to it
 * (app.mjs consolidatedOf). Null otherwise.
 */
const consReportMemo = new WeakMap();
export function consolidatedReportOf(ctx) {
  const cons = ctx.view.annual?.consolidated;
  if (!cons?.view?.budget) return null;
  const key = JSON.stringify(cons.filters);
  const memo = consReportMemo.get(cons.view);
  if (memo?.key === key) return memo.report;
  const report = budgetReport(cons.view, { result: cons.view.budget, total: cons.budget, basis: 'annual', poRows: ctx.state.poRows, documents: ctx.state.documents, vendors: ctx.state.vendors,
    filters: cons.filters, poLoaded: cons.payments?.poLoaded ?? true });
  consReportMemo.set(cons.view, { key, report });
  return report;
}
const segmentText = r => Object.entries(r.segments ?? {}).map(([k, v]) => `${SEGMENT_LABELS[k] ?? k}: ${v}`).join(' · ');
export function renderBudgetReport(root, ctx) {
  const v = ctx.view, a = v.annual;
  const rep = budgetReportOf(ctx);
  const b = ctx.budgetSource?.();
  if (!a || !rep) { root.replaceChildren(el('p', { class: 'card empty', text: 'The budget report appears once the selected year has loaded.' })); return; }
  const kp = Object.fromEntries(paymentKpis(a.payments).map(k => [k.id, k]));
  const ledger = a.payments.ledger;
  const t = rep.total, ck = rep.checks;
  const actualsSpan = `${formatDate(a.view.range.from)} – ${formatDate(a.actualsTo)}`;
  const periodCol = !a.sameWindow; // a quarter or a month: its own actuals beside the annual figures
  const periodActual = acc => { const f = v.actual.accounts.find(x => x.key === acc.number); return f?.cad ?? 0; };
  // ---- HQ / Consolidated budget columns: the entity's own budget unavailable (held centrally, not allocated to it). The
  // budget-based columns of each group, natural account and the total are those of the consolidated report (All
  // subsidiaries), labelled; Actuals, Hard Commitments and Total Forecast stay the entity's own.
  // The shared resolution (budget-scope.mjs), on the report's own total (the annual basis): the same decision as the cards.
  const reportScope = resolveBudgetScope(v, { anyPeriod: true, position: t });
  const consHolderOnly = reportScope.holderOnly;
  const consRep = reportScope.consolidated ? consolidatedReportOf(ctx) : null;
  const consWords = reportScope.words ?? consolidatedWording({ entity: a.consolidated?.entity ?? ctx.state.filters.subsidiary, holderOnly: consHolderOnly });
  const consEntity = reportScope.entity ?? ctx.state.filters.subsidiary;
  const consHeld = reportScope.held ?? 'held centrally';
  const consRowOf = (level, x) => (!consRep ? null : level === 'total' ? consRep.total : level === 'group' ? consRep.groups.find(g => g.key === x.key) ?? null : consRep.accounts.find(c => String(c.id) === String(x.id)) ?? null);
  /** The row with the HQ / Consolidated budget measures in place of its N/A ones (or the row itself), and whether they are. */
  const withConsRow = (level, x) => {
    const c = consRowOf(level, x);
    if (!c || typeof c.budget !== 'number') return { y: x, cons: null };
    const y = resolveBudgetRow(x, c, reportScope); // the same row rule as every other budget table
    return y === x ? { y: x, cons: null } : { y, cons: c };
  };
  // Table headings say HQ / Cons. (spelled out in their tooltip, the note above the table and the export).
  const consHead = (h, short = false) => (consRep ? `${h} · ${short ? 'HQ / Cons.' : 'HQ / Consolidated'}` : h);
  const consNote = () => `HQ / Consolidated budget columns: ${consWords.why}, so ${consWords.ownNa} are ${NA_LABEL}. Budget lines, Budget, Remaining, Budget Available and Budget Available % show the HQ / Consolidated figures: the approved budget ${consHeld} against the actuals and open purchase orders of all subsidiaries (the budget counted once). They are ${consWords.notOwn}. Actuals, Hard Commitments and Total Forecast are “${consEntity}”’s own. Select a consolidated figure to open the consolidated Budget Report (All subsidiaries).`;
  // ---- state of the whole report and its reconciliation checks
  const fs = rowState(t, ledger);
  const recon = forecastReconciliation(a.view);
  const allRecords = (b?.budgets ?? []).length > 0 && b.budgets.every(x => x.reconciled !== false && x.complete !== false);
  const check = (label, ok, detail) => chip(ok === true ? 'ok' : ok === false ? 'critical' : 'na', `${label} ${ok === true ? '✓' : ok === false ? '✗' : '— N/A'}`);
  const checkChips = [
    check('Budget lines read = NetSuite line count', b?.state === 'ok' ? Boolean(b.complete && b.received === b.total) : null),
    check('Σ budget lines = NetSuite budget total', b?.state === 'ok' && b.complete ? allRecords : null),
    check('Σ natural accounts = Σ their budget lines', typeof t.budget === 'number' ? ck.linesOk : null),
    check('Σ groups = Σ natural accounts = Budget', typeof t.budget === 'number' ? ck.groupsOk && ck.totalOk : null),
    check('Σ natural account actuals = Actuals', ck.actualTotal === null ? null : ck.actualOk),
    check('Total Forecast = Actuals + Hard Commitments', recon?.agrees ?? null),
    check('Budget Available = Budget − Total Forecast', typeof t.available === 'number' && typeof t.totalForecast === 'number' && typeof t.budget === 'number' ? Math.abs(t.budget - t.totalForecast - t.available) < 0.005 : null)
  ];
  const failed = checkChips.some(c => c.classList.contains('critical'));
  const hqReference = otherEntityBudgetForView(ctx);
  // A complete HQ budget source is available, but the selected subsidiary's allocation
  // is not established: Partial is more informative than saying all budget data is unavailable.
  const reportState = failed ? 'error' : hqReference && fs.state === 'unavailable' ? 'partial' : fs.state;
  const entities = [...new Set(t.budgetLines.map(r => r.subsidiary).filter(Boolean))];
  const currencies = [...new Set(t.budgetLines.map(r => r.currency).filter(Boolean))];
  const versions = a.result?.versions ?? [];
  const versionSelect = versions.length > 1 ? el('label', { class: 'inline-field' }, 'Budget version ',
    el('select', { 'aria-label': 'Budget version', onchange: e => ctx.setBudgetVersion(e.target.value) }, el('option', { value: '', text: 'Choose the approved version…' }),
      ...versions.map(x => el('option', { value: x, text: x, selected: x === ctx.budgetVersion() })))) : null;
  const facts = [
    ['Fiscal year', `${fyLabel(v.fy)} · ${formatDate(a.from)} – ${formatDate(a.to)}`],
    ['Approved budget', budgetNames(a.result) ? `${budgetNames(a.result)} (NetSuite budget records)` : isNA(a.budget) ? `${NA_LABEL}: ${a.budget.reason}` : '—'],
    ['Budget basis', 'Full-year approved budget, as NetSuite holds it: one amount per natural account for the fiscal year. Never phased, pro-rated or converted.'],
    ['Actuals', `Posted GL lines dated ${actualsSpan} (fiscal year to date), CAD equivalent, ledger sign.`],
    ['Hard Commitments', `Unbilled amount of approved, open purchase orders${a.payments.commitments?.fyRestricted ? ` dated in ${fyLabel(v.fy)}` : ''}, at ${formatDate(v.today)}.${outsideFyText(a.payments.commitments, { long: true }) ? ' ' + outsideFyText(a.payments.commitments, { long: true }) + '.' : ''}`],
    ['Reporting period', `${v.range.label} · ${spanOf(v)} — ${a.sameWindow ? 'the same actuals as the annual basis.' : `its own actuals are in the “Actuals · ${v.range.label}” column; a ${v.range.label} budget would need phased budget lines (${NA_LABEL}).`}`],
    ['Budget version', versions.length > 1 ? `${versions.length} versions: choose one (never combined)` : versions[0] ?? (b?.state === 'ok' ? 'Not stated on the lines' : '—')],
    ['Budget entity', budgetSourceText(a.result) ?? (a.result?.entity?.holders?.length && ctx.state.filters.subsidiary
      ? `Budget held at ${a.result.entity.holders.map(h => `“${h}”`).join(', ')}; not applied to “${ctx.state.filters.subsidiary}” (reason above). Choose All subsidiaries to compare it on its own scope.`
      : entities.length ? `Budget held at ${entities.join(', ')}` : 'Budget entity: —')],
    ...(a.result?.entity?.attribution?.text ? [['Budget-line attribution', a.result.entity.attribution.text]] : []),
    ['Budget ownership', budgetOwnershipSource(a.result)?.kind === 'finance' ? `Finance-confirmed: ${a.result.entity.label}`
      : budgetOwnershipSource(a.result)?.kind === 'netsuite' ? `NetSuite-derived: ${a.result.entity.label}`
        : a.result?.entity?.state === 'finance-blocked' ? `Finance-confirmed mapping not applied: ${isNA(a.budget) ? a.budget.reason : 'see the budget card'}`
          : 'NetSuite budget lines as held (no Finance-confirmed mapping for this view). Mappings: Administration → Financial Configuration.'],
    ['Currency and actuals', `${currencies.length ? `Budget in ${currencies.join(', ')} · ` : ''}actuals: ${ctx.state.filters.subsidiary ? `entity “${ctx.state.filters.subsidiary}”` : 'every entity in scope'}${ctx.state.filters.currency ? `, ${ctx.state.filters.currency} ledgers` : ''}`],
    ['Scope', `${num(rep.accounts.length)} natural account(s) in ${num(rep.groups.length)} group(s) under “${v.mapping.parent}”, from the NetSuite account hierarchy`],
    ['Source', b?.state === 'ok' ? `GET /api/v1/budget and /api/v1/budget/lines?budgetId= (read-only, budget:read): ${num(b.received)} of ${b.total === null ? '?' : num(b.total)} lines read${b.complete ? '' : ' — incomplete, not used'}; ${num(ck.lines)} on the scope’s natural accounts` : b?.state === 'loading' ? `Reading: ${budgetProgressText(b) ?? 'the budget records'}` : b?.error ?? 'Not read yet']
  ];
  // Keep the fiscal-year summary and status visible; the verbose metadata and checks are optional.
  // Store the preference across render() calls so live loading updates do not reopen the section.
  const passedChecks = checkChips.filter(c => c.classList.contains('ok')).length;
  const reportDetails = el('div', { class: 'br-head-details', id: 'budget-report-head-details', hidden: !br.detailsOpen },
    el('dl', { class: 'facts' }, ...facts.flatMap(([k, x]) => [el('dt', { text: k }), el('dd', { text: x })])),
    versionSelect,
    el('div', { class: 'br-checks', id: 'budget-report-checks', 'aria-label': 'Reconciliation checks' }, ...checkChips),
    budgetStatusLine(ctx, { id: 'budget-status-report', annual: true }));
  const toggleDetails = el('button', {
    type: 'button', class: 'btn ghost small br-info-toggle',
    'aria-expanded': String(br.detailsOpen), 'aria-controls': 'budget-report-head-details',
    text: br.detailsOpen ? 'Hide details ▲' : 'Show details ▼',
    onclick: () => {
      br.detailsOpen = !br.detailsOpen;
      reportDetails.hidden = !br.detailsOpen;
      toggleDetails.setAttribute('aria-expanded', String(br.detailsOpen));
      toggleDetails.textContent = br.detailsOpen ? 'Hide details ▲' : 'Show details ▼';
    }
  });
  const head = el('section', { class: 'card br-head', id: 'budget-report-head', 'data-state': reportState },
    el('div', { class: 'br-title' },
      el('h2', { text: `NetSuite Budget Report — ${fyLabel(v.fy)}` }),
      stateChip(reportState, reportState === 'error' ? 'does not reconcile' : ''),
      toggleDetails),
    el('p', { class: 'caption br-head-summary',
      text: `${consRep ? `The selected entity ${consWords.why} (its own Budget Available: ${NA_LABEL}). The budget cards and columns show the HQ / Consolidated figures: the approved budget ${consHeld} against the actuals and open purchase orders of all subsidiaries, labelled as such.` : hqReference ? `The full-year IT budget at ${hqReference.holder} is verified. The selected entity ${hqReference.selectedEntity} has no separately identified approved allocation; its Budget Available remains N/A.` : reportState === 'complete' ? 'Every figure is read completely.' : fs.text} · ${passedChecks} of ${checkChips.length} reconciliation checks passed. Expand for source, period, version and detailed checks.` }),
    reportDetails);
  // ---- the six report measures (annual basis), each opening its source
  const annualVcard = { ...v, budgetBasis: 'annual' };
  const LABEL = { budget: 'Budget (full year)', actual: 'Actuals (fiscal year to date)', commitments: 'Hard Commitments', totalForecast: 'Total Forecast', available: 'Budget Available (annual)', availablePct: 'Budget Available % (annual)' };
  const actualsReport = (start = [], title = 'Actuals (fiscal year to date)') => detailsSpec(ctx, { title, start, supporting: a.view.actualRows, compare: null, path: GROUP_PATH, scope: `${fyLabel(v.fy)} · ${actualsSpan} (fiscal year to date)`,
    formula: 'Σ CAD equivalent (ledger sign) of posted GL lines on the natural accounts, dated in the fiscal year to date.' });
  const cards = Object.keys(LABEL).map(id => {
    // The Budget Report previously skipped the HQ-reference fallback used by the Overview.
    // Show a separately labelled source value, never a fictitious NI Canada budget allocation.
    // The entity's own budget unavailable (held centrally, no allocation): the calculated HQ / Consolidated figure is the
    // card's value, labelled, as on the Executive Overview; otherwise the HQ reference and prompt as before.
    const k = consolidatedCard(ctx, kp[id], id, { anyPeriod: true }) ?? (id === 'budget' ? budgetReportCardKpi(kp[id], hqReference)
      : id === 'available' || id === 'availablePct' ? hqHeldAvailabilityPrompt(kp[id], hqReference) : kp[id]);
    const isHqReference = Boolean(k.reference), isConsolidated = Boolean(k.consolidated);
    const basis = isHqReference || isConsolidated ? k.basis : id === 'actual' || id === 'totalForecast'
      ? { tag: 'Fiscal year to date', text: id === 'actual' ? actualsSpan : 'actuals + open POs' }
      : cardBasis(annualVcard, id);
    return kpiCard({
      ...k, id: 'br-' + id, label: isHqReference || isConsolidated ? k.label : LABEL[id],
      icon: KPI_ICONS[id], basis, note: isHqReference || isConsolidated || k.hqBalanceLink ? k.note : null,
      ...(['budget', 'available', 'availablePct'].includes(id) && typeof k.value === 'number' && !isConsolidated && budgetOwnershipSource(a.result) ? { source: budgetOwnershipSource(a.result) } : {}),
      // A negative Budget Available (or %): red, with the Over Budget indicator, as on the Executive Overview.
      ...((id === 'available' || id === 'availablePct') && typeof k.value === 'number' && k.value < 0 ? { over: true, overText: isConsolidated ? k.overText : overText(true) } : {})
    }, { onDetails: () => isHqReference || k.hqBalanceLink ? ctx.showBudgetHoldingEntity() :
      ctx.openReport(id === 'actual' ? actualsReport() : id === 'commitments' ? paymentSpec(ctx, 'commitments') : budgetDrillSpec(ctx, { title: LABEL[id] })),
      detailsLabel: k.detailsLabel });
  });
  // ---- the report table: groups → natural accounts → budget lines. Amounts are CAD (stated in the headers), so the
  // cells carry the number alone and the ten columns fit beside the sidebar.
  const amt = x => cad(x).replace(/^(-?)CAD\s*/, '$1');
  if (!br.touched && rep.groups.length) { br.touched = true; br.groups.add(rep.groups[0].key); }
  const toggle = (set, key, label, level) => el('button', { type: 'button', class: 'br-toggle', 'aria-expanded': String(set.has(key)), title: set.has(key) ? 'Collapse' : 'Expand',
    onclick: e => { e.stopPropagation(); if (set.has(key)) set.delete(key); else set.add(key); document.getElementById('panel-budget-report')?.redraw(); } },
  el('span', { class: 'caret', 'aria-hidden': 'true', text: '▸' }), el('span', { text: label }));
  const button = (text, title, go) => el('button', { type: 'button', class: 'link-btn cell-link', text, title, onclick: e => { e.stopPropagation(); go(); } });
  const amountNode = (x, go, title) => (typeof x === 'number' && go ? button(amt(x), title + ` (${cad(x)})`, go) : el('span', { text: typeof x === 'number' ? amt(x) : x?.loading ? 'Loading…' : NA_LABEL, title: typeof x === 'number' ? cad(x) : x?.reason ?? '' }));
  const commitText = x => commitmentDisplay(x.commitments, amt, x.commitmentStatus);
  const measureCells = (row, level, start, glStart) => {
    // y: the row with the HQ / Consolidated budget measures where its own are N/A (c: the consolidated row); x: its own.
    const { y, cons: c } = withConsRow(level, row);
    const x = row;
    const st = rowState(y, ledger);
    const cm = commitText(x);
    const cc = cls => cls + (c ? ' cons-cell' : '');
    const consTitle = `HQ / Consolidated (all subsidiaries; budget ${consHeld}): ${consWords.notOwn}. Open the consolidated Budget Report`;
    const neg = n => (typeof n === 'number' && n < 0 ? ' negative' : '');
    return [
      el('td', { class: cc('num') }, c ? button(num(c.budgetLines.length), consTitle, () => ctx.showBudgetHoldingEntity())
        : isNA(x.budget) ? el('span', { text: '—', title: `No budget lines read: ${x.budget.reason}` }) : x.budgetLines.length ? button(num(x.budgetLines.length), 'Open these budget lines', () => ctx.openReport(budgetDrillSpec(ctx, { start }))) : el('span', { text: '0', title: 'No approved budget line on this natural account for the fiscal year (budget 0).' })),
      el('td', { class: cc('num') }, amountNode(y.budget, () => (c ? ctx.showBudgetHoldingEntity() : ctx.openReport(budgetDrillSpec(ctx, { start }))), c ? consTitle : 'Open the budget lines behind this figure')),
      el('td', { class: 'num' }, amountNode(x.actual, () => ctx.openReport(actualsReport(glStart)), 'Open the posted GL lines behind this figure')),
      ...(periodCol ? [el('td', { class: 'num', text: level === 'total' ? amt(v.actual.cad ?? 0) : amt(level === 'group' ? x.accounts.reduce((s2, acc) => s2 + periodActual(acc), 0) : periodActual(x)) })] : []),
      el('td', { class: 'num' }, cm.value === null ? el('span', { text: cm.text, title: cm.status.text }) : button(cm.text, 'Open the open purchase orders', () => ctx.openReport(paymentSpec(ctx, 'commitments')))),
      el('td', { class: 'num' }, amountNode(x.totalForecast)),
      el('td', { class: cc('num' + neg(y.remaining)), title: c ? consTitle : null }, amountNode(y.remaining)),
      el('td', { class: cc('num' + neg(y.available)), title: c ? consTitle : null }, amountNode(y.available)),
      el('td', { class: cc('num' + neg(y.availablePct)), text: typeof y.availablePct === 'number' ? pct(y.availablePct, 1) : y.availablePct?.loading ? 'Loading…' : NA_LABEL, title: c ? consTitle : y.availablePct?.reason ?? '' }),
      el('td', {}, stateChip(st.state), typeof y.available === 'number' && y.available < 0 ? overBudgetChip('▲ Over') : null, c ? el('span', { class: 'cons-tag', text: 'HQ / Cons.' }) : null,
        el('span', { class: 'sr', text: st.text + (typeof y.available === 'number' && y.available < 0 ? (c ? ' Over budget: the Total Forecast of all subsidiaries exceeds the HQ / Consolidated budget.' : ' Over budget: Total Forecast exceeds the budget.') : '') }))
    ];
  };
  const headers = ['Natural account group / natural account', consHead('Budget lines', true), consHead('Budget (full year, CAD)', true), 'Actuals (FY to date, CAD)', ...(periodCol ? [`Actuals · ${v.range.label} (CAD)`] : []), 'Hard Commitments (CAD)', 'Total Forecast (CAD)', consHead('Remaining (annual, CAD)', true), consHead('Budget Available (CAD)', true), consHead('Budget Available %', true), 'Status'];
  const tree = () => {
    const rows = [];
    for (const g of rep.groups) {
      const gStart = [{ bud: 'group', key: g.key, label: g.label }];
      rows.push(el('tr', { class: 'br-group', 'data-group': g.key }, el('td', {}, toggle(br.groups, g.key, `${g.label} (${g.accounts.length})`, 0)), ...measureCells(g, 'group', gStart, [crumb('category', g.key, g.label)])));
      if (!br.groups.has(g.key)) continue;
      for (const acc of g.accounts) {
        const aStart = [...gStart, { bud: 'account', key: acc.id, label: acc.label }];
        rows.push(el('tr', { class: 'br-account', 'data-account': acc.id }, el('td', { class: 'lvl-1' }, acc.budgetLines.length ? toggle(br.accounts, acc.id, acc.label, 1) : el('span', { text: acc.label })),
          ...measureCells(acc, 'account', aStart, [crumb('category', g.key, g.label), crumb('account', accountKey(a.view, acc.number), acc.label)])));
        if (!br.accounts.has(acc.id)) continue;
        const lines = [...acc.budgetLines].sort((x, y) => Math.abs(y.cad) - Math.abs(x.cad));
        // One row per NetSuite budget line: what distinguishes it (segments, line id) beside its amount, and its budget
        // record (name, version, period, entity, currency) in the measure columns, which a single line does not have.
        for (const r of lines.slice(0, BR_INLINE_LINES)) {
          rows.push(el('tr', { class: 'br-line', 'data-line': r.lineId ?? '' },
            el('td', { class: 'lvl-2' }, el('span', { text: segmentText(r) || 'No segment' }), el('span', { class: 'br-line-id', text: ` · line ${r.lineId ?? '—'}` })),
            el('td', { class: 'num lvl-2', text: '1' }), el('td', { class: 'num lvl-2', text: amt(r.cad), title: cad(r.cad) }),
            el('td', { class: 'br-line-meta', colspan: String(headers.length - 3), text: [r.budgetName, r.version, `${formatDate(r.from)} – ${formatDate(r.to)}`, r.subsidiary, r.currency && r.currency !== 'CAD' ? `${money(r.amount, r.currency)} in ${r.currency}` : r.currency].filter(Boolean).join(' · ') })));
        }
        rows.push(el('tr', { class: 'br-more' }, el('td', { class: 'lvl-2', colspan: String(headers.length) },
          button(`${lines.length > BR_INLINE_LINES ? `Show all ${num(lines.length)} budget lines` : `Open the ${num(lines.length)} budget line${lines.length === 1 ? '' : 's'}`} of ${acc.label} in the line report (sortable, exportable) →`, 'Budget line report', () => ctx.openReport(budgetDrillSpec(ctx, { start: aStart }))))));
      }
    }
    rows.push(el('tr', { class: 'br-total' }, el('td', { text: `Total — ${num(rep.accounts.length)} natural accounts` }), ...measureCells(t, 'total', [], [])));
    const all = rep.groups.every(g => br.groups.has(g.key));
    return el('div', {},
      el('div', { class: 'report-controls' }, el('button', { type: 'button', class: 'btn ghost small', id: 'br-expand-all', text: all ? 'Collapse all' : 'Expand all groups', onclick: () => {
        if (all) { br.groups.clear(); br.accounts.clear(); } else rep.groups.forEach(g => br.groups.add(g.key));
        document.getElementById('panel-budget-report')?.redraw();
      } })),
      consRep ? el('p', { class: 'cons-note', id: 'budget-report-cons-note', role: 'note', text: consNote() }) : null,
      el('div', { class: 'table-scroll' }, el('table', { class: 'br-tree', id: 'budget-report-table' },
        el('thead', {}, el('tr', {}, ...headers.map((h, i) => el('th', { scope: 'col', class: i === 0 || i === headers.length - 1 ? '' : 'num', text: h, title: /HQ \/ Cons\.$/.test(h) ? `${h.replace(/HQ \/ Cons\.$/, 'HQ / Consolidated')}: all subsidiaries, the budget ${consHeld}; ${consWords.notOwn}.` : null })))),
        el('tbody', {}, ...rows))),
      el('p', { class: 'caption', text: `Select a group or a natural account to expand it, and any figure for its source: budget figures open the NetSuite budget lines, actuals the posted GL lines, commitments the open purchase orders. Budget lines are counted once each (by line id), on one natural account; a group is the sum of its accounts, never a separate figure added on top.` }));
  };
  const flat = () => {
    const out = [];
    const rowOf = (level, group, account, row, pa, kind) => {
      const { y: x, cons: c } = withConsRow(kind, row);
      const cm = commitText(row);
      return [level, group, account, c ? c.budgetLines.length : row.budgetLines.length, cellOf(x.budget), { text: cad(row.actual ?? 0), value: row.actual }, ...(periodCol ? [{ text: cad(pa), value: pa }] : []), { text: cm.text, value: cm.value },
        cellOf(row.totalForecast), cellOf(x.remaining), cellOf(x.available), cellOf(x.availablePct, y => pct(y, 1)), STATES[rowState(x, ledger).state].label + (c ? ' (HQ / Consolidated)' : '')];
    };
    for (const g of rep.groups) {
      out.push(rowOf('Group', g.label, '', g, g.accounts.reduce((s2, acc) => s2 + periodActual(acc), 0), 'group'));
      for (const acc of g.accounts) out.push(rowOf('Natural account', g.label, acc.label, acc, periodActual(acc), 'account'));
    }
    out.push(rowOf('Total', '', '', t, v.actual.cad ?? 0, 'total'));
    return { headers: ['Level', 'Natural account group', 'Natural account', consHead('Budget lines'), consHead('Budget (full year)'), 'Actuals (FY to date)', ...(periodCol ? [`Actuals · ${v.range.label}`] : []), 'Hard Commitments', 'Total Forecast', consHead('Remaining (annual)'), consHead('Budget Available'), consHead('Budget Available %'), 'Status'],
      numeric: [3, 4, 5, 6, 7, 8, 9, 10, ...(periodCol ? [11] : [])], rows: out };
  };
  if (!ctx.panelModes.has('budget-report')) ctx.panelModes.set('budget-report', 'table');
  const reportPanel = panel(ctx, {
    id: 'budget-report', icon: 'table', wide: true, title: 'Budget Report by Natural Account',
    subtitle: `${fyLabel(v.fy)} · full-year approved budget against actuals posted ${actualsSpan} and open purchase orders · CAD · groups from the NetSuite account hierarchy`,
    tableView: tree, table: flat,
    chart: (c, body) => columnChart({ width: body.clientWidth, labels: rep.groups.map(g => g.label), format: C,
      series: [consRep ? { name: 'Budget (full year) · HQ / Consolidated, all subsidiaries', color: BUDGET_COLORS.budget, values: rep.groups.map(g => { const c = withConsRow('group', g).y.budget; return typeof c === 'number' ? c : null; }) }
        : { name: 'Budget (full year)', color: BUDGET_COLORS.budget, values: rep.groups.map(g => (typeof g.budget === 'number' ? g.budget : null)) },
        { name: consRep ? `Actuals (FY to date) · “${consEntity}”` : 'Actuals (FY to date)', color: BUDGET_COLORS.actual, values: rep.groups.map(g => g.actual) },
        { name: 'Hard Commitments', color: '#257de0', values: rep.groups.map(g => g.commitment) }],
      naSeries: typeof t.budget === 'number' || typeof withConsRow('total', t).y.budget === 'number' ? [] : ['Budget — N/A'], onSelect: i => ctx.openReport(budgetDrillSpec(ctx, { start: [{ bud: 'group', key: rep.groups[i].key, label: rep.groups[i].label }] })) }),
    trend: (c, body) => {
      const months = a.view.range.months;
      if (!months.length) return el('p', { class: 'empty', text: 'The fiscal year has not started.' });
      const series = monthlyBy(a.view.actualRows, r => itAccount(r, v.mapping)?.category, months);
      return el('div', {}, smallMultiples({ width: body.clientWidth, labels: months.map(monthShort), format: C, onSelect: item => ctx.openReport(budgetDrillSpec(ctx, { start: [{ bud: 'group', key: item.key, label: item.label }] })),
        items: rep.groups.slice(0, 6).map(g => ({ key: g.key, label: g.label, color: catColor(g.slot ?? 0), total: g.actual, values: series.get(g.key) ?? months.map(() => 0) })) }),
      el('p', { class: 'caption', text: 'Monthly actuals by group, fiscal year to date. The budget is a full-year amount and is not phased, so no monthly budget is drawn.' }));
    },
    details: () => budgetDrillSpec(ctx)
  });
  root.replaceChildren(head, otherEntityBudgetNotice(ctx, 'hq-budget-report'), el('div', { class: 'kpi-grid six' }, ...cards), reportPanel);
}

// ---------- 3. Transaction Explorer ----------
export function renderTransactions(root, ctx) {
  const v = ctx.view, ex = ctx.state.explorer;
  // Records opened from an alert or a health check may sit outside the selected period: search every loaded line.
  const source = ex.lineKeys ? [...ctx.state.rows, ...ctx.state.poRows, ...ctx.state.priorRows] : v.inPeriod;
  const local = ex.search.trim().toLowerCase();
  const searched = local ? source.filter(r => [r.tranId, r.memo, r.accountNumber, r.accountName, vendorOf(r, ctx.state.vendors).name, r.project, r.subsidiary, r.status].join(' ').toLowerCase().includes(local)) : source;
  const unique = [...new Map(searched.map(r => [r.lineKey, r])).values()];
  const result = queryLedger(unique, { stage: ex.stage, sort: ex.sort, dir: ex.dir, page: ex.page, pageSize: ex.pageSize, vendors: ctx.state.vendors, lineKeys: ex.lineKeys });
  ex.page = result.page;
  const cols = [['tranId', 'Txn ID'], ['tranDate', 'Txn date'], ['postingPeriod', 'Posting period'], ['vendor', 'Vendor'], [null, 'Description'], ['category', 'Natural account group'], ['account', 'GL'], [null, 'Cost centre'], ['project', 'Project'], ['subsidiary', 'Subsidiary'], ['amount', 'Amount (base)'], ['cad', 'Amount (CAD)'], ['stage', 'Status'], [null, 'Source']];
  const head = el('tr', {}, ...cols.map(([key, label], i) => {
    const th = el('th', { scope: 'col', class: i >= 10 && i <= 11 ? 'num' : '' });
    if (!key) { th.textContent = label; if (label === 'Cost centre') th.title = COST_CENTRE_NA.reason; return th; }
    th.setAttribute('aria-sort', ex.sort === key ? (ex.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    th.append(el('button', { type: 'button', class: 'sort', text: label + (ex.sort === key ? (ex.dir === 'asc' ? ' ▲' : ' ▼') : ''), onclick: () => { ex.dir = ex.sort === key && ex.dir === 'desc' ? 'asc' : 'desc'; ex.sort = key; ex.page = 0; ctx.rerender(); } }));
    return th;
  }));
  const body = el('tbody', {}, ...result.rows.map(r => {
    const value = itCad(r);
    const tr = el('tr', { class: 'clickable', tabindex: 0, 'aria-label': `Open transaction report for ${r.tranId ?? 'line'}` },
      el('td', { text: r.tranId ?? '—' }), el('td', { text: r.tranDate ?? '—' }), el('td', { text: r.postingPeriod ?? '—' }), el('td', { text: vendorName(ctx, r) }),
      el('td', { class: 'memo', text: r.memo ?? '', title: r.memo ?? '' }), el('td', { text: itAccount(r)?.category ?? '—' }), el('td', { text: r.accountNumber ?? '—' }),
      el('td', { class: 'muted', text: '—', title: COST_CENTRE_NA.reason }), el('td', { text: r.project ?? '—' }), el('td', { text: r.subsidiary ?? '—' }),
      el('td', { class: 'num' + (r.amount < 0 ? ' negative' : ''), text: money(r.amount, r.baseCurrency) }), el('td', { class: 'num' + ((value ?? 0) < 0 ? ' negative' : ''), text: money(value, 'CAD') }),
      el('td', {}, chip(stageTone(r), STAGES[stageOf(r)])), el('td', { class: 'muted', text: recordLabel(r.recordType) }));
    tr.addEventListener('click', () => ctx.openTransaction(r));
    tr.addEventListener('keydown', e => { if (e.key === 'Enter') ctx.openTransaction(r); });
    return tr;
  }));
  const search = el('input', { type: 'search', class: 'input', value: ex.search, placeholder: 'Search Txn ID, vendor, description, account, project…', 'aria-label': 'Search transactions' });
  search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { ex.search = search.value; ex.page = 0; ctx.rerender({ keepFocus: 'explorer-search' }); }, 200); });
  search.id = 'explorer-search';
  const stage = el('select', { class: 'input', 'aria-label': 'Line status' }, ...[['all', 'All lines'], ['posted', 'Posted actuals'], ['notposted', 'Not posted (spend documents)'], ['po', 'Purchase orders'], ['budget', 'Budget entries (not spend)']].map(([value, label]) => el('option', { value, text: label, selected: ex.stage === value })));
  stage.addEventListener('change', () => { ex.stage = stage.value; ex.page = 0; ctx.rerender(); });
  const size = el('select', { class: 'input', 'aria-label': 'Rows per page' }, ...[25, 50, 100, 250].map(n => el('option', { value: n, text: n + ' rows', selected: ex.pageSize === n })));
  size.addEventListener('change', () => { ex.pageSize = Number(size.value); ex.page = 0; ctx.rerender(); });
  const exportBtn = el('button', { type: 'button', class: 'btn ghost', onclick: () => ctx.exportLedger(result.all) }, icon('download', 14), el('span', { text: `Export ${num(result.total)} rows (CSV)` }));
  const analyse = el('button', { type: 'button', class: 'btn ghost', onclick: () => open(ctx, { title: ex.lineKeys ? `Records: ${ex.lineKeysLabel}` : 'Transaction Explorer selection', supporting: result.all, compare: null, path: ['treatment', 'account', 'vendor', 'transaction'], scope: ex.lineKeys ? 'Selected records (any loaded period)' : undefined, measure: 'Lines in the explorer selection (all stages)', amountLabel: 'Net CAD of the selection (ledger sign)', formula: 'Σ CAD equivalent (ledger sign) of the lines matching the explorer filters, search and status.' }) }, icon('chart', 14), el('span', { text: 'Analyse selection' }));
  root.replaceChildren(el('section', { class: 'card panel wide' },
    el('div', { class: 'panel-head' }, el('div', {}, el('h3', { class: 'panel-title' }, icon('search', 16), el('span', { text: 'Transaction Explorer' })),
      el('p', { class: 'panel-sub', text: `${fyLabel(v.fy)} · ${v.range.label} · IT account lines from the middleware (posted, unposted and purchase orders). Select a row for the full transaction: all GL lines, offsets, source references and treatment.` }))),
    el('div', { class: 'explorer-tools' }, search, stage, size, exportBtn, analyse,
      ex.lineKeys ? el('span', { class: 'record-filter' }, el('span', { text: `Showing records for: ${ex.lineKeysLabel}` }), el('button', { type: 'button', class: 'link-btn', text: 'Clear', onclick: () => { ex.lineKeys = null; ex.lineKeysLabel = ''; ctx.rerender(); } })) : null),
    el('div', { class: 'table-scroll tall' }, el('table', { class: 'ledger' }, el('thead', {}, head), body)),
    el('div', { class: 'pager' }, el('span', { text: `${num(result.total ? result.page * ex.pageSize + 1 : 0)}–${num(Math.min(result.total, (result.page + 1) * ex.pageSize))} of ${num(result.total)} · page ${result.page + 1} of ${result.pages}` }),
      el('button', { type: 'button', class: 'btn ghost small', text: '‹ Previous', disabled: result.page === 0, onclick: () => { ex.page -= 1; ctx.rerender(); } }),
      el('button', { type: 'button', class: 'btn ghost small', text: 'Next ›', disabled: result.page >= result.pages - 1, onclick: () => { ex.page += 1; ctx.rerender(); } }))));
}

// ---------- 4. Vendors ----------
/** Vendor concentration facts. Vendors come from transaction headers; journals without a vendor stay separate. */
function vendorSummaryCard(ctx) {
  const v = ctx.view, p = v.pareto;
  const nonVendor = v.actual.vendors.filter(x => !x.named);
  const top = p.all[0];
  const top10 = p.all.slice(0, 10).reduce((t, i) => t + i.cad, 0);
  const openRows = (label, rows) => open(ctx, { title: label, supporting: rows, path: ['source', 'account', 'transaction'], formula: `${label}: posted IT lines whose transaction header names no vendor.` });
  return el('section', { class: 'card panel' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('list', 16), el('span', { text: 'Vendor Concentration Summary' })),
      el('p', { class: 'panel-sub', text: periodText(v) }))),
    el('dl', { class: 'facts' },
      el('dt', { text: 'Vendor-attributed spend' }), el('dd', { class: 'strong', text: cad(p.total) }),
      el('dt', { text: 'Vendors with posted IT spend' }), el('dd', { text: num(p.count) }),
      el('dt', { text: 'Top 10 vendors' }), el('dd', { text: p.total ? `${cad(top10)} (${pct(top10 / p.total, 1)})` : '—' }),
      el('dt', { text: 'Largest vendor' }), el('dd', { text: top ? `${top.label} · ${pct(top.share, 1)}` : '—' }),
      el('dt', { text: 'Vendors making up 80%' }), el('dd', { text: p.toEighty ? `${p.toEighty} of ${p.count}` : '—' }),
      ...nonVendor.flatMap(x => [el('dt', { text: x.label }), el('dd', {}, el('button', { type: 'button', class: 'link-btn inline', text: `${cad(x.cad)} · ${num(x.lines)} lines →`,
        onclick: () => openRows(x.label, v.actualRows.filter(r => !vendorOf(r, ctx.state.vendors).name && (x.source === 'journal' ? /journalentry$/i.test(r.recordType ?? '') : !/journalentry$/i.test(r.recordType ?? '')))) }))])),
    el('p', { class: 'caption', text: 'Shares are of vendor-attributed spend. Journal entries carry no vendor and are never assigned one; vendor names are never used to decide whether spend is IT.' }));
}
export function renderVendors(root, ctx) {
  root.replaceChildren(
    el('div', { class: 'row two-one' }, vendorPanel(ctx, 'pareto'), vendorSummaryCard(ctx)),
    el('div', { class: 'row two' }, vendorPanel(ctx, 'top'), concentrationPanel(ctx)));
}

// ---------- 5. Spend Analysis ----------
function concentrationPanel(ctx) {
  const v = ctx.view;
  const priorVendors = v.prior.summary ? v.prior.summary.namedVendors : null;
  const priorTotal = priorVendors ? priorVendors.reduce((s, x) => s + x.cad, 0) : null;
  const top = v.pareto.all.slice(0, 8);
  const vendorSelect = item => open(ctx, { title: 'Vendor Concentration', start: [crumb('vendor', item.key, item.label)], path: ['vendor', 'product', 'month', 'transaction'], rules: ['vendor'], formula: 'Vendor share = vendor CAD ÷ vendor-attributed CAD.' });
  return panel(ctx, {
    id: 'concentration', icon: 'chart', title: 'Vendor Concentration (Year over Year)', subtitle: 'Share of vendor-attributed spend: this period vs the same period last year',
    chart: (c, body) => (priorVendors ? columnChart({ width: body.clientWidth, labels: top.map(t => (t.label.length > 12 ? t.label.slice(0, 11) + '…' : t.label)), format: x => pct(x, 1), tickFormat: x => pct(x),
      series: [{ name: 'This period', color: COLORS.CARMINE, values: top.map(t => t.share) }, { name: 'Same period last year', color: COLORS.CONTEXT, values: top.map(t => { const p = priorVendors.find(x => x.key === t.key); return p && priorTotal ? p.cad / priorTotal : 0; }) }],
      onSelect: i => vendorSelect(top[i]) })
      : priorNa(c, v.prior.state, 'The same period last year is before the middleware data start.')),
    table: () => ({ headers: ['Vendor', 'This period (CAD)', 'Share', 'Last year (CAD)', 'Share last year', 'Change in share'], numeric: [1, 2, 3, 4, 5],
      rows: v.pareto.all.map(t => { const p = priorVendors?.find(x => x.key === t.key); const ps = p && priorTotal ? p.cad / priorTotal : priorVendors ? 0 : null;
        const missing = priorChange(null, null, v.prior.state);
        return Object.assign([t.label, { text: cad(t.cad), value: t.cad }, pct(t.share, 1), priorVendors ? { text: cad(p?.cad ?? 0), value: p?.cad ?? 0 } : priorCell(null, v.prior.state), ps === null ? missing : pct(ps, 1), ps === null ? missing : `${((t.share - ps) * 100).toFixed(1)} pts`], { item: t }); }),
      onRow: cells => vendorSelect(cells.item) }),
    trend: (c, body) => multiples(c, body, top, r => vendorOf(r, c.state.vendors).name ?? '__none', vendorSelect), map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Vendor Concentration', path: ['vendor', 'product', 'month', 'transaction'], formula: 'Vendor share = vendor CAD ÷ vendor-attributed CAD, for this period and the same period last year.', rules: ['vendor'] })
  });
}
export function renderAnalytics(root, ctx) {
  const v = ctx.view, a = v.actual;
  const regionPanel = breakdownPanel(ctx, {
    id: 'region', title: 'Spend by Region', subtitle: 'NetSuite region segment on each line · select a region to drill down', items: a.regions, keyFn: r => r.region ?? '(none)', dim: 'region',
    map: (c, body, select) => dotMap({ width: body.clientWidth, items: a.regions.map(r => ({ ...r, code: r.code })), format: C, onSelect: select })
  });
  const productPanel = panel(ctx, {
    id: 'products', icon: 'list', title: 'Spend by Software / Service', subtitle: 'Product or service only where evidenced (NetSuite item or a unique planning-workbook suggestion); otherwise unidentified',
    chart: () => {
      const items = productItems(ctx);
      return hbarList({ items, format: C, limit: 12, onSelect: i => open(ctx, { title: 'Spend by Software / Service', start: [crumb('product', i.key)], path: ['product', 'vendor', 'month', 'transaction'], formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines by evidenced product or service.' }) });
    },
    table: () => ({ headers: ['Product / service', 'CAD equivalent', 'Share', 'Lines', 'Transactions'], numeric: [1, 2, 3, 4], rows: productItems(ctx).map(i => Object.assign([i.label, { text: cad(i.cad), value: i.cad }, pct(i.share, 1), i.lines, i.transactions], { item: i })),
      onRow: cells => open(ctx, { title: 'Spend by Software / Service', start: [crumb('product', cells.item.key)], path: ['product', 'vendor', 'month', 'transaction'], formula: 'Σ CAD equivalent (ledger sign) by evidenced product or service.' }) }),
    trend: 'Use Details to break each product or service down by month.', map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: 'Journals (corrections, reclassifications, allocations) are never assigned to a product. Load the planning workbook in Budget vs. Actual › Budget & Payments for suggested, unconfirmed links.' }),
    details: c => detailsSpec(c, { title: 'Spend by Software / Service', path: ['product', 'vendor', 'month', 'transaction'], formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines grouped by evidenced product or service.' })
  });
  root.replaceChildren(
    el('div', { class: 'row two' }, categoryPanel(ctx, 'treemap'), productPanel),
    el('div', { class: 'row two' }, breakdownPanel(ctx, { id: 'project', title: 'Spend by Project', subtitle: 'Project segment · lines without a project grouped as “No project”', items: a.projects, keyFn: r => r.project ?? '(none)', dim: 'project' }), heatPanel(ctx, 'account')),
    el('div', { class: 'row two' },
      breakdownPanel(ctx, { id: 'subsidiary', title: 'Spend by Subsidiary', subtitle: 'Cost-centre breakdown is N/A (not populated); subsidiary shown instead', items: a.subsidiaries, keyFn: r => r.subsidiary ?? 'Unassigned', dim: 'subsidiary' }),
      regionPanel),
    el('div', { class: 'row two' },
      breakdownPanel(ctx, { id: 'source', title: 'Spend by Source Document', subtitle: 'Record type that posted the IT GL line', items: a.sources.map(s => ({ ...s, label: recordLabel(s.key) })), keyFn: r => r.recordType, dim: 'source', path: ['source', 'treatment', 'account', 'transaction'] }),
      panel(ctx, {
        id: 'currency', icon: 'table', title: 'Currency-Separated Reporting', subtitle: 'Base currencies are never added together; CAD equivalent from the middleware · select a currency to drill down',
        table: () => ({ headers: ['Base currency', 'Subsidiaries', 'Lines', 'Amount (base)', 'CAD equivalent', 'Share', 'Without CAD'], numeric: [2, 3, 4, 5, 6],
          rows: a.currencies.map(c => Object.assign([c.key, c.subsidiaries.join(', '), c.lines, { text: money(c.amount, c.key, 0), value: c.amount }, { text: cad(c.cad), value: c.cad }, pct(c.share, 1), c.missingCad], { key: c.key })),
          onRow: cells => open(ctx, { title: 'Currency-Separated Reporting', start: [crumb('currency', cells.key)], path: ['currency', 'subsidiary', 'account', 'transaction'], rules: ['missingCad'], formula: 'Base-currency amounts are summed per currency only. Cross-currency totals use the middleware CAD equivalent.' }) }),
        trend: 'Use the category or subsidiary trends.', map: NO_MAP,
        details: c => detailsSpec(c, { title: 'Currency-Separated Reporting', path: ['currency', 'subsidiary', 'account', 'transaction'], formula: 'Base-currency amounts are summed per currency only. Cross-currency totals use the middleware CAD equivalent.', rules: ['missingCad'] })
      })));
}
let productMemo = { key: null, items: [] };
function productItems(ctx) {
  const v = ctx.view, d = ctx.drillContext();
  const key = `${v.actualRows.length}|${d.sig}|${JSON.stringify(ctx.state.filters)}|${v.range.from}|${v.range.to}`;
  if (productMemo.key !== key) {
    const groups = new Map();
    for (const r of v.actualRows) { const k = DIMENSIONS.product.key(r, d); const g = groups.get(k) ?? []; g.push(r); groups.set(k, g); }
    const all = totals(v.actualRows).cad;
    productMemo = { key, items: [...groups].map(([k, rows]) => { const t = totals(rows); return { key: k, label: k, cad: t.cad ?? 0, lines: t.lines, transactions: t.transactions, share: all ? (t.cad ?? 0) / all : null }; }).sort((x, y) => Math.abs(y.cad) - Math.abs(x.cad)) };
  }
  return productMemo.items;
}

// ---------- 5. Trends & Forecast ----------
export function renderTrends(root, ctx) {
  const v = ctx.view, proj = v.projection;
  const labels = v.series.map(p => monthShort(p.month));
  const anomalyMonths = new Set(v.anomalies.map(a => a.month));
  const perMonth = v.series.map(p => (p.future && proj && !proj.complete ? proj.perDay * (daysBetween(p.month + '-01', monthEnd(p.month)) + 1) : null));
  const priorFullYear = v.series.every(p => p.prior !== null) ? v.series.reduce((s, p) => s + p.prior, 0) : null;
  // Seasonality needs the whole prior fiscal year: not loaded / loading until it is read; N/A if part is before the data start.
  const seasonState = v.priorFy?.state === 'available' ? 'unavailable' : v.priorFy?.state ?? 'unavailable';
  const seasonMissing = priorChange(null, null, seasonState);
  const monthly = panel(ctx, {
    id: 'trend-monthly', icon: 'chart', title: 'Monthly IT Spend vs. Prior Year', subtitle: '▲ marks a month more than ±50% from its trailing 3-month average · select a month to explain it',
    chart: (c, body) => columnChart({ width: body.clientWidth, labels, format: C, marks: v.series.map(p => anomalyMonths.has(p.month)),
      series: [{ name: `${fyLabel(v.fy)} actual`, color: COLORS.CARMINE, values: v.series.map(p => p.cad), partial: v.series.map(p => p.partial) }, { name: priorSeriesName(v, `${fyLabel(v.fy - 1)} actual`), color: COLORS.CONTEXT, values: v.series.map(p => p.prior) }],
      onSelect: i => openMonth(c, v.series[i].month, 'Monthly IT Spend') }),
    table: () => ({ headers: ['Month', 'This year (CAD)', 'Prior year (CAD)', 'Change', 'Anomaly'], numeric: [1, 2, 3],
      rows: v.series.map(p => Object.assign([monthLong(p.month), p.cad === null ? 'N/A' : { text: cad(p.cad), value: p.cad }, priorCell(p.prior, seriesPriorState(v, p.month)), p.prior === null ? priorChange(null, null, seriesPriorState(v, p.month)) : p.cad !== null && p.prior ? signedPct((p.cad - p.prior) / Math.abs(p.prior)) : '—', anomalyMonths.has(p.month) ? 'Yes' : ''], { month: p.month })),
      onRow: cells => openMonth(ctx, cells.month, 'Monthly IT Spend') }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Monthly IT Spend', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare, scope: fyScope(v), explain: FORECAST_ASSUMPTIONS.slice(2), formula: 'Σ CAD equivalent of posted IT GL lines per month; prior year uses the same months of the previous fiscal year.', rules: ['anomaly', 'yoy'] })
  });
  const forecast = panel(ctx, {
    id: 'trend-forecast', icon: 'forecast', title: 'Forecast vs. Actual (Run-Rate Projection)', subtitle: 'Approved forecast N/A · dashed = arithmetic run-rate for remaining months · select a month for its basis',
    chart: (c, body) => columnChart({ width: body.clientWidth, labels, format: C, series: [{ name: 'Actual', color: COLORS.CARMINE, values: v.series.map(p => p.cad), partial: v.series.map(p => p.partial) }],
      overlays: [{ name: 'Run-rate projection', color: '#c47f00', values: perMonth, dashed: true }], naSeries: ['Approved forecast — N/A'], onSelect: i => openMonth(c, v.series[i].month, 'Forecast vs. Actual') }),
    table: () => ({ headers: ['Month', 'Actual (CAD)', 'Run-rate projection (CAD)', 'Approved forecast'], numeric: [1, 2],
      rows: [...v.series.map((p, i) => Object.assign([monthLong(p.month), p.cad === null ? '—' : { text: cad(p.cad), value: p.cad }, perMonth[i] === null ? '—' : { text: cad(perMonth[i]), value: perMonth[i] }, NA_LABEL], { month: p.month })),
        ['Full year', { text: cad(v.fyActual), value: v.fyActual }, proj ? { text: cad(proj.projection), value: proj.projection } : '—', NA_LABEL]],
      onRow: cells => (cells.month ? openMonth(ctx, cells.month, 'Forecast vs. Actual') : ctx.openReport(forecastSpec(ctx))) }),
    trend: ALREADY_TREND, map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: proj ? (proj.complete ? 'The fiscal year is complete; no projection needed.' : `Run-rate = ${C(v.fyActual)} ÷ ${proj.elapsedDays} days × ${proj.totalDays} days = ${C(proj.projection)}. Arithmetic only — not an approved forecast.`) : 'Run-rate needs the fiscal-year actuals to finish loading.' }),
    details: () => forecastSpec(ctx)
  });
  const cumulative = cumulativePanel(ctx);
  const seasonality = panel(ctx, {
    id: 'seasonality', icon: 'trend', title: 'Seasonality Analysis', subtitle: 'Each month as % of the prior fiscal year’s full-year IT spend',
    chart: (c, body) => (priorFullYear ? lineChart({ width: body.clientWidth, labels, format: x => pct(x, 1), tickFormat: x => pct(x), series: [
      { name: `${fyLabel(v.fy - 1)} profile`, color: COLORS.CONTEXT, values: v.series.map(p => p.prior / priorFullYear), dashed: true },
      { name: `${fyLabel(v.fy)} months`, color: COLORS.CARMINE, values: v.series.map(p => (p.cad === null ? null : p.cad / priorFullYear)) }], onSelect: i => openMonth(c, v.series[i].month, 'Seasonality Analysis') })
      : priorNa(c, seasonState, 'A complete prior fiscal year is needed; it is not fully available in the middleware.')),
    table: () => ({ headers: ['Month', 'Prior-year share', 'This-year share (of prior full year)'], numeric: [1, 2], rows: v.series.map(p => [monthLong(p.month), priorFullYear ? pct(p.prior / priorFullYear, 1) : seasonMissing, priorFullYear && p.cad !== null ? pct(p.cad / priorFullYear, 1) : seasonMissing]) }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Seasonality', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare, scope: fyScope(v), formula: 'Month share = month CAD ÷ prior fiscal year full-year CAD (same denominator for both years, so level and pattern are comparable).' })
  });
  const anomalyCard = el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('alert', 16), el('span', { text: 'Anomaly Markers' }))),
    v.anomalies.length ? dataTable({ headers: ['Month', 'Spend', 'Trailing 3-month average', 'Difference'], numeric: [1, 2, 3], rows: v.anomalies.map(a => Object.assign([monthLong(a.month), C(a.cad), C(a.average), signedPct(a.change)], { month: a.month })), onRow: cells => { const alert = v.alerts.find(x => x.rule === 'anomaly' && x.month === cells.month); if (alert) ctx.openReport(alertSpec(ctx, alert)); else openMonth(ctx, cells.month, 'Anomaly Markers'); } })
      : el('p', { class: 'empty', text: `No complete month deviates more than ±${THRESHOLDS.anomalyRatio * 100}% from its trailing 3-month average.` }));
  // Executive summary, forecast status and utilization (moved here from the former overview).
  const side = el('div', { class: 'row three' }, summaryCard(ctx), forecastCard(ctx), utilizationCard(ctx));
  root.replaceChildren(priorControl(ctx), side, periodDrillPanel(ctx), el('div', { class: 'row two' }, monthly, forecast), el('div', { class: 'row three' }, cumulative, seasonality, anomalyCard));
  ctx.onLayout(() => drawSideCharts(ctx, side));
}
/** Year → quarter → month → category → transactions, across the prior and current fiscal years. */
function periodDrillPanel(ctx) {
  const v = ctx.view;
  const rows = [...v.priorFyActualRows, ...v.fyActualRows];
  const done = loadedMonths(v);
  const quarters = [v.fy - 1, v.fy].flatMap(fy => [1, 2, 3, 4].map(q => {
    const months = quarterMonths(fy, q);
    const started = months.filter(m => m + '-01' <= v.today);
    const loaded = started.length > 0 && started.every(m => done.has(m));
    const key = `${fy}-Q${q}`;
    const value = loaded ? rows.filter(r => fiscalQuarterOf(r.tranDate).key === key).reduce((s, r) => s + (itCad(r) ?? 0), 0) : null;
    // A prior-year quarter not read: “Not loaded” until requested, “Loading…” once requested, N/A before the data start.
    const missing = value !== null || !started.length ? null : started.some(m => m + '-01' < DATA_START) ? 'N/A'
      : fy === v.fy - 1 && v.priorFy?.requested === false ? 'Not loaded' : fy === v.fy - 1 && v.priorFy?.state === 'loading' ? 'Loading…' : 'N/A (not loaded)';
    return { fy, q, key, label: `${fyLabel(fy).replace('FY ', 'FY')} Q${q}`, months, value, missing, partial: loaded && (started.length < 3 || months.includes(monthOf(v.today))), future: !started.length };
  }));
  const liveRows = view => [...view.priorFyActualRows, ...view.fyActualRows];
  const spec = start => detailsSpec(ctx, { title: 'Period Drill-Down', supporting: rows, path: PERIOD_PATH, start, compare: view => fyCompare(view, liveRows(view)),
    refresh: () => ({ rows: liveRows(ctx.view) }), scope: `${fyLabel(v.fy - 1)} and ${fyLabel(v.fy)} to date`,
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines by fiscal year, quarter and month.', explain: FORECAST_ASSUMPTIONS, runRate: runRateOf(v) });
  // A prior-year quarter that is not read would open as an empty (zero) report: it stays closed until loaded.
  const select = i => { const q = quarters[i]; if (q.future || (q.fy !== v.fy && q.value === null)) return; ctx.openReport(spec([crumb('year', String(q.fy)), crumb('quarter', q.key)])); };
  return panel(ctx, {
    id: 'period-drill', icon: 'chart', title: 'Period Drill-Down: Year → Quarter → Month → Natural Account Group → Transactions', wide: true,
    subtitle: 'Posted IT spend by fiscal quarter, prior and current fiscal year · select a quarter to explain its months, categories, reversals and transactions',
    chart: (c, body) => columnChart({ width: body.clientWidth, height: 220, labels: quarters.map(q => q.label), format: C, tickFormat: undefined,
      series: [{ name: 'Posted IT spend (CAD)', color: COLORS.CARMINE, values: quarters.map(q => q.value), partial: quarters.map(q => q.partial) }], dim: quarters.map(q => q.fy !== v.fy), onSelect: select }),
    table: () => ({ headers: ['Fiscal quarter', 'Months', 'CAD equivalent', 'Same quarter a year earlier', 'Change', 'Status'], numeric: [2, 3, 4],
      rows: quarters.map((q, i) => { const p = quarters.find(x => x.fy === q.fy - 1 && x.q === q.q); return Object.assign([q.label, q.months.map(m => monthShort(m)).join('–'), q.value === null ? (q.future ? 'Future' : q.missing) : { text: cad(q.value), value: q.value },
        p?.value === null || p?.value === undefined ? (p?.missing ?? 'N/A') : { text: cad(p.value), value: p.value }, p?.value && q.value !== null ? signedPct((q.value - p.value) / Math.abs(p.value)) : p && p.value === null && !p.future ? p.missing : '—',
        q.future ? 'Future' : q.value === null ? q.missing : q.partial ? 'Partial' : 'Complete'], { i }); }),
      onRow: cells => select(cells.i) }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: () => spec([])
  });
}

// ---------- 6. Alerts & Exceptions ----------
/** Exception → affected accounts and transactions → financial impact → evidence and recommended action. */
const pctText = x => (x === null || x === undefined ? 'N/A' : signedPct(x));
function warningEvidence(ctx, a) {
  const v = ctx.view, s = ctx.state;
  const rule = RULES.find(r => r.id === a.rule);
  const base = { title: a.title, measure: 'Exception analysis', rules: [a.rule], formula: `Rule: ${rule?.label ?? a.rule}.`, compare: null, path: ['account', 'vendor', 'transaction'] };
  if (a.rule === 'duplicate') {
    const d = duplicateEvidence(v.duplicates, s.vendors);
    const exposure = d.exposure === null ? `${cad(d.exposureKnown)} known; ${d.exposureUnknown} group(s) without a CAD equivalent (N/A)` : cad(d.exposure);
    return detailsSpec(ctx, { ...base, supporting: d.groups.flatMap(g => g.rows), path: ['vendor', 'account', 'transaction'], measure: 'Possible duplicate bills (unverified)', amountLabel: 'Bills in the groups (CAD, ledger sign)',
      headline: { label: 'Potential exposure (unverified)', value: exposure, detail: `${d.groupCount} suspected duplicate group${d.groupCount === 1 ? '' : 's'} · ${d.transactionCount} bills · ${d.lines} lines`, tone: 'warning', state: 'Unverified' },
      evidence: { kind: 'duplicate', data: d },
      formula: 'Group = posted vendor bills or credits with the same vendor, transaction date, base currency and line amount on different transactions. Potential exposure = Σ CAD of the bills in a group after the first-entered one. Unverified: nothing is deducted, removed or excluded from any total.',
      recommendation: 'Ask Accounts Payable to compare invoice numbers, PDFs and payment runs for each group. Request a credit or void only for confirmed duplicates; record a confirmed false positive so it can be dismissed.' });
  }
  if (a.rule === 'anomaly' && a.month) {
    const e = anomalyEvidence({ series: v.series, rows: v.fyActualRows, month: a.month, vendors: s.vendors });
    if (!e) return null;
    return detailsSpec(ctx, { ...base, supporting: v.fyActualRows, start: [crumb('month', a.month)], path: ['month', 'category', 'vendor', 'transaction'], compare: fyCompare, scope: fyScope(v),
      headline: { label: `${monthLong(a.month)} actual vs. trailing 3-month average`, value: e.complete ? `${cad(e.cad)} · ${e.difference >= 0 ? '+' : '−'}${cad(Math.abs(e.difference))} (${pctText(e.deviation)})` : NA_LABEL,
        detail: e.complete ? `Average of ${e.window.map(w => monthShort(w.month)).join(', ')}: ${cad(e.average)}` : 'Fewer than three complete trailing months loaded.', tone: 'warning', state: 'Anomaly' },
      evidence: { kind: 'anomaly', data: e },
      formula: 'Anomaly = month more than ±' + Math.round(THRESHOLDS.anomalyRatio * 100) + '% from the average of the three complete months before it. Difference = month actual − average; deviation = difference ÷ |average|. Contributions compare each category, account and vendor with its own 3-month average.',
      recommendation: 'Review the largest contributing transactions with the budget holder: confirm whether they are one-off (annual renewals, prepayments, reclassifications) or a new run-rate, and whether any belong to another period.' });
  }
  if (a.rule === 'pending') {
    const rows = v.notPosted.rows.filter(r => stageOf(r) === 'pending');
    const e = pendingEvidence({ rows, headers: s.vendors, today: v.today, postedCad: v.actual.cad });
    return detailsSpec(ctx, { ...base, supporting: rows, path: ['vendor', 'account', 'transaction'], measure: 'Pending approval (not posted)', amountLabel: 'Pending amount (CAD, not posted)', inclusion: [{ label: 'Pending approval: not posted, not in actuals', included: false, rows }],
      headline: { label: 'Total pending approval (not posted)', value: e.cad === null ? NA_LABEL : cad(e.cad) + (e.complete ? '' : ' (partial)'),
        detail: `${e.count} document${e.count === 1 ? '' : 's'} · ${e.lines} lines · ${e.aged.length} older than ${e.ageDays} days${e.complete ? '' : ` · ${e.missingCadTransactions} without a CAD equivalent (N/A)`}`, tone: e.aged.length ? 'warning' : 'info', state: 'Not posted' },
      evidence: { kind: 'pending', data: e },
      formula: 'Pending = IT lines of documents whose status is pending approval (not posted). Age = days from the transaction date to today. These are separate from posted actual expenditure and from purchase-order commitments.',
      recommendation: `Ask the approvers to approve or reject the ${e.aged.length ? `${e.aged.length} document${e.aged.length === 1 ? '' : 's'} older than ${e.ageDays} days first` : 'oldest documents first'}; anything approved will post to actuals.` });
  }
  if (a.rule === 'missingCad') {
    const rows = v.actualRows.filter(r => itCad(r) === null);
    const memo = ctx.cadDiagnosis?.() ?? null;
    const e = missingCadEvidence(rows, v.actualRows, s.vendors, diagnoseMissingCad(rows, null, { headers: s.vendors, known: memo?.known, error: memo?.error ?? null }));
    return detailsSpec(ctx, { ...base, supporting: rows, path: ['account', 'transaction'], amountLabel: 'CAD impact', inclusion: [{ label: 'No CAD equivalent: excluded from CAD totals', included: false, rows }],
      headline: { label: 'CAD impact', value: 'Unavailable (N/A, not zero)', detail: `${e.lines} line${e.lines === 1 ? '' : 's'} on ${e.transactionCount} transaction${e.transactionCount === 1 ? '' : 's'} · ${e.byBaseCurrency.map(c => money(c.amount, c.key)).join(' · ')} in original currency`, tone: 'warning', state: 'Excluded' },
      evidence: { kind: 'missingCad', data: e },
      formula: 'Lines whose middleware CAD equivalent is empty. They are counted and listed in their original currency and excluded from every CAD total. The dashboard applies no exchange rate of its own.',
      recommendation: `${missingCadCause(e.diagnosis)} ${e.diagnosis.remedy}` });
  }
  return null;
}
export function alertSpec(ctx, a) {
  const v = ctx.view;
  const rule = RULES.find(r => r.id === a.rule);
  const base = { title: a.title, measure: 'Exception analysis', rules: [a.rule], recommendation: RECOMMENDATIONS[a.rule], formula: `Rule: ${rule?.label ?? a.rule}.`, compare: null };
  const impactOf = rows => { const t = totals(rows); return [['Rule', rule?.label ?? a.rule], ['Severity', a.severity], ['Evidence', a.detail], ['Affected lines', num(t.lines)], ['Affected transactions', num(t.transactions)],
    ['Affected IT accounts', [...new Set(rows.map(r => r.accountNumber))].sort().join(', ') || '—'], ['Financial impact (CAD, ledger sign)', cad(t.cad)], ['Lines without a CAD equivalent', num(t.missingCad)]]; };
  // Payment exceptions open the payment report at the matching invoice or PO list (vendor, invoice, due date, amounts).
  if (a.rule === 'partialPo') return paymentSpec(ctx, 'commitments');
  if (a.rule === 'overdueInvoice') return paymentSpec(ctx, 'overdue');
  if (a.rule === 'paymentHold') return { ...paymentSpec(ctx, 'unpaid'), start: [PAY_START.hold] };
  if (a.rule === 'pendingPastDue') return { ...paymentSpec(ctx, 'overdue'), start: [PAY_START.pending] };
  // The four management warnings open a full evidence report: groups, months, documents or currencies, then transactions.
  const evidence = warningEvidence(ctx, a);
  if (evidence) return evidence;
  if (a.lineKeys.length) {
    const imp = exceptionImpact(a.lineKeys, [...ctx.state.rows, ...ctx.state.priorRows, ...ctx.state.poRows]);
    return detailsSpec(ctx, { ...base, supporting: imp.rows, path: ['account', 'treatment', 'vendor', 'transaction'], amountLabel: 'Affected amount (CAD, ledger sign)', scope: 'Records named by the exception (any loaded period)', impact: impactOf(imp.rows) });
  }
  if (a.rule === 'anomaly' && a.month) {
    const monthRows = v.fyActualRows.filter(r => monthOf(r.tranDate) === a.month);
    return detailsSpec(ctx, { ...base, supporting: v.fyActualRows, start: [crumb('month', a.month)], path: ['month', 'category', 'vendor', 'transaction'], compare: fyCompare, scope: fyScope(v),
      impact: [...impactOf(monthRows), ['Trailing 3-month average', cad(a.average)], ['Difference from the average', cad(totals(monthRows).cad - a.average)]], explain: ['The trailing average uses the three complete months before this one. Review the largest transactions, reversals and reclassifications in the month.'] });
  }
  if (a.rule === 'vendor' && a.vendor) {
    const rows = v.actualRows.filter(r => DIMENSIONS.vendor.key(r, ctx.drillContext()) === a.vendor);
    return detailsSpec(ctx, { ...base, supporting: v.actualRows, start: [crumb('vendor', a.vendor)], path: ['vendor', 'product', 'month', 'transaction'], compare: priorCompare, impact: impactOf(rows) });
  }
  if (a.rule === 'yoy') return detailsSpec(ctx, { ...base, path: ['category', 'vendor', 'treatment', 'transaction'], compare: priorCompare, impact: impactOf(v.actualRows) });
  if (a.rule === 'vendorUnresolved') {
    const rows = v.fyActualRows.filter(r => /^vendor(bill|credit)$/.test(r.recordType ?? '') && !vendorOf(r, ctx.state.vendors).name);
    return detailsSpec(ctx, { ...base, supporting: rows, path: ['account', 'transaction'], scope: fyScope(v), impact: impactOf(rows) });
  }
  return detailsSpec(ctx, { ...base, supporting: [], path: ['transaction'], impact: [['Rule', rule?.label ?? a.rule], ['Severity', a.severity], ['Evidence', a.detail]],
    empty: 'This exception concerns data availability or a missing data source; it has no individual financial records.' });
}
export function renderAlerts(root, ctx) {
  const v = ctx.view, f = ctx.state.alertFilter;
  const counts = v.alerts.reduce((m, a) => ({ ...m, [a.severity]: (m[a.severity] ?? 0) + 1 }), {});
  const filterBtn = (value, label) => el('button', { type: 'button', class: 'seg-btn', 'aria-pressed': String(f === value), text: `${label}${value === 'all' ? '' : ` (${counts[value] ?? 0})`}`, onclick: () => { ctx.state.alertFilter = value; ctx.rerender(); } });
  const shown = v.alerts.filter(a => f === 'all' || a.severity === f);
  const triggered = new Set(v.alerts.map(a => a.rule));
  root.replaceChildren(
    el('section', { class: 'card panel wide' },
      el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('alert', 16), el('span', { text: 'Alerts & Exceptions' })),
        el('div', { class: 'seg' }, filterBtn('all', 'All'), filterBtn('critical', 'Critical'), filterBtn('warning', 'Warning'), filterBtn('info', 'Info'))),
      el('ul', { class: 'alert-list' }, ...shown.map(a => el('li', {}, chip(a.severity),
        el('div', { class: 'alert-text' }, el('strong', { text: a.title }), el('span', { text: a.detail }), RECOMMENDATIONS[a.rule] ? el('span', { class: 'muted', text: 'Recommended action: ' + RECOMMENDATIONS[a.rule] }) : null),
        el('div', { class: 'alert-actions' },
          el('button', { type: 'button', class: 'btn small', text: 'Analyse', title: 'Affected accounts, transactions, financial impact, evidence and recommended action', onclick: () => ctx.openReport(alertSpec(ctx, a)) }),
          a.lineKeys.length ? el('button', { type: 'button', class: 'btn ghost small', text: `View ${num(new Set(a.lineKeys).size)} records`, onclick: () => ctx.goExplorer(a.lineKeys, a.title) }) : null))))),
    el('section', { class: 'card panel wide' },
      el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('list', 16), el('span', { text: 'Exception Rules' })), el('p', { class: 'panel-sub', text: 'Rules needing budget or cost-centre data stay unavailable until that data exists.' })),
      dataTable({ headers: ['Rule', 'Status', 'Recommended action'], rows: RULES.map(r => [r.label, r.needs ? chipCell('na', `Unavailable — ${r.needs === 'budget' ? 'needs budget data (budget:read)' : 'cost centre not populated'}`)
        : r.id === 'yoy' && v.prior.state !== 'available' ? chipCell('na', v.prior.state === 'notLoaded' ? 'Not checked — comparison not loaded' : v.prior.state === 'loading' ? 'Not checked — comparison loading' : 'Not checked — N/A before data start') : triggered.has(r.id) ? chipCell('warning', 'Triggered') : chipCell('ok', 'Clear'), { text: RECOMMENDATIONS[r.id] ?? '—', cls: 'muted' }]) })));
}

// ---------- 7. Data Health ----------
/** Data Health: the prior fiscal year (read on request), with months read and why any are missing. */
function priorHealthRow(v, h) {
  const p = v.priorFy ?? { state: v.prior.state };
  const months = `${h.completeness.priorLoaded} of ${h.completeness.priorMonths} month chains loaded`;
  if (p.state === 'notLoaded') return ['Prior fiscal year', 'Same endpoint, previous fiscal year (read on request)', chip('na', 'Not loaded · on request'), `${months}. Read with “Load prior-year comparison” (Trends & Forecast or a report); until then comparisons show “Not loaded”, not zero.`];
  if (p.state === 'unavailable') return ['Prior fiscal year', 'Same endpoint, previous fiscal year', stateChip('unavailable'), 'Before the data start (N/A, not zero).'];
  return ['Prior fiscal year', 'Same endpoint, previous fiscal year', stateChip(p.state === 'available' ? 'complete' : 'loading'), months];
}
export function renderHealth(root, ctx) {
  const v = ctx.view, h = v.health;
  const itRows = v.scopedRows.filter(r => itAccount(r));
  const healthSpec = (title, opts) => detailsSpec(ctx, { title, compare: null, scope: `${fyLabel(v.fy)} · all loaded IT account lines (all stages)`, amountLabel: 'Net CAD of these lines (ledger sign, all stages)', measure: 'Data quality analysis', ...opts });
  const healthReport = (title, opts) => ctx.openReport(healthSpec(title, opts));
  const loadSpec = () => healthSpec('Load Completeness and Reconciliation', { supporting: [...ctx.state.rows, ...ctx.state.priorRows], path: ['year', 'month', 'source', 'transaction'], rules: ['load', 'stale'], scope: 'All loaded IT account lines, both fiscal years', formula: 'Per month chain: lines loaded − lines the middleware reported (meta.total).',
    explain: [`Line-count difference across ${h.reconciliation.checkedChains} month chains: ${num(h.reconciliation.difference)}.`, h.reconciliation.difference ? 'Lines the middleware reported but did not return cannot be listed individually; reload the month to retry.' : 'Every loaded month chain matches the line count reported by the middleware.', `Reconciliation against a Finance control total: ${NA_LABEL}. ${h.reconciliation.financeControl.reason}`] });
  const reports = {
    mapping: () => healthReport('Natural Account Scope Check', { supporting: itRows, path: ['mapping', 'account', 'transaction'], rules: ['mapping'], formula: 'Coverage = lines on the natural accounts in scope whose NetSuite name path is still under the scope root ÷ all lines on those accounts.' }),
    fields: () => healthReport('Missing Source Fields', { supporting: itRows, path: ['missing', 'account', 'transaction'], formula: 'Fields checked per line: cost centre, project, region, location, CAD equivalent and (for bills) vendor. Missing values are N/A, never zero.' }),
    cad: () => healthReport('CAD-Equivalent Coverage', { supporting: v.fyActualRows, path: ['currency', 'missing', 'transaction'], rules: ['missingCad', 'cadSign'], measure: 'Posted IT actuals', amountLabel: 'Net CAD (ledger sign)', formula: 'Coverage = posted IT lines with a CAD equivalent ÷ all posted IT lines.' }),
    vendors: () => healthReport('Vendor Resolution', { supporting: v.fyActualRows.filter(r => /^vendor(bill|credit)$/.test(r.recordType ?? '')), path: ['vendor', 'transaction'], rules: ['vendorUnresolved'], measure: 'Posted bill and credit lines', amountLabel: 'Net CAD (ledger sign)', formula: 'Resolution = bill and credit lines whose transaction header names an entity ÷ all bill and credit lines.' }),
    load: () => ctx.openReport(loadSpec())
  };
  const tile = (label, value, fraction, note, report) => el('article', { class: 'card kpi health-tile' }, el('div', { class: 'kpi-label', text: label }), el('div', { class: 'kpi-value', text: value }), fraction === undefined ? null : meter(fraction, label), el('div', { class: 'kpi-note', text: note }),
    el('div', { class: 'kpi-foot' }, el('span', {}), el('button', { type: 'button', class: 'link-btn', text: 'View details', onclick: report })));
  const FIELD_LABEL = { costCentre: 'Cost centre', expenseCategory: 'Expense category', project: 'Project', region: 'Region', location: 'Location' };
  const field = name => {
    const f = h.fields[name];
    return Object.assign([FIELD_LABEL[name], f.populated, f.total, f.total && !f.populated ? chipCell('na', 'Not populated in source (N/A, not zero)') : chipCell(f.populated === f.total ? 'ok' : 'info', pct(f.total ? f.populated / f.total : null, 1))], { name });
  };
  const budget = h.budget;
  const req = h.requests;
  const ledgerState = v.loadComplete ? 'complete' : v.load?.error ? 'error' : ctx.state.loading ? (v.actualRows.length ? 'partial' : 'loading') : 'partial';
  const docs = ctx.state.docLoad ?? { loaded: 0, failed: 0 };
  const sources = [
    ['IT GL lines', 'GET /api/v1/transactions/lines (accountId filter: the scope’s accounts)', stateChip(ledgerState), `${num(req.count)} requests · ${num(req.retries)} retries · ${num(req.failures)} failed${v.load?.error ? ` · ${v.load.error}` : ''}`],
    ['Transaction drill-down', 'GET /api/v1/transactions/lines (transactionId filter)', chip('ok', 'On demand'), 'All GL lines of one transaction, loaded when a transaction report opens.'],
    ['IT purchase orders', 'GET /api/v1/transactions/lines (recordType purchaseorder)', stateChip(h.completeness.po?.done ? 'complete' : 'loading'), `${num(h.completeness.po?.loaded ?? 0)} lines since the data start`],
    ['PO and bill documents (unbilled, settlement)', 'GET /api/v1/transactions/:id (one document a request, retried)', stateChip(docs.failed ? 'error' : !v.payments || v.payments.commitmentStatus?.state === 'loading' || v.payments.commitments.unresolvedLoading ? 'loading' : 'complete', docs.failed ? `${num(docs.failed)} unreadable` : ''),
      `${num(docs.loaded)} read · ${num(docs.failed)} unreadable after retries. An unreadable PO is bounded between 0 and its open line value; retried automatically once the load completes.`],
    ['Transaction headers', 'GET /api/v1/transactions (transactionId list)', stateChip(h.vendors.done ? 'complete' : 'loading'), `${num(h.vendors.resolved ?? 0)} of ${num(h.vendors.requested ?? 0)} vendor documents resolved; journal headers give the stated purpose and reversal flag.`],
    priorHealthRow(v, h),
    ['Budget entries in the transaction feed', 'GET /api/v1/transactions/lines (budget record type)', stateChip(v.loadComplete ? 'complete' : 'loading'), `${v.budgetEntries.list.length ? `${v.budgetEntries.list.length} found · ${v.budgetEntries.approved} approved.` : 'None found.'} Budget records are never counted as spend. Pending entries are not used as the approved budget.`],
    // The budget lines the view loaded decide the state; the endpoint check is shown until they are requested.
    (bl => ['Budgets', bl ? 'GET /api/v1/budget (records) + /api/v1/budget/lines (?budgetId=, paged)' : budget?.path ?? '/api/v1/budget', bl ? budgetLoadChip(bl) : stateChip(budgetSourceState(budget), budget && !budget.available && budget.httpStatus ? `HTTP ${budget.httpStatus}` : ''),
      bl?.state === 'ok' ? `${num(bl.received ?? bl.rows?.length ?? 0)} of ${bl.total === null || bl.total === undefined ? '?' : num(bl.total)} budget line(s) read for the selected year${bl.complete ? '' : ' — incomplete, not used'}; see Approved Budget Source below.`
        : bl?.state === 'loading' ? `Reading: ${budgetProgressText(bl) ?? 'the budget records'}.` : bl?.state === 'error' ? bl.error : budget?.reason ?? BUDGET_NA.reason])(ctx.budgetSource()),
    ['Planning workbook', 'Loaded in this browser tab only', stateChip(ctx.state.workbook ? 'complete' : 'unavailable', ctx.state.workbook ? 'reference only' : 'not loaded'), 'Dated planning reference; never uploaded, stored or used as the approved budget.'],
    ['Approved forecast', 'No source', stateChip('unavailable'), FORECAST_NA.reason],
    ['Exchange rates (CAD equivalent)', 'cadAmount on each line', stateChip(h.cad.coverage === 1 ? 'complete' : h.cad.coverage === null ? 'loading' : 'partial', h.cad.coverage === null ? '' : pct(h.cad.coverage, 1) + ' of posted lines'), `No rate table is applied: the middleware CAD magnitude is used with the ledger sign (debit − credit). Sign taken from the ledger on ${num(h.cad.signCorrected.length)} posted line${h.cad.signCorrected.length === 1 ? '' : 's'} where the middleware CAD figure is unsigned.`]
  ];
  const chainRows = set => (set === 'current' ? ctx.state.rows : set === 'prior' ? ctx.state.priorRows : ctx.state.poRows);
  const recon = panel(ctx, {
    id: 'reconciliation', icon: 'table', title: 'Reconciliation (Middleware-Reported vs. Loaded)', subtitle: 'Per month chain: lines the middleware reported (meta.total) vs lines loaded into this tab · select a month for its records',
    table: () => ({ headers: ['Set', 'Month', 'Reported', 'Loaded', 'Difference', 'Status'], numeric: [2, 3, 4], rows: h.reconciliation.chains.map(c => Object.assign([c.set === 'current' ? fyLabel(v.fy) : c.set === 'prior' ? fyLabel(v.fy - 1) : 'Purchase orders', c.month ? monthLabel(c.month) : 'Since data start', c.reported ?? '—', c.loaded, c.reported === null ? '—' : c.loaded - c.reported, c.done ? (c.reported === null ? chipCell('info', 'No total reported') : c.loaded === c.reported ? chipCell('ok', 'Reconciled') : chipCell('critical', 'Difference')) : c.set === 'prior' && v.priorFy?.requested === false ? chipCell('na', 'Not requested') : chipCell('warning', 'Loading')], { c })),
      onRow: cells => { const c = cells.c; const rows = chainRows(c.set).filter(r => !c.month || monthOf(r.tranDate) === c.month);
        healthReport(`Month chain: ${c.month ? monthLabel(c.month) : 'purchase orders'}`, { supporting: rows, path: ['source', 'account', 'transaction'], formula: 'Lines loaded for the month chain, all stages.',
          explain: [`Reported by the middleware: ${c.reported ?? 'no total'} · loaded: ${num(c.loaded)} · difference: ${c.reported === null ? 'N/A' : num(c.loaded - c.reported)}.`, c.reported !== null && c.loaded !== c.reported ? 'Lines reported but not returned cannot be listed individually; reload to retry.' : 'All reported lines are loaded.'] }); } }),
    chart: () => el('div', { class: 'recon-summary' },
      el('div', {}, el('span', { class: 'kpi-label', text: 'Line-count difference' }), el('strong', { class: 'big', text: num(h.reconciliation.difference) }), el('span', { class: 'muted', text: `${h.reconciliation.checkedChains} month chains checked` })),
      el('div', {}, el('span', { class: 'kpi-label', text: 'Ledger integrity (amount = GL amount = debit − credit)' }), el('strong', { class: 'big', text: `${num(h.reconciliation.ledger.checked - h.reconciliation.ledger.failed)} / ${num(h.reconciliation.ledger.checked)}` }), el('span', { class: 'muted', text: `${num(h.reconciliation.ledger.failed)} lines failed` })),
      el('div', {}, el('span', { class: 'kpi-label', text: 'Reconciliation vs. Finance control total' }), naBlock(h.reconciliation.financeControl))),
    trend: 'Reconciliation is per load, not over time.', map: NO_MAP,
    details: () => loadSpec()
  });
  const attention = [
    ['Posted IT lines without a project', v.actualRows.filter(r => !r.project)],
    ['Posted IT lines without a CAD equivalent', v.actualRows.filter(r => itCad(r) === null)],
    ['Lines where the CAD sign was taken from the ledger', h.cad.signCorrected],
    ['Bill lines with an unresolved vendor', v.actualRows.filter(r => /^vendor(bill|credit)$/.test(r.recordType) && !vendorOf(r, ctx.state.vendors).name)],
    ['Lines on scope accounts now outside the scope root', h.mapping.mismatched]
  ];
  // Natural Account source: which fields the middleware provides, and each scope account as NetSuite names it.
  const FIELD_TONE = { available: ['ok', 'Available'], derived: ['info', 'Derived'], unavailable: ['na', 'Unavailable'] };
  const linesOf = a => itRows.filter(r => (r.accountId !== null && r.accountId !== undefined && r.accountId !== '' ? String(r.accountId) === a.id : String(r.accountNumber) === String(a.number)));
  const naturalSource = el('section', { class: 'card panel wide', id: 'panel-natural-accounts' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('table', 16), el('span', { text: 'Natural Accounts in Scope (NetSuite → Middleware → Dashboard)' })),
      el('p', { class: 'panel-sub', text: `Every natural account under “${v.mapping.parent}”, as discovered on the GL and named from NetSuite. No account is listed in the code; a new, renamed or moved account appears after the month holding it is read. Unavailable fields are N/A, never zero.` }))),
    el('div', { class: 'stack' },
      dataTable({ headers: ['Natural account', 'Internal id', 'Type', 'Group', 'NetSuite parent', 'Months with lines (read)', 'GL lines (read)', 'Status'], numeric: [6],
        rows: h.mapping.items.map(a => Object.assign([a.label, a.id ?? '—', a.types?.join(', ') || a.type || '—', a.category, a.parent ?? '—',
          a.firstMonth ? (a.firstMonth === a.lastMonth ? monthLabel(a.firstMonth) : `${monthLabel(a.firstMonth)} – ${monthLabel(a.lastMonth)}`) : '—', a.discoveredLines ?? 0,
          a.idMatches === false ? chipCell('critical', 'Id or number differs') : a.onLines ? chipCell('ok', 'On loaded lines') : chipCell('info', 'No lines in the loaded period')], { a })),
        onRow: cells => healthReport(`Natural account ${cells.a.label}`, { supporting: linesOf(cells.a), path: ['mapping', 'source', 'transaction'], formula: 'All loaded lines on this natural account (by internal id), all stages.' }) }),
      dataTable({ headers: ['Field', 'Status', 'Source', 'Note'], rows: h.mapping.fields.map(f => [f.field, chipCell(...FIELD_TONE[f.status]), { text: f.source, cls: 'muted' }, f.note]) })),
    el('p', { class: 'caption', text: `Scope root: “${v.mapping.parent}” (${v.mapping.status}${h.mapping.note ? `; ${h.mapping.note}` : ''}). ${h.mapping.items.length} natural account(s) in ${h.mapping.groups.length} group(s); groups = the NetSuite hierarchy level below the root. Groups add back to the posted scope actual: ${h.categories.reconciled ? 'reconciled' : 'CHECK'} (Σ ${cad(h.categories.sum)} vs ${cad(h.categories.total)}).` }));
  root.replaceChildren(
    el('div', { class: 'kpi-grid five' },
      tile('Scope check', pct(h.mapping.coverage, 1), h.mapping.coverage, `${num(h.mapping.verified)} of ${num(h.mapping.lines)} lines still under the scope root`, reports.mapping),
      tile('Project coverage', pct(h.fields.project.total ? h.fields.project.populated / h.fields.project.total : null, 1), h.fields.project.total ? h.fields.project.populated / h.fields.project.total : null, 'IT lines with a project segment', reports.fields),
      tile('CAD-equivalent coverage', pct(h.cad.coverage, 1), h.cad.coverage, `${num(h.cad.withCad)} of ${num(h.cad.lines)} posted lines`, reports.cad),
      tile('Vendor resolution', pct(h.vendors.coverage, 1), h.vendors.coverage, `${num(h.vendors.billLines - h.vendors.unresolved)} of ${num(h.vendors.billLines)} bill lines`, reports.vendors),
      tile('Load completeness', `${h.completeness.loadedMonths}/${h.completeness.months}`, h.completeness.months ? h.completeness.loadedMonths / h.completeness.months : null, `Fiscal-year months loaded · prior year ${v.priorFy?.state === 'notLoaded' ? 'not loaded (on request)' : `${h.completeness.priorLoaded}/${h.completeness.priorMonths}`}`, reports.load)),
    el('div', { class: 'row two' },
      el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('health', 16), el('span', { text: 'Source Availability' }))),
        dataTable({ headers: ['Source', 'Endpoint', 'Status', 'Detail'], rows: sources.map(([a, b, c2, d]) => [a, { text: b, cls: 'muted' }, { node: c2, text: c2.textContent }, d]) })),
      el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('list', 16), el('span', { text: 'Field Population & Mapping' }))),
        dataTable({ headers: ['Field', 'Populated', 'IT lines', 'Status'], numeric: [1, 2], rows: ['costCentre', 'expenseCategory', 'project', 'region', 'location'].map(field),
          onRow: cells => healthReport(`IT lines without ${FIELD_LABEL[cells.name].toLowerCase()}`, { supporting: itRows.filter(r => r[cells.name] === null || r[cells.name] === undefined || r[cells.name] === ''), path: ['account', 'source', 'transaction'], formula: `Lines on the natural accounts in scope whose ${FIELD_LABEL[cells.name].toLowerCase()} is empty in the source.` }) }),
        el('p', { class: 'caption', text: `IT mapping: ${v.mapping.basis} · version ${v.mapping.version} · ${v.mapping.status}. Budget mapping coverage: ${NA_LABEL}. Select a field for the affected records.` }))),
    el('div', { class: 'row two' }, recon,
      el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('refresh', 16), el('span', { text: 'Data As Of & Exceptions' }))),
        el('dl', { class: 'facts' },
          el('dt', { text: 'Last refresh (fetched)' }), el('dd', { text: dateTime(h.freshness.fetchedAt) }),
          el('dt', { text: 'First request of this load' }), el('dd', { text: dateTime(h.freshness.firstFetchedAt) }),
          el('dt', { text: 'Newest record modification' }), el('dd', { text: h.freshness.newestModified ?? '—' }),
          el('dt', { text: 'Approximate age' }), el('dd', { text: h.freshness.ageHours === null ? '—' : `${Math.round(h.freshness.ageHours)} hours` })),
        dataTable({ headers: ['Needs attention', 'Lines', ''], numeric: [1], rows: attention.map(([label, rows]) => [label, rows.length, { node: rows.length ? el('span', { class: 'row-actions' },
          el('button', { type: 'button', class: 'link-btn', text: 'Analyse', onclick: () => healthReport(label, { supporting: rows, path: ['account', 'treatment', 'transaction'], formula: label + '.' }) }),
          el('button', { type: 'button', class: 'link-btn', text: 'View records', onclick: () => ctx.goExplorer(rows.map(r => r.lineKey), label) })) : el('span', { class: 'muted', text: 'None' }), text: '' }]) }))),
    missingCadPanel(ctx),
    reconciliationPanel(ctx),
    budgetSourcePanel(ctx),
    yearsPanel(ctx),
    discoveryPanel(ctx),
    naturalSource,
    stateLegendPanel());
}

/**
 * Budget, Actuals, Hard Commitments, Total Forecast, Budget Available and Budget Available % of every year loaded this
 * session (whole scope, full year, no filters), with the formula checks. Agreement with NetSuite's own report needs Finance.
 */
const recon = { busy: false, text: '' };
function reconciliationPanel(ctx) {
  const checks = ctx.yearChecks();
  const money = x => (typeof x === 'number' ? { text: cad(x), value: x } : isNA(x) ? (x.loading ? 'Loading…' : NA_LABEL) : '—');
  const stateChip = list => { const fail = list.filter(c => c.state === 'fail').length, nas = list.filter(c => c.state === 'na').length;
    return fail ? chipCell('critical', `${fail} check(s) differ`) : nas ? chipCell('warning', `${list.length - nas} of ${list.length} checked`) : chipCell('ok', 'All checks agree'); };
  const run = el('button', { type: 'button', class: 'btn', text: 'Load and reconcile every year since the cutover', disabled: recon.busy,
    title: 'Selects each year in turn and waits for its lines, purchase orders and budget. Months already read this session are not read again.',
    onclick: async () => { recon.busy = true; await ctx.reconcileAllYears((i, n, fy) => { recon.text = fy === null ? `Reconciled ${n} year(s).` : `Year ${i + 1} of ${n}: ${fyLabel(fy)}…`; }); recon.busy = false; ctx.rerender(); } });
  const exportBtn = el('button', { type: 'button', class: 'btn ghost', text: 'Export reconciliation (CSV)', disabled: !checks.length,
    onclick: () => downloadCsv('ni-mit-it-reconciliation-by-year.csv', ['Year', 'Basis', 'Period', 'Entities', 'Ledger currencies', 'Amounts', 'Budget version', 'Check', 'Left', 'Right', 'Difference', 'Result', 'Reason'],
      checks.flatMap(y => y.checks.map(c => [y.label, y.basis, `${y.period.from} – ${y.period.to}`, y.entities.join('; '), y.currencies.join('; '), y.currency, y.version ?? '', c.label, c.left ?? NA_LABEL, c.right ?? NA_LABEL, c.difference ?? '', c.state === 'ok' ? 'Agrees' : c.state === 'fail' ? 'Differs' : NA_LABEL, c.reason ?? '']))) });
  return el('section', { class: 'card panel wide', id: 'panel-year-reconciliation' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('table', 16), el('span', { text: 'Reconciliation by Year' })),
      el('p', { class: 'panel-sub', text: 'Each year loaded in this session, for the whole scope (full year to date, all entities, CAD equivalent): Total Forecast = Actuals + Hard Commitments · Budget Available = Budget − Total Forecast · Budget Available % = Budget Available ÷ Budget × 100. Agreement with NetSuite’s budget-vs-actual report (same period, subsidiary, currency and budget version) is confirmed by Finance; the dashboard reads the middleware only.' }))),
    el('div', { class: 'row-actions' }, run, exportBtn, el('span', { class: 'muted', text: recon.busy ? recon.text : checks.length ? `${checks.length} year(s) reconciled this session.` : 'No year has finished loading yet.' })),
    checks.length ? dataTable({ headers: ['Year', 'Period', 'Budget', 'Actuals', 'Hard Commitments', 'Total Forecast', 'Budget Available', 'Budget Available %', 'Entities · currencies', 'Checks'], numeric: [2, 3, 4, 5, 6, 7],
      rows: checks.map(y => Object.assign([y.label, `${formatDate(y.period.from)} – ${formatDate(y.period.to)}${y.period.partial ? ' (to date)' : ''}`, money(y.measures.budget), money(y.measures.actual), money(y.measures.commitments), money(y.measures.totalForecast), money(y.measures.available),
        typeof y.measures.availablePct === 'number' ? pct(y.measures.availablePct, 1) : NA_LABEL, `${y.entities.length} entit${y.entities.length === 1 ? 'y' : 'ies'} · ${y.currencies.join(', ') || '—'} ledgers`, stateChip(y.checks)], { y })) })
      : el('p', { class: 'empty', text: 'A year is reconciled once its lines, purchase orders and budget have loaded.' }),
    checks.length ? dataTable({ headers: ['Year', 'Check', 'Left', 'Right', 'Result'], numeric: [2, 3],
      rows: checks.flatMap(y => y.checks.map(c => [y.label, c.label, c.left === null ? NA_LABEL : c.left, c.right === null ? NA_LABEL : c.right, c.state === 'ok' ? chipCell('ok', 'Agrees') : c.state === 'fail' ? chipCell('critical', `Differs by ${c.difference}`) : chipCell('na', `N/A: ${c.reason}`)])) }) : null);
}

/** The approved budget source: authorisation, lines read and excluded, the field mapping, versions and what is needed. */
/** Data state of the budget lines this view loaded (GET /api/budget → /api/v1/budget/lines). */
const budgetLoadChip = b => stateChip(budgetLoadState(b), b?.state === 'error' && b.httpStatus ? `HTTP ${b.httpStatus}${b.missingScope ? `, missing ${b.missingScope}` : ''}` : b?.state === 'ok' && !b.complete ? 'read incompletely' : '');
/**
 * Budget scope consistency: the same resolved budget everywhere it is shown. The Budget KPI card, Σ natural account group
 * budgets (Budget vs Actual chart, summary, Management Attention), the summary's parent row and, where the period is the
 * fiscal year's window, the Budget Report total (annual basis) must be one figure for one scope. Figures at run time only.
 */
export function budgetConsistency(ctx) {
  const v = ctx.view;
  const rows = budgetRows(ctx, { mode: 'entity' });
  const card = (v.payments ? primaryKpis(ctx) : []).find(k => k.id === 'budget');
  const report = v.annual?.sameWindow ? (rows.scope.consolidated ? consolidatedReportOf(ctx) : budgetReportOf(ctx)) : null;
  const items = [
    // A labelled HQ-held full-year reference card (a quarter or month of an HQ-held budget) is named, not compared:
    // it is not a budget for the period, which has none (never phased).
    card?.reference ? { key: 'kpi', label: 'Budget KPI: HQ-held full-year reference, not a period budget', value: card.value, reference: true }
      : { key: 'kpi', label: rows.scope.consolidated ? `Budget KPI (${HQ_LABEL})` : 'Budget KPI', value: card?.value },
    { key: 'groups', label: 'Σ natural account groups', value: rows.reconciliation.groupsSum ?? (rows.reconciliation.state === 'na' ? rows.root.budget : null) },
    { key: 'parent', label: 'Summary parent', value: rows.root.budget },
    ...(report ? [{ key: 'report', label: rows.scope.consolidated ? `Budget Report total (${HQ_LABEL})` : 'Budget Report total', value: report.total.budget }] : [])
  ];
  const compared = items.filter(i => !i.reference);
  const nums = compared.map(i => i.value).filter(x => typeof x === 'number');
  const loading = compared.some(i => i.value?.loading);
  const state = loading ? 'loading' : !nums.length ? 'na' : nums.length === compared.length && nums.every(x => Math.abs(x - nums[0]) <= 0.01 * Math.max(1, rows.groups.length)) ? 'consistent' : 'inconsistent';
  return { state, scope: rows.scope.kind, items };
}
function budgetSourcePanel(ctx) {
  const b = ctx.budgetSource();
  const result = ctx.view.budget;
  const st = budgetLoadChip(b);
  const fields = b?.state === 'ok' ? Object.entries(b.fieldsUsed ?? {}).map(([field, names]) => [field, names.map(n => `${n.name} (${num(n.count)})`).join(', ')]) : [];
  const versionSelect = result?.versions?.length > 1 ? el('label', { class: 'inline-field' }, 'Budget version ',
    el('select', { 'aria-label': 'Budget version', onchange: e => ctx.setBudgetVersion(e.target.value) }, el('option', { value: '', text: 'Choose the approved version…' }),
      ...result.versions.map(v => el('option', { value: v, text: v, selected: v === ctx.budgetVersion() })))) : null;
  const ok = b?.state === 'ok';
  const caption = ok
    ? `${num(b.received)} of ${b.total === null || b.total === undefined ? 'an unknown number of' : num(b.total)} budget line(s) read for ${formatDate(b.fromDate)} – ${formatDate(b.toDate)} in ${num(b.pages ?? 0)} page(s) of up to ${num(b.source?.pageSize ?? 0)} (${num(b.requests ?? 0)} request(s)${b.retries ? `, ${num(b.retries)} retried after HTTP 502/503/504` : ''}${b.duplicates ? `, ${num(b.duplicates)} repeated line(s) counted once` : ''})${b.excludedCount ? `, ${num(b.excludedCount)} excluded` : ''}; ${b.filtersApplied === 'budgetId' ? `only the budget(s) whose period overlaps the year are read (${num(b.budgetsOutsideSpan ?? 0)} other budget(s) not read)` : 'the source lists no budget records, so every line was read and kept by its own dates'}. ${b.complete ? 'Complete: every check passed.' : 'Incomplete — not used and not kept: ' + (b.problems ?? []).join(' ')} ${result?.notes?.join(' ') ?? ''}`
    : b?.state === 'error' ? `${b.error}` : `Reading the budget lines of the selected year… ${budgetProgressText(b) ?? ''}`;
  const yesNo = x => (x === true ? chipCell('ok', 'Yes') : x === false ? chipCell('critical', 'No') : chipCell('na', 'Not stated'));
  const records = ok && b.budgets?.length ? dataTable({
    headers: ['NetSuite budget', 'Period', 'Version', 'Current', 'Lines (record)', 'Lines read', 'Pages', 'Σ line amounts', 'Record total', 'Reconciled'], numeric: [4, 5, 6, 7, 8],
    rows: b.budgets.map(x => [x.financialYear ?? x.name ?? x.budgetId, x.from ? `${formatDate(x.from)} – ${formatDate(x.to)}` : 'Not dated', x.version ?? '—', yesNo(x.isCurrent),
      x.lineCount ?? '—', x.read, x.pages, x.lineTotal === null ? '—' : { text: cad(x.lineTotal), value: x.lineTotal }, x.headerTotal === null ? '—' : { text: cad(x.headerTotal), value: x.headerTotal },
      x.reconciled === null ? chipCell('na', 'No record total') : x.complete ? chipCell('ok', 'Yes') : chipCell('critical', x.problems?.[0] ?? 'No')])
  }) : null;
  // The scope check: each matched line counted once, for one natural account; the accounts add up to the groups and
  // the scope total (parents are the sum of their accounts, never a separate figure added on top).
  const rec = result?.reconciliation;
  const groups = ctx.view.mapping?.groups ?? [];
  const groupSum = rec && typeof result.total === 'number' ? Math.round(groups.reduce((t, g) => t + g.accounts.reduce((u, a) => u + (typeof result.byAccount.get(a.id) === 'number' ? result.byAccount.get(a.id) : 0), 0), 0) * 100) / 100 : null;
  const scopeCheck = rec ? el('p', { class: 'caption', id: 'budget-scope-check' },
    stateChip(rec.ok && (groupSum === null || Math.abs(groupSum - result.total) < 0.005) && !result.outside?.length ? 'complete' : 'error'),
    ` Scope: ${num(rec.matched)} budget line(s) on ${num(ctx.view.mapping.accounts.length - result.noLine.size)} of ${num(ctx.view.mapping.accounts.length)} natural account(s); ${num(rec.lines)} counted for this period, each once. Σ natural accounts ${cad(rec.accountTotal)} = Σ matched lines ${cad(rec.lineTotal)} ${rec.ok ? '✓' : '✗'}${groupSum === null ? '' : ` · Σ groups ${cad(groupSum)} = scope total ${cad(result.total)} ${Math.abs(groupSum - result.total) < 0.005 ? '✓' : '✗'}`}.${result.outside?.length ? ` ${result.outside.length} account(s) under the scope parent hold budget lines but are not in the scope: ${result.outside.join(', ')}.` : ''}`) : null;
  return el('section', { class: 'card panel wide', id: 'panel-budget-source' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('budget', 16), el('span', { text: 'Approved Budget Source' })),
      el('p', { class: 'panel-sub', text: 'GET /api/v1/budget (the NetSuite budget records, with line count and total) and GET /api/v1/budget/lines?budgetId= through this server (read-only, scope budget:read), page by page until NetSuite’s stated line count is reached. A read counts only when it is complete: every page as asked, no repeated page or cursor, the distinct lines equal the stated count and the line amounts equal the record’s total; otherwise it is not used and not kept. Lines are matched by natural account internal id (or number), period dates, subsidiary, currency (or the CAD amount) and budget version. A line that cannot be read exactly is excluded and counted; an annual budget is never phased and no exchange rate is applied.' }))),
    el('p', { class: 'caption' }, st, ' ', caption),
    b?.state === 'error' && (b.httpStatus === 403 || b.httpStatus === 401) ? el('p', { class: 'warn-note', text: BUDGET_CONFIGURATION }) : null,
    versionSelect,
    records,
    scopeCheck,
    (() => {
      const c = budgetConsistency(ctx);
      const val = x => (typeof x === 'number' ? cad(x) : x?.loading ? 'Loading…' : NA_LABEL);
      return el('p', { class: 'caption', id: 'budget-consistency', 'data-state': c.state, 'data-scope': c.scope },
        stateChip(c.state === 'consistent' ? 'complete' : c.state === 'inconsistent' ? 'error' : c.state === 'loading' ? 'loading' : 'unavailable'),
        ` Budget scope consistency (${c.scope === 'consolidated' ? HQ_LABEL : c.scope === 'own' ? 'own budget' : c.scope}): ${c.items.map(i => `${i.label} ${val(i.value)}`).join(' · ')} ${c.state === 'consistent' ? '✓ one figure for one scope' : c.state === 'inconsistent' ? '✗ differ' : ''}.`);
    })(),
    ok && b.excluded?.length ? dataTable({ headers: ['Excluded because', 'Lines'], numeric: [1], rows: b.excluded.map(e => [e.reason, e.count]) }) : null,
    fields.length ? dataTable({ headers: ['Budget field', 'Read from source field (lines)'], rows: fields }) : null);
}

/** Years that hold GL lines, as the source lists them, with each year's line count (or the reason it is missing). */
function yearsPanel(ctx) {
  const ys = ctx.yearsState();
  const years = ctx.years();
  const status = y => {
    if (!y.verified) return chipCell('warning', ys.busy ? 'Loading' : 'Partial');
    if (!y.count) return chipCell('ok', 'Complete');
    if (y.count.state === 'counting') return chipCell('info', 'Loading');
    if (y.count.state === 'error') return chipCell('critical', 'Error');
    return chipCell('ok', 'Complete');
  };
  const failed = years.filter(y => y.count?.state === 'error');
  return el('section', { class: 'card panel wide', id: 'panel-years' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('clock', 16), el('span', { text: `Years in the Source (${ys.basis.basis})` })),
      el('p', { class: 'panel-sub', text: 'Listed from the general ledger when the dashboard connects: the oldest year with lines is found by counting the small early years; every year from it to today is listed. Each year’s GL line count (all accounts, meta.total only) is informational and read on request, one year at a time (a large year takes the middleware most of a minute); the server keeps the counts of ended years for days.' }))),
    ys.error ? el('p', { class: 'caption' }, chip('critical', 'Years not listed'), ` The middleware listing failed: ${ys.error} The years since the NetSuite cutover are offered meanwhile and marked “not verified”.`) : null,
    failed.length ? el('p', { class: 'caption' }, chip('warning', 'Counts missing'), ` ${failed.map(y => `${fyLabel(y.fy)}: ${y.count.error}`).join(' · ')}`) : null,
    el('div', { class: 'row-actions' },
      el('button', { type: 'button', class: 'btn', text: ys.error ? 'Retry the year listing' : 'Retry failed counts', disabled: ys.busy || (!ys.error && !failed.length), onclick: () => void ctx.retryYears() }),
      el('button', { type: 'button', class: 'btn ghost', text: 'Count GL lines per year', title: 'One read-only count request per year not counted yet (meta.total only)', disabled: ys.busy || Boolean(ys.error) || years.every(y => y.count), onclick: () => ctx.countYears() }),
      el('span', { class: 'muted', text: ys.busy ? 'Listing the years…' : ys.fetchedAt ? `Listed ${dateTime(ys.fetchedAt)}${ys.oldestFy ? ` · oldest year with lines: ${fyLabel(ys.oldestFy)}` : ''}.` : '' })),
    dataTable({ headers: ['Year', 'Dates', 'GL lines (all accounts)', 'Status', ''], numeric: [2],
      rows: years.map(y => Object.assign([fyLabel(y.fy), y.from ? `${formatDate(y.from)} – ${formatDate(y.to ?? y.from)}` : '—',
        y.count?.state === 'ok' ? y.count.lines : y.count?.state === 'error' ? 'N/A' : y.count?.state === 'counting' ? 'Counting…' : 'Not counted (on request)', status(y),
        y.fy === ctx.view.fy ? 'Selected' : { node: el('button', { type: 'button', class: 'link-btn', text: 'Select', onclick: e => { e.stopPropagation(); ctx.selectYear(y.fy); } }), text: '' }], { y })),
      onRow: cells => ctx.selectYear(cells.y.fy) }));
}

// ---------- data states and lines without a CAD equivalent ----------
/** The five data states used on every KPI, table and source in the dashboard. */
function stateLegendPanel() {
  return el('section', { class: 'card panel wide', id: 'panel-states' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('info', 16), el('span', { text: 'Data States' })),
      el('p', { class: 'panel-sub', text: 'Every KPI, source and reconciliation carries one of these states. A missing figure is never shown as zero.' }))),
    el('dl', { class: 'facts state-legend' }, ...STATE_LEGEND.flatMap(([k, text]) => [el('dt', {}, stateChip(k)), el('dd', { text })])));
}

/**
 * Posted lines without a CAD equivalent: by natural account × source currency, by subsidiary and record type, and the
 * cause per transaction (read on request). Nothing is converted: the lines stay in their original currency.
 */
const cadCheck = { text: '' };
function missingCadPanel(ctx) {
  const v = ctx.view;
  const rows = v.actualRows.filter(r => itCad(r) === null);
  const priorRows = v.priorActualRows?.filter(r => itCad(r) === null) ?? null;
  const memo = ctx.cadDiagnosis?.() ?? null;
  const diag = diagnoseMissingCad(rows, null, { headers: ctx.state.vendors, known: memo?.known, error: memo?.error ?? null });
  const e = missingCadEvidence(rows, v.actualRows, ctx.state.vendors, diag);
  const cause = rows.length ? missingCadCause(diag) : '';
  const CAUSE = { 'cad-on-other-lines': ['warning', 'CAD on other lines'], 'no-cad-on-transaction': ['warning', 'No CAD on any line'], 'not-checked': ['info', 'Not checked'] };
  const check = el('button', { type: 'button', class: 'btn', id: 'check-missing-cad', text: memo?.busy ? 'Reading the transactions…' : diag.checked ? 'Check the cause again' : 'Check the cause',
    disabled: Boolean(memo?.busy) || !rows.length || ctx.state.loading,
    title: 'Reads every GL line of the affected transactions (read-only GET, up to 100 transactions a request) and keeps only counts and line numbers.',
    onclick: async () => { await ctx.checkMissingCad(t => { cadCheck.text = t; }); cadCheck.text = ''; } });
  const state = !v.loadComplete && !rows.length ? 'loading' : rows.length ? 'partial' : 'complete';
  const open = (list, label) => ctx.goExplorer(list.map(r => r.lineKey), label);
  return el('section', { class: 'card panel wide', id: 'panel-missing-cad' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('alert', 16), el('span', { text: 'Lines Without a CAD Equivalent' })),
      el('p', { class: 'panel-sub', text: `${periodText(v)} · posted IT lines whose middleware CAD equivalent (cadAmount) is empty. They are kept in their original currency and excluded from every CAD total (N/A, not zero); the dashboard applies no exchange rate of its own.` }))),
    el('p', { class: 'caption' }, stateChip(state, rows.length ? `${num(rows.length)} of ${num(v.actualRows.length)} posted lines without CAD` : ''), ' ',
      rows.length ? `${num(e.transactionCount)} transaction(s) on ${num(e.accounts.length)} natural account(s), in ${e.byBaseCurrency.map(c => c.key).join(', ')}. ${cause}` : v.loadComplete ? 'Every posted line in scope has a CAD equivalent.' : 'Lines are still loading.',
      priorRows ? ` Same period last year: ${num(priorRows.length)} of ${num(v.priorActualRows.length)} posted lines without CAD.` : ''),
    rows.length ? el('div', { class: 'stack' },
      dataTable({ headers: ['Natural account', 'Group', 'Source currency', 'Subsidiary', 'Record types', 'Lines', 'Transactions', 'Amount (source currency, ledger sign)', 'CAD'], numeric: [5, 6, 7],
        rows: e.byAccountCurrency.map(x => Object.assign([`${x.account}${x.accountName ? ' · ' + String(x.accountName).split(' : ').at(-1) : ''}`, x.category, x.currency, x.subsidiaries.join(', '), x.recordTypes.map(recordLabel).join(', '), x.lines, x.transactions,
          { text: money(x.amount, x.currency), value: x.amount }, 'N/A (not zero)'], { x })),
        onRow: cells => open(cells.x.rows, `No CAD equivalent · ${cells.x.account} · ${cells.x.currency}`) }),
      el('div', { class: 'row-actions' }, check, el('span', { class: 'muted', text: memo?.busy ? cadCheck.text || 'Reading…' : memo?.checkedAt ? `Checked ${dateTime(memo.checkedAt)} · ${num(memo.requests ?? 0)} request(s)${memo.error ? ` · stopped: ${memo.error}` : ''}` : 'Not checked yet: reads only the affected transactions.' })),
      dataTable({ headers: ['Transaction', 'Type', 'Date', 'Source currency', 'In scope without CAD', 'Posting lines', 'With CAD', 'Without CAD', 'Line numbers without CAD', 'Cause'], numeric: [4, 5, 6, 7],
        rows: diag.transactions.map(t => Object.assign([t.tranId ?? t.transactionId, recordLabel(t.recordType), t.tranDate ?? '—', t.currency ?? '—', t.inScope, t.postingLines ?? '—', t.withCad ?? '—', t.withoutCad ?? '—',
          t.missingRanges ? `${t.missingRanges}${t.pattern === 'trailing' ? ' (trailing block)' : ''}` : '—', chipCell(...CAUSE[t.classification])], { t })),
        onRow: cells => ctx.openTransaction({ transactionId: cells.t.transactionId, tranId: cells.t.tranId, recordType: cells.t.recordType }) }),
      el('p', { class: 'caption', text: `Remedy: ${diag.remedy}` })) : null);
}

// ---------- natural account discovery and scope ----------
/** Months read for natural accounts, coverage of the reporting year, and controls to read more months. */
function discoveryPanel(ctx) {
  const dir = ctx.directory();
  const cov = ctx.coverage();
  const busy = ctx.discoveryBusy();
  const years = ctx.years();
  const yearSelect = el('select', { 'aria-label': 'Year to read' }, ...years.map(y => el('option', { value: String(y.fy), text: y.count?.state === 'ok' ? `${fyLabel(y.fy)} · ${num(y.count.lines)} GL lines` : fyLabel(y.fy) })));
  yearSelect.value = String(ctx.view.fy);
  const unreadOf = fy => ctx.fiscalYearMonths(fy).filter(m => !dir.months.get(m)?.complete).reverse();
  const readYear = el('button', { type: 'button', class: 'btn', text: 'Read the year’s months', disabled: busy || !years.length,
    onclick: () => { const months = unreadOf(Number(yearSelect.value)); if (months.length) void ctx.discoverMonths(months); } });
  const reread = el('button', { type: 'button', class: 'btn ghost', text: 'Re-read months already read', disabled: busy || !dir.months.size,
    title: 'Reads every month again from the middleware (bypasses the server cache), to pick up renamed, moved or new natural accounts.',
    onclick: () => void ctx.discoverMonths([...dir.months.keys()].sort().reverse(), { refresh: true }) });
  const months = [...dir.months.values()].sort((a, b) => b.month.localeCompare(a.month));
  const restored = ctx.state.discovery?.restored ?? null;
  const staleCount = months.filter(m => m.stale).length;
  const SOURCE_LABEL = { browser: 'This browser (reused)', 'server cache': 'Server cache', read: 'Middleware' };
  return el('section', { class: 'card panel wide', id: 'panel-discovery' },
    el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('refresh', 16), el('span', { text: 'Natural Account Discovery (General Ledger)' })),
      el('p', { class: 'panel-sub', text: 'The middleware has no chart-of-accounts endpoint, so natural accounts are read from every GL line of each month: internal id, number, NetSuite name path, type and line counts only (never amounts). The selected year’s months are read in the background, one at a time and never while lines load; months of ended years are kept by the server for days.' }))),
    el('p', { class: 'caption' }, stateChip(cov.state === 'complete' ? 'complete' : cov.state === 'checking' ? 'loading' : cov.state === 'none' ? 'unavailable' : 'partial', cov.state === 'complete' ? 'year covered' : cov.state === 'none' ? 'no months' : cov.state === 'checking' ? '' : 'gap'), ' ', cov.text),
    restored?.months ? el('p', { class: 'caption', id: 'discovery-reuse' }, stateChip(staleCount ? 'partial' : 'complete', staleCount ? 're-reading' : ''), ' ', `${num(restored.reused)} completed month(s) reused from this browser (saved ${dateTime(restored.savedAt)}) instead of being read again; ${num(restored.months - restored.reused)} recent month(s) re-read in the background${staleCount ? `, ${num(staleCount)} still to go` : ''}. The current and previous months are always re-read, other months of the current year after 7 days, months of ended years after 30 days. Account names and line counts only: no amounts.`) : null,
    el('div', { class: 'row-actions discovery-controls' }, yearSelect, readYear, reread,
      el('span', { class: 'muted', text: busy ? 'Reading the general ledger…' : `${num(dir.accounts.size)} GL accounts discovered in ${num(dir.months.size)} month(s).` })),
    dataTable({ headers: ['Month', 'GL lines read', 'Reported by middleware', 'Lines without an account', 'Accounts found', 'Status', 'Source', 'Read at'], numeric: [1, 2, 3, 4],
      rows: months.map(m => [monthLabel(m.month), m.lines, m.expected ?? '—', m.withoutAccount ?? '—', m.accounts,
        m.complete ? (m.stale ? stateCell('complete', 're-read due') : stateCell('complete')) : stateCell('partial', 'incomplete, re-read'), SOURCE_LABEL[m.source] ?? (m.cached ? 'Server cache' : 'Middleware'), dateTime(m.fetchedAt)]) }));
}

/** Shown in every module until a scope root is chosen: the NetSuite parents found on the GL that hold expense accounts. */
export function renderScope(root, ctx) {
  const candidates = ctx.scopeCandidates();
  const busy = ctx.discoveryBusy();
  const dir = ctx.directory();
  root.replaceChildren(
    el('section', { class: 'card panel wide', id: 'panel-scope' },
      el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title' }, icon('list', 16), el('span', { text: 'Choose the Natural Account Scope' })),
        el('p', { class: 'panel-sub', text: 'Select the NetSuite parent account whose natural accounts this dashboard reports. Its child accounts and their groups (the level below it) are discovered from the GL and follow NetSuite after every refresh. The choice is remembered in this browser as the parent’s name path and its account ids only.' }))),
      IT_MAPPING.note ? el('p', { class: 'caption' }, chip('warning', 'Scope changed'), ' ', IT_MAPPING.note) : null,
      candidates.length
        ? dataTable({ headers: ['NetSuite parent', 'Level', 'Expense accounts below', 'Groups below', 'GL lines (months read)', ''], numeric: [1, 2, 3, 4],
          rows: candidates.map(c => Object.assign([c.path, c.depth, c.accounts, c.groups, c.lines, { node: el('button', { type: 'button', class: 'link-btn', text: 'Use as scope', onclick: e => { e.stopPropagation(); ctx.chooseScope(c.path); } }), text: '' }], { c })),
          onRow: cells => ctx.chooseScope(cells.c.path) })
        : el('p', { class: 'empty', text: busy ? 'Discovering natural accounts from the general ledger…' : dir.months.size ? 'No parent with expense accounts was found in the months read. Read more months below.' : 'No month has been read yet.' })),
    discoveryPanel(ctx));
}

// ---------- Reports & Export ----------
/** The exports and detailed reports that exist elsewhere in the dashboard, gathered on one page (nothing new is computed). */
export function renderReports(root, ctx) {
  const v = ctx.view;
  const tile = (action, title, text, ic, button) => el('article', { class: 'card report-tile', 'data-export': action },
    el('div', { class: 'report-tile-head' }, el('span', { class: 'kpi-icon' }, icon(ic, 18)), el('h3', { text: title })),
    el('p', { class: 'muted', text }),
    el('button', { type: 'button', class: 'btn', text: button, onclick: () => ctx.exportAction(action) }));
  const kpis = primaryKpis(ctx);
  const go = (route, label, text) => el('li', {}, el('a', { href: '#' + route, class: 'link-btn', text: label }), el('span', { class: 'muted', text: ' · ' + text }));
  root.replaceChildren(
    el('section', { class: 'card panel wide', id: 'panel-exports', 'aria-labelledby': 'exports-title' },
      el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title', id: 'exports-title' }, icon('download', 16), el('span', { text: 'Exports' })),
        el('p', { class: 'panel-sub', text: `${periodText(v)} · current scope and filters · CSV opens in Excel; amounts are the middleware CAD equivalent (ledger sign)` }))),
      el('div', { class: 'report-tiles' },
        tile('ledger', 'Transaction ledger', `${num(v.inPeriod.length)} GL line(s) in the period, with vendor, natural account, currency and inclusion in actuals.`, 'list', 'Download CSV'),
        tile('kpis', 'KPI summary with formulas', 'The budget report KPIs with their value or N/A reason and the formula of each.', 'gauge', 'Download CSV'),
        tile('alerts', 'Alerts & exceptions', `${num(v.alerts.length)} exception(s) with severity, detail and record count.`, 'alert', 'Download CSV'),
        tile('print', 'Printable view', 'Print the current module or save it as PDF (navigation and controls are left out).', 'print', 'Print or save as PDF')),
      el('p', { class: 'caption', text: 'Every chart panel also exports its own table (Export), opens fullscreen and has View details.' })),
    el('section', { class: 'card panel wide', id: 'panel-detail-reports', 'aria-labelledby': 'detail-reports-title' },
      el('div', { class: 'panel-head' }, el('div', { class: 'panel-titles' }, el('h3', { class: 'panel-title', id: 'detail-reports-title' }, icon('file', 16), el('span', { text: 'Detailed reports' })),
        el('p', { class: 'panel-sub', text: 'Each report traces its figure to natural accounts, vendors and source transactions, with its formula, coverage and data state' }))),
      el('ul', { class: 'report-links' },
        ...kpis.map(k => el('li', {}, el('button', { type: 'button', class: 'link-btn', text: `${k.label} report`, onclick: () => ctx.openReport(primarySpec(ctx, k)) }), ' ', k.status ? chip(k.status.tone, k.status.label) : null)),
        go('overview', 'Natural Account Financial Summary', 'Executive Overview, every group and natural account with the six measures'),
        go('alerts', 'Alerts & Exceptions', 'every exception with its evidence report'),
        go('transactions', 'Transaction Explorer', 'search, filter and export every loaded GL line'),
        go('health', 'Data Health & Reconciliation', 'sources, coverage, reconciliation and data states'))));
}

export const RENDERERS = { finconfig: renderFinConfig, budgetreport: renderBudgetReport, reports: renderReports, scope: renderScope, overview: renderOverview, budget: renderBudget, transactions: renderTransactions, vendors: renderVendors, analytics: renderAnalytics, trends: renderTrends, alerts: renderAlerts, health: renderHealth };
