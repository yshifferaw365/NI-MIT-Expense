import { cadEquivalent, cadSignCorrected, isExpensePosting } from './analytics.mjs';
import {
  THRESHOLDS, buildExecutiveView, exploreLines, formatCad, formatRange, lineKind, monthChunks, monthName, presetRange
} from './executive.mjs';

// Every financial figure on this page comes from GET /api/lines on this server, which makes one
// read-only GET to the NI middleware per call. Lines are held in this tab's memory only.
const PAGE_LIMIT = 100;      // lines per middleware request (the server's maximum)
const MAX_LINES = 25_000;    // lines per load in this tab; "Load more" continues from where it stopped
const CONCURRENCY = 2;       // months loaded in parallel (each month is one sequential cursor chain)

const $ = id => document.getElementById(id);
const state = {
  rows: [], chunks: [], requests: [], query: null, generation: 0, loading: false, error: null,
  explorer: { sort: 'tranDate', dir: 'desc', page: 0 }, optionsFor: -1, view: null
};

const localToday = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};
const TODAY = localToday();
const pct = share => (typeof share === 'number' && Number.isFinite(share) ? Math.round(share * 100) + '%' : '—');
const compact = amount => formatCad(amount, { compact: true });
const full = amount => formatCad(amount);
const num = n => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString() : '—');
const monthShort = month => new Date(month + '-01T00:00:00Z').toLocaleString('en-CA', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const dayShort = day => new Date(day + 'T00:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('aria-') || ['role', 'tabindex', 'scope'].includes(key)) node.setAttribute(key, value);
    else node[key] = value;
  }
  for (const child of children) if (child !== null && child !== undefined) node.append(child);
  return node;
}
function svg(tag, attrs = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}
const setText = (id, text) => { $(id).textContent = text; };
function setStatus(message, error = false) { setText('status', message); $('status').classList.toggle('error', error); }

// ---------- tooltip (an enhancement: every value is also available in a table view) ----------
const tip = $('tooltip');
function showTip(lines, x, y) {
  tip.replaceChildren(el('strong', { text: lines[0] }), ...lines.slice(1).map(text => el('span', { text })));
  tip.hidden = false;
  const { width, height } = tip.getBoundingClientRect();
  tip.style.left = Math.max(8, Math.min(x + 14, innerWidth - width - 8)) + 'px';
  tip.style.top = Math.max(8, y + height + 28 > innerHeight ? y - height - 12 : y + 16) + 'px';
}
const hideTip = () => { tip.hidden = true; };
function bindTip(node, linesFn) {
  node.addEventListener('pointermove', e => showTip(linesFn(), e.clientX, e.clientY));
  node.addEventListener('pointerleave', hideTip);
  node.addEventListener('focus', () => { const r = node.getBoundingClientRect(); showTip(linesFn(), r.left + r.width / 2, r.top); });
  node.addEventListener('blur', hideTip);
}
addEventListener('scroll', hideTip, { passive: true });

// ---------- reporting period ----------
function applyPreset() {
  if ($('preset').value === 'custom') return;
  const { fromDate, toDate } = presetRange($('preset').value, TODAY);
  $('fromDate').value = fromDate;
  $('toDate').value = toDate;
}
applyPreset();
$('preset').addEventListener('change', applyPreset);
for (const id of ['fromDate', 'toDate']) $(id).addEventListener('input', () => { $('preset').value = 'custom'; });

