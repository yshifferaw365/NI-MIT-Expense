// NI-MIT IT Budget & Transaction Dashboard: controller.
// Every figure comes from read-only GET requests to this server (/api/lines, /api/transactions,
// /api/documents, /api/sources, /api/meta), which forwards them to the NI middleware with the server-side key.
// Records are held in this tab's memory only. The access token is never stored.
import { DATA_START, IT_MAPPING } from './mapping.mjs';
import {
  BUDGET_NA, FORECAST_NA, NA_LABEL, STAGES, buildItView, itCad, fiscalYearOf, fyLabel, isItActual, isNA, itAccount,
  itAccountNumbers, itAccounts, currentMapping, loadPlan, periodOptions, stageOf, vendorOf, formatDate
} from './model.mjs';
import { RENDERERS, planningTotal } from './views.mjs';
import { applyPayments, documentsNeeded, paymentPosition } from './payments.mjs';
import { indexTransactions, readableLines, recordLabel } from './drill.mjs';
import { closeReport, isReportOpen, openReport } from './report.mjs';
import { dateTime, downloadCsv, el, hideTip, icon, num } from './ui.mjs';

const $ = id => document.getElementById(id);
const TODAY = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local date
const CURRENT_FY = fiscalYearOf(TODAY);
const CONCURRENCY = 2;            // the middleware returns intermittent 502s under heavier load
const MAX_LINES = 150_000;        // per load (both fiscal years); “Load more” resumes
const PAGE_SIZE = '500';          // lines per request: the middleware answers 500-line pages as fast as 100-line ones
const RETRIES = 3;                // for 502/503/504 and network errors
const ACCOUNTS = itAccountNumbers().join(',');
// Five sidebar sections; each holds one or more views (URL hash = view, so earlier links and saved views still open).
const SECTIONS = [
  { id: 'overview', views: [['overview', 'Executive Overview']] },
  { id: 'budget', views: [['budget', 'Budget & Payments'], ['trends', 'Trends & Forecast']] },
  { id: 'transactions', views: [['transactions', 'Transaction Explorer']] },
  { id: 'vendors', views: [['vendors', 'Vendor Analysis'], ['analytics', 'Spend Analysis']] },
  { id: 'health', views: [['health', 'Data Health'], ['alerts', 'Alerts & Exceptions']] }
];
const TABS = SECTIONS.flatMap(sec => sec.views.map(([id]) => id));
const TAB_LABEL = Object.fromEntries(SECTIONS.flatMap(sec => sec.views));
const sectionOf = tab => SECTIONS.find(sec => sec.views.some(([id]) => id === tab));
const VIEWS_KEY = 'ni-mit-it-saved-views'; // filters and tab only, never records

const blankFilters = () => ({ subsidiary: '', currency: '', category: '', account: '', project: '', region: '', source: '', search: '' });
const state = {
  token: '', connected: false, meta: null, sources: {},
  fy: CURRENT_FY, period: 'ytd', filters: blankFilters(), tab: 'overview',
  rows: [], priorRows: [], poRows: [], vendors: new Map(),
  // Settlement and commitment fields per document (open bills, open POs, and on request), and their load progress.
  documents: new Map(), docPending: new Map(), docRetries: new Map(), docLoad: { requested: 0, loaded: 0, failed: 0, retried: 0, busy: 0 },
  chunks: { current: [], prior: [] }, po: null, pendingIds: new Set(), vendorLoad: { requested: 0, resolved: 0, done: false },
  requests: 0, retries: 0, failures: 0, firstFetchedAt: null, lastFetchedAt: null,
  generation: 0, loading: false, error: null,
  explorer: { search: '', stage: 'all', sort: 'tranDate', dir: 'desc', page: 0, pageSize: 50, lineKeys: null, lineKeysLabel: '' },
  alertFilter: 'all', panelModes: new Map(),
  // Planning workbook loaded for this session only: parsed in memory, never uploaded, stored or committed.
  workbook: null, workbookDraft: null
};
const transactionCache = new Map();
let drillCache = null;
let view = null;
let layoutFns = [];

