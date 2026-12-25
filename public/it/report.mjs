// Wide drill-down report: a full-page view that breaks any displayed amount into smaller, traceable components
// (category, account, product or service, vendor, period, treatment) down to the transaction and its GL lines.
// Everything shown comes from middleware lines already in memory, the transaction drill-down GET, or a planning
// workbook loaded for this session only. Unavailable evidence is stated, never filled in.
import { CATEGORY_COLORS, IT_MAPPING } from './mapping.mjs';
import {
  BUDGET_NA, FORECAST_NA, NA_LABEL, STATES, applyFilters, budgetLoadState, budgetSourceState, cadSignCorrected, formatDate, fyLabel, isItActual, isNA, itAccount, itCad, monthShort, underItParent, vendorOf
} from './model.mjs';
import {
  DIMENSIONS, RECOMMENDATIONS, UNIDENTIFIED, breakdown, changeDecomposition, dimensionKey, isJournal, monthlyTotals, monthsSpanned,
  priorKey, productOf, recordLabel, totals, transactionAnalysis, treatmentOf, treatmentSummary
} from './drill.mjs';
import { measureLabel, writeXlsx } from './workbook.mjs';
import { allocationBar, hbarList, smallMultiples } from './charts.mjs';
import { missingCadCause } from './evidence.mjs';
import { PAYMENT_DATE_NOTE, PAYMENT_STATUS, SCHEDULED_NA, classifyInvoice, commitmentDisplay, outsideFyText, poCommitments } from './payments.mjs';
import { cellValue, chip, dataTable, downloadCsv, el, icon, money, num, overBudgetChip, pct, signedPct } from './ui.mjs';

const fmt = v => (typeof v === 'number' && Number.isFinite(v) ? money(v, 'CAD') : '—');
const amountCell = v => ({ text: fmt(v), value: typeof v === 'number' ? v : null, cls: typeof v === 'number' && v < 0 ? 'negative' : '' });
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
const PAGE = 50;
const FALLBACK_DIMS = ['account', 'product', 'vendor', 'month', 'project', 'transaction'];

const R = { ctx: null, spec: null, crumbs: [], dim: null, mode: 'chart', sort: { key: 'cad', dir: 'desc' }, page: 0, opener: null, seq: 0, exports: null, node: null, planMeasure: null };

// ---------- shell ----------
function tool(label, iconName, onclick, cls = '') {
  return el('button', { type: 'button', class: 'btn ghost small ' + cls, onclick, title: label }, icon(iconName, 14), el('span', { text: label }));
}
function shell() {
  if (R.node) return R.node;
  const crumbs = el('nav', { class: 'crumbs', 'aria-label': 'Drill-down path' });
  const body = el('div', { class: 'report-body', tabindex: -1 });
  const status = el('p', { class: 'sr', role: 'status', 'aria-live': 'polite' });
  R.node = el('div', { id: 'report', class: 'report', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'report-title', hidden: true },
    el('div', { class: 'report-bar' }, crumbs,
      el('div', { class: 'report-tools', role: 'toolbar', 'aria-label': 'Report controls' },
        tool('Back', 'refresh', back, 'report-back'),
        tool('CSV', 'download', () => exportCsv()),
        tool('Excel', 'download', () => void exportXlsx()),
        tool('Fullscreen', 'expand', () => { if (document.fullscreenElement) document.exitFullscreen(); else R.node.requestFullscreen?.().catch(() => {}); }),
        el('button', { type: 'button', class: 'btn small report-close', onclick: closeReport, 'aria-label': 'Close report' }, icon('close', 14), el('span', { text: 'Close' })))),
    status, body);
  R.parts = { crumbs, body, status };
  document.body.append(R.node);
  return R.node;
}
export const isReportOpen = () => Boolean(R.node && !R.node.hidden);
/** Reads the prior fiscal year on request (the dashboard's bounded loader); the open report follows its state. */
const loadPriorButton = () => el('button', { type: 'button', class: 'btn small load-prior', 'data-action': 'load-prior', onclick: () => R.ctx.loadPrior() },
  icon('download', 14), el('span', { text: 'Load prior-year comparison' }));
/** Redraws an open report against the live view, at the same level, when its comparison was requested or has loaded. */
export function refreshReport() {
  if (!isReportOpen() || !R.spec?.compare || R.crumbs.at(-1)?.type === 'transaction') return;
  if (typeof R.spec.refresh === 'function') Object.assign(R.spec, R.spec.refresh());
  const top = R.parts.body.scrollTop;
  draw();
  R.parts.body.scrollTop = top;
}
export function closeReport() {
  if (!isReportOpen()) return;
  if (document.fullscreenElement === R.node) document.exitFullscreen().catch(() => {});
  R.node.hidden = true;
  document.body.classList.remove('report-open');
  R.seq += 1;
  R.opener?.focus?.();
}
/**
 * spec: { title, module, measure, formula, rows, context?, inclusion?, compare?: { rows, label, shiftOnly, reason },
 *         path: dims[], start?: crumbs[], rules?, impact?, recommendation?, explain?: string[], scope?, kind?: 'lines'|'transaction'|'planning',
 *         transactionId?, empty?, amountLabel?, runRate? }
 */
export function openReport(ctx, spec) {
  shell();
  if (!isReportOpen()) R.opener = document.activeElement;
  R.ctx = ctx;
  R.spec = { kind: 'lines', path: ['account', 'product', 'vendor', 'transaction'], ...spec };
  R.crumbs = spec.kind === 'transaction' ? [{ type: 'transaction', id: String(spec.transactionId), label: spec.label ?? 'Transaction' }] : [...(spec.start ?? [])];
  resetLevel();
  R.node.hidden = false;
  document.body.classList.add('report-open');
  draw();
  R.node.querySelector('.report-close').focus();
}
function resetLevel() { R.dim = null; R.mode = 'chart'; R.page = 0; R.sort = { key: 'cad', dir: 'desc' }; }
function go(crumbs) { R.crumbs = crumbs; resetLevel(); draw(); R.parts.body.scrollTop = 0; R.parts.body.focus({ preventScroll: true }); }
function push(crumb) { go([...R.crumbs, crumb]); }
function back() { if (R.crumbs.length > (R.spec.kind === 'transaction' ? 1 : 0)) go(R.crumbs.slice(0, -1)); else closeReport(); }
export const openTransactionIn = row => push({ type: 'transaction', id: String(row.transactionId), label: `${row.tranId ?? 'Transaction'} · ${recordLabel(row.recordType)}` });

// ---------- shared building blocks ----------
const dctx = () => R.ctx.drillContext();
function section(title, ...children) {
  return el('section', { class: 'report-section' }, el('h3', { text: title }), ...children);
}
function strip(items) {
  return el('div', { class: 'report-strip' }, ...items.filter(Boolean).map(([label, value, note, tone]) =>
    el('div', { class: 'strip-item' + (tone ? ' ' + tone : '') }, el('span', { class: 'kpi-label', text: label }), el('strong', { text: value }), note ? el('span', { class: 'muted', text: note }) : null)));
}
function facts(pairs) {
  return el('dl', { class: 'facts report-facts' }, ...pairs.filter(Boolean).flatMap(([k, v]) => [el('dt', { text: k }), el('dd', {}, typeof v === 'string' || typeof v === 'number' ? String(v) : v)]));
}
const list = items => el('ul', { class: 'bullets' }, ...items.filter(Boolean).map(text => el('li', { text })));
function activeFilters() {
  const f = R.ctx.state.filters;
  return Object.entries(f).filter(([, v]) => v).map(([k, v]) => `${k[0].toUpperCase() + k.slice(1)}: ${v}`);
}
function scopeText() {
  const v = R.ctx.view;
  const base = R.spec.scope ?? `${fyLabel(v.fy)} · ${v.range.label} · ${formatDate(v.range.from)} – ${formatDate(v.range.to)}`;
  const filters = activeFilters();
  return base + (filters.length ? ' · ' + filters.join(' · ') : ' · no additional filters');
}
function vendorText(row) {
  const v = vendorOf(row, R.ctx.state.vendors);
  return v.name ?? (v.source === 'journal' ? '(journal: no vendor)' : '(not resolved)');
}

function drawCrumbs() {
  const nav = R.parts.crumbs;
  const items = [el('button', { type: 'button', class: 'crumb module', text: R.spec.module ?? 'Dashboard', title: 'Close the report and return to the module', onclick: closeReport })];
  const rootIsTx = R.spec.kind === 'transaction';
  if (!rootIsTx) items.push(el('button', { type: 'button', class: 'crumb', text: R.spec.title, 'aria-current': R.crumbs.length ? null : 'page', onclick: () => go([]) }));
  R.crumbs.forEach((c, i) => {
    const last = i === R.crumbs.length - 1;
    const prefix = c.dim ? `${DIMENSIONS[c.dim].label}: ` : '';
    items.push(el('button', { type: 'button', class: 'crumb', text: prefix + c.label, title: prefix + c.label, 'aria-current': last ? 'page' : null, onclick: () => go(R.crumbs.slice(0, i + 1)) }));
  });
  nav.replaceChildren(...items.flatMap((b, i) => (i ? [el('span', { class: 'crumb-sep', 'aria-hidden': 'true', text: '›' }), b] : [b])));
  R.node.querySelector('.report-back').hidden = R.crumbs.length <= (rootIsTx ? 1 : 0);
}

function draw() {
  drawCrumbs();
  const body = R.parts.body;
  body.replaceChildren();
  const top = R.crumbs.at(-1);
  R.seq += 1;
  try {
    if (top?.type === 'transaction') {
      const seq = R.seq;
      drawTransaction(body, top, seq).catch(error => {
        if (seq !== R.seq) return;
        body.append(el('p', { class: 'empty', text: 'This transaction report could not be drawn: ' + error.message }));
        console.error(error);
      });
    }
    else if (R.spec.kind === 'planning') drawPlanning(body);
    else if (R.spec.kind === 'budget') drawBudget(body);
    else if (R.spec.kind === 'payments') drawPayments(body);
    else drawLines(body);
  } catch (error) {
    body.append(el('p', { class: 'empty', text: 'This report could not be drawn: ' + error.message }));
    console.error(error);
  }
  R.parts.status.textContent = `Showing ${R.crumbs.at(-1)?.label ?? R.spec.title}`;
}

// ---------- line-level drill-down ----------
/** Rows behind the current level. A crumb either filters by a dimension or replaces the rows with a named subset. */
const IDENTITY = (dim, key) => key;
function applyCrumbs(rows, crumbs, map = IDENTITY) {
  let out = rows;
  for (const c of crumbs) {
    if (c.type === 'transaction') continue;
    if (c.rows) { if (map !== IDENTITY) return null; out = c.rows; continue; }
    const key = map(c.dim, c.key);
    if (key === null) return null;
    const context = dctx();
    out = out.filter(r => dimensionKey(c.dim, r, context) === key);
  }
  return out;
}
/**
 * The comparison at the current drill level. A spec's compare may be a function of the live view, so a prior year
 * loaded while the report is open is used at once. A period whose earlier months are not read (not loaded, loading
 * or before the data start) has no comparison: never a zero and never a percentage change.
 */
function compareAtLevel() {
  const cmp = typeof R.spec.compare === 'function' ? R.spec.compare(R.ctx.view) : R.spec.compare;
  if (!cmp) return { rows: null, reason: null };
  if (!cmp.rows) return { rows: null, reason: cmp.reason ?? 'No comparison is available for this scope.', loadPrior: cmp.loadPrior, pending: cmp.pending };
  if (cmp.shiftOnly && !R.crumbs.some(c => DIMENSIONS[c.dim]?.time)) return { rows: null, reason: 'Select a year, quarter or month to compare it with the same period one year earlier.' };
  const missing = cmp.missingFor?.(R.crumbs);
  if (missing) return { rows: null, reason: missing.reason, loadPrior: missing.loadPrior, pending: missing.pending };
  const rows = applyCrumbs(cmp.rows, R.crumbs, priorKey);
  if (rows === null) return { rows: null, reason: 'No like-for-like prior-period comparison exists at this level.' };
  return { rows, label: cmp.label ?? 'Same period last year' };
}
function nextDim() {
  const used = new Set(R.crumbs.map(c => c.dim).filter(Boolean));
  return R.spec.path.find(d => !used.has(d)) ?? FALLBACK_DIMS.find(d => !used.has(d)) ?? 'transaction';
}
function drillInto(dim, item) {
  if (dim === 'transaction') push({ type: 'transaction', id: String(item.key), label: item.label });
  else push({ dim, key: item.key, label: item.label });
}

function explainAmount(rows, t, b, decomposition, cmp) {
  const c = dctx();
  if (!rows.length) return [R.spec.empty ?? 'No records contribute to this amount in the current scope. The amount is zero only where the data is loaded; unavailable data is shown as N/A.'];
  const out = [`${fmt(t.cad)} is the ledger-signed net of ${plural(t.lines, 'line')} on ${plural(t.transactions, 'transaction')}: debits ${fmt(t.debit)} and credits ${fmt(t.credit)}.`];
  const tr = treatmentSummary(rows, c);
  const get = kind => tr.find(x => x.kind === kind);
  const reclass = get('reclass');
  if (reclass) out.push(`${plural(new Set(reclass.rows.map(r => r.transactionId)).size, 'correction or reclassification journal')} contribute ${plural(reclass.lines, 'line')} netting to ${fmt(reclass.cad)} at this level. Within each journal the IT lines net to zero: the journal moves cost between segments (such as projects) without changing total IT spend. These lines are not purchases and are not assigned to a product.`);
  const credit = get('credit');
  if (credit) out.push(`Vendor credits and credit lines reduce spend by ${fmt(credit.cad)} (${plural(credit.lines, 'line')}).`);
  const reversal = get('reversal');
  if (reversal) out.push(`Reversals (flagged on the transaction header): ${plural(reversal.lines, 'line')}, net ${fmt(reversal.cad)}.`);
  const jd = get('journalDebit'), jc = get('journalCredit');
  if (jd || jc) out.push(`Other journal lines (allocations or adjustments): debits ${fmt(jd?.cad ?? 0)}, credits ${fmt(jc?.cad ?? 0)}. Each journal's stated purpose is its header memo; open the journal to see its offsetting lines.`);
  if (t.missingCad) out.push(`${plural(t.missingCad, 'line')} have no CAD equivalent from the middleware and are excluded from the CAD amount (they are not zero).`);
  if (t.signCorrected) out.push(`${plural(t.signCorrected, 'journal credit line')} use the ledger sign: the middleware CAD figure is unsigned on those lines.`);
  const top = b.items[0];
  if (top && b.items.length > 1) out.push(`Largest ${/^[A-Z]{2}/.test(b.label) ? b.label : b.label.toLowerCase()}: ${top.label}, ${fmt(top.cad)}${top.share !== null ? ` (${pct(top.share, 1)} of the net)` : ''}.`);
  const unidentified = rows.filter(r => isItActual(r) && productOf(r, c).label === UNIDENTIFIED);
  if (unidentified.length) {
    const u = totals(unidentified);
    out.push(`${fmt(u.cad)} on ${plural(unidentified.length, 'line')} cannot be linked to a specific product or service (${UNIDENTIFIED}). The middleware has no product field; ${c.reference ? 'the planning workbook suggests links only where a vendor matches a single planning line.' : 'loading the planning workbook adds suggested, unconfirmed links where the vendor matches a single planning line.'}`);
  }
  if (decomposition) {
    const d = decomposition;
    const drivers = d.items.filter(i => i.change).slice(0, 3).map(i => `${i.label} ${i.change >= 0 ? '+' : '−'}${fmt(Math.abs(i.change))}`);
    out.push(`Against ${cmp.label.toLowerCase()}: ${fmt(d.prior.cad)} → ${fmt(d.current.cad)} (${d.prior.cad ? signedPct(d.change / Math.abs(d.prior.cad)) : 'no prior spend'}).${drivers.length ? ` Main drivers by ${b.label.toLowerCase()}: ${drivers.join('; ')}.` : ''}`);
    const priorTr = treatmentSummary(cmp.rows, c);
    const pc = kind => priorTr.find(x => x.kind === kind)?.cad ?? 0;
    const nowC = kind => get(kind)?.cad ?? 0;
    const moved = ['credit', 'reversal', 'journalCredit'].filter(k => Math.abs(nowC(k) - pc(k)) >= 1);
    if (moved.length) out.push(`Credits and reversals changed: ${moved.map(k => `${treatmentLabel(k).toLowerCase()} ${fmt(pc(k))} → ${fmt(nowC(k))}`).join('; ')}.`);
  }
  return [...out, ...(R.spec.explain ?? [])];
}
const treatmentLabel = kind => ({ credit: 'Credits', reversal: 'Reversals', journalCredit: 'Journal credits' })[kind] ?? kind;

/** Planning-reference figures for the scope, where the scope maps to workbook lines (account, category, product, group). */
function planningScope(rows) {
  const c = dctx(), ref = c.reference;
  if (!ref) return { na: 'Load the planning workbook in Budget vs. Actual › Budget & Payments (session only) to compare.' };
  const allowed = new Set(['category', 'account', 'product', 'planningGroup']);
  if (R.crumbs.some(x => x.rows || (x.dim && !allowed.has(x.dim)))) return { na: 'Not comparable at this level: the workbook is not split by this dimension.' };
  let lines = ref.lines;
  for (const x of R.crumbs) {
    if (x.dim === 'planningGroup') lines = lines.filter(l => l.group === x.key);
    if (x.dim === 'product') { if (x.key === UNIDENTIFIED) return { na: 'Unidentified lines have no planning line by definition.' }; lines = lines.filter(l => l.item === x.key); }
    if (x.dim === 'account' || x.dim === 'category') {
      const accounts = new Set(rows.map(r => String(r.accountNumber)));
      const unplaced = lines.filter(l => !l.account).length;
      lines = lines.filter(l => l.account && accounts.has(l.account));
      if (!lines.length) return { na: `No workbook line names these GL accounts${unplaced ? ` (${unplaced} workbook lines have no GL account)` : ''}.` };
    }
  }
  const sums = {};
  for (const l of lines) for (const [k, v] of Object.entries(l.values)) sums[k] = (sums[k] ?? 0) + v;
  const keys = ref.measureKeys.filter(k => sums[k] !== undefined);
  if (!keys.length) return { na: 'No planning figures for this scope.' };
  return { text: keys.map(k => `${measureLabel(k)} ${fmt(sums[k])}`).join(' · '), lines: lines.length };
}

/** The approved budget for the report: the scope's matched budget at the top level; otherwise where to find it, or N/A. */
function budgetRow(v) {
  const b = v.payments?.position?.budget ?? BUDGET_NA;
  if (typeof b !== 'number') return ['Approved budget', b.loading ? 'Loading…' : NA_LABEL, `${b.reason}${b.needs ? ' ' + b.needs : ''}`];
  if (R.crumbs.length) return ['Approved budget', '—', 'Budgets are stated per natural account and group (Natural Account Category Summary); a breakdown by vendor, transaction or other dimension has no budget.'];
  return ['Approved budget', amountCell(b), 'Authorised middleware budget lines, matched by natural account, period, entity, currency and version'];
}