// ---------- loading: one cursor chain per month, newest month first ----------
async function fetchPage(token, query, chunk) {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT), fromDate: chunk.from, toDate: chunk.to });
  if (query.recordType) params.set('recordType', query.recordType);
  if (chunk.cursor) params.set('cursor', chunk.cursor);
  const response = await fetch('/api/lines?' + params, { method: 'GET', headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) {
    // The dashboard marks a token it checked and rejected; any other 401 came from in front of it (in a codespace,
    // an expired GitHub sign-in for the private preview), and the token was not checked.
    const checked = response.headers.get('X-Dashboard-Auth') === 'rejected' || result.error === 'Unauthorized.';
    throw new Error(checked ? 'The dashboard server did not accept this access token. If it is your authorized token, run npm run dashboard:set-token in the codespace terminal and enter it there.'
      : 'The request was refused before it reached the dashboard, so your access token was not checked. The GitHub sign-in for this private preview has probably expired: reload the page and load again.');
  }
  if (!response.ok) throw new Error(result.error || 'Request failed (HTTP ' + response.status + ').');
  if (!Array.isArray(result.rows) || !result.source) throw new Error('Invalid response: no financial rows returned.');
  return result;
}

// The middleware reports a total on the first page of each month's chain only.
const totalLines = () => (state.chunks.length && state.chunks.every(c => Number.isFinite(c.total))
  ? state.chunks.reduce((s, c) => s + c.total, 0) : null);

function updateProgress() {
  const known = state.chunks.filter(c => Number.isFinite(c.total));
  const knownSum = known.reduce((s, c) => s + c.total, 0);
  const estimate = known.length ? knownSum + (knownSum / known.length) * (state.chunks.length - known.length) : 0;
  $('progressBar').style.width = (estimate ? Math.min(100, Math.round(state.rows.length / estimate * 100)) : 2) + '%';
  if (!state.loading) return;
  const total = totalLines();
  const done = state.chunks.filter(c => c.done).length;
  setStatus(`Loading live middleware data… ${num(state.rows.length)}${total ? ' of ' + num(total) : ''} lines · ` +
    `${done} of ${state.chunks.length} month${state.chunks.length === 1 ? '' : 's'} complete. Figures update as lines arrive.`);
}

function renderSource() {
  const requests = state.requests;
  if (!requests.length || !state.query) return;
  const last = requests.at(-1);
  const avg = requests.reduce((s, r) => s + (r.middlewareMs ?? 0), 0) / requests.length / 1000;
  setText('source', `Source: ${num(requests.length)} read-only ${last.method} request${requests.length === 1 ? '' : 's'} to ${last.path} ` +
    `(${state.query.recordType || 'all record types'}, ${formatRange(state.query.fromDate, state.query.toDate)}) · ` +
    `${state.chunks.filter(c => c.done).length} of ${state.chunks.length} months complete · last response ${new Date(last.fetchedAt).toLocaleTimeString()} · ` +
    `average ${avg.toFixed(1)} s per request · held in this browser tab only, nothing stored.`);
}