// ---------- requests ----------
class HttpError extends Error { constructor(message, status) { super(message); this.status = status; } }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function getJson(path, params = {}) {
  const url = path + (Object.keys(params).length ? '?' + new URLSearchParams(params) : '');
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    try {
      const response = await fetch(url, { method: 'GET', headers: { Authorization: 'Bearer ' + state.token, Accept: 'application/json' }, cache: 'no-store' });
      status = response.status;
      const body = await response.json().catch(() => ({}));
      if (response.ok) return body;
      if (![502, 503, 504].includes(status) || attempt >= RETRIES) {
        throw new HttpError(status === 401 ? 'The access token was not accepted.' : (body.error || `Request failed (HTTP ${status}).`), status);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (attempt >= RETRIES) throw new HttpError('The dashboard server could not be reached.', 0);
    }
    state.retries += 1;
    await sleep(1500 * (attempt + 1));
  }
}
function noteRequest(source) {
  state.requests += 1;
  state.firstFetchedAt ??= source?.fetchedAt ?? new Date().toISOString();
  state.lastFetchedAt = source?.fetchedAt ?? new Date().toISOString();
}

// ---------- loading ----------
const chain = (set, c, extra = {}) => ({ ...c, set, cursor: null, done: false, total: null, loaded: 0, busy: false, ...extra });
function resetData() {
  const plan = loadPlan(state.fy, TODAY);
  state.chunks = { current: plan.current.map(c => chain('current', c)), prior: plan.prior.map(c => chain('prior', c)) };
  state.po = chain('po', { month: null, from: DATA_START, to: TODAY }, { recordType: 'purchaseorder' });
  state.rows = []; state.priorRows = []; state.poRows = [];
  state.vendors = new Map(); state.pendingIds = new Set(); state.vendorLoad = { requested: 0, resolved: 0, done: false };
  state.documents = new Map(); state.docPending = new Map(); state.docRetries = new Map(); state.docLoad = { requested: 0, loaded: 0, failed: 0, retried: 0, busy: 0 };
  state.requests = 0; state.retries = 0; state.failures = 0; state.firstFetchedAt = null; state.lastFetchedAt = null;
  state.explorer.page = 0;
  transactionCache.clear();
  drillCache = null;
}
// Newest months of the selected year first, then open purchase orders, then the prior year for comparison.
const chainOrder = () => [...state.chunks.current, state.po, ...state.chunks.prior];
const loadedLines = () => state.rows.length + state.priorRows.length + state.poRows.length;
const VENDOR_TYPES = /^(vendorbill|vendorcredit|purchaseorder)$/;
// Journal headers carry the stated purpose (memo) and the reversal flag used by the drill-down reports.
const HEADER_TYPES = /^(vendorbill|vendorcredit|purchaseorder|journalentry|advintercompanyjournalentry)$/;

function queueVendorIds(rows) {
  for (const row of rows) {
    const id = String(row.transactionId ?? '');
    if (!HEADER_TYPES.test(row.recordType ?? '') || (row.entity && VENDOR_TYPES.test(row.recordType ?? '')) || !/^\d{1,12}$/.test(id) || state.vendors.has(id)) continue;
    state.pendingIds.add(id);
  }
}
function takeIds() {
  const ids = [...state.pendingIds].slice(0, 100);
  for (const id of ids) { state.pendingIds.delete(id); state.vendors.set(id, null); } // null = requested, not yet answered
  return ids;
}

async function pageJob(c) {
  c.busy = true;
  try {
    const params = { limit: PAGE_SIZE, accountNumber: ACCOUNTS, fromDate: c.from, toDate: c.to };
    if (c.recordType) params.recordType = c.recordType;
    if (c.cursor) params.cursor = c.cursor;
    const page = await getJson('/api/lines', params);
    if (!Array.isArray(page.rows)) throw new HttpError('Invalid response: no financial rows returned.', 502);
    page.rows = readableLines(page.rows);
    return page;
  } finally { c.busy = false; }
}

async function vendorJob(ids) {
  const result = await getJson('/api/transactions', { transactionId: ids.join(',') });
  noteRequest(result.source);
  const byId = new Map((result.rows ?? []).map(h => [String(h.transactionId), h]));
  for (const id of ids) {
    const header = byId.get(id) ?? { entity: null };
    state.vendors.set(id, header);
    if (header.recordType && !VENDOR_TYPES.test(header.recordType)) continue; // journal headers: purpose only
    state.vendorLoad.requested += 1;
    if (header.entity) state.vendorLoad.resolved += 1;
  }
}

