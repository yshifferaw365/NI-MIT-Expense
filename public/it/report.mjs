// Wide drill-down report: a full-page view that breaks any displayed amount into smaller, traceable components
// (category, account, product or service, vendor, period, treatment) down to the transaction and its GL lines.
// Everything shown comes from middleware lines already in memory, the transaction drill-down GET, or a planning
// workbook loaded for this session only. Unavailable evidence is stated, never filled in.
import { CATEGORY_COLORS, IT_MAPPING } from './mapping.mjs';
import {
  BUDGET_NA, FORECAST_NA, NA_LABEL, cadSignCorrected, formatDate, fyLabel, isItActual, itAccount, itCad, monthShort, underItParent, vendorOf
} from './model.mjs';
import {
  DIMENSIONS, RECOMMENDATIONS, UNIDENTIFIED, breakdown, changeDecomposition, dimensionKey, isJournal, monthlyTotals, monthsSpanned,
  priorKey, productOf, recordLabel, totals, transactionAnalysis, treatmentOf, treatmentSummary
} from './drill.mjs';
import { measureLabel, writeXlsx } from './workbook.mjs';
import { hbarList, smallMultiples } from './charts.mjs';
import { cellValue, chip, dataTable, downloadCsv, el, icon, money, num, pct, signedPct } from './ui.mjs';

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
function compareAtLevel() {
  const cmp = R.spec.compare;
  if (!cmp) return { rows: null, reason: null };
  if (!cmp.rows) return { rows: null, reason: cmp.reason ?? 'No comparison is available for this scope.' };
  if (cmp.shiftOnly && !R.crumbs.some(c => DIMENSIONS[c.dim]?.time)) return { rows: null, reason: 'Select a year, quarter or month to compare it with the same period one year earlier.' };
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
  if (!ref) return { na: 'Load the planning workbook in Budget Monitoring (session only) to compare.' };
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

function comparisonTable(t, cmp) {
  const v = R.ctx.view;
  const plan = planningScope(applyCrumbs(R.spec.rows, R.crumbs) ?? []);
  const fyTag = String((v.fy + 1) % 100).padStart(2, '0');
  const rows = [
    [R.spec.measure ?? 'Actual (posted GL)', amountCell(t.cad), 'Live middleware lines, ledger sign, CAD equivalent'],
    cmp.rows ? [cmp.label, amountCell(totals(cmp.rows).cad), 'Live middleware, aligned period one year earlier'] : [R.spec.compare ? 'Prior-period comparison' : 'Prior period', 'N/A', cmp.reason ?? 'Not applicable to this measure'],
    ['Approved budget', NA_LABEL, BUDGET_NA.reason + ' ' + BUDGET_NA.needs],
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
  const slot = dim === 'category' ? k => IT_MAPPING.accounts.findIndex(a => a.category === k) : () => -1;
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
  R.exportTables.push({ name: 'Records', primary: true, headers: ['Txn ID', 'Internal ID', 'Line key', 'Date', 'Posting period', 'Source document', 'Status', 'Vendor', 'GL account', 'GL account name', 'IT category', 'Project', 'Region', 'Subsidiary', 'Description', 'Treatment', 'Product / service', 'Product evidence', 'Base currency', 'Amount (base)', 'CAD (ledger sign)'], rows: sorted.map(exportRow) });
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
  const pos = R.ctx.state.poRows.filter(r => vendorOf(r, R.ctx.state.vendors).name === vendor.key);
  const rows = pos.map(r => Object.assign([r.tranId ?? '—', r.tranDate, String(r.status ?? '').replace('Purchase Order : ', ''), `${r.accountNumber} · ${itAccount(r)?.category ?? ''}`, r.isClosed ? 'Closed' : 'Open', { text: money(r.amount, r.baseCurrency), value: r.amount }, amountCell(itCad(r))], { row: r }));
  if (rows.length) R.exportTables.push({ name: 'Purchase orders', headers: ['PO', 'Date', 'Status', 'IT account', 'Line', 'Amount (base)', 'CAD equivalent'], rows });
  return section('Contract and commitment evidence',
    el('p', { class: 'caption', text: 'The middleware holds no contract records. Purchase orders with this vendor on IT accounts are the available commitment evidence.' }),
    rows.length ? dataTable({ headers: ['PO', 'Date', 'Status', 'IT account', 'Line', 'Amount (base)', 'CAD equivalent'], numeric: [5, 6], rows, onRow: cells => openTransactionIn(cells.row) })
      : el('p', { class: 'muted', text: 'No IT purchase orders with this vendor since the data start: contract and commitment are not available in the middleware.' }));
}

function observationsSection() {
  const spec = R.spec, v = R.ctx.view;
  const alerts = spec.rules ? v.alerts.filter(a => spec.rules.includes(a.rule)) : [];
  const items = [];
  if (spec.recommendation) items.push(el('li', {}, el('strong', { text: 'Recommended action: ' }), el('span', { text: spec.recommendation })));
  for (const a of alerts) items.push(el('li', {}, chip(a.severity), el('div', {}, el('strong', { text: a.title }), el('span', { text: a.detail }), RECOMMENDATIONS[a.rule] ? el('span', { class: 'muted', text: 'Recommended action: ' + RECOMMENDATIONS[a.rule] }) : null)));
  if (!items.length) return null;
  return section('Observations and recommended actions', el('ul', { class: 'alert-mini' }, ...items));
}

function methodologySection(dim) {
  const v = R.ctx.view, m = IT_MAPPING, h = v.health;
  return section('Methodology, scope and data availability', list([
    `Formula: ${R.spec.formula ?? 'Σ CAD equivalent of the contributing lines, keeping the ledger sign (debit positive, credit negative).'}`,
    `Reporting scope: ${scopeText()}.`,
    `Drill path: ${[R.spec.title, ...R.crumbs.map(c => (c.dim ? `${DIMENSIONS[c.dim].label} = ${c.label}` : c.label))].join(' › ')}; now broken down by ${DIMENSIONS[dim]?.label.toLowerCase() ?? dim}.`,
    'Currency: amounts are the middleware CAD equivalent; no exchange rate is applied in the dashboard. Lines without a CAD equivalent are counted but excluded from CAD totals. The sign always follows the ledger (debit − credit).',
    `IT mapping: ${m.basis}, ${m.accounts.length} accounts under “${m.parent}” (version ${m.version}; ${m.status}).`,
    `Product or service: taken only from a genuine NetSuite item on the line or a unique, unconfirmed planning-workbook suggestion; otherwise “${UNIDENTIFIED}”. Memo text is shown, never used to classify.`,
    `Completeness: ${h.completeness.loadedMonths} of ${h.completeness.months} fiscal-year months loaded${v.loadComplete ? '' : ' (figures partial)'}; prior year ${h.completeness.priorLoaded} of ${h.completeness.priorMonths} months.`,
    ...(R.spec.notes ?? [])
  ]));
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
      cmp.rows ? [cmp.label, fmt(priorTotal), priorTotal ? signedPct(((t.cad ?? 0) - priorTotal) / Math.abs(priorTotal)) : 'No prior spend'] : null
    ]),
    section('Financial summary', list(explainAmount(rows, t, b, decomposition, cmp))));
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
  body.append(methodologySection(dim));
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
      acct ? (l.accountName && !underItParent(l) ? 'Unmatched: outside IT parent' : 'Verified IT mapping') : '—'];
  });
  const linesHeaders = ['Line', 'GL account', 'IT category', 'Project', 'Region', 'Subsidiary', 'Line memo', 'Amount (base, ledger sign)', 'CAD', 'Treatment', 'Product / service', 'Mapping'];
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
    `Treatment: ${a.kind} · Mapping version: ${IT_MAPPING.version}`, 'Issue: '].join('\n');
  const copied = el('span', { class: 'muted', role: 'status' });
  body.append(section('Source references and mapping', list([
    `Source: GET /api/lines?transactionId=${a.transactionId || crumb.id} (all GL lines) and GET /api/transactions (header), read-only via this server.`,
    `Mapping basis: ${IT_MAPPING.basis}; ${a.itAccounts.length} IT account(s) checked against the parent “${IT_MAPPING.parent}”.`,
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

// ---------- planning reference (session workbook) ----------
function drawPlanning(body) {
  R.exportTables = [];
  const ref = R.ctx.state.workbook?.reference;
  const v = R.ctx.view;
  if (!ref) {
    body.append(el('header', { class: 'report-head' }, el('h2', { id: 'report-title', text: R.spec.title })),
      section('Planning reference not loaded', list(['Load the budget review workbook in Budget Monitoring (“Load workbook, session only”). It is read in this browser tab only: never uploaded, stored or committed.', `Approved budget: ${NA_LABEL}. ${BUDGET_NA.reason}`])));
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
    el('p', { class: 'eyebrow', text: 'Budget Monitoring · Planning reference (workbook, unverified)' }),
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