async function load({ resume }) {
  const token = $('token').value.trim();
  if (!token) { setStatus('Enter the private dashboard access token.', true); return; }
  if (!resume) {
    if (!$('controls').reportValidity()) return;
    const fromDate = $('fromDate').value, toDate = $('toDate').value;
    if (fromDate > toDate) { setStatus('The start date must not be after the end date.', true); return; }
    state.query = { recordType: $('recordType').value, fromDate, toDate };
    state.chunks = monthChunks(fromDate, toDate).map(c => ({ ...c, cursor: null, done: false, total: null }));
    state.rows = [];
    state.requests = [];
    state.explorer.page = 0;
    state.optionsFor = -1;
  }
  const generation = ++state.generation;
  const cap = state.rows.length + MAX_LINES;
  const queue = state.chunks.filter(c => !c.done);
  state.loading = true;
  state.error = null;
  document.body.classList.add('is-loading');
  $('load').disabled = $('more').disabled = true;
  updateProgress();

  async function worker() {
    while (queue.length && state.rows.length < cap && generation === state.generation && !state.error) {
      const chunk = queue.shift();
      while (!chunk.done && state.rows.length < cap && generation === state.generation && !state.error) {
        try {
          const page = await fetchPage(token, state.query, chunk);
          if (generation !== state.generation) return;
          state.rows.push(...page.rows);
          if (Number.isFinite(page.total)) chunk.total = page.total;
          chunk.cursor = page.nextCursor;
          chunk.done = !page.hasMore;
          state.requests.push(page.source);
          updateProgress();
          renderSource();
          scheduleRender();
        } catch (error) {
          if (generation === state.generation) state.error = error;
          return;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (generation !== state.generation) return;

  state.loading = false;
  document.body.classList.remove('is-loading');
  $('load').disabled = false;
  const incomplete = state.chunks.some(c => !c.done);
  $('more').disabled = !incomplete;
  if (!incomplete) $('progressBar').style.width = '100%';
  render();
  renderSource();
  const total = totalLines();
  if (state.error) {
    setStatus(state.error.message + (state.rows.length ? ' Lines already loaded are shown; “Load more” retries the rest.' : ''), true);
  } else if (incomplete) {
    setStatus(`Loaded ${num(state.rows.length)}${total ? ' of ' + num(total) : ''} lines (up to ${num(MAX_LINES)} per load). ` +
      'Figures are partial: use “Load more” or choose a shorter period.', true);
  } else {
    setStatus(`Live middleware data loaded: all ${num(state.rows.length)} lines for ${formatRange(state.query.fromDate, state.query.toDate)}.`);
  }
}

// Every form here is handled by script (the Content Security Policy forbids native form submission, form-action 'none').
document.addEventListener('submit', event => event.preventDefault(), true);
$('controls').addEventListener('submit', event => { event.preventDefault(); void load({ resume: false }); });
// "Load live data" is disabled in the page until this script has bound it (no native submission before then).
$('load').disabled = false;
$('more').addEventListener('click', () => { void load({ resume: true }); });

// ---------- rendering (throttled while data streams in) ----------
let renderTimer = null;
let lastRender = 0;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    lastRender = performance.now();
    render();
  }, Math.max(0, 400 - (performance.now() - lastRender)));
}

const currentFilters = () => ({ search: $('search').value, subsidiary: $('subsidiary').value, currency: $('currency').value, account: $('account').value });

function setOptions(id, entries, allText) {
  const select = $(id);
  const selected = select.value;
  select.replaceChildren(new Option(allText, ''), ...entries.map(([value, label]) => new Option(label, value)));
  if (entries.some(([value]) => value === selected)) select.value = selected;
}
function updateOptions() {
  if (state.optionsFor === state.rows.length) return;
  state.optionsFor = state.rows.length;
  const subsidiaries = new Set(), currencies = new Set(), accounts = new Map();
  for (const row of state.rows) {
    if (row.subsidiary) subsidiaries.add(row.subsidiary);
    if (row.baseCurrency) currencies.add(row.baseCurrency);
    if (isExpensePosting(row) && row.accountNumber) accounts.set(String(row.accountNumber), row.accountName || String(row.accountNumber));
  }
  setOptions('subsidiary', [...subsidiaries].sort().map(v => [v, v]), 'All subsidiaries');
  setOptions('currency', [...currencies].sort().map(v => [v, v]), 'All currencies');
  setOptions('account', [...accounts].sort((a, b) => a[0].localeCompare(b[0])).map(([n, name]) => [n, n + ' · ' + name]), 'All accounts');
}

function render() {
  if (!state.query) return;
  updateOptions();
  const view = buildExecutiveView(state.rows, currentFilters(), {
    fromDate: state.query.fromDate, toDate: state.query.toDate, today: TODAY, chunks: state.chunks, totalLines: totalLines()
  });
  state.view = view;
  renderSummary(view);
  renderAttention(view);
  renderKpis(view);
  renderTrend(view);
  renderRanked('accounts', view.accounts, r => r.name);
  renderRanked('vendors', view.vendors, r => r.name);
  renderRanked('subsidiaries', view.subsidiaries, r => `${r.name} (${r.baseCurrency})`);
  renderCurrencies(view);
  renderExplorer(view);
}

function renderSummary(view) {
  const { totals, coverage } = view;
  setText('heroValue', compact(totals.cad));
  $('heroValue').title = full(totals.cad);
  setText('heroSub', totals.cad === null ? 'No expense postings match the loaded lines and filters.' :
    `${full(totals.cad)} · ${formatRange(state.query.fromDate, state.query.toDate)} · ${num(coverage.loadedLines)}` +
    `${coverage.totalLines ? ' of ' + num(coverage.totalLines) : ''} lines loaded${coverage.complete ? ' (complete)' : ' (partial)'}`);
  $('summaryList').replaceChildren(...view.summary.map(text => el('li', { text })));
}

const LEVELS = { action: '▲ Action', review: '◆ Review', note: 'ⓘ Note', ok: '✓ OK' };
function renderAttention(view) {
  const items = view.attention.length ? view.attention : [{ level: 'ok', title: 'No findings', detail: 'No attention rule is triggered by the loaded lines.' }];
  $('attentionList').replaceChildren(...items.map(item => el('li', {},
    el('span', { class: 'chip ' + item.level, text: LEVELS[item.level] }),
    el('span', { class: 'att-title', text: item.title }),
    el('span', { class: 'att-detail', text: item.detail }))));
}

function renderKpis(view) {
  const { totals, mom, statusSummary: st } = view;
  if (mom) {
    setText('kpiMonth', compact(mom.current.cad));
    $('kpiMonth').title = full(mom.current.cad);
    const change = mom.change === null ? 'no prior spend' : `${mom.change >= 0 ? '▲' : '▼'} ${pct(Math.abs(mom.change))} vs ${monthShort(mom.previous.month)}`;
    setText('kpiMonthDelta', `${monthName(mom.current.month)} · ${change}`);
  } else {
    setText('kpiMonth', '—');
    $('kpiMonth').title = '';
    setText('kpiMonthDelta', 'Needs two consecutive, fully loaded months');
  }
  renderSpark(view);
  setText('kpiBills', num(totals.bills));
  setText('kpiBillsNote', `Average posted bill ${compact(totals.avgBillCad)}`);
  setText('kpiVendors', num(totals.vendors));
  setText('kpiVendorsNote', `Top 5 vendors: ${pct(totals.top5Share)} of spend`);
  setText('kpiLines', num(totals.expenseLines));
  setText('kpiLinesNote', `Median line ${compact(totals.medianLineCad)} · ${num(totals.credits.lines)} credit line${totals.credits.lines === 1 ? '' : 's'}`);
  setText('kpiOpen', num(st.open.bills));
  setText('kpiOpenNote', `${compact(st.open.cad)} · ${num(st.open.aged)} older than ${THRESHOLDS.openBillAgeDays} days`);
  setText('kpiPending', num(st.pending.bills));
  setText('kpiPendingNote', `${compact(st.pending.cad)} not yet posted · ${num(st.pending.aged)} over ${THRESHOLDS.pendingAgeDays} days`);
}

// Sparkline of complete months only; the dot marks the month in the KPI.
function renderSpark(view) {
  const node = $('kpiSpark');
  const months = view.granularity === 'month' ? view.periods.filter(p => !p.partial) : [];
  if (months.length < 2) { node.replaceChildren(); return; }
  const values = months.map(m => m.cad);
  const max = Math.max(...values), min = Math.min(...values);
  const x = i => 5 + i * (100 / (months.length - 1));
  const y = v => 29 - (v - min) / (max - min || 1) * 24;
  const children = [svg('polyline', { points: months.map((m, i) => `${x(i)},${y(m.cad)}`).join(' '), fill: 'none', stroke: '#8a96a8', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' })];
  const marked = view.mom ? months.findIndex(m => m.period === view.mom.current.month) : -1;
  if (marked >= 0) children.push(svg('circle', { cx: x(marked), cy: y(months[marked].cad), r: 4, fill: '#d4506a', stroke: '#182638', 'stroke-width': 2 }));
  node.replaceChildren(...children);
}

function niceTicks(min, max, count = 4) {
  const span = max - min || 1;
  const rough = span / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map(m => m * magnitude).find(s => s >= rough);
  const ticks = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 1e-6; v += step) ticks.push(Math.round(v * 100) / 100);
  if (ticks.at(-1) < max) ticks.push(ticks.at(-1) + step);
  return ticks;
}
const axisLabel = v => new Intl.NumberFormat('en-CA', { notation: 'compact', maximumFractionDigits: 1 }).format(v);

function renderTrend(view) {
  const box = $('trendChart');
  const data = view.periods;
  const isMonth = view.granularity === 'month';
  setText('trendTitle', isMonth ? 'Monthly spending trend' : 'Daily spending trend');
  setText('trendSub', `Expense postings · CAD equivalent by ${isMonth ? 'month' : 'day'} · lighter columns are partial ${isMonth ? 'months' : 'loads'}`);
  const tableRows = data.map(d => [isMonth ? monthName(d.period) : d.period, { n: d.cad, text: full(d.cad) }, { n: d.lines, text: num(d.lines) },
    d.monthToDate ? 'Month to date' : d.partial ? 'Partial' : 'Complete']);
  renderTable('trend', ['Period', 'CAD equivalent', 'Expense lines', 'Coverage'], view.totals.cad === null ? [] : tableRows);
  if (!data.length || view.totals.cad === null) {
    box.replaceChildren(el('p', { class: 'chart-empty', text: 'No expense postings match the loaded lines and filters.' }));
    return;
  }
  // Drawn at the container's own pixel width so text stays at its CSS size on every screen.
  const W = Math.max(300, Math.round(box.clientWidth || 1000));
  const H = W < 600 ? 230 : 280, L = 52, R = 10, T = 24, B = isMonth ? 46 : 32;
  const values = data.map(d => d.cad);
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values));
  const lo = ticks[0], hi = ticks.at(-1);
  const y = v => T + (hi - v) / (hi - lo || 1) * (H - T - B);
  const band = (W - L - R) / data.length;
  const colW = Math.max(2, Math.min(24, band * 0.7));
  const labelEvery = Math.max(1, Math.ceil(data.length * (isMonth ? 64 : 48) / (W - L - R)));
  const showCaps = band >= 44 && data.length <= 12;
  const maxIdx = values.indexOf(Math.max(...values));
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img',
    'aria-label': `Spending by ${isMonth ? 'month' : 'day'}, CAD equivalent. Use “Show table” for exact values.` });
  const grid = svg('g', { class: 'grid' });
  for (const t of ticks) {
    grid.append(svg('line', { x1: L, x2: W - R, y1: y(t), y2: y(t) }), svg('text', { x: L - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'tick' }, axisLabel(t)));
  }
  root.append(grid);
  data.forEach((d, i) => {
    const cx = L + band * i + band / 2, x0 = cx - colW / 2, x1 = cx + colW / 2;
    const base = y(0), top = y(d.cad), r = Math.min(4, colW / 2, Math.abs(base - top));
    const s = d.cad >= 0 ? 1 : -1; // rounded at the data end, square at the baseline
    const path = `M${x0},${base} V${top + s * r} Q${x0},${top} ${x0 + r},${top} H${x1 - r} Q${x1},${top} ${x1},${top + s * r} V${base} Z`;
    const label = isMonth ? monthShort(d.period) : dayShort(d.period);
    const coverage = d.monthToDate ? 'month to date' : d.partial ? 'partial' : 'complete';
    const hit = svg('rect', { x: L + band * i, y: T, width: band, height: H - T - B, class: 'hit', tabindex: 0,
      'aria-label': `${label}: ${full(d.cad)}, ${d.lines} expense lines, ${coverage}` });
    bindTip(hit, () => [full(d.cad), label + (coverage === 'complete' ? '' : ' · ' + coverage), `${num(d.lines)} expense lines`]);
    root.append(hit, svg('path', { d: path, class: 'col' + (d.partial ? ' partial' : ''), 'pointer-events': 'none' }));
    if (d.cad !== 0 && (showCaps || i === maxIdx)) {
      root.append(svg('text', { x: cx, y: d.cad >= 0 ? top - 7 : top + 15, 'text-anchor': 'middle', class: 'cap', 'pointer-events': 'none' }, axisLabel(d.cad)));
    }
    if (i % labelEvery === 0) {
      root.append(svg('text', { x: cx, y: H - B + 18, 'text-anchor': 'middle', class: 'tick' }, label));
      if (isMonth && d.partial) root.append(svg('text', { x: cx, y: H - B + 33, 'text-anchor': 'middle', class: 'tick' }, d.monthToDate ? 'to date' : 'partial'));
    }
  });
  box.replaceChildren(root);
}