// Settlement fields: open (not paid-in-full) posted bills and approved open POs, 10 documents per request.
const DOC_BATCH = 10;
function documentIds() {
  return documentsNeeded({ rows: state.rows, priorRows: state.priorRows, poRows: state.poRows, headers: state.vendors, documents: state.documents })
    .filter(id => !state.docPending.has(id))
    .sort((a, b) => (state.docRetries.get(a) ?? 0) - (state.docRetries.get(b) ?? 0));
}
const DOC_RETRIES = 2;
const TRANSIENT_DOC_ERRORS = /^(HTTP_50[234]|NETWORK_(TIMEOUT|FAILURE|CONNECT))$/;
function documentJob(ids) {
  const job = runDocumentJob(ids);
  for (const id of ids) state.docPending.set(id, job);
  return job;
}
async function runDocumentJob(ids) {
  const docs = state.documents;
  state.docLoad.busy += 1;
  state.docLoad.requested += ids.length;
  try {
    const result = await getJson('/api/documents', { transactionId: ids.join(',') });
    noteRequest(result.source);
    if (docs !== state.documents) return;
    const byId = new Map((result.rows ?? []).map(d => [String(d.transactionId), d]));
    for (const id of ids) {
      const doc = byId.get(id) ?? { transactionId: id, error: 'Not returned' };
      // A transient middleware failure (already retried by the server) is asked again later, at most twice.
      const tries = (state.docRetries.get(id) ?? 0) + 1;
      if (TRANSIENT_DOC_ERRORS.test(doc.error ?? '') && tries <= DOC_RETRIES) { state.docRetries.set(id, tries); state.docLoad.retried += 1; continue; }
      state.documents.set(id, doc);
      if (doc.error) state.docLoad.failed += 1; else state.docLoad.loaded += 1;
    }
  } catch (error) {
    // A settlement failure never stops the ledger load: the documents are marked unavailable, with the reason.
    if (docs !== state.documents) return;
    for (const id of ids) { state.documents.set(id, { transactionId: id, error: error.message }); state.docLoad.failed += 1; }
  } finally {
    if (docs === state.documents) {
      for (const id of ids) state.docPending.delete(id);
      state.docLoad.busy -= 1;
    }
  }
}
/** On request (e.g. settlement dates of paid bills): documents not yet loaded, 20 per request, one request at a time. */
async function loadDocuments(ids, onProgress = () => {}) {
  const wanted = [...new Set(ids.map(String))].filter(id => /^\d{1,12}$/.test(id) && !state.documents.has(id));
  const inflight = [...new Set(wanted.map(id => state.docPending.get(id)).filter(Boolean))];
  const todo = wanted.filter(id => !state.docPending.has(id));
  for (let i = 0; i < todo.length; i += 20) {
    await documentJob(todo.slice(i, i + 20));
    onProgress(Math.min(todo.length, i + 20), todo.length);
  }
  // Ids already being fetched by the background load are waited for, not requested twice.
  await Promise.all(inflight);
  render();
  return todo.length;
}