function comparisonTable(t, cmp) {
  const v = R.ctx.view;
  const plan = planningScope(applyCrumbs(R.spec.rows, R.crumbs) ?? []);
  const fyTag = String((v.fy + 1) % 100).padStart(2, '0');
  const rows = [
    [R.spec.measure ?? 'Actual (posted GL)', amountCell(t.cad), 'Live middleware lines, ledger sign, CAD equivalent'],
    cmp.rows ? [cmp.label, amountCell(totals(cmp.rows).cad), 'Live middleware, aligned period one year earlier']
      : [R.spec.compare ? 'Prior-period comparison' : 'Prior period', cmp.loadPrior ? 'Comparison not loaded' : cmp.pending ? 'Loading…' : 'N/A',
        cmp.loadPrior ? { node: el('span', { class: 'compare-reason' }, el('span', { text: cmp.reason + ' ' }), loadPriorButton()), text: cmp.reason } : cmp.reason ?? 'Not applicable to this measure'],
    budgetRow(v),
    ['Planning reference (workbook, unverified)', plan.text ?? 'N/A', plan.na ?? `${plural(plan.lines, 'planning line')}; dated planning reference, not the approved budget. FY${fyTag} = ${fyLabel(v.fy)}.`],
    ['Approved forecast', NA_LABEL, FORECAST_NA.reason],
    R.spec.runRate ? ['Run-rate projection (arithmetic)', amountCell(R.spec.runRate.value), R.spec.runRate.note] : null
  ].filter(Boolean);
  return dataTable({ headers: ['Measure', 'Amount (CAD)', 'Source and status'], numeric: [1], rows });
}

function inclusionTable(rows, contextRows) {
  const c = dctx();
  const groups = R.spec.inclusion ? R.spec.inclusion.map(g => ({ ...g, ...totals(g.rows) })) : treatmentSummary(contextRows ?? rows, c);
  const tableRows = groups.map(g => Object.assign([g.label, g.included ? { node: chip('ok', 'Included'), text: 'Included' } : { node: chip('na', 'Excluded'), text: 'Excluded' },
    g.lines, num(new Set(g.rows.map(r => r.transactionId)).size), amountCell(g.cad)], { group: g }));
  R.exportTables.push({ name: 'Treatment', headers: ['Treatment', 'Included', 'Lines', 'Transactions', 'CAD (ledger sign)'], rows: tableRows });
  if (!tableRows.length) return el('p', { class: 'empty', text: 'No loaded lines in this selection, so there is nothing included, excluded, credited or reversed. Check the fiscal year, period and filters.' });
  return el('div', {},
    dataTable({ headers: ['Treatment', 'In the amount', 'Lines', 'Transactions', 'CAD (ledger sign)'], numeric: [2, 3, 4], rows: tableRows,
      onRow: cells => push({ rows: cells.group.rows, label: cells.group.label }) }),
    el('p', { class: 'caption', text: 'Select a treatment to analyse its lines. Excluded lines are listed so the amount can be reconciled; they never count as spend.' }));
}

function breakdownSection(rows, dim, b, decomposition) {
  const c = dctx();
  const used = new Set(R.crumbs.map(x => x.dim).filter(Boolean));
  const dims = Object.keys(DIMENSIONS).filter(d => !used.has(d) && (d !== 'planningGroup' || c.reference));
  const select = el('select', { class: 'input', 'aria-label': 'Break down by' }, ...dims.map(d => el('option', { value: d, text: DIMENSIONS[d].label, selected: d === dim })));
  select.addEventListener('change', () => { R.dim = select.value; R.page = 0; draw(); });
  const months = monthsSpanned(rows);
  const trendReason = months.length < 2 ? 'Trend needs at least two months in scope.' : null;
  const note = el('p', { class: 'panel-note', role: 'status', hidden: true });
  const modeBtn = (mode, label, ic) => el('button', { type: 'button', class: 'seg-btn', 'aria-pressed': String(R.mode === mode), 'aria-disabled': mode === 'trend' && trendReason ? 'true' : null,
    onclick: () => { if (mode === 'trend' && trendReason) { note.textContent = trendReason; note.hidden = false; return; } R.mode = mode; draw(); } }, icon(ic, 14), el('span', { text: label }));
  const content = el('div', { class: 'report-breakdown' });
  const withPrior = Boolean(decomposition);
  const priorOf = new Map((decomposition?.items ?? []).map(i => [i.key, i]));
  const headers = [b.label, 'Net CAD', 'Share', 'Debits', 'Credits', 'Lines', 'Transactions', ...(withPrior ? ['Prior period', 'Change'] : [])];
  const tableRows = b.items.map(i => Object.assign([i.label, amountCell(i.cad), pct(i.share, 1), amountCell(i.debit), amountCell(i.credit), i.lines, i.transactions,
    ...(withPrior ? [amountCell(priorOf.get(i.key)?.prior ?? 0), amountCell(priorOf.get(i.key)?.change ?? i.cad)] : [])], { item: i }));
  if (withPrior) for (const p of decomposition.items.filter(x => !b.items.some(i => i.key === x.key))) {
    tableRows.push(Object.assign([`${p.label} (prior period only)`, amountCell(0), '—', amountCell(0), amountCell(0), 0, 0, amountCell(p.prior), amountCell(p.change)], { item: null }));
  }
  R.exportTables.push({ name: 'Breakdown', headers, rows: tableRows });
  const groups = R.ctx.view.mapping.groups ?? [];
  const slot = dim === 'category' ? k => groups.find(g => g.key === k)?.slot ?? -1 : () => -1;
  const select2 = item => drillInto(dim, item);
  queueMicrotask(() => {
    if (R.mode === 'table' || (R.mode === 'trend' && trendReason)) {
      content.replaceChildren(dataTable({ headers, numeric: [1, 2, 3, 4, 5, 6, ...(withPrior ? [7, 8] : [])], rows: tableRows, onRow: cells => cells.item && select2(cells.item) }));
    } else if (R.mode === 'trend') {
      content.replaceChildren(smallMultiples({ width: content.clientWidth || 900, labels: months.map(m => monthShort(m) + ' ' + m.slice(2, 4)), format: fmt,
        items: b.items.slice(0, 6).map(i => ({ key: i.key, label: i.label, total: i.cad, values: monthlyTotals(i.rows, months), color: slot(i.key) >= 0 ? CATEGORY_COLORS[slot(i.key)] : undefined, rows: i.rows })),
        onSelect: item => select2(b.items.find(i => i.key === item.key)) }));
    } else {
      content.replaceChildren(hbarList({ items: b.items.map(i => ({ ...i, cad: i.cad ?? 0, color: slot(i.key) >= 0 ? CATEGORY_COLORS[slot(i.key)] : undefined })), format: fmt, limit: 12, onSelect: select2 }));
    }
  });
  return section('Breakdown',
    el('div', { class: 'report-controls' }, el('label', { class: 'field' }, el('span', { text: 'Break down by' }), select),
      el('div', { class: 'seg', role: 'group', 'aria-label': 'View' }, modeBtn('chart', 'Chart', 'chart'), modeBtn('table', 'Table', 'table'), modeBtn('trend', 'Trend', 'trend'))),
    note, content,
    el('p', { class: 'caption', text: dim === 'transaction' ? 'Select a transaction to open all of its GL lines.' : `Select a ${b.label.toLowerCase()} to break it down further.` }));
}