function renderRanked(name, items, labelFn) {
  const box = $(name + 'Chart');
  if (!items.length) {
    box.removeAttribute('role');
    box.replaceChildren(el('p', { class: 'chart-empty', text: 'No expense postings match the loaded lines and filters.' }));
  } else {
    const shown = items.slice(0, 10);
    const max = Math.max(...shown.map(i => Math.abs(i.cad))) || 1;
    const rows = shown.map(item => {
      const label = labelFn(item);
      const bar = el('i', { class: item.cad < 0 ? 'neg' : '' });
      bar.style.width = `calc((100% - 78px) * ${(Math.abs(item.cad) / max).toFixed(4)})`;
      const row = el('div', { class: 'rrow', tabindex: 0, role: 'listitem', 'aria-label': `${label}: ${full(item.cad)}, ${pct(item.share)} of spend, ${item.lines} expense lines` },
        el('div', { class: 'rname', text: label }),
        el('div', { class: 'rbar' }, bar, el('span', { class: 'rval', text: compact(item.cad) })));
      bindTip(row, () => [full(item.cad), label, `${pct(item.share)} of spend · ${num(item.lines)} expense lines`]);
      return row;
    });
    const rest = items.slice(10);
    const restCad = rest.reduce((s, i) => s + i.cad, 0);
    const restShare = rest.every(i => i.share !== null) ? rest.reduce((s, i) => s + i.share, 0) : null;
    box.setAttribute('role', 'list');
    box.replaceChildren(...rows, el('p', { class: 'chart-caption', text: rest.length
      ? `Top 10 of ${num(items.length)}. The other ${num(rest.length)} total ${compact(restCad)} (${pct(restShare)}).`
      : `All ${num(items.length)} shown.` }));
  }
  const heading = { accounts: 'Account', vendors: 'Vendor', subsidiaries: 'Subsidiary' }[name];
  renderTable(name, ['#', heading, 'CAD equivalent', 'Share', 'Expense lines'],
    items.map((item, i) => [String(i + 1), labelFn(item), { n: item.cad, text: full(item.cad) }, { n: 1, text: pct(item.share) }, { n: item.lines, text: num(item.lines) }]));
}