async function load({ resume }) {
  if (!state.connected) return;
  if (!resume) resetData();
  const generation = ++state.generation;
  const cap = loadedLines() + MAX_LINES;
  state.loading = true;
  state.error = null;
  document.body.classList.add('is-loading');
  $('more').hidden = true;
  $('refresh').disabled = true;
  // Requested ids that never got an answer (an interrupted load) are asked again.
  for (const [id, header] of state.vendors) if (header === null) { state.vendors.delete(id); state.pendingIds.add(id); }
  updateProgress();

  const nextJob = () => {
    if (state.pendingIds.size >= 100) return { type: 'vendors', ids: takeIds() };
    const c = loadedLines() < cap ? chainOrder().find(x => !x.done && !x.busy) : null;
    if (c) return { type: 'page', chain: c };
    if (state.pendingIds.size && !chainOrder().some(x => x.busy)) return { type: 'vendors', ids: takeIds() };
    if (!state.docLoad.busy && !state.pendingIds.size) { const ids = documentIds().slice(0, DOC_BATCH); if (ids.length) return { type: 'documents', ids }; }
    return null;
  };
  async function worker() {
    while (generation === state.generation && !state.error) {
      const job = nextJob();
      if (!job) return;
      try {
        if (job.type === 'vendors') await vendorJob(job.ids);
        else if (job.type === 'documents') await documentJob(job.ids);
        else {
          const c = job.chain;
          const page = await pageJob(c);
          if (generation !== state.generation) return;
          noteRequest(page.source);
          const target = c.set === 'current' ? state.rows : c.set === 'prior' ? state.priorRows : state.poRows;
          target.push(...page.rows);
          queueVendorIds(page.rows);
          if (Number.isFinite(page.total)) c.total = page.total;
          c.loaded += page.rows.length;
          c.cursor = page.nextCursor;
          c.done = !page.hasMore;
        }
      } catch (error) {
        if (generation !== state.generation) return;
        state.failures += 1;
        state.error = error;
        if (job.type === 'vendors') for (const id of job.ids) if (state.vendors.get(id) === null) { state.vendors.delete(id); state.pendingIds.add(id); }
        return;
      }
      updateProgress();
      scheduleRender();
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (generation !== state.generation) return;

  state.loading = false;
  document.body.classList.remove('is-loading');
  $('refresh').disabled = false;
  const incomplete = chainOrder().some(c => !c.done) || state.pendingIds.size > 0 || documentIds().length > 0;
  state.vendorLoad.done = !incomplete;
  $('more').hidden = !incomplete;
  updateProgress();
  render();
  if (state.error) setStatus(state.error.message + (loadedLines() ? ' Lines already loaded are shown; “Load more” retries the rest.' : ''), true);
  else if (incomplete) setStatus(`Loaded ${num(loadedLines())} lines (up to ${num(MAX_LINES)} per load). Figures are partial: use “Load more”.`, true);
  else setStatus(`Live middleware data loaded: ${num(state.rows.length)} IT account lines for ${fyLabel(state.fy)}, ${num(state.priorRows.length)} for the prior year, ${num(state.poRows.length)} purchase-order lines and settlement fields of ${num(state.docLoad.loaded)} open documents${state.docLoad.failed ? ` (${num(state.docLoad.failed)} unavailable)` : ''}.`);
}

function updateProgress() {
  const chains = chainOrder();
  const done = chains.filter(c => c.done).length;
  $('progressBar').style.width = (chains.length ? Math.max(2, Math.round(done / chains.length * 100)) : 0) + '%';
  $('progress').hidden = !state.loading && done === chains.length;
  if (state.loading) setStatus(`Loading live middleware data… ${num(loadedLines())} lines · ${done} of ${chains.length} month chains complete · ${num(state.vendorLoad.requested)} vendor headers · ${num(state.docLoad.loaded + state.docLoad.failed)} settlement documents. Figures update as lines arrive.`);
  renderSource();
}
function renderSource() {
  $('source').textContent = state.requests
    ? `Source: ${num(state.requests)} read-only GET requests via this server (${num(state.retries)} retried) · last response ${dateTime(state.lastFetchedAt)} · held in this browser tab only, nothing stored.`
    : '';
}
function setStatus(text, warn = false) {
  $('status').textContent = text;
  $('status').classList.toggle('warn', warn);
}

// ---------- rendering ----------
let renderTimer = null, lastRender = 0;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = null; lastRender = performance.now(); render(); }, Math.max(0, 900 - (performance.now() - lastRender)));
}