const RECORD_COLUMNS = [
  ['tranId', 'Txn ID', r => r.tranId ?? '—'],
  ['tranDate', 'Date', r => r.tranDate ?? '—'],
  ['type', 'Source document', r => recordLabel(r.recordType)],
  ['vendor', 'Vendor', r => vendorText(r)],
  ['account', 'GL account', r => String(r.accountNumber ?? '—')],
  ['project', 'Project', r => r.project ?? '—'],
  ['treatment', 'Treatment', r => treatmentOf(r, dctx()).label],
  ['product', 'Product / service', r => productOf(r, dctx()).label],
  ['amount', 'Amount (base)', r => r.amount ?? -Infinity],
  ['cad', 'CAD (ledger sign)', r => itCad(r) ?? -Infinity]
];
function recordsSection(rows, title = 'Contributing source records') {
  const col = RECORD_COLUMNS.find(c => c[0] === R.sort.key) ?? RECORD_COLUMNS.at(-1);
  const sign = R.sort.dir === 'asc' ? 1 : -1;
  const sorted = rows.map(r => [col[2](r), r]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) * sign || String(a[1].lineKey).localeCompare(String(b[1].lineKey))).map(x => x[1]);
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE));
  R.page = Math.min(R.page, pages - 1);
  const shown = sorted.slice(R.page * PAGE, (R.page + 1) * PAGE);
  const exportRow = r => [r.tranId, r.transactionId, r.lineKey, r.tranDate, r.postingPeriod, recordLabel(r.recordType), r.status, vendorText(r), r.accountNumber, r.accountName, itAccount(r)?.category ?? '',
    r.project, r.region, r.subsidiary, r.memo, treatmentOf(r, dctx()).label, productOf(r, dctx()).label, productOf(r, dctx()).evidence, r.baseCurrency, r.amount, itCad(r)];
  R.exportTables.push({ name: 'Records', primary: true, headers: ['Txn ID', 'Internal ID', 'Line key', 'Date', 'Posting period', 'Source document', 'Status', 'Vendor', 'GL account', 'GL account name', 'Natural account group', 'Project', 'Region', 'Subsidiary', 'Description', 'Treatment', 'Product / service', 'Product evidence', 'Base currency', 'Amount (base)', 'CAD (ledger sign)'], rows: sorted.map(exportRow) });
  const head = el('tr', {}, ...RECORD_COLUMNS.map(([key, label], i) => {
    const th = el('th', { scope: 'col', class: i >= 8 ? 'num' : '', 'aria-sort': R.sort.key === key ? (R.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none' });
    th.append(el('button', { type: 'button', class: 'sort', text: label + (R.sort.key === key ? (R.sort.dir === 'asc' ? ' ▲' : ' ▼') : ''), onclick: () => { R.sort = { key, dir: R.sort.key === key && R.sort.dir === 'desc' ? 'asc' : 'desc' }; R.page = 0; draw(); } }));
    return th;
  }), el('th', { scope: 'col', text: 'Source record' }));
  const tbody = el('tbody', {}, ...shown.map(r => {
    const cad = itCad(r);
    return el('tr', {},
      el('td', { text: r.tranId ?? '—' }), el('td', { text: r.tranDate ?? '—' }), el('td', { text: recordLabel(r.recordType) }), el('td', { text: vendorText(r) }),
      el('td', { text: String(r.accountNumber ?? '—'), title: r.accountName ?? '' }), el('td', { text: r.project ?? '—' }),
      el('td', { text: treatmentOf(r, dctx()).label }), el('td', { class: productOf(r, dctx()).label === UNIDENTIFIED ? 'muted' : '', text: productOf(r, dctx()).label, title: productOf(r, dctx()).evidence }),
      el('td', { class: 'num' + ((r.amount ?? 0) < 0 ? ' negative' : ''), text: money(r.amount, r.baseCurrency) }),
      el('td', { class: 'num' + ((cad ?? 0) < 0 ? ' negative' : ''), text: cad === null ? 'N/A' : money(cad, 'CAD'), title: cadSignCorrected(r) ? 'Sign taken from the ledger amount (middleware CAD figure unsigned)' : '' }),
      el('td', {}, el('button', { type: 'button', class: 'btn ghost small', text: 'Open transaction', onclick: () => openTransactionIn(r) })));
  }));
  return section(`${title} (${num(rows.length)})`,
    rows.length ? el('div', { class: 'table-scroll tall' }, el('table', { class: 'ledger report-ledger' }, el('thead', {}, head), tbody)) : el('p', { class: 'empty', text: 'No source records at this level.' }),
    rows.length > PAGE ? el('div', { class: 'pager' }, el('span', { text: `${num(R.page * PAGE + 1)}–${num(Math.min(rows.length, (R.page + 1) * PAGE))} of ${num(rows.length)}` }),
      el('button', { type: 'button', class: 'btn ghost small', text: '‹ Previous', disabled: R.page === 0, onclick: () => { R.page -= 1; draw(); } }),
      el('button', { type: 'button', class: 'btn ghost small', text: 'Next ›', disabled: R.page >= pages - 1, onclick: () => { R.page += 1; draw(); } })) : null);
}

function contractSection() {
  const vendor = R.crumbs.find(c => c.dim === 'vendor');
  if (!vendor) return null;
  // The same filters as Hard Commitments (model.mjs commitments): the selected entity's purchase orders only.
  const st = R.ctx.state;
  const pos = applyFilters(st.poRows, st.filters, st.vendors, R.ctx.view?.mapping ?? IT_MAPPING).filter(r => vendorOf(r, st.vendors).name === vendor.key);
  const rows = pos.map(r => Object.assign([r.tranId ?? '—', r.tranDate, String(r.status ?? '').replace('Purchase Order : ', ''), `${r.accountNumber} · ${itAccount(r)?.category ?? ''}`, r.isClosed ? 'Closed' : 'Open', { text: money(r.amount, r.baseCurrency), value: r.amount }, amountCell(itCad(r))], { row: r }));
  if (rows.length) R.exportTables.push({ name: 'Purchase orders', headers: ['PO', 'Date', 'Status', 'IT account', 'Line', 'Amount (base)', 'CAD equivalent'], rows });
  return section('Contract and commitment evidence',
    el('p', { class: 'caption', text: `The middleware holds no contract records. Purchase orders with this vendor on IT accounts${st.filters?.subsidiary ? ` of “${st.filters.subsidiary}”` : ''} are the available commitment evidence.` }),
    rows.length ? dataTable({ headers: ['PO', 'Date', 'Status', 'IT account', 'Line', 'Amount (base)', 'CAD equivalent'], numeric: [5, 6], rows, onRow: cells => openTransactionIn(cells.row) })
      : el('p', { class: 'muted', text: 'No IT purchase orders with this vendor since the data start: contract and commitment are not available in the middleware.' }));
}

function observationsSection() {
  const spec = R.spec, v = R.ctx.view;
  const alerts = spec.rules ? v.alerts.filter(a => spec.rules.includes(a.rule)) : [];
  const items = [];
  for (const a of alerts) items.push(el('li', {}, chip(a.severity), el('div', {}, el('strong', { text: a.title }), el('span', { text: a.detail }), RECOMMENDATIONS[a.rule] ? el('span', { class: 'muted', text: 'Recommended action: ' + RECOMMENDATIONS[a.rule] }) : null)));
  if (!items.length) return null;
  return section('Observations and recommended actions', el('ul', { class: 'alert-mini' }, ...items));
}

function methodologySection(dim) {
  const v = R.ctx.view, m = v.mapping, h = v.health;
  return section('Methodology, scope and data availability', list([
    `Formula: ${R.spec.formula ?? 'Σ CAD equivalent of the contributing lines, keeping the ledger sign (debit positive, credit negative).'}`,
    `Reporting scope: ${scopeText()}.`,
    `Drill path: ${[R.spec.title, ...R.crumbs.map(c => (c.dim ? `${DIMENSIONS[c.dim].label} = ${c.label}` : c.label))].join(' › ')}; now broken down by ${DIMENSIONS[dim]?.label.toLowerCase() ?? dim}.`,
    'Currency: amounts are the middleware CAD equivalent; no exchange rate is applied in the dashboard. Lines without a CAD equivalent are counted but excluded from CAD totals. The sign always follows the ledger (debit − credit).',
    `Natural account scope: ${m.basis}. ${m.accounts.length} natural account(s) under “${m.parent ?? 'no scope selected'}”, discovered from GL lines of ${m.months?.length ? `${m.months[0]} – ${m.months.at(-1)}` : 'no month yet'} (${m.status}). Names, parents and groups are read from NetSuite on the loaded lines; no Natural Account Group field is available, so groups follow the NetSuite hierarchy below that parent.`,
    `Product or service: taken only from a genuine NetSuite item on the line or a unique, unconfirmed planning-workbook suggestion; otherwise “${UNIDENTIFIED}”. Memo text is shown, never used to classify.`,
    `Completeness: ${h.completeness.loadedMonths} of ${h.completeness.months} fiscal-year months loaded${v.loadComplete ? '' : ' (figures partial)'}; prior year ${h.completeness.priorLoaded} of ${h.completeness.priorMonths} months.`,
    ...(R.spec.notes ?? [])
  ]));
}

// ---------- standard report sections: headline, warning evidence, completeness, source evidence, action ----------
const atRoot = () => R.crumbs.length === (R.spec.start?.length ?? 0);
const STATE_TONE = { loading: 'info', partial: 'warning', unavailable: 'na', zero: 'ok', complete: 'ok', error: 'critical' };
/** A data-state chip with one of the five labels (Complete, Partial, Loading, Unavailable, Error). */
const stateChip = (state, note = '') => chip(STATES[state].tone, STATES[state].label + (note ? ` · ${note}` : ''));
/** The financial headline: the exact figure (or why there is none), its data state and the reporting period. */
function headlineBlock(t) {
  const spec = R.spec, v = R.ctx.view;
  let h = atRoot() ? spec.headline : null;
  if (!h && atRoot() && spec.kpi) {
    const k = spec.kpi, val = k.value;
    const value = val && typeof val === 'object' && val.na ? (val.loading ? 'Loading…' : NA_LABEL) : typeof val === 'number' ? (k.format === 'pct' ? pct(val, 1) : fmt(val)) : String(val ?? '—');
    h = { label: k.label, value, detail: val?.na ? val.reason : k.secondary?.label && typeof k.secondary.value === 'number' ? `${k.secondary.label}: ${fmt(k.secondary.value)}` : null,
      tone: k.status ? STATE_TONE[k.status.state] : null, state: k.status?.label, stateText: k.status?.text };
  }
  if (!h) {
    const partial = !v.loadComplete || t.missingCad;
    h = { label: spec.amountLabel ?? 'Net amount at this level (CAD, ledger sign)', value: t.cad === null ? NA_LABEL : fmt(t.cad), detail: `${plural(t.lines, 'GL line')} on ${plural(t.transactions, 'transaction')}`,
      tone: !t.lines ? 'ok' : partial ? 'warning' : 'ok', state: !t.lines ? 'No records' : partial ? 'Partial' : 'Complete',
      stateText: !v.loadComplete ? 'Not every fiscal-year month is loaded yet.' : t.missingCad ? `${plural(t.missingCad, 'line')} without a CAD equivalent excluded (N/A).` : null };
  }
  return el('div', { class: 'report-headline' },
    el('div', {}, el('span', { class: 'kpi-label', text: h.label }), el('strong', { class: 'headline-value', text: h.value }), h.detail ? el('span', { class: 'muted', text: h.detail }) : null),
    el('div', { class: 'headline-meta' }, h.state ? chip(h.tone ?? 'info', h.state) : null, h.stateText ? el('span', { class: 'muted', text: h.stateText }) : null,
      el('span', { class: 'muted', text: 'Period and filters: ' + scopeText() })));
}

/** Source endpoints and live checks: what each figure is read from, and why a source is unavailable. */
function sourceEvidence() {
  const v = R.ctx.view, st = R.ctx.state, b = v.sources?.budget;
  const rows = [
    ['IT ledger lines', 'GET /api/lines (dashboard server, read-only)', `${num(st.rows.length + st.priorRows.length)} lines loaded`, stateChip(v.loadComplete ? 'complete' : v.load?.error ? 'error' : st.loading ? 'loading' : 'partial')],
    ['Transaction headers (vendor, approval)', 'GET /api/transactions (read-only)', `${num(v.health?.vendors.resolved ?? 0)} vendors resolved`, stateChip(v.health?.vendors.done ? 'complete' : 'loading')],
    ['Settlement and PO unbilled fields', 'GET /api/documents (read-only)', `${num(st.docLoad.loaded)} loaded · ${num(st.docLoad.failed)} unreadable after retries`, stateChip(st.docLoad.failed ? 'error' : st.docLoad.busy ? 'loading' : 'complete', st.docLoad.failed ? `${num(st.docLoad.failed)} unreadable` : '')],
    ['Approved budget', `GET ${b?.path ?? '/api/v1/budget'} (middleware budget endpoint)`, b ? `${b.httpStatus ? 'HTTP ' + b.httpStatus + ' — ' : ''}${b.reason ?? (b.available ? 'Readable' : 'Unavailable')}${b.checkedAt ? ' · checked ' + new Date(b.checkedAt).toLocaleString('en-CA') : ''}` : 'Checking…',
      st.budget ? stateChip(budgetLoadState(st.budget), st.budget.httpStatus === 403 ? 'not authorised (403)' : '') : stateChip(budgetSourceState(b), b?.httpStatus === 403 ? 'not authorised (403)' : '')],
    ['Approved forecast', 'No source in the middleware', FORECAST_NA.reason, stateChip('unavailable')],
    ['Planning workbook', 'Session-only import (this browser tab)', st.workbook ? 'Loaded: dated planning reference, not the approved budget' : 'Not loaded', stateChip(st.workbook ? 'complete' : 'unavailable', st.workbook ? 'reference only' : 'not loaded')]
  ].map(r => r.map(c => (c instanceof Node ? { node: c, text: c.textContent } : c)));
  R.exportTables.push({ name: 'Source evidence', headers: ['Data', 'Request', 'Result', 'Status'], rows });
  return el('div', {},
    dataTable({ headers: ['Data', 'Request', 'Result', 'Status'], rows }),
    el('p', { class: 'caption', text: `HTTP 403 on the budget endpoint means the dashboard's key is not authorized to read budgets (scope budget:read). It is an access limitation, not a zero budget: Approved Budget, Remaining Budget, Budget Utilization and Variance stay ${NA_LABEL}. The dashboard never requests or expands its own access; granting the read-only scope is a decision for the middleware owner.` }));
}

/** Months loaded, line-count reconciliation, CAD coverage, breakdown check, vendors, settlement and commitments. */
function completenessSection(rows, t, b) {
  const v = R.ctx.view, h = v.health, p = v.payments, st = R.ctx.state;
  const checks = [];
  // Every check carries one of the five data states (Complete, Partial, Loading, Unavailable, Error).
  const add = (label, result, state) => { const node = stateChip(state); checks.push([label, result, { node, text: node.textContent }]); };
  if (h) {
    add('Fiscal-year months loaded', `${h.completeness.loadedMonths} of ${h.completeness.months}`, v.loadComplete ? 'complete' : v.load?.error ? 'error' : 'partial');
    add('Line counts against the middleware totals', `${h.reconciliation.checkedChains} month chains checked · difference ${num(h.reconciliation.difference)} lines`, h.reconciliation.difference ? 'error' : 'complete');
  }
  if (h?.categories && !R.crumbs.length && R.spec.rows === v.actualRows) {
    const c = h.categories;
    add('Natural account groups add back to posted IT actual', `Σ ${fmt(c.sum)} across ${num(c.count)} groups vs ${fmt(c.total)}`, c.reconciled ? 'complete' : 'error');
  }
  if (h?.mapping?.idMismatch) add('Natural-account internal ids and numbers match the loaded lines', h.mapping.idMismatch.length ? h.mapping.idMismatch.map(a => `${a.number}: discovered ${a.id}, seen ${a.seenIds.join('/')}`).join('; ') : `${num(h.mapping.items.filter(a => a.named).length)} of ${num(h.mapping.items.length)} accounts seen; all ids match`,
    h.mapping.idMismatch.length ? 'error' : 'complete');
  add('CAD equivalents in this selection', `${num(t.lines - t.missingCad)} of ${num(t.lines)} lines`, t.missingCad ? 'partial' : 'complete');
  if (b) {
    const sum = Math.round(b.items.reduce((s, i) => s + (i.cad ?? 0), 0) * 100) / 100;
    const diff = t.cad === null ? 0 : Math.round((sum - t.cad) * 100) / 100;
    add(`Breakdown by ${b.label.toLowerCase()} sums to the total`, `Σ ${fmt(sum)} vs ${fmt(t.cad)} · difference ${fmt(diff)}`, Math.abs(diff) >= 0.01 ? 'error' : 'complete');
  }
  const bills = rows.filter(r => /^vendor(bill|credit)$/.test(r.recordType ?? ''));
  if (bills.length) {
    const unresolved = bills.filter(r => !vendorOf(r, st.vendors).name).length;
    add('Vendor resolved on bill lines', `${num(bills.length - unresolved)} of ${num(bills.length)}`, unresolved ? 'partial' : 'complete');
  }
  if (p) {
    add('Settlement fields of open bills', `${num(st.docLoad.loaded)} documents loaded · ${num(p.totals.unknownCount)} bills not classified`, p.totals.unknownCount ? 'partial' : 'complete');
    add('Outstanding PO commitments', `${p.commitmentStatus.label}: ${p.commitmentStatus.text}`, p.commitmentStatus.state === 'zero' ? 'complete' : p.commitmentStatus.state);
    add('Payment components reconcile to posted actuals', `difference ${fmt(p.reconciliationDifference)}`, p.reconciliationDifference ? 'error' : 'complete');
  }
  R.exportTables.push({ name: 'Completeness', headers: ['Check', 'Result', 'Status'], rows: checks });
  return section('Data completeness and reconciliation', dataTable({ headers: ['Check', 'Result', 'Status'], rows: checks }),
    el('h4', { class: 'report-sub', text: 'Source evidence' }), sourceEvidence());
}

const DEFAULT_ACTIONS = {
  actual: 'Review the largest accounts and vendors in the breakdown with budget holders; follow up credits, reversals and reclassifications that change the net.',
  budget: 'Ask the middleware owner to grant the dashboard key the read-only budget:read scope, or have Finance confirm another authoritative approved-budget source.',
  remaining: 'Obtain the approved budget (budget:read scope or another authoritative source); until then manage against posted actuals and commitments.',
  utilization: 'Obtain the approved budget (budget:read scope or another authoritative source); until then manage against posted actuals and commitments.',
  forecast: 'Agree an approved year-end forecast with Finance; until then use the run-rate projection as arithmetic context only.',
  variance: 'Obtain the approved budget and an approved forecast before reporting variance.',
  commitments: 'Confirm with buyers which open POs are still needed and close those fully received or no longer required.',
  paid: 'No action on settled bills; use the breakdown to confirm payments went to the expected vendors and accounts.',
  unpaid: 'Review the unpaid balance by vendor and due date with Accounts Payable and confirm the next payment run covers bills that are due.',
  inProcess: 'Confirm with Accounts Payable that payments in process clear; they are already part of the unpaid balance.',
  overdue: 'Ask Accounts Payable to clear or dispute the overdue bills, starting with the largest and oldest; check any that are on hold.',
  available: 'Obtain the approved budget (budget:read scope or another authoritative source); until then manage against posted actuals and commitments.'
};
function actionSection() {
  const spec = R.spec;
  const text = spec.recommendation ?? DEFAULT_ACTIONS[spec.kpi?.id] ?? 'Review the largest contributors in the breakdown and open their transactions; confirm any unusual item with the budget holder.';
  return section('Recommended management action', el('p', { class: 'action-text', text }));
}

function rowTable(name, headers, numeric, rows, onRow) {
  R.exportTables.push({ name, headers, rows });
  return dataTable({ headers, numeric, rows, onRow });
}
const txnRow = (t, extra = []) => Object.assign([t.tranId ?? t.transactionId, t.tranDate ?? '—', t.vendor, recordLabel(t.recordType), t.accounts.join(', '), { text: money(t.amount, t.baseCurrency ?? 'CAD'), value: t.amount }, amountCell(t.cad), ...extra], { tx: t });
const openTx = cells => cells.tx && openTransactionIn(cells.tx);
/** The financial evidence behind a Management Attention warning (see evidence.mjs). */
function evidenceSections(ev) {
  const d = ev.data;
  if (ev.kind === 'duplicate') {
    const groups = d.groups.map(g => Object.assign([g.id, g.vendor, g.tranDate ?? '—', { text: money(g.amount, g.baseCurrency ?? 'CAD'), value: g.amount }, g.transactions.length, g.accounts.join(', '), amountCell(g.groupCad),
      g.exposure === null ? { text: 'N/A (no CAD equivalent)', value: null } : amountCell(g.exposure)], { g }));
    const tx = d.groups.flatMap(g => g.transactions.map(t => txnRow(t, [g.id, t.transactionId === g.original ? 'First entered' : 'Possible duplicate (unverified)'])));
    return [
      el('p', { class: 'warn-note', text: 'Unverified. Suspected duplicates are not deducted, removed or excluded: every bill stays in posted actuals until Accounts Payable confirms it.' }),
      section(`Suspected duplicate groups (${num(d.groupCount)})`, facts([['Groups', num(d.groupCount)], ['Bills', num(d.transactionCount)], ['Lines', num(d.lines)],
        ['Potential exposure (unverified)', d.exposure === null ? `${fmt(d.exposureKnown)} known · ${plural(d.exposureUnknown, 'group')} N/A (no CAD equivalent)` : fmt(d.exposure)]]),
        rowTable('Duplicate groups', ['Group', 'Vendor', 'Bill date', 'Line amount (base)', 'Bills', 'GL accounts', 'Group CAD', 'Potential exposure (unverified)'], [3, 4, 6, 7], groups, cells => cells.g && push({ rows: cells.g.rows, label: `Group ${cells.g.id} · ${cells.g.vendor}` })),
        el('p', { class: 'caption', text: 'Select a group to analyse its lines. Exposure = CAD of the bills in the group after the first-entered one.' })),
      section('Bills in the groups', rowTable('Duplicate bills', ['Txn ID', 'Date', 'Vendor', 'Document', 'GL accounts', 'Amount (base)', 'CAD', 'Group', 'Role'], [5, 6], tx, openTx),
        el('p', { class: 'caption', text: 'Select a bill to open all of its GL lines and source fields.' }))
    ];
  }
  if (ev.kind === 'anomaly') {
    if (!d.complete) return [section('Anomaly evidence', el('p', { class: 'empty', text: 'Fewer than three complete trailing months are loaded, so the trailing average is not available.' }))];
    const months = [...d.window.map(w => [monthShort(w.month) + ' ' + w.month.slice(0, 4), amountCell(w.cad), 'Trailing month']), [monthShort(d.month) + ' ' + d.month.slice(0, 4), amountCell(d.cad), 'Month flagged'],
      ['Trailing 3-month average', amountCell(d.average), 'Σ ÷ 3'], ['Difference', amountCell(d.difference), d.deviation === null ? '—' : signedPct(d.deviation)]];
    const contrib = (name, list, label) => rowTable(name, [label, 'Month CAD', '3-month average', 'Difference', 'Share of change'], [1, 2, 3, 4],
      list.slice(0, 12).map(c => Object.assign([c.key, amountCell(c.cad), amountCell(c.average), amountCell(c.difference), c.share === null ? '—' : pct(c.share, 1)], { c })),
      cells => cells.c?.rows.length && push({ rows: cells.c.rows, label: `${cells.c.key} · ${monthShort(d.month)}` }));
    return [
      section('Anomaly calculation', facts([['Month', d.month], ['Actual (CAD)', fmt(d.cad)], ['Trailing 3-month average', `${fmt(d.average)} (${d.window.map(w => monthShort(w.month)).join(', ')})`],
        ['Difference (CAD)', fmt(d.difference)], ['Deviation', d.deviation === null ? 'N/A' : signedPct(d.deviation)], ['Lines in the month', num(d.lines)], ['Lines without CAD (excluded)', num(d.missingCad)]]),
        rowTable('Anomaly months', ['Month', 'CAD', 'Basis'], [1], months)),
      el('div', { class: 'report-grid' },
        section('Contribution by natural account group', contrib('Contribution by category', d.categories, 'Natural account group')),
        section('Contribution by vendor', contrib('Contribution by vendor', d.vendors, 'Vendor'))),
      section('Contribution by GL account', contrib('Contribution by account', d.accounts, 'GL account')),
      section(`Largest transactions in ${d.month}`, rowTable('Anomaly transactions', ['Txn ID', 'Date', 'Vendor', 'Document', 'GL accounts', 'Amount (base)', 'CAD'], [5, 6], d.transactions.slice(0, 25).map(t => txnRow(t)), openTx),
        el('p', { class: 'caption', text: `${plural(d.transactions.length, 'transaction')} in the month; the 25 largest are listed. The records table below lists every line.` }))
    ];
  }
  if (ev.kind === 'pending') {
    const tx = d.transactions.map(t => Object.assign([t.tranId ?? t.transactionId, t.tranDate ?? '—', t.age === null ? '—' : num(t.age), t.vendor, recordLabel(t.recordType), t.status ?? '—', t.approvalStatus ?? 'Not provided',
      t.accounts.join(', '), { text: money(t.amount, t.baseCurrency ?? 'CAD'), value: t.amount }, t.cad === null ? { text: 'N/A (no CAD)', value: null } : amountCell(t.cad)], { tx: t }));
    const by = (name, list, label) => rowTable(name, [label, 'Documents', 'Lines', 'Pending CAD', 'Without CAD'], [1, 2, 3, 4], list.map(e => Object.assign([e.key, e.transactions, e.lines, amountCell(e.cad), e.missingCad], { e })), cells => push({ rows: cells.e.rows, label: `Pending · ${cells.e.key}` }));
    return [
      section('Pending approval: not posted', facts([['Documents', num(d.count)], ['Lines', num(d.lines)], ['Total pending (CAD)', d.cad === null ? NA_LABEL : fmt(d.cad) + (d.complete ? '' : ` (partial: ${plural(d.missingCadTransactions, 'document')} without CAD)`)],
        ['Oldest', d.oldest === null ? '—' : `${num(d.oldest)} days`], [`Older than ${d.ageDays} days`, num(d.aged.length)], ['Posted actual expenditure (separate)', fmt(d.postedCad)]]),
        el('p', { class: 'caption', text: d.separation }),
        rowTable('Pending by age', ['Age', 'Documents', 'Pending CAD', 'Without CAD'], [1, 2, 3], d.buckets.map(x => Object.assign([x.label, x.transactions, amountCell(x.cad), x.missingCad], { x })),
          cells => cells.x.list.length && push({ rows: cells.x.list.flatMap(t => t.rows), label: `Pending · ${cells.x.label}` }))),
      section(`Pending documents (${num(d.count)})`, rowTable('Pending documents', ['Txn ID', 'Date', 'Age (days)', 'Vendor', 'Document', 'Status', 'Approval status', 'GL accounts', 'Amount (base)', 'CAD'], [2, 8, 9], tx, openTx),
        el('p', { class: 'caption', text: 'Select a document to open all of its lines. Approval status comes from the transaction header where the middleware provides it.' })),
      el('div', { class: 'report-grid' }, section('Pending by vendor', by('Pending by vendor', d.byVendor, 'Vendor')), section('Pending by GL account', by('Pending by account', d.byAccount, 'GL account')))
    ];
  }
  if (ev.kind === 'accounts') {
    // The natural accounts behind a KPI: NetSuite names and groups, the approved-id check, actual and budget fields.
    const rows = d.accounts.map(a => Object.assign([a.group, a.number, a.name ?? 'Not seen on loaded lines', a.id ?? '—',
      a.idMatches === false ? { node: chip('critical', 'Id differs'), text: 'Id differs' } : a.named ? { node: chip('ok', 'Verified'), text: 'Verified' } : { node: chip('na', 'No lines'), text: 'No lines' },
      amountCell(a.actual), a.share === null ? '—' : pct(a.share, 1), num(a.lines), d.budgetText, d.budgetText, d.budgetText], { a }));
    return [section(`Contributing natural accounts (${num(d.accounts.length)} accounts in scope · ${num(d.groups)} groups)`,
      facts([['Source', 'NetSuite GL account on each posted line (GET /api/v1/transactions/lines): internal id, number, name path, type'], ['Scope', d.scope], ['Grouping', d.grouping], ['Period', d.period],
        ['Σ natural accounts', `${fmt(d.sum)} · posted IT actual ${fmt(d.total)} · ${d.reconciled ? 'reconciled' : 'difference ' + fmt(d.sum - d.total)}`]]),
      rowTable('Natural accounts', ['Group', 'Account', 'NetSuite name', 'Internal id', 'Id check', 'Actual (CAD)', 'Share', 'Lines', 'Approved budget', 'Remaining', 'Utilization'], [5, 6, 7], rows,
        cells => cells.a?.lines && push({ dim: 'account', key: cells.a.key, label: cells.a.label })),
      el('p', { class: 'caption', text: 'Select an account for its vendors, products and transactions. Budget columns stay N/A until an approved budget by natural account is readable.' }))];
  }
  if (ev.kind === 'missingCad') {
    const r = d.reconciliation;
    const CAUSE_LABEL = { 'cad-on-other-lines': 'CAD on other lines of the transaction', 'no-cad-on-transaction': 'No CAD on any line', 'not-checked': 'Not checked (Data Health → Check the cause)' };
    const cur = (name, list, label, amountLabel) => rowTable(name, [label, 'Lines', 'Transactions', amountLabel, 'CAD impact'], [1, 2, 3],
      list.map(c => Object.assign([c.key, c.lines, c.transactions, { text: money(c.amount, c.key), value: c.amount }, 'N/A (not zero)'], { c })), cells => push({ rows: cells.c.rows, label: `No CAD · ${cells.c.key}` }));
    const accounts = d.accounts.map(a => Object.assign([a.account, a.category, a.lines, a.transactions, a.amounts.map(x => money(x.amount, x.key)).join(' · '), 'N/A'], { a }));
    return [
      section('CAD impact unavailable', facts([['Affected lines', num(d.lines)], ['Affected transactions', num(d.transactionCount)], ['CAD impact', 'Unavailable (N/A): not zero, and not converted by the dashboard']]),
        rowTable('Reconciliation', ['Lines', 'Count', 'CAD'], [1, 2], [['Lines in scope', num(r.scopeLines), '—'], ['With a CAD equivalent (in CAD totals)', num(r.withCad), amountCell(r.cadOfIncluded)], ['Without a CAD equivalent (excluded)', num(r.withoutCad), 'N/A'],
          ['Check: with + without = in scope', r.withCad + r.withoutCad === r.scopeLines ? 'Reconciled' : 'Check', '—']])),
      el('div', { class: 'report-grid' },
        section('Original amounts by base currency', cur('By base currency', d.byBaseCurrency, 'Base currency', 'Amount (base)')),
        section('Original amounts by transaction currency', d.byTransactionCurrency.length ? cur('By transaction currency', d.byTransactionCurrency, 'Transaction currency', 'Amount (transaction currency)') : el('p', { class: 'muted', text: 'No transaction currency on these lines.' }))),
      section('Affected GL accounts', rowTable('Affected accounts', ['GL account', 'Natural account group', 'Lines', 'Transactions', 'Original amounts', 'CAD'], [2, 3], accounts, cells => push({ rows: cells.a.rows, label: `No CAD · ${cells.a.account}` }))),
      section('Natural account × source currency', rowTable('By natural account and source currency', ['GL account', 'Source currency', 'Subsidiary', 'Record types', 'Lines', 'Transactions', 'Amount (source currency)', 'CAD'], [4, 5, 6],
        (d.byAccountCurrency ?? []).map(x => Object.assign([x.account, x.currency, x.subsidiaries.join(', '), x.recordTypes.map(recordLabel).join(', '), x.lines, x.transactions, { text: money(x.amount, x.currency), value: x.amount }, 'N/A'], { x })),
        cells => push({ rows: cells.x.rows, label: `No CAD · ${cells.x.account} · ${cells.x.currency}` }))),
      d.diagnosis ? section('Cause, per transaction', facts([['Finding', missingCadCause(d.diagnosis)], ['Remedy', d.diagnosis.remedy]]),
        rowTable('Cause per transaction', ['Txn ID', 'Type', 'Date', 'Source currency', 'In scope without CAD', 'Posting lines', 'With CAD', 'Without CAD', 'Line numbers without CAD', 'Cause'], [4, 5, 6, 7],
          d.diagnosis.transactions.map(t => Object.assign([t.tranId ?? t.transactionId, recordLabel(t.recordType), t.tranDate ?? '—', t.currency ?? '—', t.inScope, t.postingLines ?? '—', t.withCad ?? '—', t.withoutCad ?? '—',
            t.missingRanges ? `${t.missingRanges}${t.pattern === 'trailing' ? ' (trailing block)' : ''}` : '—', CAUSE_LABEL[t.classification] ?? t.classification], { t })),
          cells => openTransactionIn({ transactionId: cells.t.transactionId, tranId: cells.t.tranId, recordType: cells.t.recordType }))) : null,
      section(`Exception list (${num(d.transactions.length)} transactions)`, rowTable('Exception list', ['Txn ID', 'Date', 'Vendor', 'Document', 'GL accounts', 'Amount (base)', 'CAD'], [5], d.transactions.map(t => txnRow(t)), openTx))
    ];
  }
  return [];
}

function drawLines(body) {
  const spec = R.spec;
  R.exportTables = [];
  const rows = applyCrumbs(spec.rows, R.crumbs) ?? [];
  const contextRows = spec.context ? applyCrumbs(spec.context, R.crumbs) : null;
  const t = totals(rows);
  const dim = R.dim ?? nextDim();
  const c = dctx();
  const b = breakdown(rows, dim, c);
  const cmp = compareAtLevel();
  const decomposition = cmp.rows ? changeDecomposition(rows, cmp.rows, dim, c) : null;
  const top = R.crumbs.at(-1);
  const title = top ? (top.dim ? `${DIMENSIONS[top.dim].label}: ${top.label}` : top.label) : spec.title;
  const priorTotal = cmp.rows ? totals(cmp.rows).cad : null;
  body.append(
    el('header', { class: 'report-head' },
      el('p', { class: 'eyebrow', text: [spec.module, spec.measure].filter(Boolean).join(' · ') }),
      el('h2', { id: 'report-title', text: title }),
      el('p', { class: 'report-scope', text: scopeText() })),
    strip([
      [spec.amountLabel ?? 'Net amount (CAD, ledger sign)', fmt(t.cad), t.cad === null ? NA_LABEL : null],
      ['Debits', fmt(t.debit)], ['Credits', fmt(t.credit), null, t.credit < 0 ? 'negative' : ''],
      ['GL lines', num(t.lines)], ['Transactions', num(t.transactions)], ['Without CAD equivalent', num(t.missingCad)],
      cmp.rows ? [cmp.label, fmt(priorTotal), priorTotal ? signedPct(((t.cad ?? 0) - priorTotal) / Math.abs(priorTotal)) : 'No prior spend']
        : cmp.loadPrior || cmp.pending ? ['Prior-year comparison', cmp.loadPrior ? 'Not loaded' : 'Loading…', cmp.loadPrior ? 'Comparison not loaded (read on request)' : 'Read after the selected year'] : null
    ]),
    headlineBlock(t));
  if (spec.evidence && atRoot()) body.append(...evidenceSections(spec.evidence));
  body.append(section('Financial summary', list(explainAmount(rows, t, b, decomposition, cmp))));
  const grid = el('div', { class: 'report-grid' },
    section('Actual vs budget vs forecast', comparisonTable(t, cmp)),
    section('Included, excluded, credited and reversed', inclusionTable(rows, contextRows)));
  body.append(grid);
  if (spec.impact) body.append(section('Exception impact and evidence', facts(spec.impact)));
  body.append(breakdownSection(rows, dim, b, decomposition));
  const contract = contractSection();
  if (contract) body.append(contract);
  body.append(recordsSection(rows));
  const obs = observationsSection();
  if (obs) body.append(obs);
  body.append(actionSection(), completenessSection(rows, t, b), methodologySection(dim));
  R.exports = {
    name: [spec.title, ...R.crumbs.map(x => x.label)].join(' - '),
    scope: [['Report', spec.title], ['Module', spec.module ?? ''], ['Level', title], ['Scope', scopeText()], ['Formula', spec.formula ?? ''],
      ['Net CAD (ledger sign)', t.cad], ['Debits', t.debit], ['Credits', t.credit], ['Lines', t.lines], ['Transactions', t.transactions], ['Lines without CAD', t.missingCad],
      ['Approved budget', NA_LABEL], ['Approved forecast', NA_LABEL], ['Generated', new Date().toISOString()], ['Source', 'NI middleware (read-only GET) via the dashboard server']],
    tables: R.exportTables
  };
}

// ---------- one transaction: all GL lines ----------
async function drawTransaction(body, crumb, seq) {
  R.exportTables = [];
  body.append(el('header', { class: 'report-head' }, el('p', { class: 'eyebrow', text: 'Transaction report' }), el('h2', { id: 'report-title', text: crumb.label })),
    el('p', { class: 'muted loading-note', text: 'Loading all GL lines of this transaction from the middleware (read-only GET)…' }));
  let data, warning = null;
  try {
    data = await R.ctx.fetchTransaction(crumb.id);
  } catch (error) {
    const loaded = [...R.ctx.state.rows, ...R.ctx.state.priorRows, ...R.ctx.state.poRows].filter(r => String(r.transactionId) === crumb.id);
    data = { lines: [...new Map(loaded.map(r => [r.lineKey, r])).values()], header: R.ctx.state.vendors.get(crumb.id) ?? null };
    warning = `The full transaction could not be loaded (${error.message}). Showing only its IT-account lines already in memory: offsetting lines are missing.`;
  }
  if (seq !== R.seq) return;
  const c = dctx();
  const a = transactionAnalysis(data.lines, data.header);
  const h = data.header ?? {};
  const first = data.lines[0] ?? {};
  body.replaceChildren();
  const vendor = h.entity ?? first.entity ?? null;
  body.append(el('header', { class: 'report-head' },
    el('p', { class: 'eyebrow', text: `Transaction report · ${recordLabel(a.recordType)}` }),
    el('h2', { id: 'report-title', text: `${a.tranId ?? crumb.label} · ${recordLabel(a.recordType)}` }),
    el('p', { class: 'report-scope', text: `${formatDate(a.tranDate)} · ${a.postingPeriod ?? 'no posting period'} · ${a.status ?? 'status unknown'}` })));
  if (warning) body.append(el('p', { class: 'warn-note', role: 'alert', text: warning }));
  if (data.truncated) body.append(el('p', { class: 'warn-note', text: `This transaction has more lines than one drill-down load returns; ${num(data.lines.length)} lines are shown and totals may be partial.` }));
  body.append(strip([
    ['IT net (CAD, ledger sign)', fmt(a.it.cad)], ['IT debits', fmt(a.it.debit)], ['IT credits', fmt(a.it.credit), null, a.it.credit < 0 ? 'negative' : ''],
    ['GL lines (all accounts)', num(a.lines)], ['IT lines', num(a.it.lines)], ['Offset accounts', num(a.offsetAccounts.length)],
    ['Balanced', a.postingLines ? (a.balanced ? 'Yes' : 'Not in loaded lines') : 'Not posted', a.postingLines ? 'Σ debit − credit per subsidiary' : null, a.balanced || !a.postingLines ? '' : 'warn']
  ]));

  const productLines = data.lines.filter(l => itAccount(l));
  const products = new Map();
  for (const l of productLines) { const p = productOf(l, c); const e = products.get(p.label) ?? { ...p, lines: 0, cad: 0 }; e.lines += 1; e.cad += itCad(l) ?? 0; products.set(p.label, e); }
  const productText = [...products.values()].map(p => `${p.label} — ${plural(p.lines, 'line')}, ${fmt(p.cad)} (${p.evidence})`);
  const evidenceNeeded = isJournal(first)
    ? 'Supporting evidence required: the approved journal support (correction workpaper or allocation schedule) showing which software or service, if any, the amount relates to.'
    : products.has(UNIDENTIFIED) ? 'Supporting evidence required: the vendor invoice or contract naming the software or service.' : null;
  body.append(el('div', { class: 'report-grid' },
    section('Financial treatment', list([a.narrative, a.purpose ? `Stated purpose (journal or document header memo): “${a.purpose}”.` : isJournal(first) ? 'Stated purpose: the header memo is empty or not provided.' : null,
      a.isReversal === true ? 'The header flags this transaction as a reversal.' : a.isReversal === false ? 'Not flagged as a reversal.' : 'Reversal flag not provided by the middleware.',
      ...productText.map(t => 'Product / service: ' + t), evidenceNeeded])),
    section('Source document', facts([
      ['Document', `${a.tranId ?? '—'} · ${recordLabel(a.recordType)}`], ['Internal id', a.transactionId || crumb.id], ['Type', h.type ?? recordLabel(a.recordType)],
      ['Date', formatDate(a.tranDate)], ['Posting period', a.postingPeriod ?? '—'], ['Status', a.status ?? '—'], ['Approval status', h.approvalStatus ?? '—'],
      ['Vendor / entity', vendor ?? (isJournal(first) ? 'None (journal entry)' : 'Not resolved')], ['Document currency', h.currency ? `${h.currency}${h.exchangeRate ? ` · rate ${h.exchangeRate}` : ''}` : '—'],
      ['Document total', typeof h.foreignTotal === 'number' ? money(h.foreignTotal, h.currency ?? 'CAD') : '—'], ['Due date', h.dueDate ? formatDate(h.dueDate) : '—'],
      ['Posted to GL', h.posting === true ? 'Yes' : h.posting === false ? 'No' : a.postingLines ? 'Yes (posting lines present)' : 'No'], ['Voided', h.voided === true || first.voided ? 'Yes' : 'No'],
      ['Subsidiaries', a.subsidiaries.join(', ')], ['Linked purchase order', 'Not provided by the middleware (no created-from field)']
    ]))));

  if (/^(vendorbill|purchaseorder)$/.test(a.recordType ?? '') && /^\d{1,12}$/.test(String(a.transactionId || crumb.id))) body.append(settlementSection({ ...a, transactionId: a.transactionId || crumb.id, lines: data.lines }, h, seq));

  const accRows = a.accounts.map(x => [`${x.accountNumber ?? '—'}`, x.accountName ?? '—', x.it ? { node: chip('ok', x.category), text: x.category } : { node: chip('na', 'Not IT: offset'), text: 'Not IT: offset' },
    x.lines, { text: x.currencies.length === 1 ? money(x.debit, x.currencies[0]) : num(Math.round(x.debit)), value: x.debit }, { text: x.currencies.length === 1 ? money(x.credit, x.currencies[0]) : num(Math.round(x.credit)), value: x.credit, cls: x.credit < 0 ? 'negative' : '' },
    { text: x.currencies.length === 1 ? money(x.net, x.currencies[0]) : num(Math.round(x.net)), value: x.net, cls: x.net < 0 ? 'negative' : '' }, amountCell(x.cadNet)]);
  R.exportTables.push({ name: 'Accounts', headers: ['GL account', 'Name', 'IT mapping', 'Lines', 'Debits (base)', 'Credits (base)', 'Net (base)', 'Net CAD'], rows: accRows });
  body.append(section('GL lines by account (ledger sign)', dataTable({ headers: ['GL account', 'Name', 'IT mapping', 'Lines', 'Debits (base)', 'Credits (base)', 'Net (base)', 'Net CAD'], numeric: [3, 4, 5, 6, 7], rows: accRows }),
    el('p', { class: 'caption', text: offsetText(a) })));

  const moves = [];
  if (a.projects.length > 1) moves.push(section('Movement between projects (IT lines)', dataTable({ headers: ['Project', 'Net CAD (positive receives cost, negative gives it up)'], numeric: [1], rows: a.projects.map(p => [p.key, amountCell(p.net)]) })));
  if (a.regions.length > 1) moves.push(section('Movement between regions (IT lines)', dataTable({ headers: ['Region', 'Net CAD'], numeric: [1], rows: a.regions.map(p => [p.key, amountCell(p.net)]) })));
  if (a.balance.length) moves.push(section('Balance check by subsidiary', dataTable({ headers: ['Subsidiary', 'Base currency', 'Posting lines', 'Σ debit − credit', 'Status'], numeric: [2, 3],
    rows: a.balance.map(s => [s.subsidiary, s.currency ?? '—', s.lines, { text: money(s.net, s.currency ?? 'CAD'), value: s.net }, s.balanced ? { node: chip('ok', 'Balanced'), text: 'Balanced' } : { node: chip('warning', 'Not balanced in loaded lines'), text: 'Not balanced' }]) })));
  if (moves.length) body.append(el('div', { class: 'report-grid' }, ...moves));

  const lineRows = data.lines.map(l => {
    const acct = itAccount(l);
    const p = acct ? productOf(l, c) : null;
    return [l.lineSequence ?? l.lineId ?? '—', String(l.accountNumber ?? '—'), acct ? acct.category : 'Not IT', l.project ?? '—', l.region ?? '—', l.subsidiary ?? '—', { text: l.memo ?? '', cls: 'memo', title: l.memo ?? '' },
      { text: money(l.amount, l.baseCurrency), value: l.amount, cls: (l.amount ?? 0) < 0 ? 'negative' : '' }, amountCell(itCad(l)),
      acct ? treatmentOf(l, c).label : 'Offset (not IT spend)', p ? { text: p.label, title: p.evidence, cls: p.label === UNIDENTIFIED ? 'muted' : '' } : '—',
      acct ? (l.accountName && !underItParent(l) ? 'Unmatched: outside the scope root' : 'Verified under the scope root') : '—'];
  });
  const linesHeaders = ['Line', 'GL account', 'Natural account group', 'Project', 'Region', 'Subsidiary', 'Line memo', 'Amount (base, ledger sign)', 'CAD', 'Treatment', 'Product / service', 'Mapping'];
  R.exportTables.push({ name: 'GL lines', primary: true, headers: linesHeaders, rows: lineRows });
  const pages = Math.max(1, Math.ceil(lineRows.length / PAGE));
  R.page = Math.min(R.page, pages - 1);
  body.append(section(`All GL lines (${num(lineRows.length)})`,
    dataTable({ headers: linesHeaders, numeric: [7, 8], rows: lineRows.slice(R.page * PAGE, (R.page + 1) * PAGE) }),
    lineRows.length > PAGE ? el('div', { class: 'pager' }, el('span', { text: `${num(R.page * PAGE + 1)}–${num(Math.min(lineRows.length, (R.page + 1) * PAGE))} of ${num(lineRows.length)}` }),
      el('button', { type: 'button', class: 'btn ghost small', text: '‹ Previous', disabled: R.page === 0, onclick: () => { R.page -= 1; draw(); } }),
      el('button', { type: 'button', class: 'btn ghost small', text: 'Next ›', disabled: R.page >= pages - 1, onclick: () => { R.page += 1; draw(); } })) : null));

  const report = ['NI-MIT IT mapping issue', `Transaction: ${a.tranId ?? '—'} (internal id ${a.transactionId || crumb.id})`, `Record type: ${a.recordType ?? '—'} · Date: ${a.tranDate ?? '—'}`,
    `IT accounts: ${a.itAccounts.map(x => x.accountNumber).join(', ') || 'none'} · Offset accounts: ${a.offsetAccounts.map(x => x.accountNumber).join(', ') || 'none'}`,
    `Treatment: ${a.kind} · Scope: ${IT_MAPPING.parent ?? 'not selected'} (${IT_MAPPING.version ?? 'not discovered'})`, 'Issue: '].join('\n');
  const copied = el('span', { class: 'muted', role: 'status' });
  body.append(section('Source references and mapping', list([
    `Source: GET /api/lines?transactionId=${a.transactionId || crumb.id} (all GL lines) and GET /api/transactions (header), read-only via this server.`,
    `Scope basis: ${IT_MAPPING.basis}; ${a.itAccounts.length} scope account(s) checked against the parent “${IT_MAPPING.parent ?? 'not selected'}”.`,
    'Ledger sign: amount = debit − credit in the subsidiary base currency; the CAD equivalent keeps that sign.'
  ]), el('button', { type: 'button', class: 'btn ghost small', onclick: async () => {
    try { await navigator.clipboard.writeText(report); copied.textContent = ' Copied (identifiers only, no amounts).'; } catch { copied.textContent = ' Clipboard unavailable in this browser.'; }
  } }, icon('list', 14), el('span', { text: 'Copy mapping issue report' })), copied));
  R.exports = {
    name: `Transaction ${a.tranId ?? crumb.id}`,
    scope: [['Document', a.tranId], ['Internal id', a.transactionId || crumb.id], ['Type', recordLabel(a.recordType)], ['Date', a.tranDate], ['Posting period', a.postingPeriod], ['Status', a.status],
      ['Stated purpose', a.purpose ?? ''], ['Reversal flag', a.isReversal === null ? 'Not provided' : a.isReversal ? 'Yes' : 'No'], ['Treatment', a.narrative], ['IT net CAD', a.it.cad], ['IT debits', a.it.debit], ['IT credits', a.it.credit],
      ['Balanced', a.balanced ? 'Yes' : 'No'], ['Generated', new Date().toISOString()]],
    tables: R.exportTables
  };
}
function offsetText(a) {
  if (!a.postingLines) return 'Not posted: no GL effect.';
  if (a.kind === 'reclass') return `IT debits ${fmt(a.it.debit)} are offset by IT credits ${fmt(a.it.credit)} on IT accounts within the same journal (net ${fmt(a.it.cad)}).`;
  if (a.offsetAccounts.length) return `The IT lines (net ${fmt(a.it.cad)}) are offset on ${a.offsetAccounts.map(x => `${x.accountNumber} ${x.accountName ? '· ' + String(x.accountName).split(' : ').at(-1) : ''} (${fmt(x.cadNet)})`).join(', ')}.`;
  return `All lines are on IT accounts (net ${fmt(a.it.cad)}).`;
}

// ---------- NetSuite budget lines (kind 'budget') ----------
const BUDGET_SEGMENT_KEYS = ['department', 'location', 'project', 'restriction', 'region', 'costCentre', 'expenseCategory', 'fundCode', 'areaOfWork', 'activityCode', 'budgetLine'];
const SEGMENT_NAMES = { department: 'Department', location: 'Location', project: 'Project', restriction: 'Restriction', region: 'Region', costCentre: 'Cost centre', expenseCategory: 'Expense category', fundCode: 'Fund code', areaOfWork: 'Area of work', activityCode: 'Activity code', budgetLine: 'Budget line' };
const valueOf = x => (typeof x === 'number' ? x : null);
const budText = x => (typeof x === 'number' ? fmt(x) : x?.loading ? 'Loading…' : NA_LABEL);
const pctText = x => (typeof x === 'number' ? pct(x, 1) : x?.loading ? 'Loading…' : NA_LABEL);
function budgetRowState(x, ledger) {
  if (x.budget?.loading) return 'loading';
  if (x.budget?.na) return 'unavailable';
  const cs = x.commitmentStatus?.state;
  if (cs === 'loading' || ledger?.state === 'loading') return 'loading';
  if (cs === 'partial' || cs === 'error' || ledger?.state === 'partial' || x.commitments?.range) return 'partial';
  return 'complete';
}
const commitShown = x => commitmentDisplay(x.commitments, fmt, x.commitmentStatus);
/** The drill crumb of a natural account in the posted GL lines (the key the account dimension gives its lines). */
function glAccountCrumb(src, account) {
  const sample = [...(src.fyActualRows ?? []), ...src.actualRows].find(r => String(r.accountId ?? '') === String(account.id) || (account.number != null && String(r.accountNumber) === String(account.number)));
  return { dim: 'account', key: sample ? DIMENSIONS.account.key(sample) : String(account.number ?? account.id), label: account.label };
}
/**
 * The NetSuite budget behind a budget figure: groups → natural accounts → the budget lines themselves (line id, NetSuite
 * budget, version, period, entity, currency, segments, amount), with Budget, Actuals, Hard Commitments, Total Forecast,
 * Budget Available and Budget Available % at every level (the dashboard's budget report model, never recomputed here).
 * On the annual basis: the full-year approved budget against actuals posted in the fiscal year to date.
 */
function drawBudget(body) {
  R.exportTables = [];
  const ctx = R.ctx, v = ctx.view;
  const a = v.annual;
  const annual = R.spec.basis !== 'period';
  // KPI 1, the HQ / Consolidated Budget (views.mjs budgetDrillSpec, app.mjs hqBudgetOf): the full-year report of All
  // subsidiaries (same fiscal year, currency, natural accounts and other filters), labelled as such, whatever the entity
  // filter. Every other budget figure opens the selected entity's own report (or all subsidiaries' when none is selected).
  const hq = annual && R.spec.budgetScope === 'hq';
  const rep = ctx.budgetReport(R.spec.basis, hq ? 'hq' : null);
  const src = hq ? v.hq?.view : annual ? a?.view : v;
  if (!rep || !src) { body.append(el('p', { class: 'empty', text: 'The budget appears once the selected year has loaded.' })); R.exports = { name: R.spec.title, scope: [['Status', 'Not loaded']], tables: [] }; return; }
  const ledger = src.payments?.ledger;
  // The level: a crumb names a group or a natural account (a natural account alone finds its group).
  let groupKey = R.crumbs.find(c => c.bud === 'group')?.key ?? null;
  const accountId = R.crumbs.find(c => c.bud === 'account')?.key ?? null;
  if (accountId && !groupKey) groupKey = rep.groups.find(g => g.accounts.some(x => String(x.id) === String(accountId)))?.key ?? null;
  const group = groupKey ? rep.groups.find(g => g.key === groupKey) : null;
  const account = accountId ? (group ?? { accounts: rep.accounts }).accounts.find(x => String(x.id) === String(accountId)) : null;
  const x = account ?? group ?? rep.total;
  const levelName = account ? account.label : group ? group.label : 'All natural accounts in scope';
  const actualsSpan = `${formatDate(src.range.from)} – ${formatDate(src.range.to)}`;
  const basisText = annual ? `${fyLabel(v.fy)} · full-year approved budget (${formatDate(a.from)} – ${formatDate(a.to)}, not phased) · actuals posted ${actualsSpan} · open purchase orders at ${formatDate(v.today)}`
    : `${fyLabel(v.fy)} · ${v.range.label} · budget, actuals and commitments for ${actualsSpan}`;
  const st = budgetRowState(x, ledger);
  const cm = commitShown(x);
  const result = hq ? v.hq.view.budget : annual ? a?.result : v.budget;
  const source = result?.entity?.label ?? null;
  // How each budget line attributes to an entity by its NetSuite dimensions (budget.mjs budgetAttribution).
  const attribution = result?.entity?.attribution ?? null;
  const ownerText = r => {
    const o = attribution?.owners?.get(r);
    if (!o) return '—';
    const by = o.via.map(x => `${x.dim === 'costCentre' ? 'cost centre' : x.dim} “${x.value}”`).join(', ');
    return o.status === 'owner' ? `${o.owner} (${by})` : o.status === 'shared' ? `Shared: ${[...o.entities].slice(0, 3).join(', ')}${o.entities.size > 3 ? ` +${o.entities.size - 3}` : ''} (${by})`
      : o.status === 'unposted' ? `Not attributable: no IT postings (${by})` : 'Not attributable: no department, cost centre, location or project';
  };
  // Finance-confirmed ownership (Administration → Financial Configuration): an allocated or retained line says so.
  const finance = result?.entity?.source === 'finance' && result.entity.state === 'finance';
  const ownershipText = r => {
    const o = r.ownership;
    if (!o) return r.subsidiary && result?.entity?.state === 'finance' ? 'NetSuite budget line as held' : '—';
    const ids = o.rules.map(m => `${m.id} (${m.basis === 'share' ? `${m.value} %` : `CAD ${Number(m.value).toLocaleString('en-CA', { minimumFractionDigits: 2 })}`}${m.target && !o.retained ? '' : ` to “${m.target}”`})`).join(', ');
    return o.retained ? `Retained at “${o.heldAt}” after ${ids || 'no allocation'} · of line ${fmt(o.lineCad)}` : `Finance-confirmed: ${ids} of the line held at “${o.heldAt}” (${fmt(o.lineCad)})`;
  };
  const outside = outsideFyText(src.payments?.commitments, { long: true });
  const over = valueOf(x.available) !== null && valueOf(x.available) < 0;
  body.append(el('header', { class: 'report-head' },
    el('p', { class: 'eyebrow', text: `Budget Report · ${annual ? 'annual basis' : 'reporting period'}${hq ? ` · ${R.spec.scopeLabel ?? 'HQ / Consolidated'} (all subsidiaries; not filtered by entity)` : ` · ${v.filters?.subsidiary || 'All subsidiaries'}`} · NetSuite budget lines` }),
    el('h2', { id: 'report-title', text: levelName }),
    el('p', { class: 'report-scope', text: basisText + (hq ? ` · all subsidiaries${activeFilters().filter(f => !f.startsWith('Subsidiary:')).length ? ' · ' + activeFilters().filter(f => !f.startsWith('Subsidiary:')).join(' · ') : ''}` : activeFilters().length ? ' · ' + activeFilters().join(' · ') : '') }),
    el('p', { class: 'cons-note', id: 'budget-drill-scope', role: 'note', 'data-scope': hq ? 'hq' : v.filters?.subsidiary ? 'entity' : 'all', 'data-entity': hq ? 'all' : v.filters?.subsidiary || 'all',
      text: hq ? `${R.spec.scopeLabel ?? 'HQ / Consolidated'}: the approved budget of all subsidiaries, each line counted once, against the actuals and open purchase orders of all subsidiaries. The entity filter does not apply to this figure; it never enters an entity’s figures.`
        : v.filters?.subsidiary ? `Selected entity “${v.filters.subsidiary}”: its own budget lines, actuals and open purchase orders only. A budget it does not own is N/A with the reason, never the HQ / Consolidated figure.`
          : 'All subsidiaries (consolidated): every entity’s budget lines, actuals and open purchase orders, each budget line counted once.' }),
    el('p', {}, chip(STATES[st].tone, STATES[st].label), el('span', { class: 'muted', text: ` ${isNA(x.budget) ? x.budget.reason : st === 'complete' ? 'Budget, actuals and commitments read completely; the figures below reconcile with their source.' : st === 'partial' ? (x.commitmentStatus?.text ?? ledger?.text ?? '') : ''}` })),
    result?.entity?.source === 'finance' || ['attributed', 'applied'].includes(result?.entity?.state)
      ? el('p', { class: 'caption', id: 'budget-drill-ownership' }, chip(finance ? 'info' : 'na', finance ? 'Finance-confirmed' : result.entity.state === 'finance-blocked' ? 'Finance-confirmed mapping not applied' : 'NetSuite-derived'),
        el('span', { text: finance ? ' Budget ownership from approved mappings (Administration → Financial Configuration); they take precedence over the NetSuite-derived mapping for the lines they cover.' : ' Budget ownership derived from the NetSuite budget lines and the in-scope IT postings.' })) : null,
    source ? el('p', { class: 'caption budget-source', id: 'budget-drill-source', text: source }) : null,
    attribution?.text ? el('p', { class: 'caption budget-source', id: 'budget-drill-attribution', text: attribution.text }) : null,
    over ? el('p', { class: 'caption', id: 'budget-drill-over' }, overBudgetChip(), el('span', { text: ` Total Forecast ${budText(x.totalForecast)} exceeds the ${annual ? 'full-year ' : ''}approved budget ${budText(x.budget)} by ${fmt(-valueOf(x.available))}.` })) : null));
  body.append(strip([
    [annual ? 'Budget (full year)' : 'Budget', budText(x.budget), isNA(x.budget) ? (x.budget.loading ? 'budget lines loading' : 'no budget lines read') : `${num(x.budgetLines.length)} budget line${x.budgetLines.length === 1 ? '' : 's'}`],
    ['Actuals', fmt(x.actual ?? null), annual ? 'fiscal year to date' : v.range.label],
    ['Hard Commitments', cm.text, 'open POs'],
    ['Total Forecast', budText(x.totalForecast), 'actuals + commitments'],
    [annual ? 'Remaining (annual)' : 'Remaining', budText(x.remaining), 'budget − actuals', valueOf(x.remaining) < 0 ? 'negative' : null],
    [annual ? 'Budget Available (annual)' : 'Budget Available', budText(x.available), over ? '▲ Over budget · budget − Total Forecast' : 'budget − Total Forecast', over ? 'negative' : null],
    [annual ? 'Budget Available % (annual)' : 'Budget Available %', pctText(x.availablePct), over ? '▲ Over budget · available ÷ budget' : 'available ÷ budget', valueOf(x.availablePct) !== null && valueOf(x.availablePct) < 0 ? 'negative' : null]
  ]));
  const measureRow = y => [{ text: budText(y.budget), value: valueOf(y.budget) }, { text: fmt(y.actual ?? null), value: y.actual ?? null }, { text: commitShown(y).text, value: commitShown(y).value },
    { text: budText(y.totalForecast), value: valueOf(y.totalForecast) }, { text: budText(y.available), value: valueOf(y.available), cls: valueOf(y.available) !== null && valueOf(y.available) < 0 ? 'negative' : '' },
    { text: pctText(y.availablePct), value: valueOf(y.availablePct), cls: valueOf(y.availablePct) !== null && valueOf(y.availablePct) < 0 ? 'negative' : '' },
    { node: el('span', {}, chip(STATES[budgetRowState(y, ledger)].tone, STATES[budgetRowState(y, ledger)].label), valueOf(y.available) !== null && valueOf(y.available) < 0 ? overBudgetChip('▲ Over') : null),
      text: STATES[budgetRowState(y, ledger)].label + (valueOf(y.available) !== null && valueOf(y.available) < 0 ? ' · Over budget' : '') }];
  const measureHeaders = [annual ? 'Budget (full year)' : 'Budget', annual ? 'Actuals (FY to date)' : 'Actuals', 'Hard Commitments', 'Total Forecast', 'Budget Available', 'Budget Available %', 'Status'];
  if (!account) {
    const items = group ? group.accounts : rep.groups;
    const headers = [group ? 'Natural account' : 'Natural account group', group ? 'Number' : 'Natural accounts', 'Budget lines', ...measureHeaders];
    const rows = items.map(y => Object.assign([y.label, group ? String(y.number ?? '—') : y.accounts.length, y.budgetLines.length, ...measureRow(y)],
      { next: group ? { bud: 'account', key: y.id, label: y.label } : { bud: 'group', key: y.key, label: y.label } }));
    R.exportTables.push({ name: group ? 'Natural accounts' : 'Groups', primary: true, headers, rows });
    body.append(section(group ? `Natural accounts of ${group.label}` : 'Natural account groups',
      hbarList({ items: items.filter(y => typeof y.budget === 'number').map(y => ({ label: y.label, cad: y.budget, next: rows.find(r => r[0] === y.label).next })), format: fmt, limit: 12, onSelect: i => push(i.next),
        caption: `${annual ? 'Full-year budget' : 'Budget'} by ${group ? 'natural account' : 'group'}. Select one to open its ${group ? 'budget lines' : 'natural accounts'}.` }),
      dataTable({ headers, numeric: [2, 3, 4, 5, 6, 7, 8], rows, onRow: cells => push(cells.next) })));
  } else {
    const lines = [...account.budgetLines].sort((p1, p2) => Math.abs(p2.cad) - Math.abs(p1.cad) || String(p1.lineId).localeCompare(String(p2.lineId)));
    const segs = BUDGET_SEGMENT_KEYS.filter(k => lines.some(r => r.segments?.[k]));
    const lineSum = Math.round(lines.reduce((t, r) => t + r.cad, 0) * 100) / 100;
    const agrees = typeof account.budget === 'number' && Math.abs(lineSum - account.budget) < 0.005;
    body.append(section('Natural account', facts([['Natural account', account.label], ['Number', String(account.number ?? '—')], ['NetSuite path', account.name ?? account.path?.join(' : ') ?? '—'], ['Group', group?.label ?? account.category ?? '—'],
      ['Budget lines', `${num(lines.length)} (each counted once, by its line id)`], ['Σ budget lines', `${fmt(lineSum)} ${typeof account.budget === 'number' ? (agrees ? '= Budget ✓' : `≠ Budget ${fmt(account.budget)} ✗`) : `(Budget ${NA_LABEL}: ${account.budget?.reason ?? ''})`}`]]),
    el('div', { class: 'report-controls' },
      el('button', { type: 'button', class: 'btn ghost small', id: 'budget-gl-lines', text: 'Posted GL lines on this account →', onclick: () => ctx.openReport({ title: `Actuals · ${account.label}`, rows: src.actualRows, path: ['vendor', 'product', 'transaction'], start: [glAccountCrumb(src, account)], measure: 'Actual expenditure (posted GL)', scope: basisText, compare: null, formula: 'Σ CAD equivalent (ledger sign) of posted GL lines on the natural account.' }) }),
      el('button', { type: 'button', class: 'btn ghost small', text: 'Open purchase orders →', onclick: () => ctx.openReport({ kind: 'payments', title: 'Hard Commitments', focus: 'commitments' }) }))));
    const own = [...(attribution?.owners ? ['Entity by dimension'] : []), ...(lines.some(r => r.ownership) ? ['Budget ownership'] : [])];
    const ownCell = (h, r) => (h === 'Budget ownership' ? ownershipText(r) : ownerText(r));
    const headers = ['Line id', 'NetSuite budget', 'Version', 'Period', 'Entity', 'Currency', ...segs.map(k => SEGMENT_NAMES[k]), ...own, 'Amount', 'CAD'];
    const rowsAll = lines.map(r => [r.lineId ?? '—', r.budgetName ?? r.budgetId ?? '—', r.version ?? '—', `${formatDate(r.from)} – ${formatDate(r.to)}`, r.subsidiary ?? '—', r.currency ?? '—', ...segs.map(k => r.segments?.[k] ?? '—'), ...own.map(h => ownCell(h, r)),
      { text: money(r.amount, r.currency ?? 'CAD'), value: r.amount }, { text: fmt(r.cad), value: r.cad, cls: r.cad < 0 ? 'negative' : '' }]);
    R.exportTables.push({ name: 'Budget lines', primary: true, headers, rows: rowsAll });
    const pages = Math.max(1, Math.ceil(rowsAll.length / PAGE));
    R.page = Math.min(R.page, pages - 1);
    const shown = rowsAll.slice(R.page * PAGE, (R.page + 1) * PAGE);
    body.append(section(`NetSuite budget lines (${num(lines.length)})`,
      lines.length ? dataTable({ headers, numeric: [headers.length - 2, headers.length - 1], rows: [...shown, ['Total', '', '', '', '', '', ...segs.map(() => ''), ...own.map(() => ''), '', { text: fmt(lineSum), value: lineSum }]] }) : el('p', { class: 'empty', text: 'No approved budget line on this natural account for the fiscal year (budget 0).' }),
      rowsAll.length > PAGE ? el('div', { class: 'pager' }, el('span', { text: `${num(R.page * PAGE + 1)}–${num(Math.min(rowsAll.length, (R.page + 1) * PAGE))} of ${num(rowsAll.length)}, largest first` }),
        el('button', { type: 'button', class: 'btn ghost small', text: '‹ Previous', disabled: R.page === 0, onclick: () => { R.page -= 1; draw(); } }),
        el('button', { type: 'button', class: 'btn ghost small', text: 'Next ›', disabled: R.page >= pages - 1, onclick: () => { R.page += 1; draw(); } })) : null,
      el('p', { class: 'caption', text: 'Lines with the same account, period, entity and segments are separate NetSuite budget lines (distinct line ids), so each is added. Export (CSV or Excel) holds every line.' })));
  }
  const ck = rep.checks;
  body.append(section('Reconciliation', list([
    `Σ budget lines ${fmt(ck.linesSum)} on ${num(ck.lines)} line(s) (${num(ck.distinctLines)} distinct line ids) = Σ natural accounts ${ck.accountSum === null ? NA_LABEL : fmt(ck.accountSum)} ${ck.linesOk ? '✓' : '✗'}.`,
    `Σ groups ${ck.groupSum === null ? NA_LABEL : fmt(ck.groupSum)} = Budget ${budText(rep.total.budget)} ${ck.groupsOk && ck.totalOk ? '✓' : '✗'}.`,
    `Σ natural account actuals ${fmt(ck.actualSum)} = Actuals ${fmt(ck.actualTotal)} ${ck.actualOk ? '✓' : '✗'}.`,
    'Total Forecast = Actuals + Hard Commitments; Budget Available = Budget − Total Forecast; Budget Available % = Budget Available ÷ Budget × 100; Remaining = Budget − Actuals.',
    'Line totals per NetSuite budget record (line count and total) are checked when the lines are read: Data Health → Approved Budget Source.'
  ])));
  body.append(section('How the budget is read', list([
    'Source: GET /api/v1/budget (the NetSuite budget records) and /api/v1/budget/lines?budgetId= through this server, read-only (scope budget:read). Only a complete read whose lines reconcile to the record’s line count and total is used.',
    'Lines are matched to the scope by natural account internal id (or number), period, entity, currency and budget version. Several versions are never combined.',
    `Budget-to-entity mapping, verified from the data: ${source ?? (isNA(x.budget) ? x.budget.reason : 'no budget line names an entity.')} With All subsidiaries the budget is counted once, at the entity that holds it. With one entity filtered, a budget line held at another entity is that entity’s when its NetSuite dimensions (department, cost centre, location, project) are verified as its own: every IT posting and open PO line of the fiscal year with those values is at that entity, and no other budget line could be its (the whole budget also applies when the entity carries every in-scope IT posting and open PO and the holder none). A line is never split or allocated by the dashboard.${attribution?.text ? ' ' + attribution.text : ''}`,
    `Finance-confirmed mappings (Administration → Financial Configuration): ${finance ? 'applied here. ' : ''}an approved mapping states the share or amount of the budget held at one entity, by fiscal year and natural account, that belongs to another entity; it is applied only once approved by a Finance approver other than its author, takes precedence over the NetSuite-derived mapping for the lines it covers, and each line is carried by the approved factor so the allocations and the amount retained at the holder add up to the consolidated NetSuite budget. Allocations that exceed the budget or match no budget line are not applied.`,
    src.payments?.commitments?.fyRestricted
      ? `Hard Commitments are the open purchase orders dated in ${fyLabel(v.fy)}.${outside ? ' ' + outside + '.' : ' Every open PO in scope is dated in it.'}`
      : `Hard Commitments are every approved, open purchase order in scope (the commitments policy in force).${outside ? ' ' + outside + '.' : ` Every open PO in scope is dated in ${fyLabel(v.fy)}.`}`,
    annual ? 'The budget is the full-year amount NetSuite holds per natural account; it is never phased, pro-rated or converted. Actuals are the posted GL lines of the fiscal year to date.' : 'The period has its own budget lines in NetSuite.',
    'A figure that cannot be stated is N/A with its reason, never zero.'
  ])));
  R.exports = { name: `Budget Report - ${levelName}`, scope: [['Basis', basisText], ['Budget scope', hq ? `${R.spec.scopeLabel ?? 'HQ / Consolidated'}: all subsidiaries (not filtered by entity)` : v.filters?.subsidiary ? `Entity: ${v.filters.subsidiary}` : 'All subsidiaries (consolidated)'], ['Level', levelName], ['Budget source', source ?? (isNA(x.budget) ? x.budget.reason : '—')], ['Budget', valueOf(x.budget) ?? budText(x.budget)], ['Actuals', x.actual ?? ''], ['Hard Commitments', cm.value ?? cm.text],
    ['Total Forecast', valueOf(x.totalForecast) ?? budText(x.totalForecast)], ['Budget Available', valueOf(x.available) ?? budText(x.available)], ['Budget Available %', valueOf(x.availablePct) ?? pctText(x.availablePct)], ['Status', STATES[st].label], ['Generated', new Date().toISOString()]], tables: R.exportTables };
}

// ---------- planning reference (session workbook) ----------
function drawPlanning(body) {
  R.exportTables = [];
  const ref = R.ctx.state.workbook?.reference;
  const v = R.ctx.view;
  if (!ref) {
    body.append(el('header', { class: 'report-head' }, el('h2', { id: 'report-title', text: R.spec.title })),
      section('Planning reference not loaded', list(['Load the budget review workbook in Budget vs. Actual › Budget & Payments (“Load workbook, session only”). It is read in this browser tab only: never uploaded, stored or committed.', typeof v.payments?.position?.budget === 'number' ? 'The approved budget comes from the authorised middleware budget lines; the workbook stays an unverified planning reference.' : `Approved budget: ${NA_LABEL}. ${(v.payments?.position?.budget ?? BUDGET_NA).reason}`])));
    R.exports = { name: 'Planning reference', scope: [['Status', 'Not loaded']], tables: [] };
    return;
  }
  const keys = ref.measureKeys;
  const group = R.crumbs.find(c => c.plan === 'group')?.key ?? null;
  const item = R.crumbs.find(c => c.plan === 'item')?.key ?? null;
  const lineNo = R.crumbs.find(c => c.plan === 'line')?.key ?? null;
  const fyTag = String((v.fy + 1) % 100).padStart(2, '0');
  const measureCells = values => keys.map(k => amountCell(values[k]));
  const c = dctx();
  const actualRows = R.spec.rows ?? [];
  const linked = pred => actualRows.filter(r => { const p = productOf(r, c); return p.status === 'suggested' && pred(p.line); });
  const title = lineNo ? `Planning line (row ${lineNo})` : item ?? group ?? R.spec.title;
  body.append(el('header', { class: 'report-head' },
    el('p', { class: 'eyebrow', text: 'Budget & Payments · Planning reference (workbook, unverified)' }),
    el('h2', { id: 'report-title', text: title }),
    el('p', { class: 'report-scope', text: `${ref.fileName} · imported ${new Date(ref.importedAt).toLocaleString('en-CA')} · session only · not the approved budget · FY${fyTag} read as ${fyLabel(v.fy)}` })));
  let tableSpec, linkedRows;
  if (lineNo) {
    const line = ref.lines.find(l => String(l.rowNumber) === String(lineNo) && l.group === group && l.item === item) ?? ref.lines.find(l => String(l.rowNumber) === String(lineNo));
    linkedRows = linked(l => l === line);
    body.append(section('Planning line', facts([['Group', line.group], ['Licence / activity', line.item], ['Description', line.description ?? '—'], ['Vendor (as planned)', line.vendor ?? '—'],
      ['GL account (as planned)', line.accountLabel ?? '—'], ['Source', `${line.sheet}, row ${line.rowNumber}`], ...keys.map(k => [measureLabel(k), fmt(line.values[k])])])));
  } else {
    const groups = ref.groups.filter(g => !group || g.group === group);
    if (!group) {
      tableSpec = { headers: ['Group', 'Licences / activities', 'Lines', ...keys.map(measureLabel)], rows: groups.map(g => Object.assign([g.group, g.items.length, g.items.reduce((s, i) => s + i.lines.length, 0), ...measureCells(g.totals)], { next: { plan: 'group', key: g.group, label: g.group } })) };
      linkedRows = linked(() => true);
    } else if (!item) {
      const g = groups[0];
      tableSpec = { headers: ['Licence / activity', 'Lines', ...keys.map(measureLabel)], rows: (g?.items ?? []).map(i => Object.assign([i.item, i.lines.length, ...measureCells(i.totals)], { next: { plan: 'item', key: i.item, label: i.item } })) };
      linkedRows = linked(l => l.group === group);
    } else {
      const it = groups[0]?.items.find(i => i.item === item);
      tableSpec = { headers: ['Source row', 'Description', 'Vendor (as planned)', 'GL account (as planned)', ...keys.map(measureLabel)], rows: (it?.lines ?? []).map(l => Object.assign([`${l.sheet} r${l.rowNumber}`, l.description ?? '—', l.vendor ?? '—', l.accountLabel ?? '—', ...measureCells(l.values)], { next: { plan: 'line', key: String(l.rowNumber), label: `Row ${l.rowNumber}` }, label: `${[l.description, l.vendor].filter(Boolean).join(' · ') || item} (row ${l.rowNumber})` })) };
      linkedRows = linked(l => l.group === group && l.item === item);
    }
    R.exportTables.push({ name: 'Planning', headers: tableSpec.headers, rows: tableSpec.rows });
    const measure = R.planMeasure && keys.includes(R.planMeasure) ? R.planMeasure : keys.find(k => k.startsWith('budget')) ?? keys[0];
    const pick = el('select', { class: 'input', 'aria-label': 'Measure for the chart' }, ...keys.map(k => el('option', { value: k, text: measureLabel(k), selected: k === measure })));
    pick.addEventListener('change', () => { R.planMeasure = pick.value; draw(); });
    const col = tableSpec.headers.findIndex(hd => hd === measureLabel(measure));
    body.append(section(group ? (item ? 'Budget lines' : 'Licences and activities') : 'Groups',
      el('div', { class: 'report-controls' }, el('label', { class: 'field' }, el('span', { text: 'Chart measure' }), pick)),
      measure ? hbarList({ items: tableSpec.rows.map(r => ({ label: r.label ?? String(r[0]), cad: cellValue(r[col]) ?? 0, next: r.next })).filter(i => typeof i.cad === 'number'), format: fmt, limit: 12, onSelect: i => push(i.next) }) : null,
      dataTable({ headers: tableSpec.headers, numeric: tableSpec.headers.map((_, i) => i).filter(i => i >= tableSpec.headers.length - keys.length), rows: tableSpec.rows, onRow: cells => push(cells.next) }),
      el('p', { class: 'caption', text: 'Select a row to drill down. Figures are as stated in the workbook; subtotal rows are kept apart and never added to the lines.' })));
  }
  if (!group && ref.checks.length) {
    body.append(section('Internal consistency (Summary vs Line Analysis)', dataTable({ headers: ['Group', 'Measure', 'Summary sheet', 'Sum of lines', 'Difference', 'Status'], numeric: [2, 3, 4],
      rows: ref.checks.map(k => [k.group, measureLabel(k.measure), amountCell(k.stated), amountCell(k.fromLines), amountCell(k.difference), Math.abs(k.difference) < 0.5 ? { node: chip('ok', 'Agrees'), text: 'Agrees' } : { node: chip('warning', 'Differs'), text: 'Differs' }]) })));
  }
  const lt = totals(linkedRows);
  body.append(section('Associated actual transactions (suggested links, unconfirmed)',
    el('p', { class: 'caption', text: `Posted IT lines in ${fyLabel(v.fy)} whose vendor matches only this planning ${lineNo ? 'line' : item ? 'licence / activity' : group ? 'group' : 'reference'} (and its GL account where the workbook names one): ${fmt(lt.cad)} on ${plural(lt.lines, 'line')}. These links are suggestions from a dated planning file, not confirmed mappings. Journals are never linked.` })));
  if (linkedRows.length) body.append(recordsSection(linkedRows, 'Suggested actual records'));
  body.append(methodologySectionPlanning(ref, fyTag));
  R.exports = { name: `Planning reference - ${title}`, scope: [['File', ref.fileName], ['Imported', ref.importedAt], ['Status', 'Planning reference, unverified; not the approved budget'], ['Level', title], ['Suggested actual CAD', lt.cad]], tables: R.exportTables };
}
function methodologySectionPlanning(ref, fyTag) {
  return section('How the planning reference is used', list([
    `Structure from the workbook sheets “${ref.summarySheet ?? 'Summary (not found)'}” and “${ref.lineSheet ?? 'Line Analysis (not found)'}”, with the column roles confirmed at import.`,
    'Treated as a dated planning reference, never as the approved budget: Approved Budget, Remaining Budget and Utilization stay N/A until an approved budget source is authorised.',
    `FY tags in the workbook are read as fiscal years ending in that year (FY${fyTag} = April ${2000 + Number(fyTag) - 1} – March ${2000 + Number(fyTag)}).`,
    'Actual transactions are linked only by a unique vendor-name match (plus GL account where given); ambiguous matches and journals stay unlinked.',
    'The workbook stays in this browser tab: it is not uploaded, stored or committed, and closing the tab discards it.'
  ]));
}

// ---------- IT budget, payment and availability ----------
const PAY_COLORS = { paid: '#257de0', unpaid: '#9D2130', other: '#6a4ce2', commitments: '#f2a600', available: '#00b894', unknown: '#8a9bab' };
const INVOICE_FILTERS = {
  all: ['All posted IT vendor bills', () => true],
  paid: ['Paid / Settled', i => i.itPaid > 0.005],
  outstanding: ['Unpaid balance', i => i.itUnpaid > 0.005],
  inProcess: ['Payment in Process', i => i.itInProcess > 0.005],
  partial: ['Partially Paid', i => i.status === 'partial'],
  unpaid: ['Unpaid (no payment yet)', i => i.status === 'unpaid'],
  overdue: ['Overdue', i => i.overdue],
  hold: ['On payment hold', i => i.hold && i.itUnpaid > 0.005],
  unknown: ['Settlement not loaded', i => i.status === 'unknown']
};
const STATUS_FILTER = { paid: 'paid', inProcess: 'inProcess', partial: 'partial', unpaid: 'unpaid', unknown: 'unknown' };
const naText = value => `${NA_LABEL}. ${value.reason}`;
const valueText = value => (value && typeof value === 'object' && value.na ? NA_LABEL : fmt(value));
const statusCell = i => {
  const meta = PAYMENT_STATUS[i.status] ?? PAYMENT_STATUS.unknown;
  const text = meta.label + (i.overdue ? ` · overdue ${i.daysOverdue} d` : '') + (i.hold ? ' · on hold' : '');
  return { node: chip(i.overdue ? 'critical' : meta.tone, text), text };
};
const docMoney = (value, currency) => (typeof value === 'number' ? money(value, currency ?? 'CAD') : '—');
const commitmentText = g => (g.low === null ? (g.basis === 'loading' ? 'Loading…' : `${NA_LABEL} (${g.doc?.error ?? 'not readable'})`) : g.exact ? fmt(g.low) : `${fmt(g.low)} – ${fmt(g.high)}`);

function positionRows(p) {
  const t = p.totals, c = p.commitments, pos = p.position, plan = p.planning;
  const rows = [
    ['Approved budget', valueText(pos.budget), typeof pos.budget === 'number' ? 'Authorised budget source' : pos.budget.reason],
    ['Posted actuals (period)', fmt(t.actual), 'Σ posted, non-voided IT GL lines in the period, ledger sign'],
    ['Remaining = approved budget − posted actuals', valueText(pos.remaining), typeof pos.remaining === 'number' ? '' : 'Needs the approved budget'],
    ['Outstanding PO commitments', commitmentDisplay(c, fmt, p.commitmentStatus).text, `${p.commitmentStatus.label}: ${p.commitmentStatus.text} (${c.exactCount} exact, ${c.boundedCount} bounded${c.unresolved ? `, ${c.unresolved} loading or unreadable, not counted` : ''})`],
    ['Available = remaining − outstanding commitments', typeof pos.available === 'number' ? (pos.availableHigh !== pos.available ? `${fmt(pos.available)} – ${fmt(pos.availableHigh)}` : fmt(pos.available)) : NA_LABEL, typeof pos.available === 'number' ? '' : 'Needs the approved budget'],
    ['Utilization = posted actuals ÷ approved budget', typeof pos.utilization === 'number' ? pct(pos.utilization, 1) : NA_LABEL, typeof pos.utilization === 'number' ? '' : 'Needs the approved budget'],
    ['  Paid (part of posted actuals)', fmt(t.paid), 'Settled share of posted vendor bills'],
    ['  Unpaid (part of posted actuals)', fmt(t.unpaid), 'Unpaid share of posted vendor bills'],
    ['    of which payments in process', fmt(t.inProcess), 'Subset of unpaid; never deducted again'],
    ['    of which overdue', fmt(t.overdue), `${plural(t.overdueCount, 'bill')} past the due date`]
  ];
  if (plan) rows.push(['Planning reference (workbook, unverified) ' + plan.label, fmt(plan.value), 'Dated planning file, not the approved budget'],
    ['  Planning reference − posted actuals', fmt(plan.remaining), 'Comparison only'],
    ['  … − outstanding commitments', plan.available === null || !commitmentDisplay(c, fmt, p.commitmentStatus).drawable ? commitmentDisplay(c, fmt, p.commitmentStatus).text : fmt(plan.available), 'Comparison only']);
  return rows;
}

function allocationSection(p) {
  const t = p.totals, c = p.commitments, pos = p.position;
  const other = round(p.reconciliation.filter(r => ['credits', 'journals', 'other'].includes(r.key)).reduce((s, r) => s + r.cad, 0));
  const segments = [
    { key: 'paid', label: 'Paid (settled bills)', value: t.paid, color: PAY_COLORS.paid, onSelect: () => push({ pay: 'invoices', key: 'paid', label: 'Paid / Settled' }) },
    { key: 'unpaid', label: 'Unpaid posted invoices', value: t.unpaid, color: PAY_COLORS.unpaid, sub: { label: 'payments in process', value: t.inProcess }, onSelect: () => push({ pay: 'invoices', key: 'outstanding', label: 'Unpaid balance' }) },
    t.unknownCount ? { key: 'unknown', label: 'Bills, settlement not loaded', value: t.unknownCad, color: PAY_COLORS.unknown, onSelect: () => push({ pay: 'invoices', key: 'unknown', label: 'Settlement not loaded' }) } : null,
    { key: 'other', label: 'Other posted: journals, credits, other', value: other, color: PAY_COLORS.other, onSelect: () => push({ pay: 'documents', key: 'journals', label: 'Related journal entries' }) },
    !commitmentDisplay(c, fmt, p.commitmentStatus).drawable ? null : { key: 'commitments', label: (c.boundedCount ? 'Outstanding PO commitments (upper bound)' : 'Outstanding PO commitments') + (p.commitmentStatus.state === 'partial' ? ` — partial, ${c.resolvedCount} of ${c.total} POs` : ''), value: c.high, color: PAY_COLORS.commitments, onSelect: () => push({ pay: 'commitments', key: 'outstanding', label: 'Outstanding PO commitments' }) },
    typeof pos.available === 'number' ? { key: 'available', label: pos.available < 0 ? 'Over budget' : 'Available budget', value: pos.available, color: PAY_COLORS.available } : null
  ].filter(Boolean);
  const na = [!commitmentDisplay(c, fmt, p.commitmentStatus).drawable ? { label: 'Outstanding PO commitments', reason: p.commitmentStatus.text } : null, typeof pos.available === 'number' ? null : { label: 'Available budget', reason: pos.available.reason }].filter(Boolean);
  const caption = [
    'Components are laid end to end and never overlap: paid + unpaid + other posted = posted actuals; payments in process are drawn inside unpaid.',
    c.boundedCount ? `Commitments are drawn at the upper bound, the figure Total Forecast adds; the lower bound is ${fmt(c.low)} (${fmt(round(c.high - c.low))} less) because ${plural(c.boundedCount, 'PO')} ${c.boundedCount === 1 ? 'is' : 'are'} bounded${c.unreadableCount ? `, ${c.unreadableCount} of them unreadable after retries` : ''}.` : null,
    typeof pos.available === 'number' ? null : `Approved budget: ${NA_LABEL} — so the bar has no budget frame and available budget is not drawn.`
  ].filter(Boolean).join(' ');
  return section('Budget allocation and payment status', allocationBar({ segments, naSegments: na, format: fmt, caption }));
}

function reconciliationSection(p) {
  const actual = p.totals.actual;
  const rows = p.reconciliation.map(r => Object.assign([r.label, num(r.documents), amountCell(r.cad), typeof actual === 'number' && actual ? pct(r.cad / actual, 1) : '—'], { r }));
  rows.push(['Σ components', '', amountCell(p.reconciled), ''], ['Posted actuals (KPI)', '', amountCell(actual), ''], ['Difference', '', amountCell(p.reconciliationDifference), p.reconciliationDifference === 0 ? 'Reconciled' : 'Check']);
  R.exportTables.push({ name: 'Reconciliation', headers: ['Component', 'Documents', 'CAD (ledger sign)', 'Share of actuals'], rows });
  const target = r => ({ paid: { pay: 'invoices', key: 'paid', label: 'Paid / Settled' }, unpaid: { pay: 'invoices', key: 'outstanding', label: 'Unpaid balance' }, unknown: { pay: 'invoices', key: 'unknown', label: 'Settlement not loaded' },
    credits: { pay: 'documents', key: 'credits', label: 'Vendor credits' }, journals: { pay: 'documents', key: 'journals', label: 'Related journal entries' }, other: { pay: 'documents', key: 'other', label: 'Other posted documents' } })[r.key];
  return section('Reconciliation to posted actuals', dataTable({ headers: ['Component', 'Documents', 'CAD (ledger sign)', 'Share of actuals'], numeric: [1, 2, 3], rows, onRow: cells => cells.r && push(target(cells.r)) }),
    el('p', { class: 'caption', text: 'Every posted IT dollar falls in exactly one component. Payment status applies to vendor bills only: journals (accruals, allocations, reclassifications) and credits have no payment of their own.' }));
}

function statusSection(p) {
  const rows = p.statusTotals.map(sv => sv.key === 'scheduled'
    ? Object.assign([{ node: chip('na', sv.label), text: sv.label }, '—', NA_LABEL, NA_LABEL, NA_LABEL, sv.value.reason], { sv })
    : Object.assign([{ node: chip(sv.tone, sv.label), text: sv.label }, num(sv.count), amountCell(sv.cad), amountCell(sv.itPaid), amountCell(sv.itUnpaid), sv.key === 'unknown' ? 'Not yet classified: never counted as paid or unpaid' : 'Source document fields'], { sv }));
  const overdue = p.invoices.filter(i => i.overdue), held = p.invoices.filter(i => i.hold && i.itUnpaid > 0.005);
  rows.push(Object.assign([{ node: chip('critical', 'Overdue (flag)'), text: 'Overdue (flag)' }, num(overdue.length), amountCell(round(overdue.reduce((s, i) => s + (i.cad ?? 0), 0))), '—', amountCell(p.totals.overdue), 'Unpaid balance past the due date; overlaps the statuses above'], { filter: 'overdue' }));
  if (held.length) rows.push(Object.assign([{ node: chip('warning', 'On payment hold (flag)'), text: 'On payment hold (flag)' }, num(held.length), '—', '—', amountCell(round(held.reduce((s, i) => s + i.itUnpaid, 0))), 'NetSuite payment hold'], { filter: 'hold' }));
  R.exportTables.push({ name: 'Payment status', headers: ['Status', 'Bills', 'IT amount (CAD)', 'IT paid (CAD)', 'IT unpaid (CAD)', 'Basis'], rows });
  return section('Payment status of posted IT vendor bills', dataTable({ headers: ['Status', 'Bills', 'IT amount (CAD)', 'IT paid (CAD)', 'IT unpaid (CAD)', 'Basis'], numeric: [1, 2, 3, 4], rows,
    onRow: cells => { const key = cells.filter ?? STATUS_FILTER[cells.sv?.key]; if (key) push({ pay: 'invoices', key, label: INVOICE_FILTERS[key][0] }); } }),
  el('p', { class: 'caption', text: `${naText(SCHEDULED_NA)} ${PAYMENT_DATE_NOTE}` }));
}

const INVOICE_HEADERS = ['Invoice', 'Vendor', 'Invoice date', 'Due date', 'Source status', 'Payment status', 'Currency', 'Invoice total', 'Paid', 'Outstanding', 'Paid, not yet posted', 'IT amount (CAD)', 'IT paid (CAD)', 'IT unpaid (CAD)', 'Allocation', 'Settled date'];
function invoiceRow(i) {
  return Object.assign([i.tranId ?? i.id, i.vendor ?? '(not resolved)', i.tranDate ?? '—', i.dueDate ?? '—', String(i.sourceStatus ?? '—').replace('AP Invoice : ', ''), statusCell(i), i.currency ?? '—',
    { text: docMoney(i.total, i.currency), value: i.total }, { text: docMoney(i.paid, i.currency), value: i.paid }, { text: docMoney(i.unpaid, i.currency), value: i.unpaid },
    { text: docMoney(i.inProcess, i.currency), value: i.inProcess }, amountCell(i.cad), amountCell(i.itPaid), amountCell(i.itUnpaid),
    i.allocation === 'pro-rata' ? { text: 'Pro-rata', title: 'Payments apply to the whole bill: IT share = IT amount × amount paid ÷ bill total' } : i.allocation === 'exact' ? 'Exact' : { text: 'Unknown', title: i.basis ?? '' },
    i.settledDate ?? (i.status === 'paid' ? (i.doc ? '—' : 'Not loaded') : '—')], { tx: i });
}
function invoiceTable(list, title) {
  const rows = list.map(invoiceRow);
  R.exportTables.push({ name: 'Invoices', primary: true, headers: INVOICE_HEADERS, rows });
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  R.page = Math.min(R.page, pages - 1);
  return section(`${title} (${num(rows.length)})`,
    rows.length ? dataTable({ headers: INVOICE_HEADERS, numeric: [7, 8, 9, 10, 11, 12, 13], rows: rows.slice(R.page * PAGE, (R.page + 1) * PAGE), onRow: cells => openTransactionIn({ transactionId: cells.tx.id, tranId: cells.tx.tranId, recordType: 'vendorbill' }) })
      : el('p', { class: 'empty', text: 'No posted IT vendor bills in this selection.' }),
    rows.length > PAGE ? el('div', { class: 'pager' }, el('span', { text: `${num(R.page * PAGE + 1)}–${num(Math.min(rows.length, (R.page + 1) * PAGE))} of ${num(rows.length)}` }),
      el('button', { type: 'button', class: 'btn ghost small', text: '‹ Previous', disabled: R.page === 0, onclick: () => { R.page -= 1; draw(); } }),
      el('button', { type: 'button', class: 'btn ghost small', text: 'Next ›', disabled: R.page >= pages - 1, onclick: () => { R.page += 1; draw(); } })) : null,
    el('p', { class: 'caption', text: 'Invoice total, paid, outstanding and paid-not-posted are in the bill’s own currency, from the source document. IT amounts are the bill’s IT GL lines in CAD (ledger sign). Select a bill for all its GL lines, offsets and settlement fields.' }));
}
function vendorSummary(list) {
  const by = new Map();
  for (const i of list) {
    const k = i.vendor ?? '(not resolved)';
    const e = by.get(k) ?? { vendor: k, bills: 0, cad: 0, paid: 0, unpaid: 0, overdue: 0 };
    e.bills += 1; e.cad += i.cad ?? 0; e.paid += i.itPaid ?? 0; e.unpaid += i.itUnpaid ?? 0; e.overdue += i.overdue ? i.itUnpaid ?? 0 : 0;
    by.set(k, e);
  }
  const rows = [...by.values()].sort((a, b) => b.unpaid - a.unpaid || b.cad - a.cad).map(e => Object.assign([e.vendor, num(e.bills), amountCell(round(e.cad)), amountCell(round(e.paid)), amountCell(round(e.unpaid)), amountCell(round(e.overdue))], { e }));
  R.exportTables.push({ name: 'By vendor', headers: ['Vendor', 'Bills', 'IT amount (CAD)', 'IT paid (CAD)', 'IT unpaid (CAD)', 'IT overdue (CAD)'], rows });
  return section('By vendor', dataTable({ headers: ['Vendor', 'Bills', 'IT amount (CAD)', 'IT paid (CAD)', 'IT unpaid (CAD)', 'IT overdue (CAD)'], numeric: [1, 2, 3, 4, 5], rows: rows.slice(0, 15),
    onRow: cells => push({ pay: 'vendor', key: cells.e.vendor, label: cells.e.vendor }) }), rows.length > 15 ? el('p', { class: 'caption', text: `Top 15 of ${rows.length} vendors by unpaid amount; all are in the export.` }) : null);
}
function settlementLoader(list) {
  const missing = list.filter(i => i.status === 'paid' && !i.doc).map(i => i.id);
  if (!missing.length) return null;
  const note = el('span', { class: 'muted', role: 'status' });
  const button = el('button', { type: 'button', class: 'btn ghost small', onclick: async () => {
    button.disabled = true;
    try {
      await R.ctx.loadDocuments(missing, (done, total) => { note.textContent = ` Loaded ${num(done)} of ${num(total)}…`; });
      draw();
    } catch (error) { note.textContent = ' Could not load settlement dates: ' + error.message; button.disabled = false; }
  } }, icon('download', 14), el('span', { text: `Load settlement dates for ${plural(missing.length, 'paid bill')}` }));
  return el('div', { class: 'report-controls' }, button, note, el('span', { class: 'caption', text: 'One read-only GET per bill (20 per request). Paid status itself is already known from the source status.' }));
}

const COMMIT_HEADERS = ['PO', 'Date', 'Vendor', 'Status', 'Contract', 'Base currency', 'PO total (base)', 'Unbilled, whole PO (base)', 'In-scope IT lines (CAD)', 'Outstanding IT (CAD)', 'Basis'];
function commitmentRows(list) {
  return list.map(g => Object.assign([g.tranId ?? g.id, g.tranDate ?? '—', g.vendor ?? '(not resolved)', String(g.status ?? '—').replace('Purchase Order : ', ''),
    [g.contract?.code, g.contract?.title].filter(Boolean).join(' · ') || '—', g.baseCurrency ?? '—',
    { text: docMoney(g.baseTotal, g.baseCurrency), value: g.baseTotal ?? null }, { text: docMoney(g.unbilledBase, g.baseCurrency), value: g.unbilledBase ?? null },
    amountCell(g.lineCad), { text: commitmentText(g), value: g.high }, { text: g.basis ?? '—', title: g.note ?? '' }], { tx: g }));
}
function commitmentsSection(c, limit = null) {
  const list = [...c.outstanding].sort((a, b) => (b.high ?? 0) - (a.high ?? 0));
  const rows = commitmentRows(list);
  R.exportTables.push({ name: 'PO commitments', primary: !limit, headers: COMMIT_HEADERS, rows });
  const shown = limit ? rows.slice(0, limit) : rows;
  // Open POs dated outside the selected fiscal year: counted under the policy in force (identified here for review), or
  // validated out of its commitments under the proposed restriction; listed here either way so none is hidden.
  const out = c.outsideFy;
  const outsideRows = out?.count ? commitmentRows([...out.before.groups, ...out.after.groups, ...out.undated.groups]) : [];
  if (outsideRows.length) R.exportTables.push({ name: 'Open POs outside the FY', headers: COMMIT_HEADERS, rows: outsideRows });
  const outsideNode = outsideRows.length ? el('details', { class: 'outside-fy', id: 'po-outside-fy' },
    el('summary', { text: `${outsideFyText(c)} — show ${num(outsideRows.length)} PO${outsideRows.length === 1 ? '' : 's'}` }),
    dataTable({ headers: COMMIT_HEADERS, numeric: [6, 7, 8, 9], rows: outsideRows, onRow: cells => openTransactionIn({ transactionId: cells.tx.id, tranId: cells.tx.tranId, recordType: 'purchaseorder' }) })) : null;
  return section(`Outstanding PO commitments (${num(rows.length)} open POs${c.window && c.fyRestricted ? ` dated in ${c.window.label}` : ''})`, outsideNode,
    rows.length ? dataTable({ headers: COMMIT_HEADERS, numeric: [6, 7, 8, 9], rows: shown, onRow: cells => openTransactionIn({ transactionId: cells.tx.id, tranId: cells.tx.tranId, recordType: 'purchaseorder' }) }) : el('p', { class: 'empty', text: 'No approved, open IT purchase orders in scope.' }),
    limit && rows.length > limit ? el('button', { type: 'button', class: 'link-btn', text: `All ${rows.length} open POs →`, onclick: () => push({ pay: 'commitments', key: 'outstanding', label: 'Outstanding PO commitments' }) }) : null,
    el('p', { class: 'caption', text: 'Outstanding = the PO’s unbilled amount (NetSuite amountunbilled, base currency) for its in-scope IT lines, in CAD at the PO’s own CAD rate. Exact when every open PO line is in scope or nothing is billed yet; otherwise bounded, because billed and received quantities per line are not exposed. Receipts do not post for these POs, so partial receipts change nothing until billed.' }));
}

function documentRows(list, kind) {
  const c = dctx();
  return list.map(g => {
    const h = R.ctx.state.vendors.get(g.id) ?? null;
    const purpose = h?.memo ?? null;
    const reclass = kind === 'journals' && c.index.get(g.id)?.netsToZero;
    return Object.assign([g.tranId ?? g.id, g.tranDate ?? '—', recordLabel(g.recordType), { text: purpose ?? '—', cls: 'memo', title: purpose ?? '' }, num(g.rows.length), amountCell(g.cad),
      kind === 'journals' ? (reclass ? 'Correction / reclassification (nets to zero on IT accounts)' : g.cad < 0 ? 'Journal credit (reduces IT spend)' : 'Journal debit (accrual or allocation)') : kind === 'credits' ? 'Vendor credit (reduces payables)' : 'Posted, no payment status'], { tx: g });
  });
}
function documentsSection(list, kind, title, limit = null) {
  const sorted = [...list].sort((a, b) => Math.abs(b.cad ?? 0) - Math.abs(a.cad ?? 0));
  const rows = documentRows(sorted, kind);
  const headers = ['Document', 'Date', 'Type', 'Stated purpose (header memo)', 'IT lines', 'IT net (CAD)', 'Treatment'];
  R.exportTables.push({ name: title.slice(0, 28), primary: !limit, headers, rows });
  const shown = limit ? rows.slice(0, limit) : rows;
  return section(`${title} (${num(rows.length)})`, rows.length ? dataTable({ headers, numeric: [4, 5], rows: shown, onRow: cells => openTransactionIn({ transactionId: cells.tx.id, tranId: cells.tx.tranId, recordType: cells.tx.recordType }) }) : el('p', { class: 'empty', text: 'None in scope.' }),
    limit && rows.length > limit ? el('button', { type: 'button', class: 'link-btn', text: `All ${rows.length} →`, onclick: () => push({ pay: 'documents', key: kind, label: title }) }) : null);
}
function pendingSection(list) {
  const rows = list.map(g => Object.assign([g.tranId ?? g.id, g.vendor ?? '(not resolved)', g.tranDate ?? '—', g.dueDate ?? '—', g.pastDue ? { node: chip('critical', `${g.daysPastDue} d past due`), text: `${g.daysPastDue} days past due` } : 'Not yet due', String(g.sourceStatus ?? '—').replace('AP Invoice : ', ''), amountCell(g.cad)], { tx: g }));
  const headers = ['Invoice', 'Vendor', 'Invoice date', 'Due date', 'Due status', 'Source status', 'IT amount (CAD)'];
  R.exportTables.push({ name: 'Awaiting approval', headers, rows });
  return section(`Awaiting approval: not posted, not payable (${num(rows.length)})`, rows.length ? dataTable({ headers, numeric: [6], rows, onRow: cells => openTransactionIn({ transactionId: cells.tx.id, tranId: cells.tx.tranId, recordType: 'vendorbill' }) }) : el('p', { class: 'empty', text: 'No IT bills awaiting approval in the period.' }),
    el('p', { class: 'caption', text: 'These bills are not in posted actuals, paid or unpaid figures until approved and posted. Their due dates are shown so that delays are visible.' }));
}

function paymentMethodology() {
  return section('Formulas, sources and limitations', list([
    'Remaining budget = approved budget − posted actuals. Available budget = remaining − outstanding PO commitments. Utilization = posted actuals ÷ approved budget.',
    'Paid and unpaid split posted vendor-bill expenditure; payments in process are part of unpaid. None of them is deducted from the budget again: posted actuals already contain them.',
    'Outstanding commitments are unbilled PO amounts. Once billed, an amount leaves the commitment and enters posted actuals, so billed POs are never counted twice. Pending-approval, closed, rejected and fully billed POs are not commitments.',
    'Paid share: “Paid In Full” is NetSuite’s own bill status. For open bills, amount paid, amount unpaid and amount paid by not-yet-posted payments come from the bill (GET /api/v1/transactions/:id via this server). NetSuite applies payments to whole bills, so a partly paid bill’s IT share is pro-rata.',
    `Scheduled for payment: ${naText(SCHEDULED_NA)}`,
    PAYMENT_DATE_NOTE,
    'Bill-to-PO links (created-from) and per-line billed or received quantities are not exposed by the middleware. Commitments therefore use the PO’s own unbilled amount, bounded where a PO mixes IT and other lines and is partly billed.',
    `Approved budget: ${naText(R.ctx.view.payments?.position.budget?.na ? R.ctx.view.payments.position.budget : { reason: 'Authorised source.' })}`,
    'Planning workbook (if loaded): a dated planning reference only, never the approved budget.',
    'All amounts are CAD equivalents from the middleware with the ledger sign; nothing is converted with an assumed exchange rate. Unavailable values are N/A, never zero.'
  ]));
}

/** The KPI's formula and the reporting period, shown at every level of the payment report. */
const formulaFacts = () => section('Formula and reporting period', facts([['Formula', R.spec.formula ?? '—'], ['Reporting period', scopeText()], ['Data as of', formatDate(R.ctx.view.today)]]));
// ---------- payment drill-down by dimension (category, account, vendor, product, month, transaction) ----------
const PAY_DIMS = ['category', 'account', 'vendor', 'product', 'month', 'transaction'];
const slicesOf = () => R.crumbs.filter(c => c.pay === 'slice');
const inSlices = (row, slices) => slices.every(x => dimensionKey(x.dim, row, dctx()) === x.key);
const cadSum = rows => { const c = rows.map(itCad); return c.some(x => x === null) ? null : round(c.reduce((s, x) => s + x, 0)); };
/** Bills restricted to the lines of the selected slices, with their paid/unpaid split applied to those lines only. */
function sliceInvoices(list, slices) {
  if (!slices.length) return list;
  return list.map(i => {
    const rows = i.rows.filter(r => inSlices(r, slices));
    if (!rows.length) return null;
    if (rows.length === i.rows.length) return i;
    const cad = cadSum(rows), known = i.paidShare !== null && i.paidShare !== undefined && cad !== null;
    const itPaid = known ? round(cad * i.paidShare) : null, itUnpaid = known ? round(cad - itPaid) : null;
    return { ...i, rows, cad, itPaid, itUnpaid, itInProcess: known ? round(cad * i.inProcessShare) : null, itOverdue: i.overdue && known ? itUnpaid : 0 };
  }).filter(Boolean);
}
const sliceDocs = (list, slices) => (slices.length ? list.map(g => { const rows = g.rows.filter(r => inSlices(r, slices)); return rows.length ? { ...g, rows, cad: cadSum(rows) } : null; }).filter(Boolean) : list);
/** The share of each bill line that the current invoice filter measures: paid, unpaid or in-process portion. */
const SHARE_OF = { paid: i => i.paidShare, inProcess: i => i.inProcessShare, all: () => 1, unknown: () => 1 };
const shareOf = key => SHARE_OF[key] ?? (i => (i.paidShare === null || i.paidShare === undefined ? null : 1 - i.paidShare));
function payBreakdown(mode, data) {
  const c = dctx(), slices = slicesOf();
  const used = new Set(slices.map(x => x.dim));
  const dims = PAY_DIMS.filter(d => !used.has(d));
  const dim = dims.includes(R.dim) ? R.dim : dims[0];
  if (!dim) return null;
  const groups = new Map();
  const add = (row, value, docId) => {
    const key = dimensionKey(dim, row, c);
    const g = groups.get(key) ?? { key, rows: [], value: 0, missing: 0, docs: new Set() };
    g.rows.push(row); g.docs.add(String(docId ?? row.transactionId));
    if (value === null) g.missing += 1; else g.value += value;
    groups.set(key, g);
  };
  let measure = 'CAD (ledger sign)';
  if (mode === 'invoices') {
    const share = shareOf(data.filterKey);
    measure = data.filterKey === 'paid' ? 'Paid IT amount (CAD)' : data.filterKey === 'inProcess' ? 'In-process IT amount (CAD)' : ['all', 'unknown'].includes(data.filterKey) ? 'IT amount (CAD)' : 'Unpaid IT amount (CAD)';
    for (const i of data.list) for (const r of i.rows) { const cad = itCad(r), sh = share(i); add(r, cad === null || sh === null || sh === undefined ? null : cad * sh, i.id); }
  } else if (mode === 'commitments') {
    measure = 'Outstanding commitment (CAD, upper bound where bounded)';
    for (const r of data.poRows) add(r, 0, r.transactionId);
    const st = R.ctx.state;
    for (const g of groups.values()) {
      const cm = poCommitments(g.rows, { documents: st.documents, filters: st.filters, vendors: st.vendors, fy: R.ctx.view?.fy ?? null });
      Object.assign(g, { value: cm.high, low: cm.low, cm, missing: cm.unresolved, docs: new Set(cm.outstanding.map(x => x.id)) });
    }
  } else {
    for (const r of data.rows) add(r, itCad(r));
  }
  const items = [...groups.values()].map(g => ({ ...g, value: g.value === null ? null : round(g.value), label: DIMENSIONS[dim].display ? DIMENSIONS[dim].display(g.key, g.rows) : g.key }))
    .filter(g => mode !== 'commitments' || g.docs.size)
    .sort(DIMENSIONS[dim].sort === 'key' ? (a, b) => String(a.key).localeCompare(String(b.key)) : (a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0));
  const total = items.reduce((s, i) => s + (i.value ?? 0), 0);
  const select = el('select', { class: 'input', 'aria-label': 'Break down by' }, ...dims.map(d => el('option', { value: d, text: DIMENSIONS[d].label, selected: d === dim })));
  select.addEventListener('change', () => { R.dim = select.value; draw(); });
  const pick = item => (dim === 'transaction' ? openTransactionIn({ transactionId: item.key, tranId: item.rows[0]?.tranId, recordType: item.rows[0]?.recordType }) : push({ pay: 'slice', dim, key: item.key, label: item.label }));
  const valueText = i => (i.value === null ? (mode === 'commitments' ? (i.cm?.unresolvedLoading ? 'Loading…' : NA_LABEL) : NA_LABEL) : i.low !== undefined && i.low !== null && Math.abs(i.value - i.low) >= 0.01 ? `${fmt(i.low)} – ${fmt(i.value)}` : fmt(i.value));
  const headers = [DIMENSIONS[dim].label, measure, 'Share', 'Lines', mode === 'commitments' ? 'Open POs' : 'Documents', mode === 'commitments' ? 'POs not read (not counted)' : 'Lines without a value (N/A)'];
  const rows = items.map(i => Object.assign([i.label, { text: valueText(i), value: i.value }, total && i.value !== null ? pct(i.value / total, 1) : '—', i.rows.length, i.docs.size, i.missing], { item: i }));
  R.exportTables.push({ name: 'Payment breakdown', headers, rows });
  const note = el('p', { class: 'panel-note', role: 'status', hidden: true });
  const modeBtn = (m, label, ic, reason = null) => el('button', { type: 'button', class: 'seg-btn', 'aria-pressed': String(R.mode === m), 'aria-disabled': reason ? 'true' : null,
    onclick: () => { if (reason) { note.textContent = reason; note.hidden = false; return; } R.mode = m; draw(); } }, icon(ic, 14), el('span', { text: label }));
  const content = R.mode === 'table'
    ? dataTable({ headers, numeric: [1, 2, 3, 4, 5], rows, onRow: cells => cells.item && pick(cells.item) })
    : items.length ? hbarList({ items: items.filter(i => i.value !== null).map(i => ({ ...i, cad: i.value, share: total ? i.value / total : null })), format: fmt, limit: 12, onSelect: pick,
      caption: items.some(i => i.value === null) ? `${plural(items.filter(i => i.value === null).length, DIMENSIONS[dim].label.toLowerCase())} without a determinable amount are listed in the table as ${NA_LABEL}, not zero.` : undefined })
      : el('p', { class: 'empty', text: 'Nothing in this selection.' });
  return section(`Breakdown of this figure by ${DIMENSIONS[dim].label.toLowerCase()}`,
    el('div', { class: 'report-controls' }, el('label', { class: 'field' }, el('span', { text: 'Break down by' }), select),
      el('div', { class: 'seg', role: 'group', 'aria-label': 'View' }, modeBtn('chart', 'Chart', 'chart'), modeBtn('table', 'Table', 'table'),
        modeBtn('trend', 'Trend', 'trend', 'Payment status and commitments are a position at the time of loading; the middleware exposes no payment or commitment history by month. Use the Month dimension for posting dates.'))),
    note, content,
    el('p', { class: 'caption', text: mode === 'invoices' ? 'Each bill line counts at the bill’s settled share (paid), unsettled share (unpaid, overdue, on hold) or in-process share. Select a row to narrow every table in this report to it.'
      : mode === 'commitments' ? 'Each group’s commitment is recomputed from its own PO lines against the PO’s unbilled amount (bounded where a PO is mixed and partly billed). Select a row to narrow the report.'
        : 'Select a row to narrow every table in this report to it; select a transaction to open all of its GL lines.' }));
}

function payHeadline(p, levelRows, viewCrumb, list, filterKey = 'all') {
  if (atRoot() && R.spec.kpi) return headlineBlock(totals([]));
  const t = totals(levelRows);
  const k = viewCrumb?.pay;
  const label = k === 'invoices' || k === 'vendor' ? `${INVOICE_FILTERS[filterKey]?.[0] ?? 'Bills'} in this selection` : k === 'commitments' ? 'Outstanding PO commitments in this selection' : k === 'documents' ? `${viewCrumb.label} in this selection` : 'Posted actuals in this selection';
  const inv = k === 'invoices' || k === 'vendor';
  const share = inv ? shareOf(filterKey) : null;
  const measured = inv ? list.reduce((s, i) => s + (i.cad !== null && share(i) !== null && share(i) !== undefined ? i.cad * share(i) : 0), 0) : null;
  const value = k === 'commitments' ? commitmentDisplay(list, fmt).text : inv ? fmt(round(measured)) : t.cad === null ? NA_LABEL : fmt(t.cad);
  const unknown = inv ? list.filter(i => share(i) === null || share(i) === undefined || i.cad === null).length : 0;
  const state = k === 'commitments' ? commitmentDisplay(list, fmt).status : null;
  return el('div', { class: 'report-headline' },
    el('div', {}, el('span', { class: 'kpi-label', text: label }), el('strong', { class: 'headline-value', text: value }),
      el('span', { class: 'muted', text: k === 'commitments' ? `${plural(list.total, 'open PO')} · ${list.resolvedCount} read` : `${plural(t.lines, 'line')} on ${plural(t.transactions, 'document')}` })),
    el('div', { class: 'headline-meta' },
      state ? chip(STATE_TONE[state.state] ?? 'info', state.label) : unknown || t.missingCad ? chip('warning', 'Partial') : chip('ok', 'Complete'),
      el('span', { class: 'muted', text: state ? state.text : unknown ? `${plural(unknown, 'bill')} without settlement fields: not counted.` : t.missingCad ? `${plural(t.missingCad, 'line')} without CAD excluded (N/A).` : 'All documents in the selection classified from source fields.' }),
      el('span', { class: 'muted', text: 'Period and filters: ' + scopeText() + (slicesOf().length ? ' · ' + slicesOf().map(x => `${DIMENSIONS[x.dim].label}: ${x.label}`).join(' · ') : '') })));
}

function drawPayments(body) {
  R.exportTables = [];
  const v = R.ctx.view, p = v.payments;
  const slices = slicesOf();
  const top = [...R.crumbs].reverse().find(x => x.pay && x.pay !== 'slice') ?? null;
  const sliceText = x => `${DIMENSIONS[x.dim].label}: ${x.label}`;
  const last = R.crumbs.at(-1);
  const levelLabel = last ? (last.pay === 'slice' ? sliceText(last) : last.label) : R.spec.title;
  body.append(el('header', { class: 'report-head' }, el('p', { class: 'eyebrow', text: 'IT Budget & Payment Monitoring' + (R.spec.measure ? ' · ' + R.spec.measure : '') }),
    el('h2', { id: 'report-title', text: levelLabel }), el('p', { class: 'report-scope', text: scopeText() + ' · CAD equivalent, ledger sign' })));
  if (!p) { body.append(el('p', { class: 'empty', text: 'The payment position appears once lines are loaded.' })); R.exports = { name: R.spec.title, scope: [['Status', 'Not loaded']], tables: [] }; return; }
  const t = p.totals, c = p.commitments, pos = p.position;
  const notes = [
    !v.loadComplete ? 'Ledger lines are still loading: every figure is partial.' : null,
    t.unknownLoading ? `${plural(t.unknownLoading, 'bill')} still await settlement fields.` : null,
    t.unknownFailed ? `${plural(t.unknownFailed, 'bill')}: settlement fields could not be read from the middleware (the error is shown on each bill).` : null,
    t.unknownCount ? `Bills without settlement fields (${fmt(t.unknownCad)} IT) are shown as “Settlement not loaded”, never as paid or unpaid.` : null,
    c.unresolvedLoading ? `${plural(c.unresolvedLoading, 'open PO')}: unbilled amount still loading.` : null,
    c.unresolvedFailed ? `${plural(c.unresolvedFailed, 'open PO')}: unbilled amount could not be read; not counted in commitments.` : null
  ].filter(Boolean);
  for (const n of notes) body.append(el('p', { class: 'warn-note', text: n }));
  body.append(strip([
    ['Approved budget', valueText(pos.budget), typeof pos.budget === 'number' ? null : 'HTTP 403: budget:read missing', typeof pos.budget === 'number' ? '' : 'warn'],
    ['Posted actuals', fmt(t.actual), p.ledger ? p.ledger.label : null, p.ledger && !['complete', 'zero'].includes(p.ledger.state) ? 'warn' : ''],
    ['Paid', fmt(t.paid), t.unknownCount ? `partial: ${plural(t.unknownCount, 'bill')} not loaded` : null, t.unknownCount ? 'warn' : ''],
    ['Unpaid', fmt(t.unpaid), (t.unknownCount ? 'partial · ' : '') + `in process ${fmt(t.inProcess)}`, t.unknownCount ? 'warn' : ''],
    ['Overdue', fmt(t.overdue), plural(t.overdueCount, 'bill'), t.overdueCount ? 'negative' : ''],
    ['Outstanding commitments', commitmentDisplay(c, fmt, p.commitmentStatus).text, c.unresolved ? `${c.resolvedCount} of ${plural(c.total, 'open PO')} read` : plural(c.total, 'open PO'), !commitmentDisplay(c, fmt, p.commitmentStatus).drawable || c.unresolved ? 'warn' : ''],
    ['Available budget', typeof pos.available === 'number' ? fmt(pos.available) : NA_LABEL, typeof pos.available === 'number' ? null : 'Needs the approved budget', typeof pos.available === 'number' ? (pos.available < 0 ? 'negative' : '') : 'warn']
  ]));
  const st = R.ctx.state;
  let levelRows, headList, mode, modeData;
  const after = [];
  if (!top) {
    levelRows = slices.length ? v.actualRows.filter(r => inSlices(r, slices)) : v.actualRows;
    mode = 'actual'; modeData = { rows: levelRows };
    if (!slices.length) {
      if (R.spec.explain?.length || R.spec.formula) after.push(section('What this figure is', list([R.spec.formula ? 'Formula: ' + R.spec.formula : null, ...(R.spec.explain ?? [])])));
      const pr = positionRows(p);
      R.exportTables.push({ name: 'Budget position', headers: ['Measure', 'Value (CAD)', 'Basis'], rows: pr });
      after.push(section('Formula and budget position', dataTable({ headers: ['Measure', 'Value (CAD)', 'Basis'], numeric: [1], rows: pr })));
      after.push(allocationSection(p));
      after.push(el('div', { class: 'report-grid' }, reconciliationSection(p), statusSection(p)));
      after.push(() => payBreakdown(mode, modeData));
      after.push(commitmentsSection(c, 10));
      if (p.pending.length) after.push(pendingSection(p.pending));
      after.push(documentsSection(p.journals, 'journals', 'Related journal entries', 10));
    } else {
      after.push(() => payBreakdown(mode, modeData), recordsSection(levelRows, 'Posted IT lines in this selection'));
    }
  } else if (top.pay === 'invoices' || top.pay === 'vendor') {
    after.push(formulaFacts());
    const filterKey = [...R.crumbs].reverse().find(x => x.pay === 'invoices')?.key ?? 'all';
    const vendor = [...R.crumbs].reverse().find(x => x.pay === 'vendor')?.key ?? null;
    const list = sliceInvoices(p.invoices.filter(INVOICE_FILTERS[filterKey]?.[1] ?? (() => true)).filter(i => !vendor || (i.vendor ?? '(not resolved)') === vendor), slices);
    levelRows = list.flatMap(i => i.rows); headList = list; mode = 'invoices'; modeData = { list, filterKey };
    const sumOf = f => round(list.reduce((s, i) => s + (i[f] ?? 0), 0));
    after.push(section('Selection', facts([['Filter', INVOICE_FILTERS[filterKey]?.[0] ?? 'All'], ['Vendor', vendor ?? 'All vendors'], ...slices.map(x => [DIMENSIONS[x.dim].label, x.label]), ['Bills', num(list.length)], ['IT amount (CAD)', fmt(sumOf('cad'))],
      ['IT paid (CAD)', fmt(sumOf('itPaid'))], ['IT unpaid (CAD)', fmt(sumOf('itUnpaid'))], ['of which in process', fmt(sumOf('itInProcess'))], ['of which overdue', fmt(sumOf('itOverdue'))],
      ['Pro-rata allocations', num(list.filter(i => i.allocation === 'pro-rata').length)], ['Bills without settlement fields (not counted)', num(list.filter(i => i.allocation === 'unknown').length)]])));
    const loader = settlementLoader(list);
    if (loader) after.push(loader);
    after.push(() => payBreakdown(mode, modeData));
    if (!vendor) after.push(vendorSummary(list));
    after.push(invoiceTable(list, INVOICE_FILTERS[filterKey]?.[0] ?? 'Bills'));
  } else if (top.pay === 'commitments') {
    const poRows = slices.length ? st.poRows.filter(r => inSlices(r, slices)) : st.poRows;
    const cs = slices.length ? poCommitments(poRows, { documents: st.documents, filters: st.filters, vendors: st.vendors, fy: R.ctx.view?.fy ?? null }) : c;
    levelRows = cs.outstanding.flatMap(g => g.rows); headList = cs; mode = 'commitments'; modeData = { poRows };
    after.push(formulaFacts(), () => payBreakdown(mode, modeData), commitmentsSection(cs));
    if (cs.pendingApproval.length) {
      const rows = cs.pendingApproval.map(g => Object.assign([g.tranId ?? g.id, g.tranDate ?? '—', g.vendor ?? '(not resolved)', String(g.status ?? '').replace('Purchase Order : ', ''), amountCell(g.lineCad)], { tx: g }));
      R.exportTables.push({ name: 'POs awaiting approval', headers: ['PO', 'Date', 'Vendor', 'Status', 'IT lines (CAD)'], rows });
      after.push(section(`Purchase orders awaiting approval: not commitments (${num(rows.length)})`, dataTable({ headers: ['PO', 'Date', 'Vendor', 'Status', 'IT lines (CAD)'], numeric: [4], rows, onRow: cells => openTransactionIn({ transactionId: cells.tx.id, tranId: cells.tx.tranId, recordType: 'purchaseorder' }) })));
    }
    after.push(el('p', { class: 'caption', text: `${plural(cs.settled.length, 'other IT PO')} in the loaded data are fully billed, closed or rejected: no outstanding commitment.` }));
  } else if (top.pay === 'documents') {
    after.push(formulaFacts());
    if (top.key === 'pending') {
      const docs = sliceDocs(p.pending, slices);
      levelRows = docs.flatMap(g => g.rows); mode = 'documents'; modeData = { rows: levelRows };
      after.push(() => payBreakdown(mode, modeData), pendingSection(docs));
    } else {
      const docs = sliceDocs(top.key === 'credits' ? p.credits : top.key === 'other' ? p.others : p.journals, slices);
      levelRows = docs.flatMap(g => g.rows); mode = 'documents'; modeData = { rows: levelRows };
      after.push(() => payBreakdown(mode, modeData), documentsSection(docs, top.key, top.label));
    }
  }
  body.append(payHeadline(p, levelRows ?? [], top, headList ?? [], modeData?.filterKey));
  for (const part of after) { const node = typeof part === 'function' ? part() : part; if (node) body.append(node); }
  body.append(actionSection(), completenessSection(levelRows ?? [], totals(levelRows ?? []), null));
  body.append(paymentMethodology());
  R.exports = {
    name: [R.spec.title, ...R.crumbs.map(x => x.label)].join(' - '),
    scope: [['Report', R.spec.title], ['Module', R.spec.module ?? ''], ['Level', levelLabel], ['Scope', scopeText()], ['Selection', slices.map(sliceText).join(' · ') || 'None'], ['Formula', R.spec.formula ?? ''],
      ['Approved budget', valueText(pos.budget)], ['Budget source', p.budgetStatus ? `${p.budgetStatus.label}: ${p.budgetStatus.text}` : ''], ['Posted actuals (CAD)', t.actual], ['Paid (CAD)', t.paid], ['Unpaid (CAD)', t.unpaid], ['Payments in process (CAD)', t.inProcess], ['Overdue (CAD)', t.overdue],
      ...(cd => [['Outstanding commitments, low (CAD)', cd.drawable ? c.low : cd.text], ['Outstanding commitments, high (CAD)', cd.drawable ? c.high : cd.text]])(commitmentDisplay(c, fmt, p.commitmentStatus)),
      ['Outstanding commitments, data state', `${p.commitmentStatus.label}: ${p.commitmentStatus.text}`], ['Remaining', valueText(pos.remaining)], ['Available', typeof pos.available === 'number' ? pos.available : NA_LABEL],
      ['Scheduled for payment', NA_LABEL], ['Generated', new Date().toISOString()], ['Source', 'NI middleware (read-only GET) via the dashboard server']],
    tables: R.exportTables
  };
}
const round = x => Math.round(x * 100) / 100 + 0;

/** Settlement or commitment fields of the transaction in the transaction report. */
function settlementSection(a, header, seq) {
  const isPo = a.recordType === 'purchaseorder';
  const holder = section(isPo ? 'Commitment (purchase order)' : 'Payment and settlement', el('p', { class: 'muted', text: 'Loading settlement fields from the source document (read-only GET)…' }));
  R.ctx.fetchDocument(a.transactionId).then(doc => {
    if (seq !== R.seq) return;
    const title = holder.querySelector('h3');
    if (!doc || doc.error) { holder.replaceChildren(title, el('p', { class: 'empty', text: `Settlement fields unavailable${doc?.error ? ` (${doc.error})` : ''}.` })); return; }
    let pairs;
    if (isPo) {
      const g = R.ctx.view.payments?.commitments.outstanding.find(x => x.id === String(a.transactionId));
      const billed = typeof doc.baseTotal === 'number' && typeof doc.amountUnbilled === 'number' ? doc.baseTotal - doc.amountUnbilled : null;
      const cur = doc.lines?.find(l => l.baseCurrency)?.baseCurrency ?? a.lines?.find(l => l.baseCurrency)?.baseCurrency ?? null;
      pairs = [['Source status', doc.status ?? '—'], ['PO total (base currency)', docMoney(doc.baseTotal, cur)], ['Billed to date (base)', docMoney(billed, cur)], ['Unbilled, whole PO (base)', docMoney(doc.amountUnbilled, cur)],
        ['Outstanding IT commitment (CAD)', g ? commitmentText(g) : 'Not an outstanding commitment (status)'], ['Basis', g?.note ?? '—'],
        ['Contract', [doc.contract?.code, doc.contract?.title, doc.contract?.type].filter(Boolean).join(' · ') || 'Not provided'],
        ['Receipts and per-line billing', 'Not exposed by the middleware: the outstanding amount comes from the PO’s unbilled total.'], ['Bills raised against this PO', 'Not linkable: the middleware has no created-from link.']];
    } else {
      const c = classifyInvoice(header, doc, R.ctx.view.today);
      pairs = [['Source status', doc.status ?? header?.status ?? '—'], ['Payment status', (PAYMENT_STATUS[c.status]?.label ?? '—') + (c.overdue ? ` · overdue ${c.daysOverdue} days` : '') + (c.hold ? ' · on payment hold' : '')],
        ['Invoice total', docMoney(doc.total, doc.currency)], ['Amount paid', docMoney(doc.amountPaid, doc.currency)], ['Outstanding balance', docMoney(doc.amountUnpaid, doc.currency)],
        ['Paid by payments not yet posted', docMoney(doc.amountPaidNotPosted, doc.currency)], ['Due date', formatDate(c.dueDate)], ['Settled date', c.settledDate ? formatDate(c.settledDate) : c.status === 'paid' ? 'Not provided' : '—'],
        ['Payment hold', doc.paymentHold === true ? 'Yes' : doc.paymentHold === false ? 'No' : '—'], ['Scheduled for payment', naText(SCHEDULED_NA)],
        ['IT share of this bill (CAD)', `${fmt(a.it.cad)} · paid ${typeof c.paidShare === 'number' ? fmt(round(a.it.cad * c.paidShare)) : '—'} · unpaid ${typeof c.paidShare === 'number' ? fmt(round(a.it.cad - a.it.cad * c.paidShare)) : '—'}${c.paidShare > 0 && c.paidShare < 1 ? ' (pro-rata)' : ''}`],
        ['Payment application', 'Which payment settled this bill is not exposed by the middleware. ' + PAYMENT_DATE_NOTE]];
    }
    R.exportTables.push({ name: 'Settlement', headers: ['Field', 'Value'], rows: pairs });
    holder.replaceChildren(title, facts(pairs));
  }).catch(error => { if (seq === R.seq) holder.replaceChildren(holder.querySelector('h3'), el('p', { class: 'empty', text: 'Settlement fields unavailable: ' + error.message })); });
  return holder;
}

// ---------- exports ----------
const safeName = name => `ni-mit-it-${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80)}-${R.ctx.view.today}`;
function exportCsv() {
  if (!R.exports) return;
  const table = R.exports.tables.find(t => t.primary) ?? R.exports.tables[0];
  if (!table) { downloadCsv(safeName(R.exports.name) + '.csv', ['Field', 'Value'], R.exports.scope); return; }
  downloadCsv(safeName(R.exports.name) + '.csv', table.headers, table.rows);
}
async function exportXlsx() {
  if (!R.exports) return;
  const sheets = [{ name: 'Scope', rows: [['Field', 'Value'], ...R.exports.scope.map(([k, v]) => [k, v ?? ''])] },
    ...R.exports.tables.map(t => ({ name: t.name, rows: [t.headers, ...t.rows.map(r => r.map(cellValue))] }))];
  const bytes = await writeXlsx(sheets);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = el('a', { href: url, download: safeName(R.exports.name) + '.xlsx' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