function renderTable(name, headers, rows) {
  $(name + 'Table').replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map(h => el('th', { scope: 'col', text: h })))),
    el('tbody', {}, ...rows.map(cells => el('tr', {}, ...cells.map(c => (typeof c === 'object'
      ? el('td', { class: 'num' + (c.n < 0 ? ' negative' : ''), text: c.text })
      : el('td', { text: c }))))))));
}

document.querySelectorAll('[data-table-toggle]').forEach(button => {
  button.addEventListener('click', () => {
    const name = button.dataset.tableToggle;
    const showTable = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(showTable));
    button.textContent = name === 'trend' ? (showTable ? 'Show chart' : 'Show table') : (showTable ? 'Chart' : 'Table');
    $(name + 'Table').hidden = !showTable;
    $(name + 'Chart').hidden = showTable;
    if (!showTable && name === 'trend' && state.view) renderTrend(state.view);
  });
});

function baseMoney(amount, currency, digits = 0) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  try {
    return new Intl.NumberFormat('en-CA', { style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: 0, maximumFractionDigits: digits }).format(amount).replace(/\u00a0/g, ' ');
  } catch {
    return amount.toLocaleString(undefined, { maximumFractionDigits: digits }) + ' ' + (currency ?? '');
  }
}

function renderCurrencies(view) {
  const box = $('currencyTable');
  if (!view.currencies.length) { box.replaceChildren(el('p', { class: 'chart-empty', text: 'No expense postings match the loaded lines and filters.' })); return; }
  const head = ['Base currency', 'Subsidiaries', 'Expense lines', 'Expense in base currency', 'CAD equivalent', 'Share of CAD total', 'Lines without CAD equivalent'];
  const body = view.currencies.map(c => el('tr', {},
    el('td', {}, el('span', { class: 'tag', text: c.currency })),
    el('td', { class: 'memo', text: c.subsidiaries.join(', ') }),
    el('td', { class: 'num', text: num(c.lines) }),
    el('td', { class: 'num' + (c.amount < 0 ? ' negative' : ''), text: baseMoney(c.amount, c.currency) }),
    el('td', { class: 'num', text: full(c.cad) }),
    el('td', { class: 'num', text: pct(c.share) }),
    el('td', { class: 'num' + (c.missingCad ? ' negative' : ''), text: num(c.missingCad) })));
  const totalRow = el('tr', {},
    el('td', { text: 'All currencies' }),
    el('td', { class: 'muted', text: `${num(view.totals.subsidiaries)} subsidiar${view.totals.subsidiaries === 1 ? 'y' : 'ies'}` }),
    el('td', { class: 'num', text: num(view.totals.expenseLines) }),
    el('td', { class: 'num muted', text: 'not added across currencies' }),
    el('td', { class: 'num', text: full(view.totals.cad) }),
    el('td', { class: 'num', text: view.totals.cad === null ? '—' : '100%' }),
    el('td', { class: 'num', text: num(view.totals.missingCad) }));
  totalRow.style.fontWeight = '700';
  box.replaceChildren(el('table', {}, el('thead', {}, el('tr', {}, ...head.map(h => el('th', { scope: 'col', text: h })))), el('tbody', {}, ...body, totalRow)));
}