/** All GL lines of one transaction (every account, paged) and its header. Cached for the session. */
async function fetchTransaction(id) {
  if (!/^\d{1,12}$/.test(String(id))) throw new Error('Not a NetSuite internal id.');
  if (transactionCache.has(id)) return transactionCache.get(id);
  const job = (async () => {
    const lines = [];
    let cursor = null, pages = 0, total = null;
    do {
      const params = { limit: PAGE_SIZE, transactionId: String(id) };
      if (cursor) params.cursor = cursor;
      const page = await getJson('/api/lines', params);
      noteRequest(page.source);
      if (!Array.isArray(page.rows)) throw new Error('Invalid response: no lines returned.');
      lines.push(...readableLines(page.rows));
      if (Number.isFinite(page.total)) total = page.total;
      cursor = page.hasMore ? page.nextCursor : null;
      pages += 1;
    } while (cursor && pages < 40);
    const headers = await getJson('/api/transactions', { transactionId: String(id) });
    noteRequest(headers.source);
    const header = (headers.rows ?? []).find(h => String(h.transactionId) === String(id)) ?? null;
    if (header && !state.vendors.get(String(id))) { state.vendors.set(String(id), header); drillCache = null; }
    return { lines: [...new Map(lines.map(l => [l.lineKey, l])).values()], header, total, truncated: Boolean(cursor) };
  })();
  transactionCache.set(id, job);
  job.catch(() => transactionCache.delete(id));
  return job;
}

const ctx = {
  get view() { return view; },
  state,
  panelModes: state.panelModes,
  onLayout: fn => layoutFns.push(fn),
  openReport: spec => openReport(ctx, { module: TAB_LABEL[state.tab], ...spec }),
  openDetails: spec => ctx.openReport(spec),
  openTransaction: row => ctx.openReport({ kind: 'transaction', transactionId: String(row.transactionId), label: `${row.tranId ?? 'Transaction'} · ${recordLabel(row.recordType)}` }),
  fetchTransaction,
  loadDocuments,
  /** Asks the middleware again (read-only GET) for documents whose settlement or unbilled fields could not be read. */
  retryDocuments: async (onProgress = () => {}) => {
    const failed = [...state.documents.values()].filter(d => d.error).map(d => String(d.transactionId));
    for (const id of failed) { state.documents.delete(id); state.docRetries.delete(id); }
    state.docLoad.failed = Math.max(0, state.docLoad.failed - failed.length);
    render();
    return loadDocuments(failed, onProgress);
  },
  /** Settlement fields of one document (cached for the session). */
  fetchDocument: async id => { await loadDocuments([id]); return state.documents.get(String(id)) ?? null; },
  /** Shared context for drill dimensions: headers, transaction index (all loaded lines), planning workbook. */
  drillContext: () => {
    const sig = `${state.rows.length}|${state.priorRows.length}|${state.vendors.size}|${state.workbook?.reference?.importedAt ?? ''}|${currentMapping(IT_MAPPING).accounts.filter(a => a.named).length}`;
    if (drillCache?.sig !== sig) {
      drillCache = { sig, headers: state.vendors, index: indexTransactions([...state.rows, ...state.priorRows]), reference: state.workbook?.reference ?? null, mapping: currentMapping(IT_MAPPING), productCache: new WeakMap() };
    }
    return drillCache;
  },
  setTab: tab => { location.hash = tab; },
  goExplorer: (lineKeys, label) => {
    state.explorer = { ...state.explorer, lineKeys: new Set(lineKeys), lineKeysLabel: label, page: 0, stage: 'all', search: '' };
    closeReport();
    if (location.hash === '#transactions') render(); else location.hash = 'transactions';
  },
  rerender: (opts = {}) => render(opts),
  exportLedger: rows => downloadCsv(`ni-mit-it-ledger-${TODAY}.csv`, LEDGER_HEADERS, rows.map(ledgerCsvRow))
};

