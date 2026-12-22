// The seven modules of the NI-MIT IT Budget & Transaction Dashboard.
// Every figure comes from the view built by model.mjs over live middleware lines in memory. Every amount, chart mark,
// table row and exception opens a drill-down report (report.mjs) that traces it to its source GL lines.
import {
  BUDGET_NA, COST_CENTRE_NA, FORECAST_NA, NA_LABEL, RULES, STAGES, THRESHOLDS, itCad, fyLabel, isItActual, na,
  itAccount, monthLabel, monthLong, monthShort, monthEnd, monthOf, daysBetween, fiscalRange, queryLedger, stageOf, vendorOf, formatDate
} from './model.mjs';
import { CATEGORY_COLORS } from './mapping.mjs';
import { DIMENSIONS, RECOMMENDATIONS, exceptionImpact, fiscalQuarterOf, quarterMonths, recordLabel, totals } from './drill.mjs';
import { budgetReference, detectColumns, MEASURES, TEXT_ROLES, measureLabel, readXlsx } from './workbook.mjs';
import {
  COLORS, allocationBar, columnChart, donut, dotMap, gauge, hbarList, heatmapChart, lineChart, paretoChart, smallMultiples, sparkline, treemap
} from './charts.mjs';
import { anomalyEvidence, duplicateEvidence, missingCadEvidence, pendingEvidence } from './evidence.mjs';
import { PAYMENT_STATUS, SCHEDULED_NA, commitmentDisplay, commitmentStatus, paymentKpis, poCommitments } from './payments.mjs';
import { cad, chip, dataTable, dateTime, el, icon, kpiCard, meter, money, naBlock, num, panel, pct, signedPct } from './ui.mjs';