// ---------- transaction explorer ----------
const CAD_SIGN_NOTE = 'Sign taken from the ledger amount: the middleware CAD equivalent has the opposite sign on this line.';
const COLUMNS = [
  { label: 'Date', sort: 'tranDate', cell: r => r.tranDate },
  { label: 'Bill', sort: 'tranId', cell: r => r.tranId },
  { label: 'Vendor', sort: 'vendor', cell: r => r.vendor ?? r.entity, clip: true },
  { label: 'Account', sort: 'account', cell: r => [r.accountNumber, r.accountName].filter(Boolean).join(' · '), clip: true },
  { label: 'Subsidiary', sort: 'subsidiary', cell: r => r.subsidiary },
  { label: 'CAD equivalent', sort: 'cad', money: r => [cadEquivalent(r), 'CAD'], note: r => (cadSignCorrected(r) ? CAD_SIGN_NOTE : null) },
  { label: 'Base amount', sort: 'amount', money: r => [r.amount, r.baseCurrency] },
  { label: 'Transaction amount', money: r => [r.foreignAmount, r.currency] },
  { label: 'Status', cell: r => String(r.status ?? '').replace(/^AP Invoice : /, '') },
  { label: 'Line', cell: r => lineKind(r) },
  { label: 'Memo', cell: r => r.memo, clip: true },
  { label: 'Period', cell: r => r.postingPeriod }
];