function render({ keepFocus } = {}) {
  if (!state.connected) return;
  view = buildItView({
    rows: state.rows, priorRows: state.priorRows, poRows: state.poRows, vendors: state.vendors, filters: state.filters,
    fy: state.fy, period: state.period, today: TODAY,
    load: {
      current: state.chunks.current, prior: state.chunks.prior,
      po: { done: state.po.done, total: state.po.total, loaded: state.po.loaded },
      vendors: { ...state.vendorLoad, done: state.vendorLoad.done || (!state.loading && !state.pendingIds.size && chainOrder().every(c => c.done)) },
      requests: state.requests, retries: state.retries, failures: state.failures, firstFetchedAt: state.firstFetchedAt, lastFetchedAt: state.lastFetchedAt
    },
    sources: state.sources
  });
  applyPayments(view, paymentPosition(view, { headers: state.vendors, documents: state.documents, poRows: state.poRows, filters: state.filters, planning: planningTotal(ctx) }));
  renderHeader();
  populateOptions();
  const section = $('tab-' + state.tab);
  hideTip();
  layoutFns = [];
  const y = scrollY;
  try { RENDERERS[state.tab](section, ctx); } catch (error) {
    section.replaceChildren(el('p', { class: 'card empty', text: 'This module could not be drawn: ' + error.message }));
    console.error(error);
  }
  scrollTo(0, y);
  requestAnimationFrame(() => {
    for (const fn of layoutFns) fn();
    if (keepFocus) { const input = $(keepFocus); if (input) { input.focus(); input.setSelectionRange?.(input.value.length, input.value.length); } }
  });
}
let resizeTimer = null;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { for (const fn of layoutFns) fn(); }, 150); });
addEventListener('scroll', hideTip, { passive: true });

function renderHeader() {
  $('period-label').textContent = `${fyLabel(state.fy)} · ${view.range.label} · ${formatDate(view.range.from)} – ${formatDate(view.range.to)}`;
  $('asof').textContent = state.lastFetchedAt ? dateTime(state.lastFetchedAt) : '—';
  $('asof').title = view.health.freshness.newestModified ? `Newest record modification: ${view.health.freshness.newestModified}` : '';
  const alerts = view.alerts.filter(a => a.severity === 'critical' || a.severity === 'warning').length;
  $('alert-count').textContent = alerts ? String(alerts) : '';
  $('alert-count').hidden = !alerts;
}

// ---------- filters ----------
function fillSelect(select, options, value, allLabel) {
  const key = JSON.stringify(options);
  if (select.dataset.key !== key) {
    select.replaceChildren(el('option', { value: '', text: allLabel }), ...options.map(([v, label]) => el('option', { value: v, text: label })));
    select.dataset.key = key;
  }
  select.value = options.some(([v]) => v === value) ? value : '';
}
const distinct = (rows, fn) => [...new Set(rows.map(fn))].sort((a, b) => String(a).localeCompare(String(b)));
function populateOptions() {
  const rows = [...state.rows, ...state.priorRows];
  $('f-fy').value = String(state.fy);
  fillFixed($('f-period'), periodOptions(state.fy), state.period);
  fillSelect($('f-subsidiary'), distinct(rows, r => r.subsidiary ?? 'Unassigned').map(v => [v, v]), state.filters.subsidiary, 'All subsidiaries');
  // Natural accounts and their categories as NetSuite names them (resolved from the loaded lines).
  const accounts = itAccounts(IT_MAPPING);
  fillSelect($('f-currency'), distinct(rows, r => r.baseCurrency ?? '—').filter(v => v !== '—').map(v => [v, `${v} ledgers`]), state.filters.currency, 'All ledger currencies');
  fillSelect($('f-category'), [...new Set(accounts.map(a => a.category))].map(c => [c, c]), state.filters.category, 'All account groups');
  fillSelect($('f-account'), accounts.map(a => [a.number, a.label]), state.filters.account, 'All IT natural accounts');
  fillSelect($('f-project'), distinct(rows, r => r.project ?? '(none)').map(v => [v, v === '(none)' ? 'No project' : v]), state.filters.project, 'All projects');
  fillSelect($('f-region'), distinct(rows, r => r.region ?? '(none)').map(v => [v, v === '(none)' ? 'No region' : v]), state.filters.region, 'All regions');
  fillSelect($('f-source'), distinct(rows, r => r.recordType ?? 'other').map(v => [v, v]), state.filters.source, 'All source documents');
  $('f-search').value = state.filters.search;
  const active = Object.values(state.filters).filter(Boolean).length;
  $('filter-count').textContent = active ? `${active} active` : '';
}
// Fiscal year and period selects have no “all” option.
function fillFixed(select, options, value) {
  const key = JSON.stringify(options);
  if (select.dataset.key !== key) {
    select.replaceChildren(...options.map(([v, label]) => el('option', { value: v, text: label })));
    select.dataset.key = key;
  }
  select.value = value;
}
const fillFy = () => fillFixed($('f-fy'), [CURRENT_FY, CURRENT_FY - 1].map(fy => [String(fy), fyLabel(fy)]), String(state.fy));