const C = v => cad(v, true);
const NO_MAP = 'This analysis has no geographic dimension. Use “Spend by region” in Spending Analytics for the map.';
const ALREADY_TREND = 'This analysis is already shown over time.';
const catColor = slot => CATEGORY_COLORS[slot % CATEGORY_COLORS.length];
const ACTUAL_PATH = ['account', 'product', 'vendor', 'transaction'];
const ANALYTICS_PATH = ['category', 'product', 'vendor', 'month', 'transaction'];
const PERIOD_PATH = ['year', 'quarter', 'month', 'category', 'transaction'];
const FORECAST_ASSUMPTIONS = [
  `Approved forecast: ${NA_LABEL}. ${FORECAST_NA.reason}`,
  'Run-rate projection = fiscal-year actual ÷ days elapsed × days in the fiscal year. It assumes spend continues at the year-to-date daily average; it ignores seasonality, renewals, timing of invoices and one-off items, and it is not an approved forecast.',
  'Prior-year comparisons use the same months one year earlier. Months before the middleware data start, or not yet loaded, are N/A (not zero).'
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
let searchTimer = null;

// ---------- drill-down report specs ----------
const loadedMonths = v => new Set([...(v.load.current ?? []), ...(v.load.prior ?? [])].filter(c => c.done).map(c => c.month));
/** The same period last year, aligned to the selected period; N/A (with reason) where it is not available. */
function priorCompare(v) {
  if (v.priorActualRows) return { rows: v.priorActualRows, label: 'Same period last year', monthLoaded: m => loadedMonths(v).has(m) };
  return { rows: null, reason: v.prior.state === 'loading' ? 'Prior-year data is still loading.' : `${NA_LABEL}: the same period last year starts before the middleware data start.` };
}
/** For fiscal-year rows: compare a selected month, quarter or year with the same period one year earlier. */
const fyCompare = (v, rows = v.priorFyActualRows) => ({ rows, label: 'Same period one year earlier', shiftOnly: true, monthLoaded: m => loadedMonths(v).has(m) });
const fyScope = v => `${fyLabel(v.fy)} · fiscal year to date · ${formatDate(fiscalRange(v.fy).from)} – ${formatDate(v.today)}`;
const runRateOf = v => (v.projection && !v.projection.complete ? { value: v.projection.projection, note: `Arithmetic: ${C(v.fyActual)} ÷ ${v.projection.elapsedDays} days × ${v.projection.totalDays} days. Not an approved forecast.` } : null);
const crumb = (dim, key, label) => ({ dim, key, label: label ?? (DIMENSIONS[dim].display ? DIMENSIONS[dim].display(key, []) : key) });
const accountKey = (v, number) => { const sample = [...v.fyActualRows, ...v.actualRows].find(r => String(r.accountNumber) === String(number)); return sample ? DIMENSIONS.account.key(sample) : String(number); };

/** Report spec for a panel or KPI. Defaults to posted IT actuals in the selected period, compared with last year. */
export function detailsSpec(ctx, { title, formula, supporting, rules = null, availability = [], path = ACTUAL_PATH, compare, context, start, explain, measure, inclusion, scope, runRate, amountLabel, empty, recommendation, impact, headline, evidence, kpi, sources }) {
  const v = ctx.view;
  const rows = supporting ?? v.actualRows;
  const isActual = rows === v.actualRows;
  return {
    title, formula, rows, rules, notes: availability, path, start, explain, inclusion, scope, runRate, amountLabel, empty, recommendation, impact, headline, evidence, kpi, sources,
    measure: measure ?? (isActual ? 'Actual expenditure (posted GL)' : undefined),
    context: context ?? (isActual ? v.inPeriod : undefined),
    compare: compare === undefined ? (isActual ? priorCompare(v) : undefined) : compare
  };
}
const open = (ctx, opts) => ctx.openReport(detailsSpec(ctx, opts));
/** A month of the fiscal-year series, opened at that month with year-earlier comparison. */
function openMonth(ctx, month, title = 'Monthly IT spend') {
  const v = ctx.view;
  if (month + '-01' > v.today) return openFutureMonth(ctx, month);
  open(ctx, { title, supporting: v.fyActualRows, start: [crumb('month', month)], path: ['month', 'category', 'product', 'vendor', 'transaction'], compare: fyCompare(v), scope: fyScope(v), explain: FORECAST_ASSUMPTIONS.slice(2),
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
function budgetVsActualPanel(ctx) {
  const v = ctx.view;
  const anomalyMonths = new Set(v.anomalies.map(a => a.month));
  return panel(ctx, {
    id: 'bva', icon: 'chart', title: 'Budget vs. Actual by Month', subtitle: 'CAD equivalent · posted IT GL lines · lighter = partial month · faded = outside period · select a month to drill down',
    chart: (c, body) => columnChart({
      width: body.clientWidth, labels: v.series.map(p => monthShort(p.month)), format: C,
      series: [{ name: 'Actual (CAD)', color: COLORS.CARMINE, values: v.series.map(p => p.cad), partial: v.series.map(p => p.partial) }],
      naSeries: ['Budget — N/A, data required'], dim: v.series.map(p => !p.inPeriod), marks: v.series.map(p => anomalyMonths.has(p.month)),
      onSelect: i => openMonth(c, v.series[i].month, 'Budget vs. Actual by Month')
    }),
    table: () => ({
      headers: ['Month', 'Budget', 'Actual (CAD)', 'Prior year (CAD)', 'Posted lines', 'Coverage'], numeric: [2, 3, 4],
      rows: v.series.map(p => Object.assign([monthLong(p.month), NA_LABEL, p.cad === null ? 'N/A' : { text: cad(p.cad), value: p.cad }, p.prior === null ? 'N/A' : { text: cad(p.prior), value: p.prior }, p.lines,
        p.future ? 'Future' : p.monthToDate ? 'Month to date' : p.partial ? 'Partial' : 'Complete'], { month: p.month })),
      onRow: cells => openMonth(ctx, cells.month, 'Budget vs. Actual by Month')
    }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Budget vs. Actual by Month', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare(v), scope: fyScope(v),
      formula: 'Actual = Σ CAD equivalent of posted IT GL lines per calendar month. Budget per month needs budget phasing from the middleware budget endpoint (N/A).', rules: ['anomaly', 'load', 'yoy'], explain: FORECAST_ASSUMPTIONS.slice(2) })
  });
}

function categoryPanel(ctx, kind = 'donut') {
  const v = ctx.view;
  const items = v.mapping.accounts.map((a, slot) => {
    const found = v.actual.categories.find(c => c.key === a.category);
    return { key: a.category, label: a.category, value: found?.cad ?? 0, cad: found?.cad ?? 0, lines: found?.lines ?? 0, color: catColor(slot), account: a.number };
  });
  const priorCats = v.prior.summary?.categories ?? [];
  const select = item => open(ctx, { title: 'IT Spend by Category', start: [crumb('category', item.key)], path: ['category', 'product', 'vendor', 'transaction'],
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines on the category’s mapped GL account.' });
  return panel(ctx, {
    id: 'category-' + kind, icon: kind === 'donut' ? 'gauge' : 'chart', title: kind === 'donut' ? 'IT Spend by Category' : 'Category Treemap',
    subtitle: 'IT category = GL sub-account under Information Technology · CAD equivalent · select a category to drill down',
    chart: (c, body) => kind === 'donut'
      ? donut({ items, format: C, centerTop: C(v.actual.cad), centerBottom: 'IT spend', onSelect: select })
      : treemap({ width: body.clientWidth, items, format: C, onSelect: select }),
    table: () => ({
      headers: ['Category', 'GL account', 'CAD equivalent', 'Share', 'Lines', 'Same period last year', 'Change'], numeric: [2, 3, 4, 5, 6],
      rows: items.map(i => {
        const p = priorCats.find(x => x.key === i.key);
        const prior = v.prior.state === 'available' ? (p?.cad ?? 0) : null;
        return Object.assign([i.label, i.account, { text: cad(i.cad), value: i.cad }, v.actual.cad ? pct(i.cad / v.actual.cad, 1) : '—', i.lines,
          prior === null ? 'N/A' : { text: cad(prior), value: prior }, prior ? signedPct((i.cad - prior) / Math.abs(prior)) : '—'], { item: i });
      }),
      onRow: cells => select(cells.item)
    }),
    trend: (c, body) => multiples(c, body, items, r => itAccount(r).category, select), map: NO_MAP,
    details: c => detailsSpec(c, { title: 'IT Spend by Category', path: ['category', 'product', 'vendor', 'transaction'], formula: 'Σ CAD equivalent of posted IT GL lines grouped by mapped IT account. Category colours follow the account, not the rank.' })
  });
}

function vendorPanel(ctx, mode = 'pareto') {
  const v = ctx.view;
  const p = v.pareto;
  const items = mode === 'pareto' ? p.items : p.all;
  const select = item => open(ctx, { title: 'IT Vendors', start: [crumb('vendor', item.key, item.label)], path: ['vendor', 'product', 'month', 'transaction'], rules: ['vendor', 'duplicate'],
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines whose transaction header (or line) names the vendor.' });
  return panel(ctx, {
    id: 'vendors-' + mode, icon: 'list', title: mode === 'pareto' ? 'Top 10 IT Vendors (Pareto)' : 'Top 10 IT Vendors',
    subtitle: `Share of vendor-attributed spend (${C(p.total)}). Journal lines without a vendor: ${C(p.unattributed)}.`,
    chart: (c, body) => (mode === 'pareto' ? paretoChart({ width: body.clientWidth, items: p.items, format: C, onSelect: select }) : hbarList({ items: p.all, format: C, onSelect: select })),
    table: () => ({
      headers: ['Rank', 'Vendor', 'CAD equivalent', 'Share', 'Cumulative', 'Lines'], numeric: [2, 3, 4, 5],
      rows: p.all.map((i, k) => Object.assign([k + 1, i.label, { text: cad(i.cad), value: i.cad }, pct(i.share, 1), pct(i.cumulative, 1), i.lines], { item: i })),
      onRow: cells => select(cells.item)
    }),
    trend: (c, body) => multiples(c, body, items, r => vendorOf(r, c.state.vendors).name ?? '__none', select), map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: p.toEighty ? `${p.toEighty} of ${p.count} vendors account for 80% of vendor-attributed spend. Vendors come from transaction headers, never memo text.` : 'Vendors come from transaction headers, never memo text.' }),
    details: c => detailsSpec(c, { title: 'Top IT Vendors', path: ['vendor', 'product', 'month', 'transaction'], formula: 'Vendor = entity on the transaction header (GET /api/v1/transactions), else on the line. Share = vendor CAD ÷ vendor-attributed CAD; cumulative share is the running total in rank order.', rules: ['vendor', 'vendorUnresolved', 'duplicate'] })
  });
}

function cumulativePanel(ctx) {
  const v = ctx.view;
  return panel(ctx, {
    id: 'burn', icon: 'trend', title: 'Cumulative Budget Burn vs. Planned', subtitle: 'Planned burn needs budget phasing (N/A); prior-year cumulative shown for context',
    chart: (c, body) => lineChart({
      width: body.clientWidth, labels: v.series.map(p => monthShort(p.month)), format: C,
      series: [{ name: 'Actual cumulative', color: COLORS.CARMINE, values: v.series.map(p => p.cumulative) }, { name: 'Prior year cumulative', color: COLORS.CONTEXT, values: v.series.map(p => p.priorCumulative), dashed: true }],
      naSeries: ['Planned burn — N/A, data required'], onSelect: i => openMonth(c, v.series[i].month, 'Cumulative Burn')
    }),
    table: () => ({ headers: ['Month', 'Actual cumulative', 'Prior-year cumulative', 'Planned'], numeric: [1, 2], rows: v.series.map(p => Object.assign([monthLong(p.month), p.cumulative === null ? 'N/A' : { text: cad(p.cumulative), value: p.cumulative }, p.priorCumulative === null ? 'N/A' : { text: cad(p.priorCumulative), value: p.priorCumulative }, NA_LABEL], { month: p.month })), onRow: cells => openMonth(ctx, cells.month, 'Cumulative Burn') }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Cumulative Burn', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare(v), scope: fyScope(v), formula: 'Running total of monthly actuals across the fiscal year. Planned burn = budget phased by month (needs budget data).' })
  });
}

function heatPanel(ctx, by = 'category') {
  const v = ctx.view;
  const source = by === 'account' ? v.heatAccount : v.heat;
  const months = source.months, max = source.max;
  const rows = source.rows.map(r => ({ ...r, label: by === 'account' ? `${r.key} · ${v.mapping.accounts.find(a => a.number === r.key)?.category ?? ''}` : r.key }));
  const select = (row, j) => open(ctx, { title: by === 'account' ? 'Utilization Heatmap (IT Account × Month)' : 'Budget Utilization Heatmap', supporting: v.fyActualRows, compare: fyCompare(v), scope: fyScope(v),
    start: [by === 'account' ? crumb('account', accountKey(v, row.key)) : crumb('category', row.key), crumb('month', months[j])], path: ['month', 'product', 'vendor', 'transaction'],
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines in the cell (row × month).' });
  return panel(ctx, {
    id: 'heat-' + by, icon: 'table', title: by === 'account' ? 'Utilization Heatmap (IT Account × Month)' : 'Budget Utilization Heatmap',
    subtitle: 'Utilization needs budgets and cost centres (N/A) · showing IT spend intensity (CAD) by ' + (by === 'account' ? 'account' : 'category') + ' × month · select a cell to drill down',
    chart: (c, body) => heatmapChart({ width: body.clientWidth, rows, columns: months.map(monthShort), max, format: C, rowLabel: r => r.label ?? r.key, onSelect: select }),
    table: () => ({ headers: [by === 'account' ? 'IT account' : 'Category', ...months.map(monthLabel)], numeric: months.map((_, i) => i + 1), rows: rows.map(r => [r.label ?? r.key, ...r.values.map(x => (x === null ? 'Not loaded' : { text: cad(x), value: x }))]) }),
    trend: (c, body) => multiples(c, body, rows.map(r => ({ key: r.key, label: r.label, cad: r.values.reduce((s, x) => s + (x ?? 0), 0), color: catColor(itAccount({ accountNumber: by === 'account' ? r.key : v.mapping.accounts.find(a => a.category === r.key)?.number }).slot) })), by === 'account' ? r => itAccount(r).number : r => itAccount(r).category),
    map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Utilization Heatmap', supporting: v.fyActualRows, compare: fyCompare(v), scope: fyScope(v), path: [by, 'month', 'product', 'transaction'], formula: 'Utilization = posted actuals ÷ budget per cost centre and month: N/A (no budget access, cost centre not populated). The heatmap shows Σ CAD equivalent per cell; hatched cells are months not loaded.' })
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
function attentionCard(ctx, limit = 6) {
  const all = ctx.view.alerts.filter(a => a.rule !== 'overBudget' && a.rule !== 'costCentre');
  const items = all.slice(0, limit);
  // Every warning is a button: it opens the full financial evidence report for that warning.
  return el('section', { class: 'card tinted attention' },
    el('div', { class: 'summary-icon warn' }, icon('alert', 26)),
    el('div', {}, el('h2', { class: 'card-title', text: 'Management Attention' }),
      items.length ? el('ul', { class: 'attention-list' }, ...items.map(a => el('li', {},
        el('button', { type: 'button', class: 'attention-item', 'data-rule': a.rule, title: 'Open the financial evidence for this warning', onclick: () => ctx.openReport(alertSpec(ctx, a)) },
          chip(a.severity), el('span', { class: 'attention-text' }, el('strong', { text: a.title }), el('span', { class: 'muted', text: a.detail })), el('span', { class: 'attention-go', text: 'View evidence →' }))))) : el('p', { text: 'No exceptions in the current scope.' }),
      el('button', { type: 'button', class: 'link-btn', text: all.length > limit ? `+${all.length - limit} more: all alerts and exceptions →` : 'All alerts and exceptions →', onclick: () => ctx.setTab('alerts') })));
}
function alertsCard(ctx, limit = 5) {
  const items = ctx.view.alerts.slice(0, limit);
  return el('section', { class: 'card panel' },
    el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('alert', 16), el('span', { text: `Alerts & Exceptions (Top ${limit})` })),
      el('button', { type: 'button', class: 'link-btn', text: 'View all →', onclick: () => ctx.setTab('alerts') })),
    el('ul', { class: 'alert-mini' }, ...items.map(a => el('li', {}, chip(a.severity), el('div', {}, el('strong', { text: a.title }), el('span', { text: a.detail }),
      el('button', { type: 'button', class: 'link-btn', text: 'Analyse →', onclick: () => ctx.openReport(alertSpec(ctx, a)) }))))));
}
function forecastSpec(ctx, kpi = null) {
  const v = ctx.view, rr = runRateOf(v);
  return detailsSpec(ctx, { title: kpi?.label ?? 'Approved Forecast (Year-End)', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare(v), scope: fyScope(v), runRate: rr, kpi,
    headline: { label: 'Approved forecast (year-end)', value: NA_LABEL, detail: rr ? `Run-rate projection, shown separately (arithmetic, not a forecast): ${cad(rr.value)}` : 'Run-rate projection: N/A for this period.', tone: 'na', state: 'Data required', stateText: FORECAST_NA.reason },
    measure: 'Fiscal-year actual (basis of the run-rate)', formula: 'Approved year-end forecast: N/A (no approved forecast source). Run-rate projection, reported separately = fiscal-year actual ÷ days elapsed × days in the fiscal year.', explain: FORECAST_ASSUMPTIONS });
}
function forecastCard(ctx) {
  const v = ctx.view;
  const proj = v.projection;
  return el('section', { class: 'card side-card' },
    el('h3', { class: 'side-title' }, icon('forecast', 18), el('span', { text: 'IT Forecast & Budget Status' })),
    el('dl', { class: 'facts' },
      el('dt', { text: 'Approved Budget' }), el('dd', {}, naBlock(BUDGET_NA, true)),
      el('dt', { text: 'Forecast (Year-End)' }), el('dd', {}, naBlock(FORECAST_NA, true)),
      el('dt', { text: 'Projected Variance' }), el('dd', {}, naBlock(BUDGET_NA, true)),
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
  return `Budget endpoint check: GET ${b.path} answered ${b.httpStatus ? 'HTTP ' + b.httpStatus : 'no status'}${b.checkedAt ? ' at ' + new Date(b.checkedAt).toLocaleString('en-CA') : ''}. ${b.reason ?? ''} This is a source-access limitation, not a zero budget; the dashboard does not request or expand its own access.`;
};
function budgetSpec(ctx, kpi, entriesOnly = false) {
  const v = ctx.view;
  if (ctx.state.workbook && !entriesOnly) return { kind: 'planning', title: 'Planning reference (workbook)', rows: v.fyActualRows };
  return detailsSpec(ctx, { title: kpi?.label ?? 'Approved Budget', supporting: v.budgetEntries.list.flatMap(e => e.rows), path: ['transaction', 'account'], compare: null,
    measure: 'Budget entries in the transaction feed (not spend, not used)', amountLabel: 'Budget entries (CAD, as recorded)', formula: kpi?.formula ?? 'Σ approved IT budget for the fiscal year.',
    kpi: entriesOnly ? null : kpi, explain: [`Approved budget: ${NA_LABEL}. ${BUDGET_NA.reason} ${BUDGET_NA.needs}`, budgetCheckText(v), 'The budget transactions below arrive with the transaction lines. None is used as the approved budget unless approved and confirmed by Finance.', 'Load the budget review workbook in Budget Monitoring to see the planning reference (session only, unverified).'],
    empty: `No budget transactions on IT accounts in the loaded fiscal year. Approved budget: ${NA_LABEL}.` });
}
function utilizationCard(ctx) {
  return el('section', { class: 'card side-card' },
    el('h3', { class: 'side-title' }, icon('gauge', 18), el('span', { text: 'Overall Budget Utilization' })),
    el('div', { class: 'gauge-wrap' }, gauge({ value: BUDGET_NA, label: 'Overall budget utilization', naText: 'Budget data required' }),
      el('ul', { class: 'thresholds' }, ...[['ok', '< 70%', 'Normal'], ['warning', '70–89%', 'Monitor'], ['serious', '90–99%', 'Critical'], ['critical', '≥ 100%', 'Exceeded']]
        .map(([cls, range, label]) => el('li', {}, el('i', { class: 'dot ' + cls }), el('span', { text: range }), el('span', { class: 'muted', text: label }))))),
    el('p', { class: 'na-reason', text: BUDGET_NA.reason + ' ' + BUDGET_NA.needs }),
    el('button', { type: 'button', class: 'link-btn', text: 'View details →', onclick: () => open(ctx, { title: 'Budget Utilization', measure: 'Actual expenditure (utilization numerator)', formula: 'Posted actuals ÷ approved budget (committed utilization adds outstanding PO commitments to the numerator). The approved budget is N/A, so utilization is N/A; the actual component is analysed here.', explain: [`Approved budget: ${NA_LABEL}. ${BUDGET_NA.reason}`] }) }));
}
function healthCard(ctx) {
  const h = ctx.view.health;
  const status = !ctx.view.loadComplete ? ['warning', 'Partial'] : h.mapping.mismatched.length || h.reconciliation.difference ? ['critical', 'Needs attention'] : ['ok', 'Healthy'];
  const row = (label, value) => el('li', {}, el('span', { class: 'check', text: '✓' }), el('span', { text: label }), el('strong', { text: value }));
  return el('section', { class: 'card side-card' },
    el('h3', { class: 'side-title' }, icon('health', 18), el('span', { text: 'Data Health (Mapping & Refresh)' })),
    el('ul', { class: 'health-list' },
      row('IT GL mapping verified', pct(h.mapping.coverage, 1)),
      row('Budget mapping coverage', 'N/A'),
      row('CAD-equivalent coverage', pct(h.cad.coverage, 1)),
      row('Vendor resolution (bills)', pct(h.vendors.coverage, 1)),
      row('Reconciliation delta (lines)', num(h.reconciliation.difference)),
      row('Last refresh', dateTime(h.freshness.fetchedAt))),
    el('div', { class: 'health-status' }, el('span', { text: 'Data status' }), chip(status[0], status[1])),
    el('button', { type: 'button', class: 'link-btn', text: 'Open Data Health →', onclick: () => ctx.setTab('health') }));
}

function latestTransactions(ctx, limit = 8) {
  const v = ctx.view;
  const rows = queryLedger(v.actualRows, { sort: 'tranDate', dir: 'desc', pageSize: limit, vendors: ctx.state.vendors }).rows;
  return panel(ctx, {
    id: 'latest', icon: 'list', title: 'Latest Transactions — Full Ledger', subtitle: 'Most recent posted IT GL lines in scope · select a row for the full transaction', wide: true,
    table: () => ledgerTable(ctx, rows),
    trend: 'Open the Transaction Explorer for the full ledger.', map: NO_MAP,
    footer: () => el('div', { class: 'panel-foot' }, el('button', { type: 'button', class: 'link-btn', text: 'Open Transaction Explorer →', onclick: () => ctx.setTab('transactions') })),
    details: c => detailsSpec(c, { title: 'Latest Transactions', formula: 'Posted IT GL lines sorted by transaction date, newest first.', supporting: rows, path: ['transaction'] })
  });
}
export function ledgerTable(ctx, rows) {
  return {
    headers: ['Txn ID', 'Txn date', 'Posting period', 'Vendor', 'Description', 'IT category', 'GL', 'Cost centre', 'Project', 'Amount (base)', 'Amount (CAD)', 'Status'],
    numeric: [9, 10],
    rows: rows.map(r => Object.assign([r.tranId ?? '—', r.tranDate ?? '—', r.postingPeriod ?? '—', vendorName(ctx, r), { text: r.memo ?? '', cls: 'memo', title: r.memo ?? '' }, itAccount(r)?.category ?? '—', r.accountNumber ?? '—',
      { text: '—', title: COST_CENTRE_NA.reason }, r.project ?? '—', { text: money(r.amount, r.baseCurrency), value: r.amount, cls: r.amount < 0 ? 'negative' : '' },
      { text: money(itCad(r), 'CAD'), value: itCad(r), cls: (itCad(r) ?? 0) < 0 ? 'negative' : '' }, stageChip(r)], { row: r })),
    onRow: cells => ctx.openTransaction(cells.row)
  };
}

// ---------- 1. Executive Overview ----------
function kpiSpec(ctx, k) {
  const v = ctx.view;
  if (k.id === 'actual') return detailsSpec(ctx, { title: k.label, formula: k.formula, rules: ['yoy', 'large', 'cadSign', 'missingCad'], kpi: k, path: ['category', 'account', 'vendor', 'product', 'transaction'] });
  if (k.id === 'commitments') return paymentSpec(ctx, 'commitments');
  if (k.id === 'budget') return budgetSpec(ctx, k);
  if (k.id === 'forecast') return forecastSpec(ctx, k);
  return detailsSpec(ctx, { title: k.label, formula: k.formula, measure: 'Actual expenditure (the available component)', kpi: k, path: ['category', 'account', 'vendor', 'product', 'transaction'],
    explain: [`${k.label}: ${NA_LABEL}. ${BUDGET_NA.reason} ${BUDGET_NA.needs}`, budgetCheckText(v), 'The approved budget is unavailable, so this measure cannot be calculated. Its actual-expenditure component is analysed below.'] });
}
export function renderOverview(root, ctx) {
  const v = ctx.view;
  const sparkValues = v.series.filter(p => !p.future).map(p => p.cad);
  const plan = planningTotal(ctx);
  const cards = v.kpis.map(k => kpiCard(k.id === 'budget' && plan ? { ...k, secondary: { label: `Planning reference (workbook, unverified) ${plan.label}`, value: plan.value } } : k, {
    spark: k.id === 'actual' ? sparkline(sparkValues) : null,
    onDetails: () => ctx.openReport(kpiSpec(ctx, k))
  }));
  const side = el('aside', { class: 'ov-side' }, forecastCard(ctx), utilizationCard(ctx), healthCard(ctx));
  root.replaceChildren(el('div', { class: 'ov-layout' },
    el('div', { class: 'ov-main' },
      el('div', { class: 'row two' }, summaryCard(ctx), attentionCard(ctx)),
      el('div', { class: 'kpi-grid' }, ...cards),
      el('div', { class: 'row three' }, budgetVsActualPanel(ctx), categoryPanel(ctx), vendorPanel(ctx)),
      el('div', { class: 'row three' }, cumulativePanel(ctx), heatPanel(ctx), alertsCard(ctx)),
      latestTransactions(ctx)),
    side));
  ctx.onLayout(() => drawSideCharts(ctx, side));
}

// ---------- IT Budget & Payment Monitoring ----------
/** Outstanding commitment cell: exact, a low–high range, or loading. */
const commitCell = (cm, st) => { const d = commitmentDisplay(cm, cad, st); return { text: d.text, value: d.value, title: d.status.text }; };
const PAY_COLORS = { paid: '#257de0', unpaid: '#A4343A', other: '#6a4ce2', commitments: '#f2a600', available: '#00b894', unknown: '#8a9bab' };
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
    budget: [needsBudget, 'This is a technical source-access limitation, not a zero budget. The dashboard does not expand its own access: the middleware owner would grant the read-only budget:read scope.',
      'Budget transactions in the transaction feed are listed in Budget Monitoring but never used as the approved budget without Finance confirmation. A loaded planning workbook appears only as an unverified planning reference.'],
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
    !commitmentDisplay(c, C, p.commitmentStatus).drawable ? null : { key: 'commitments', label: (c.boundedCount ? 'Outstanding PO commitments (lower bound)' : 'Outstanding PO commitments') + (p.commitmentStatus.state === 'partial' ? ` — partial, ${c.resolvedCount} of ${c.total} POs` : ''), value: c.low, color: PAY_COLORS.commitments, onSelect: go('commitments') },
    typeof pos.available === 'number' ? { key: 'available', label: pos.available < 0 ? 'Over budget' : 'Available budget', value: pos.available, color: PAY_COLORS.available, onSelect: go('available') } : null
  ].filter(Boolean);
  const naSegments = [!commitmentDisplay(c, C, p.commitmentStatus).drawable ? { label: 'Outstanding PO commitments', reason: p.commitmentStatus.text } : null, typeof pos.available === 'number' ? null : { label: 'Available budget', reason: pos.available.reason }].filter(Boolean);
  const caption = ['Components sit end to end and never overlap: paid + unpaid + other posted = posted actuals; payments in process are drawn inside unpaid.',
    c.boundedCount ? `Commitments at the lower bound; ${c.boundedCount} mixed, partly billed PO${c.boundedCount === 1 ? '' : 's'} could add up to ${C(c.high - c.low)}.` : null,
    typeof pos.available === 'number' ? null : 'Approved budget is N/A, so there is no budget frame and available budget is not drawn.'].filter(Boolean).join(' ');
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

// ---------- 2. Budget Monitoring ----------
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
  const accounts = v.mapping.accounts.map(a => {
    const found = v.actual.accounts.find(x => x.key === a.number);
    // Each account's in-scope PO lines, bounded against everything else on the same PO (see poCommitments).
    const cm = poCommitments(ctx.state.poRows.filter(r => r.accountNumber === a.number), { documents: ctx.state.documents, filters: ctx.state.filters, vendors: ctx.state.vendors });
    const commitStatus = commitmentStatus(cm, { poLoaded: v.payments?.poLoaded ?? false }), known = commitmentDisplay(cm, cad, commitStatus).drawable;
    const commit = known ? cm.low : null, commitHigh = known ? cm.high : null, commitOpen = cm.total;
    const planned = plan ? ref.lines.filter(l => l.account === a.number).reduce((s, l) => s + (l.values[plan.key] ?? 0), 0) : null;
    return { ...a, actual: found?.cad ?? 0, lines: found?.lines ?? 0, commit, commitHigh, commitOpen, commitUnresolved: cm.unresolved, cm, commitStatus, planned, prior: v.prior.state === 'available' ? (priorAcc.find(x => x.key === a.number)?.cad ?? 0) : null };
  });
  const openAccount = a => open(ctx, { title: 'IT Budget Lines', start: [crumb('account', accountKey(v, a.number), `${a.number} · ${a.category}`)], path: ['account', 'product', 'vendor', 'transaction'],
    formula: 'Per IT account: Actual = Σ posted CAD (ledger sign); Outstanding commitments = unbilled amount of approved, open IT POs on the account (bounded where a PO is mixed and partly billed); Remaining = Budget − Actual; Available = Remaining − Commitments (budget N/A).' });
  const banner = el('section', { class: 'card banner na-banner' }, icon('budget', 22),
    el('div', {}, el('strong', { text: `Budgets: ${NA_LABEL}` }),
      el('p', { text: (budget ? `Live check of ${budget.path}: ${budget.httpStatus ? 'HTTP ' + budget.httpStatus + ' — ' : ''}${budget.reason} ` : '') + BUDGET_NA.needs + ` The transaction feed carries ${v.budgetEntries.list.length} IT budget transaction${v.budgetEntries.list.length === 1 ? '' : 's'} (${v.budgetEntries.approved} approved), listed below but not used. Until an approved budget is available, budget, remaining budget, utilization and budget alerts stay N/A; actuals and commitments are live.` })));
  const lines = panel(ctx, {
    id: 'budget-lines', icon: 'table', title: 'IT Budget Lines', subtitle: 'One line per mapped IT GL account · CAD equivalent · select an account to drill down',
    chart: (cx, body) => columnChart({ width: body.clientWidth, labels: accounts.map(a => a.number), format: C,
      series: [{ name: 'Actual', color: COLORS.CARMINE, values: accounts.map(a => a.actual) }, { name: 'Outstanding commitments (lower bound)', color: '#257de0', values: accounts.map(a => a.commit) }], naSeries: ['Budget — N/A'],
      onSelect: i => openAccount(accounts[i]) }),
    table: () => ({
      headers: ['IT account', 'Category', 'Approved budget', ...(plan ? [`Planning ref. ${plan.label} (unverified)`] : []), 'Actual', 'Outstanding commitments', 'Remaining', 'Utilization', 'Same period last year', 'Change'], numeric: plan ? [3, 4, 5, 8, 9] : [3, 4, 7, 8],
      rows: [...accounts.map(a => Object.assign([a.number, a.category, NA_LABEL, ...(plan ? [a.planned ? { text: cad(a.planned), value: a.planned } : '—'] : []), { text: cad(a.actual), value: a.actual }, commitCell(a.cm, a.commitStatus), NA_LABEL, NA_LABEL,
        a.prior === null ? 'N/A' : { text: cad(a.prior), value: a.prior }, a.prior ? signedPct((a.actual - a.prior) / Math.abs(a.prior)) : '—'], { a })),
      ['Total', '', NA_LABEL, ...(plan ? [{ text: cad(plan.value), value: plan.value, title: 'All workbook lines, including those without a GL account' }] : []), { text: cad(v.actual.cad), value: v.actual.cad }, pc ? commitCell(pc, v.payments.commitmentStatus) : NA_LABEL, NA_LABEL, NA_LABEL,
        v.prior.state === 'available' ? { text: cad(v.prior.summary.cad), value: v.prior.summary.cad } : 'N/A', signedPct(v.change)]],
      onRow: cells => (cells.a ? openAccount(cells.a) : open(ctx, { title: 'IT Budget Lines', formula: 'All mapped IT accounts.' }))
    }),
    trend: (cx, body) => multiples(cx, body, accounts.map((a, i) => ({ key: a.number, label: `${a.number} · ${a.category}`, cad: a.actual, color: catColor(i), a })), r => itAccount(r).number, item => openAccount(item.a)),
    map: NO_MAP,
    footer: plan ? () => el('p', { class: 'caption', text: `Planning reference column: workbook lines that name the GL account (${plan.label}); lines without a GL account appear only in the total. Unverified planning figures, not the approved budget.` }) : undefined,
    details: cx => detailsSpec(cx, { title: 'IT Budget Lines', formula: 'Per IT account: Actual = Σ posted CAD; Outstanding commitments = unbilled amount of approved, open IT POs on the account; Remaining = Budget − Actual; Available = Remaining − Commitments (budget N/A).' })
  });
  const commitSpec = () => paymentSpec(ctx, 'commitments');
  // Unresolved commitments stay Loading…/N/A here: never 0, and committed spend is not computed from an unknown.
  const pcDisplay = pc ? commitmentDisplay(pc, C, v.payments.commitmentStatus) : { text: 'Loading…', value: null, drawable: false };
  const low = pcDisplay.drawable ? pc.low : null, committed = low === null || typeof v.actual.cad !== 'number' ? null : v.actual.cad + low;
  const naOr = (value, label) => (typeof value === 'number' ? { text: cad(value), value } : label);
  const waterfall = panel(ctx, {
    id: 'commit-waterfall', icon: 'chart', title: 'Commitments Waterfall', subtitle: 'Posted actuals + outstanding PO commitments = committed spend · available balance needs a budget',
    chart: () => {
      const items = [
        { label: 'Posted actuals', cad: v.actual.cad ?? 0, share: undefined, go: () => ctx.openReport(paymentSpec(ctx, 'actual')) },
        low === null ? null : { label: '+ Outstanding PO commitments' + (pc?.boundedCount ? ' (lower bound)' : '') + (pcDisplay.status.state === 'partial' ? ' — partial' : ''), cad: low, color: '#257de0', go: () => ctx.openReport(commitSpec()) },
        committed === null ? null : { label: '= Committed spend', cad: committed, color: COLORS.INK, noSelect: true }
      ].filter(Boolean);
      const notes = [pc?.boundedCount ? `Upper bound of commitments: ${C(pc.high)} (${pc.boundedCount} mixed, partly billed PO${pc.boundedCount === 1 ? '' : 's'}).` : null,
        pc?.unresolved ? `${pc.unresolved} open PO${pc.unresolved === 1 ? '' : 's'} loading or unavailable, not counted.` : null,
        low === null ? `Outstanding PO commitments: ${pcDisplay.text} — ${pcDisplay.status?.text ?? 'purchase orders still loading'} Committed spend is not computed until they are read.` : null, pc?.pendingApproval.length ? `${pc.pendingApproval.length} PO${pc.pendingApproval.length === 1 ? '' : 's'} awaiting approval are not commitments.` : null].filter(Boolean);
      return el('div', {}, hbarList({ items, format: C, caption: notes.join(' ') || null, onSelect: i => i.go() }),
        low === null ? el('div', { class: 'na-row' }, el('span', { text: 'Outstanding PO commitments' }), pcDisplay.text === 'Loading…' ? el('strong', { text: 'Loading…' }) : naBlock(na(pcDisplay.status?.text ?? 'Not read', 'Retry the load when the middleware answers.'), true)) : null,
        el('div', { class: 'na-row' }, el('span', { text: 'Approved budget' }), typeof pos?.budget === 'number' ? el('strong', { text: cad(pos.budget) }) : naBlock(pos?.budget ?? BUDGET_NA, true)),
        el('div', { class: 'na-row' }, el('span', { text: 'Available balance' }), typeof pos?.available === 'number' ? el('strong', { text: cad(pos.available) }) : naBlock(pos?.available ?? BUDGET_NA, true)));
    },
    table: () => ({ headers: ['Step', 'CAD equivalent'], numeric: [1], rows: [['Posted actuals', { text: cad(v.actual.cad), value: v.actual.cad }], ['Outstanding PO commitments' + (pc?.boundedCount ? ' (lower bound)' : ''), low === null ? { text: pcDisplay.text, value: null, title: pcDisplay.status?.text } : { text: pcDisplay.text, value: low }],
      ...(pc?.boundedCount ? [['Outstanding PO commitments (upper bound)', { text: cad(pc.high), value: pc.high }]] : []), ['Committed spend', committed === null ? { text: low === null ? 'Not computed: commitments unresolved' : NA_LABEL, value: null } : { text: cad(committed), value: committed }],
      ['Approved budget', naOr(pos?.budget, NA_LABEL)], ['Remaining = approved budget − posted actuals', naOr(pos?.remaining, NA_LABEL)], ['Available = remaining − commitments', naOr(pos?.available, NA_LABEL)]] }),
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
        { text: cad(g.lineCad), value: g.lineCad }, t.startsWith('Not') ? '—' : g.low === null ? { text: g.basis === 'loading' ? 'Loading…' : NA_LABEL, value: null, title: g.note ?? '' } : { text: g.exact ? cad(g.low) : `${cad(g.low)} – ${cad(g.high)}`, value: g.low }, { text: g.basis ?? '—', title: g.note ?? '' }, t], { g })),
      empty: 'No approved, open IT purchase orders in the current scope.',
      onRow: cells => ctx.openTransaction({ transactionId: cells.g.id, tranId: cells.g.tranId, recordType: 'purchaseorder' })
    }),
    trend: 'Point-in-time list.', map: NO_MAP,
    footer: () => el('p', { class: 'caption', text: `${pc ? `${pc.settled.length} other IT PO${pc.settled.length === 1 ? '' : 's'} are fully billed, closed or rejected: no outstanding commitment. ` : ''}Received and billed quantities per line, and bill-to-PO links, are not exposed by the middleware; mixed, partly billed POs are therefore bounded.` }),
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
    details: () => budgetSpec(ctx, { label: 'Budget transactions', formula: 'Budget records (record type containing “budget”) on mapped IT accounts, grouped by transaction. They are not GL postings, never count as spend and are not summed across transactions.' }, true)
  });
  const gaugeCard = el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('gauge', 16), el('span', { text: 'Available Balance' }))),
    el('div', { class: 'gauge-wrap center' }, gauge({ value: typeof pos?.utilization === 'number' ? pos.utilization : BUDGET_NA, label: typeof pos?.utilization === 'number' ? 'Budget utilization (posted actuals)' : 'Available budget balance', naText: 'Budget data required' })),
    el('p', { class: 'na-reason', text: 'Available balance = approved budget − posted actuals − outstanding PO commitments. ' + (typeof pos?.available === 'number' ? '' : BUDGET_NA.needs) }),
    el('button', { type: 'button', class: 'link-btn', text: 'View details →', onclick: () => ctx.openReport(paymentSpec(ctx, 'available')) }));
  root.replaceChildren(banner, ...(v.payments ? [paymentMonitoring(ctx)] : []), workbookCard(ctx), ...(ref ? [planningPanel(ctx)] : []), el('div', { class: 'row two-one' }, lines, el('div', { class: 'stack' }, waterfall, gaugeCard)), heatPanel(ctx, 'account'), poPanel, entriesPanel);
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
  const cols = [['tranId', 'Txn ID'], ['tranDate', 'Txn date'], ['postingPeriod', 'Posting period'], ['vendor', 'Vendor'], [null, 'Description'], ['category', 'IT category'], ['account', 'GL'], [null, 'Cost centre'], ['project', 'Project'], ['subsidiary', 'Subsidiary'], ['amount', 'Amount (base)'], ['cad', 'Amount (CAD)'], ['stage', 'Status'], [null, 'Source']];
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

// ---------- 4. Spending Analytics ----------
export function renderAnalytics(root, ctx) {
  const v = ctx.view, a = v.actual;
  const priorVendors = v.prior.summary ? v.prior.summary.namedVendors : null;
  const priorTotal = priorVendors ? priorVendors.reduce((s, x) => s + x.cad, 0) : null;
  const top = v.pareto.all.slice(0, 8);
  const vendorSelect = item => open(ctx, { title: 'Vendor Concentration', start: [crumb('vendor', item.key, item.label)], path: ['vendor', 'product', 'month', 'transaction'], rules: ['vendor'], formula: 'Vendor share = vendor CAD ÷ vendor-attributed CAD.' });
  const concentration = panel(ctx, {
    id: 'concentration', icon: 'chart', title: 'Vendor Concentration (Year over Year)', subtitle: 'Share of vendor-attributed spend: this period vs the same period last year',
    chart: (c, body) => (priorVendors ? columnChart({ width: body.clientWidth, labels: top.map(t => (t.label.length > 12 ? t.label.slice(0, 11) + '…' : t.label)), format: x => pct(x, 1), tickFormat: x => pct(x),
      series: [{ name: 'This period', color: COLORS.CARMINE, values: top.map(t => t.share) }, { name: 'Same period last year', color: COLORS.CONTEXT, values: top.map(t => { const p = priorVendors.find(x => x.key === t.key); return p && priorTotal ? p.cad / priorTotal : 0; }) }],
      onSelect: i => vendorSelect(top[i]) })
      : naBlock({ reason: v.prior.state === 'loading' ? 'Prior-year data is still loading.' : 'The same period last year is before the middleware data start.' })),
    table: () => ({ headers: ['Vendor', 'This period (CAD)', 'Share', 'Last year (CAD)', 'Share last year', 'Change in share'], numeric: [1, 2, 3, 4, 5],
      rows: v.pareto.all.map(t => { const p = priorVendors?.find(x => x.key === t.key); const ps = p && priorTotal ? p.cad / priorTotal : priorVendors ? 0 : null;
        return Object.assign([t.label, { text: cad(t.cad), value: t.cad }, pct(t.share, 1), priorVendors ? { text: cad(p?.cad ?? 0), value: p?.cad ?? 0 } : 'N/A', ps === null ? 'N/A' : pct(ps, 1), ps === null ? 'N/A' : `${((t.share - ps) * 100).toFixed(1)} pts`], { item: t }); }),
      onRow: cells => vendorSelect(cells.item) }),
    trend: (c, body) => multiples(c, body, top, r => vendorOf(r, c.state.vendors).name ?? '__none', vendorSelect), map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Vendor Concentration', path: ['vendor', 'product', 'month', 'transaction'], formula: 'Vendor share = vendor CAD ÷ vendor-attributed CAD, for this period and the same period last year.', rules: ['vendor'] })
  });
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
    footer: () => el('p', { class: 'caption', text: 'Journals (corrections, reclassifications, allocations) are never assigned to a product. Load the planning workbook in Budget Monitoring for suggested, unconfirmed links.' }),
    details: c => detailsSpec(c, { title: 'Spend by Software / Service', path: ['product', 'vendor', 'month', 'transaction'], formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines grouped by evidenced product or service.' })
  });
  root.replaceChildren(
    el('div', { class: 'row two' }, categoryPanel(ctx, 'treemap'), productPanel),
    el('div', { class: 'row two' }, vendorPanel(ctx, 'pareto'), concentration),
    el('div', { class: 'row two' }, vendorPanel(ctx, 'top'), breakdownPanel(ctx, { id: 'project', title: 'Spend by Project', subtitle: 'Project segment · lines without a project grouped as “No project”', items: a.projects, keyFn: r => r.project ?? '(none)', dim: 'project' })),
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
  const monthly = panel(ctx, {
    id: 'trend-monthly', icon: 'chart', title: 'Monthly IT Spend vs. Prior Year', subtitle: '▲ marks a month more than ±50% from its trailing 3-month average · select a month to explain it',
    chart: (c, body) => columnChart({ width: body.clientWidth, labels, format: C, marks: v.series.map(p => anomalyMonths.has(p.month)),
      series: [{ name: `${fyLabel(v.fy)} actual`, color: COLORS.CARMINE, values: v.series.map(p => p.cad), partial: v.series.map(p => p.partial) }, { name: `${fyLabel(v.fy - 1)} actual`, color: COLORS.CONTEXT, values: v.series.map(p => p.prior) }],
      onSelect: i => openMonth(c, v.series[i].month, 'Monthly IT Spend') }),
    table: () => ({ headers: ['Month', 'This year (CAD)', 'Prior year (CAD)', 'Change', 'Anomaly'], numeric: [1, 2, 3],
      rows: v.series.map(p => Object.assign([monthLong(p.month), p.cad === null ? 'N/A' : { text: cad(p.cad), value: p.cad }, p.prior === null ? 'N/A' : { text: cad(p.prior), value: p.prior }, p.cad !== null && p.prior ? signedPct((p.cad - p.prior) / Math.abs(p.prior)) : '—', anomalyMonths.has(p.month) ? 'Yes' : ''], { month: p.month })),
      onRow: cells => openMonth(ctx, cells.month, 'Monthly IT Spend') }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Monthly IT Spend', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare(v), scope: fyScope(v), explain: FORECAST_ASSUMPTIONS.slice(2), formula: 'Σ CAD equivalent of posted IT GL lines per month; prior year uses the same months of the previous fiscal year.', rules: ['anomaly', 'yoy'] })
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
      : naBlock({ reason: v.prior.state === 'loading' ? 'Prior-year data is still loading.' : 'A complete prior fiscal year is needed; it is not fully available in the middleware.' })),
    table: () => ({ headers: ['Month', 'Prior-year share', 'This-year share (of prior full year)'], numeric: [1, 2], rows: v.series.map(p => [monthLong(p.month), priorFullYear ? pct(p.prior / priorFullYear, 1) : 'N/A', priorFullYear && p.cad !== null ? pct(p.cad / priorFullYear, 1) : 'N/A']) }),
    trend: ALREADY_TREND, map: NO_MAP,
    details: c => detailsSpec(c, { title: 'Seasonality', supporting: v.fyActualRows, path: ['quarter', 'month', 'category', 'transaction'], compare: fyCompare(v), scope: fyScope(v), formula: 'Month share = month CAD ÷ prior fiscal year full-year CAD (same denominator for both years, so level and pattern are comparable).' })
  });
  const anomalyCard = el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('alert', 16), el('span', { text: 'Anomaly Markers' }))),
    v.anomalies.length ? dataTable({ headers: ['Month', 'Spend', 'Trailing 3-month average', 'Difference'], numeric: [1, 2, 3], rows: v.anomalies.map(a => Object.assign([monthLong(a.month), C(a.cad), C(a.average), signedPct(a.change)], { month: a.month })), onRow: cells => { const alert = v.alerts.find(x => x.rule === 'anomaly' && x.month === cells.month); if (alert) ctx.openReport(alertSpec(ctx, alert)); else openMonth(ctx, cells.month, 'Anomaly Markers'); } })
      : el('p', { class: 'empty', text: `No complete month deviates more than ±${THRESHOLDS.anomalyRatio * 100}% from its trailing 3-month average.` }));
  root.replaceChildren(periodDrillPanel(ctx), el('div', { class: 'row two' }, monthly, forecast), el('div', { class: 'row three' }, cumulative, seasonality, anomalyCard));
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
    return { fy, q, key, label: `${fyLabel(fy).replace('FY ', 'FY')} Q${q}`, months, value, partial: loaded && (started.length < 3 || months.includes(monthOf(v.today))), future: !started.length };
  }));
  const spec = start => detailsSpec(ctx, { title: 'Period Drill-Down', supporting: rows, path: PERIOD_PATH, start, compare: fyCompare(v, rows), scope: `${fyLabel(v.fy - 1)} and ${fyLabel(v.fy)} to date`,
    formula: 'Σ CAD equivalent (ledger sign) of posted IT GL lines by fiscal year, quarter and month.', explain: FORECAST_ASSUMPTIONS, runRate: runRateOf(v) });
  const select = i => { const q = quarters[i]; if (q.future) return; ctx.openReport(spec([crumb('year', String(q.fy)), crumb('quarter', q.key)])); };
  return panel(ctx, {
    id: 'period-drill', icon: 'chart', title: 'Period Drill-Down: Year → Quarter → Month → Category → Transactions', wide: true,
    subtitle: 'Posted IT spend by fiscal quarter, prior and current fiscal year · select a quarter to explain its months, categories, reversals and transactions',
    chart: (c, body) => columnChart({ width: body.clientWidth, height: 220, labels: quarters.map(q => q.label), format: C, tickFormat: undefined,
      series: [{ name: 'Posted IT spend (CAD)', color: COLORS.CARMINE, values: quarters.map(q => q.value), partial: quarters.map(q => q.partial) }], dim: quarters.map(q => q.fy !== v.fy), onSelect: select }),
    table: () => ({ headers: ['Fiscal quarter', 'Months', 'CAD equivalent', 'Same quarter a year earlier', 'Change', 'Status'], numeric: [2, 3, 4],
      rows: quarters.map((q, i) => { const p = quarters.find(x => x.fy === q.fy - 1 && x.q === q.q); return Object.assign([q.label, q.months.map(m => monthShort(m)).join('–'), q.value === null ? (q.future ? 'Future' : 'N/A (not loaded)') : { text: cad(q.value), value: q.value },
        p?.value === null || p?.value === undefined ? 'N/A' : { text: cad(p.value), value: p.value }, p?.value && q.value !== null ? signedPct((q.value - p.value) / Math.abs(p.value)) : '—', q.future ? 'Future' : q.partial ? 'Partial' : 'Complete'], { i }); }),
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
    return detailsSpec(ctx, { ...base, supporting: v.fyActualRows, start: [crumb('month', a.month)], path: ['month', 'category', 'vendor', 'transaction'], compare: fyCompare(v), scope: fyScope(v),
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
    const e = missingCadEvidence(rows, v.actualRows, s.vendors);
    return detailsSpec(ctx, { ...base, supporting: rows, path: ['account', 'transaction'], amountLabel: 'CAD impact', inclusion: [{ label: 'No CAD equivalent: excluded from CAD totals', included: false, rows }],
      headline: { label: 'CAD impact', value: 'Unavailable (N/A, not zero)', detail: `${e.lines} line${e.lines === 1 ? '' : 's'} on ${e.transactionCount} transaction${e.transactionCount === 1 ? '' : 's'} · ${e.byBaseCurrency.map(c => money(c.amount, c.key)).join(' · ')} in original currency`, tone: 'warning', state: 'Excluded' },
      evidence: { kind: 'missingCad', data: e },
      formula: 'Lines whose middleware CAD equivalent is empty. They are counted and listed in their original currency and excluded from every CAD total. The dashboard applies no exchange rate of its own.',
      recommendation: 'Ask Finance Systems why the middleware returns no CAD equivalent for these lines (exchange rate or consolidation setting) and to correct it at source; until then report them in their original currency.' });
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
    return detailsSpec(ctx, { ...base, supporting: v.fyActualRows, start: [crumb('month', a.month)], path: ['month', 'category', 'vendor', 'transaction'], compare: fyCompare(v), scope: fyScope(v),
      impact: [...impactOf(monthRows), ['Trailing 3-month average', cad(a.average)], ['Difference from the average', cad(totals(monthRows).cad - a.average)]], explain: ['The trailing average uses the three complete months before this one. Review the largest transactions, reversals and reclassifications in the month.'] });
  }
  if (a.rule === 'vendor' && a.vendor) {
    const rows = v.actualRows.filter(r => DIMENSIONS.vendor.key(r, ctx.drillContext()) === a.vendor);
    return detailsSpec(ctx, { ...base, supporting: v.actualRows, start: [crumb('vendor', a.vendor)], path: ['vendor', 'product', 'month', 'transaction'], compare: priorCompare(v), impact: impactOf(rows) });
  }
  if (a.rule === 'yoy') return detailsSpec(ctx, { ...base, path: ['category', 'vendor', 'treatment', 'transaction'], compare: priorCompare(v), impact: impactOf(v.actualRows) });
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
      dataTable({ headers: ['Rule', 'Status', 'Recommended action'], rows: RULES.map(r => [r.label, r.needs ? chipCell('na', `Unavailable — ${r.needs === 'budget' ? 'needs budget data (budget:read)' : 'cost centre not populated'}`) : triggered.has(r.id) ? chipCell('warning', 'Triggered') : chipCell('ok', 'Clear'), { text: RECOMMENDATIONS[r.id] ?? '—', cls: 'muted' }]) })));
}

// ---------- 7. Data Health ----------
export function renderHealth(root, ctx) {
  const v = ctx.view, h = v.health;
  const itRows = v.scopedRows.filter(r => itAccount(r));
  const healthSpec = (title, opts) => detailsSpec(ctx, { title, compare: null, scope: `${fyLabel(v.fy)} · all loaded IT account lines (all stages)`, amountLabel: 'Net CAD of these lines (ledger sign, all stages)', measure: 'Data quality analysis', ...opts });
  const healthReport = (title, opts) => ctx.openReport(healthSpec(title, opts));
  const loadSpec = () => healthSpec('Load Completeness and Reconciliation', { supporting: [...ctx.state.rows, ...ctx.state.priorRows], path: ['year', 'month', 'source', 'transaction'], rules: ['load', 'stale'], scope: 'All loaded IT account lines, both fiscal years', formula: 'Per month chain: lines loaded − lines the middleware reported (meta.total).',
    explain: [`Line-count difference across ${h.reconciliation.checkedChains} month chains: ${num(h.reconciliation.difference)}.`, h.reconciliation.difference ? 'Lines the middleware reported but did not return cannot be listed individually; reload the month to retry.' : 'Every loaded month chain matches the line count reported by the middleware.', `Reconciliation against a Finance control total: ${NA_LABEL}. ${h.reconciliation.financeControl.reason}`] });
  const reports = {
    mapping: () => healthReport('IT Transaction Mapping', { supporting: itRows, path: ['mapping', 'account', 'transaction'], rules: ['mapping'], formula: 'Coverage = lines on mapped IT accounts whose account name sits under the IT parent ÷ all lines on mapped IT accounts.' }),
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
  const sources = [
    ['IT GL lines', 'GET /api/v1/transactions/lines (accountNumber filter)', chip(v.loadComplete ? 'ok' : 'warning', v.loadComplete ? 'Available' : 'Partial'), `${num(req.count)} requests · ${num(req.retries)} retries · ${num(req.failures)} failed`],
    ['Transaction drill-down', 'GET /api/v1/transactions/lines (transactionId filter)', chip('ok', 'On demand'), 'All GL lines of one transaction, loaded when a transaction report opens.'],
    ['IT purchase orders', 'GET /api/v1/transactions/lines (recordType purchaseorder)', chip(h.completeness.po?.done ? 'ok' : 'warning', h.completeness.po?.done ? 'Available' : 'Loading'), `${num(h.completeness.po?.loaded ?? 0)} lines since the data start`],
    ['Transaction headers', 'GET /api/v1/transactions (transactionId list)', chip(h.vendors.done ? 'ok' : 'warning', h.vendors.done ? 'Available' : 'Loading'), `${num(h.vendors.resolved ?? 0)} of ${num(h.vendors.requested ?? 0)} vendor documents resolved; journal headers give the stated purpose and reversal flag.`],
    ['Prior fiscal year', 'Same endpoint, previous fiscal year', chip(v.prior.state === 'available' ? 'ok' : v.prior.state === 'loading' ? 'warning' : 'na', v.prior.state === 'available' ? 'Available' : v.prior.state === 'loading' ? 'Loading' : 'N/A before data start'), `${h.completeness.priorLoaded} of ${h.completeness.priorMonths} months loaded`],
    ['Budget entries in the transaction feed', 'GET /api/v1/transactions/lines (budget record type)', chip(v.budgetEntries.approved ? 'info' : 'na', v.budgetEntries.list.length ? `${v.budgetEntries.list.length} found · ${v.budgetEntries.approved} approved` : 'None found'), 'Budget records are never counted as spend. Pending entries are not used as the approved budget.'],
    ['Budgets', budget?.path ?? '/api/v1/budget', chip(budget?.available ? 'ok' : 'na', budget ? (budget.available ? 'Readable' : `N/A — HTTP ${budget.httpStatus ?? '?'}`) : 'Not checked'), budget?.reason ?? BUDGET_NA.reason],
    ['Planning workbook', 'Loaded in this browser tab only', chip(ctx.state.workbook ? 'info' : 'na', ctx.state.workbook ? 'Loaded (unverified)' : 'Not loaded'), 'Dated planning reference; never uploaded, stored or used as the approved budget.'],
    ['Approved forecast', 'No source', chip('na', 'N/A'), FORECAST_NA.reason],
    ['Exchange rates', 'cadAmount on each line', chip(h.cad.coverage === 1 ? 'ok' : 'info', pct(h.cad.coverage, 1) + ' of posted lines'), `No rate table is applied: the middleware CAD magnitude is used with the ledger sign (debit − credit). Sign taken from the ledger on ${num(h.cad.signCorrected.length)} posted line${h.cad.signCorrected.length === 1 ? '' : 's'} where the middleware CAD figure is unsigned.`]
  ];
  const chainRows = set => (set === 'current' ? ctx.state.rows : set === 'prior' ? ctx.state.priorRows : ctx.state.poRows);
  const recon = panel(ctx, {
    id: 'reconciliation', icon: 'table', title: 'Reconciliation (Middleware-Reported vs. Loaded)', subtitle: 'Per month chain: lines the middleware reported (meta.total) vs lines loaded into this tab · select a month for its records',
    table: () => ({ headers: ['Set', 'Month', 'Reported', 'Loaded', 'Difference', 'Status'], numeric: [2, 3, 4], rows: h.reconciliation.chains.map(c => Object.assign([c.set === 'current' ? fyLabel(v.fy) : c.set === 'prior' ? fyLabel(v.fy - 1) : 'Purchase orders', c.month ? monthLabel(c.month) : 'Since data start', c.reported ?? '—', c.loaded, c.reported === null ? '—' : c.loaded - c.reported, c.done ? (c.reported === null ? chipCell('info', 'No total reported') : c.loaded === c.reported ? chipCell('ok', 'Reconciled') : chipCell('critical', 'Difference')) : chipCell('warning', 'Loading')], { c })),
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
    ['Lines on mapped accounts outside the IT parent', h.mapping.mismatched]
  ];
  root.replaceChildren(
    el('div', { class: 'kpi-grid five' },
      tile('IT transaction mapping', pct(h.mapping.coverage, 1), h.mapping.coverage, `${num(h.mapping.verified)} of ${num(h.mapping.lines)} lines verified under the IT parent account`, reports.mapping),
      tile('Project coverage', pct(h.fields.project.total ? h.fields.project.populated / h.fields.project.total : null, 1), h.fields.project.total ? h.fields.project.populated / h.fields.project.total : null, 'IT lines with a project segment', reports.fields),
      tile('CAD-equivalent coverage', pct(h.cad.coverage, 1), h.cad.coverage, `${num(h.cad.withCad)} of ${num(h.cad.lines)} posted lines`, reports.cad),
      tile('Vendor resolution', pct(h.vendors.coverage, 1), h.vendors.coverage, `${num(h.vendors.billLines - h.vendors.unresolved)} of ${num(h.vendors.billLines)} bill lines`, reports.vendors),
      tile('Load completeness', `${h.completeness.loadedMonths}/${h.completeness.months}`, h.completeness.months ? h.completeness.loadedMonths / h.completeness.months : null, `Fiscal-year months loaded · prior year ${h.completeness.priorLoaded}/${h.completeness.priorMonths}`, reports.load)),
    el('div', { class: 'row two' },
      el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('health', 16), el('span', { text: 'Source Availability' }))),
        dataTable({ headers: ['Source', 'Endpoint', 'Status', 'Detail'], rows: sources.map(([a, b, c2, d]) => [a, { text: b, cls: 'muted' }, { node: c2, text: c2.textContent }, d]) })),
      el('section', { class: 'card panel' }, el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, icon('list', 16), el('span', { text: 'Field Population & Mapping' }))),
        dataTable({ headers: ['Field', 'Populated', 'IT lines', 'Status'], numeric: [1, 2], rows: ['costCentre', 'expenseCategory', 'project', 'region', 'location'].map(field),
          onRow: cells => healthReport(`IT lines without ${FIELD_LABEL[cells.name].toLowerCase()}`, { supporting: itRows.filter(r => r[cells.name] === null || r[cells.name] === undefined || r[cells.name] === ''), path: ['account', 'source', 'transaction'], formula: `Lines on mapped IT accounts whose ${FIELD_LABEL[cells.name].toLowerCase()} is empty in the source.` }) }),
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
          el('button', { type: 'button', class: 'link-btn', text: 'View records', onclick: () => ctx.goExplorer(rows.map(r => r.lineKey), label) })) : el('span', { class: 'muted', text: 'None' }), text: '' }]) }))));
}

export const RENDERERS = { overview: renderOverview, budget: renderBudget, transactions: renderTransactions, analytics: renderAnalytics, trends: renderTrends, alerts: renderAlerts, health: renderHealth };