function renderExplorerHead() {
  const { sort, dir } = state.explorer;
  $('txHead').replaceChildren(...COLUMNS.map(col => {
    const th = el('th', { scope: 'col', class: col.money ? 'num' : '' });
    if (!col.sort) { th.textContent = col.label; return th; }
    th.setAttribute('aria-sort', sort === col.sort ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
    const button = el('button', { type: 'button', text: col.label + (sort === col.sort ? (dir === 'asc' ? ' ▲' : ' ▼') : '') });
    button.addEventListener('click', () => {
      state.explorer.dir = state.explorer.sort === col.sort && state.explorer.dir === 'desc' ? 'asc' : 'desc';
      state.explorer.sort = col.sort;
      state.explorer.page = 0;
      if (state.view) renderExplorer(state.view); else renderExplorerHead();
      $('txHead').querySelectorAll('button')[COLUMNS.filter(c => c.sort).indexOf(col)]?.focus();
    });
    th.append(button);
    return th;
  }));
}
renderExplorerHead();

function renderExplorer(view) {
  renderExplorerHead();
  const pageSize = Number($('pageSize').value);
  const result = exploreLines(view.visible, { kind: $('lineKind').value, sort: state.explorer.sort, dir: state.explorer.dir, page: state.explorer.page, pageSize });
  state.explorer.page = result.page;
  const fragment = document.createDocumentFragment();
  for (const row of result.rows) {
    fragment.append(el('tr', {}, ...COLUMNS.map(col => {
      if (col.money) {
        const [amount, currency] = col.money(row);
        const note = col.note?.(row);
        const td = el('td', { class: 'num' + (amount < 0 ? ' negative' : ''), text: baseMoney(amount, currency, 2) + (note ? ' †' : '') });
        if (note) td.title = note;
        return td;
      }
      const text = String(col.cell(row) ?? '');
      return col.clip ? el('td', {}, el('span', { class: 'clip', text, title: text })) : el('td', { text });
    })));
  }
  $('rows').replaceChildren(fragment);
  const first = result.total ? result.page * pageSize + 1 : 0;
  const last = Math.min(result.total, (result.page + 1) * pageSize);
  setText('pageInfo', `${num(first)}–${num(last)} of ${num(result.total)} · page ${num(result.page + 1)} of ${num(result.pages)}`);
  setText('recordCount', `${num(view.visible.length)} of ${num(state.rows.length)} loaded lines match the filters`);
  $('prevPage').disabled = result.page === 0;
  $('nextPage').disabled = result.page >= result.pages - 1;
}
$('prevPage').addEventListener('click', () => { state.explorer.page -= 1; if (state.view) renderExplorer(state.view); });
$('nextPage').addEventListener('click', () => { state.explorer.page += 1; if (state.view) renderExplorer(state.view); });
for (const id of ['lineKind', 'pageSize']) $(id).addEventListener('change', () => { state.explorer.page = 0; if (state.view) renderExplorer(state.view); });
$('prevPage').disabled = $('nextPage').disabled = true;

// ---------- filters, layout and navigation ----------
for (const id of ['search', 'subsidiary', 'currency', 'account']) {
  $(id).addEventListener(id === 'search' ? 'input' : 'change', () => { state.explorer.page = 0; scheduleRender(); });
}
$('resetFilters').addEventListener('click', () => {
  for (const id of ['search', 'subsidiary', 'currency', 'account']) $(id).value = '';
  state.explorer.page = 0;
  render();
});

let resizeTimer = null;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.view) renderTrend(state.view); }, 150);
});

const navLinks = [...document.querySelectorAll('nav a')];
const markCurrent = id => navLinks.forEach(a => (a.getAttribute('href') === '#' + id ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
navLinks.forEach(link => link.addEventListener('click', () => markCurrent(link.getAttribute('href').slice(1))));
if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver(entries => {
    const visible = entries.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (visible) markCurrent(visible.target.id);
  }, { rootMargin: '0px 0px -70% 0px' });
  for (const link of navLinks) { const target = $(link.getAttribute('href').slice(1)); if (target) observer.observe(target); }
}