function bindFilters() {
  $('f-fy').addEventListener('change', () => { state.fy = Number($('f-fy').value); state.period = 'ytd'; void load({ resume: false }); render(); });
  $('f-period').addEventListener('change', () => { state.period = $('f-period').value; state.explorer.page = 0; render(); });
  for (const key of ['subsidiary', 'currency', 'category', 'account', 'project', 'region', 'source']) {
    $('f-' + key).addEventListener('change', () => { state.filters[key] = $('f-' + key).value; state.explorer.page = 0; render(); });
  }
  let timer = null;
  $('f-search').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.filters.search = $('f-search').value; state.explorer.page = 0; render({ keepFocus: 'f-search' }); }, 250); });
  $('f-reset').addEventListener('click', () => { state.filters = blankFilters(); state.period = 'ytd'; state.explorer.lineKeys = null; render(); });
  $('filters-toggle').addEventListener('click', () => {
    const open = $('filters-more').hidden;
    $('filters-more').hidden = !open;
    $('filters-toggle').setAttribute('aria-expanded', String(open));
    $('filters-toggle').firstChild.textContent = open ? 'Fewer filters ' : 'More filters ';
  });
}

// ---------- tabs ----------
function setTabFromHash() {
  const tab = location.hash.slice(1);
  state.tab = TABS.includes(tab) ? tab : 'overview';
  for (const t of TABS) $('tab-' + t).hidden = t !== state.tab;
  const current = sectionOf(state.tab);
  for (const link of document.querySelectorAll('.side-nav [data-section]')) {
    if (link.dataset.section === current.id) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
  // Views of the section, as tabs under the header (hidden when the section has one view).
  $('subnav').replaceChildren(...(current.views.length > 1 ? current.views.map(([id, label]) => el('a', { href: '#' + id, 'data-tab': id, 'aria-current': id === state.tab ? 'page' : null, text: label })) : []));
  if (state.tab !== 'transactions') state.explorer.lineKeys = null;
  render();
  $('main').focus({ preventScroll: true });
}

// ---------- exports ----------
const LEDGER_HEADERS = ['Txn ID', 'Internal ID', 'Line key', 'Txn date', 'Posting period', 'Record type', 'Status', 'Stage', 'Vendor', 'Vendor source', 'Description',
  'Natural account group', 'GL account', 'GL account name', 'Cost centre', 'Project', 'Subsidiary', 'Region', 'Base currency', 'Amount (base)', 'CAD equivalent', 'Included in actuals'];
function ledgerCsvRow(r) {
  const v = vendorOf(r, state.vendors);
  return [r.tranId, r.transactionId, r.lineKey, r.tranDate, r.postingPeriod, r.recordType, r.status, STAGES[stageOf(r)], v.name ?? '', v.name ? v.source : '', r.memo,
    itAccount(r)?.category ?? '', r.accountNumber, r.accountName, r.costCentre ?? 'N/A', r.project ?? '', r.subsidiary, r.region ?? '', r.baseCurrency, r.amount,
    itCad(r), isItActual(r) ? 'Yes' : 'No'];
}
function bindExport() {
  const menu = $('export-menu');
  $('export').addEventListener('click', () => toggleMenu(menu, $('export')));
  menu.addEventListener('click', event => {
    const action = event.target.closest('button')?.dataset.action;
    if (!action || !view) return;
    closeMenus();
    if (action === 'ledger') ctx.exportLedger(view.inPeriod);
    if (action === 'kpis') {
      downloadCsv(`ni-mit-it-kpis-${TODAY}.csv`, ['KPI', 'Value (CAD)', 'Status', 'Formula'],
        view.kpis.map(k => [k.label, isNA(k.value) ? '' : k.value, isNA(k.value) ? `${NA_LABEL}: ${k.value.reason}` : 'Live', k.formula]));
    }
    if (action === 'alerts') downloadCsv(`ni-mit-it-alerts-${TODAY}.csv`, ['Severity', 'Alert', 'Detail', 'Records'], view.alerts.map(a => [a.severity, a.title, a.detail, a.lineKeys.length]));
    if (action === 'print') print();
  });
}

// ---------- saved views (filters and tab only) ----------
const savedViews = () => { try { return JSON.parse(localStorage.getItem(VIEWS_KEY) ?? '[]'); } catch { return []; } };
function renderSavedViews() {
  const list = $('views-list');
  const views = savedViews();
  list.replaceChildren(...(views.length ? views.map((v, i) => el('li', {},
    el('button', { type: 'button', class: 'menu-item', text: v.name, onclick: () => applyView(v) }),
    el('button', { type: 'button', class: 'tool', title: 'Delete saved view', 'aria-label': 'Delete saved view ' + v.name, onclick: () => { const all = savedViews(); all.splice(i, 1); localStorage.setItem(VIEWS_KEY, JSON.stringify(all)); renderSavedViews(); } }, icon('close', 12))))
    : [el('li', { class: 'muted', text: 'No saved views yet.' })]));
}
function applyView(v) {
  closeMenus();
  state.filters = { ...blankFilters(), ...v.filters };
  state.period = v.period ?? 'ytd';
  const fyChanged = v.fy && v.fy !== state.fy && [CURRENT_FY, CURRENT_FY - 1].includes(v.fy);
  if (fyChanged) { state.fy = v.fy; void load({ resume: false }); }
  if (location.hash.slice(1) !== v.tab) location.hash = v.tab; else render();
}
function bindSavedViews() {
  const menu = $('views-menu');
  $('views').addEventListener('click', () => { renderSavedViews(); toggleMenu(menu, $('views')); });
  $('views-form').addEventListener('submit', event => {
    event.preventDefault();
    const name = $('view-name').value.trim().slice(0, 60);
    if (!name) return;
    const all = savedViews().filter(v => v.name !== name);
    all.push({ name, tab: state.tab, fy: state.fy, period: state.period, filters: state.filters });
    localStorage.setItem(VIEWS_KEY, JSON.stringify(all.slice(-20)));
    $('view-name').value = '';
    renderSavedViews();
  });
}

function toggleMenu(menu, button) {
  const open = menu.hidden;
  closeMenus();
  menu.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}
function closeMenus() {
  for (const id of ['views-menu', 'export-menu']) $(id).hidden = true;
  for (const id of ['views', 'export']) $(id).setAttribute('aria-expanded', 'false');
}

// ---------- connect ----------
async function connect(event) {
  event.preventDefault();
  const token = $('token').value.trim();
  if (!token) { setStatus('Enter the private dashboard access token.', true); return; }
  state.token = token;
  setStatus('Checking access…');
  try {
    state.meta = await getJson('/api/meta');
  } catch (error) {
    state.token = '';
    setStatus(error.message, true);
    return;
  }
  state.connected = true;
  $('token').value = '';
  $('connect').hidden = true;
  document.body.classList.add('is-connected');
  $('user').textContent = state.meta.user ?? 'Access-token session';
  $('env').textContent = state.meta.environment ?? '—';
  getJson('/api/sources').then(sources => { state.sources = sources; render(); }).catch(() => {
    state.sources = { budget: { path: '/api/v1/budget', available: false, httpStatus: null, reason: 'Source check failed.' } };
  });
  void load({ resume: false });
  setTabFromHash();
}

// ---------- start ----------
fillFy();
bindFilters();
bindExport();
bindSavedViews();
$('connect').addEventListener('submit', connect);
$('more').addEventListener('click', () => { void load({ resume: true }); });
$('refresh').addEventListener('click', () => { void load({ resume: false }); });
$('fullscreen').addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => {}); });
addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (isReportOpen() && !document.fullscreenElement) closeReport();
  closeMenus();
});
addEventListener('click', event => { if (!event.target.closest('.menu-wrap')) closeMenus(); });
addEventListener('hashchange', setTabFromHash);
document.querySelector('.shell').addEventListener('click', event => {
  const link = event.target.closest('[data-tab]');
  if (link && !state.connected) { event.preventDefault(); setStatus('Connect first to open the modules.', true); }
});
$('today').textContent = formatDate(TODAY);
$('budget-note').textContent = `${NA_LABEL}: ${BUDGET_NA.reason} ${FORECAST_NA.reason}`;
