// NI-MIT IT Budget & Transaction Dashboard: controller.
// Every figure comes from read-only GET requests to this server (/api/periods, /api/accounts, /api/lines,
// /api/transactions, /api/documents, /api/budget, /api/sources, /api/meta), which forwards them to the NI middleware with the
// server-side key. Records are held in this tab's memory only. The access token is never stored.
// Natural accounts are discovered from the GL (/api/accounts: identifiers, names, types and line counts only); the
// scope is the accounts under the NetSuite parent chosen here. No account, name or amount is written in the code.
import { DATA_START, EMPTY_SCOPE, FISCAL, IT_MAPPING, YEAR_BASES, setItScope, setYearBasis } from './mapping.mjs';
import { addDiscovery, buildScope, emptyDirectory, resolveRoot, restoreDiscovery, savedScope, scopeCandidates, storableDiscovery } from './scope.mjs';
import {
  NA_LABEL, STAGES, buildItView, itCad, fiscalYearOf, fyLabel, isItActual, isNA, itAccount,
  itAccountIds, itAccounts, currentMapping, loadPlan, periodOptions, periodRange, stageOf, vendorOf, formatDate, fiscalMonths, fiscalRange, monthLabel, na
} from './model.mjs';
import { budgetEntityEvidence, budgetFor, budgetOfAccounts, budgetReport } from './budget.mjs';
import { RENDERERS, budgetReportOf, consolidatedReportOf, kpiExportRows, planningTotal } from './views.mjs';
import { pilotIndicator } from './finconfig.mjs';
import { resolveBudgetAlerts } from './budget-scope.mjs';
import { applyPayments, commitmentWindow, documentsNeeded, paymentPosition, reconcileYear } from './payments.mjs';
import { diagnoseMissingCad, diagnosisMemory } from './evidence.mjs';
import { indexTransactions, readableLines, recordLabel } from './drill.mjs';
import { closeReport, isReportOpen, openReport, refreshReport } from './report.mjs';
import { ROUTES, SUBVIEWS } from './nav.mjs';
import { HttpError, createRequester, isAbort } from './requests.mjs';
import { UNSENDABLE_MESSAGE, checkCode, rejectedMessage, unsendable } from './access.mjs';
import { dateTime, downloadCsv, el, hideTip, icon, num } from './ui.mjs';

const $ = id => document.getElementById(id);
const TODAY = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local date
const BASIS_KEY = 'ni-mit-it-year-basis'; // fiscal (April–March) or calendar (January–December); a setting, never data
try { setYearBasis(localStorage.getItem(BASIS_KEY) ?? 'fiscal'); } catch { /* storage unavailable: fiscal basis */ }
const currentFy = () => fiscalYearOf(TODAY); // of the active year basis
const CONCURRENCY = 2;            // the middleware returns intermittent 502s under heavier load
const MAX_LINES = 150_000;        // per load (both fiscal years); “Load more” resumes
const PAGE_SIZE = '1000';         // lines per request: the middleware's maximum page, answered about as fast as 100 lines
const RETRIES = 3;                // for 502/503/504 and network errors
const ID_CHUNK = 50;               // natural-account ids per request (server limit)
const SCOPE_KEY = 'ni-mit-it-scope'; // the chosen NetSuite parent and the ids under it: identifiers only, never amounts
// Completed discovery months (account ids, numbers, NetSuite names, types, line counts; never amounts), reused next visit.
const DISCOVERY_KEY = 'ni-mit-it-discovery';
const chunked = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const monthShift = (month, k) => { const [y, m] = month.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + k, 1)); return d.toISOString().slice(0, 7); };
const TABS = [...new Set(Object.values(ROUTES).map(r => r.tab))];
const TAB_LABEL = Object.fromEntries(Object.entries(ROUTES).filter(([id, r]) => id === r.tab).map(([id, r]) => [id, r.label]));
const NAV_KEY = 'ni-mit-it-nav'; // sidebar collapsed or expanded: a display setting, never data
const VIEWS_KEY = 'ni-mit-it-saved-views'; // filters and tab only, never records

const blankFilters = () => ({ subsidiary: '', currency: '', category: '', account: '', project: '', region: '', source: '', search: '' });
const state = {
  token: '', connected: false, meta: null, sources: {},
  // The prior fiscal year is read only on request (Load prior-year comparison), for the year, basis and scope it was
  // asked for: it survives Refresh and newly found accounts, and is asked again after a change of year, basis or scope.
  priorWantedFor: null,
  // Source discovery: fiscal years with lines, natural accounts on the GL lines of the months read, and the
  // coverage proof for the reporting period (lines on discovered accounts vs all lines).
  // Years: the listing per year basis (startMonth → result), its error, and each year's line count (`${startMonth}|${fy}`).
  periods: null, periodsByBasis: new Map(), periodsError: null, periodsBusy: false, yearCounts: new Map(),
  directory: emptyDirectory(), discovery: { busy: false, month: null, incomplete: [], error: null }, coverage: null,
  fy: currentFy(), period: 'ytd', filters: blankFilters(), tab: 'overview', route: 'overview',
  rows: [], priorRows: [], poRows: [], vendors: new Map(),
  // Settlement and commitment fields per document (open bills, open POs, and on request), and their load progress.
  documents: new Map(), docPending: new Map(), docRetries: new Map(), docLoad: { requested: 0, loaded: 0, failed: 0, retried: 0, busy: 0 },
  chunks: { current: [], prior: [] }, po: null, pendingIds: new Set(), vendorLoad: { requested: 0, resolved: 0, done: false },
  requests: 0, retries: 0, failures: 0, firstFetchedAt: null, lastFetchedAt: null, serverCacheHits: 0, dedupedRequests: 0, cancelled: 0,
  // The current load's cancel switch (a new year, basis or scope abandons the previous load's requests), and whether
  // it was started by Refresh (its requests then bypass the server's memory cache).
  loadAbort: null, refreshLoad: false,
  // When the load started and when the executive KPIs' sources (current year, POs, their headers and documents) were in.
  loadStartedAt: null, kpiReadyAt: null, docAttempts: new Map(),
  // Diagnosis of lines without a CAD equivalent: the other lines of the same transactions (counts only), on request.
  cadDiagnosis: null,
  generation: 0, loading: false, error: null,
  explorer: { search: '', stage: 'all', sort: 'tranDate', dir: 'desc', page: 0, pageSize: 50, lineKeys: null, lineKeysLabel: '' },
  alertFilter: 'all', panelModes: new Map(),
  // Approved budget lines of the selected year (/api/budget; read-only, scope budget:read) and the chosen version.
  budget: null, budgetVersion: null,
  // Finance-confirmed budget ownership mappings (Administration → Financial Configuration): the server's mappings,
  // approval-log check and history; ownershipVersion changes whenever they are read again. financeUser is the Finance
  // user signed in on this page (name, roles, personal token), kept in this tab's memory only.
  ownership: null, ownershipVersion: 0, financeUser: null,
  // Reconciliation of each year loaded this session (Data Health): `${startMonth}|${fy}` → measures and checks.
  yearChecks: new Map(),
  // Planning workbook loaded for this session only: parsed in memory, never uploaded, stored or committed.
  workbook: null, workbookDraft: null
};
const transactionCache = new Map();
// Lines of closed months (month chains that finished), kept for the session so switching years or the year basis
// never reads a past month's GL pages again. Cleared by Refresh. Held in this tab's memory only.
const lineCache = new Map();
const chainKey = c => [c.from, c.to, c.accountId ?? '', c.recordType ?? ''].join('|');
const closedChain = c => Boolean(c.month) && c.month < TODAY.slice(0, 7);
let drillCache = null;
let view = null;
let layoutFns = [];

// ---------- requests ----------
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const api = createRequester({
  token: () => state.token, retries: RETRIES,
  onRetry: () => { state.retries += 1; }, onShared: () => { state.dedupedRequests += 1; }, onCacheHit: () => { state.serverCacheHits += 1; }
});
/** Read-only GET to this server; requests with a signal belong to the current load (cancelled with it). */
const getJson = (path, params = {}, { signal = null } = {}) => api.get(path, params, { signal, group: String(state.generation) });
function noteRequest(source) {
  state.requests += 1;
  // Earliest and latest reading time of the figures shown (an answer reused by the server keeps its own time).
  const at = source?.fetchedAt ?? new Date().toISOString();
  if (!state.firstFetchedAt || at < state.firstFetchedAt) state.firstFetchedAt = at;
  if (!state.lastFetchedAt || at > state.lastFetchedAt) state.lastFetchedAt = at;
}

// ---------- source discovery (fiscal years and natural accounts; counts and metadata only) ----------
const fyMonthsToDate = fy => fiscalMonths(fy, FISCAL.startMonth).filter(m => m + '-01' <= TODAY);
const yearKey = fy => FISCAL.startMonth + '|' + fy;
/**
 * Lists the years that hold GL lines (fast: the server finds the oldest year by counting the small early years) as
 * soon as the dashboard connects, not after the lines load. Each year's own line count is read afterwards
 * (countYears). On failure the error is shown and the years since the NetSuite cutover are offered, marked unverified.
 */
async function discoverPeriods({ refresh = false } = {}) {
  const startMonth = FISCAL.startMonth;
  state.periodsBusy = true;
  state.periodsError = null;
  fillFy();
  try {
    const p = await getJson('/api/periods', refresh ? { startMonth, refresh: '1' } : { startMonth });
    noteRequest(p);
    if (!Array.isArray(p.years) || !p.years.length) throw new HttpError('Invalid response: no years listed.', 502);
    state.periodsByBasis.set(startMonth, p);
    for (const y of p.years) if (Number.isFinite(y.lines)) state.yearCounts.set(startMonth + '|' + y.fy, { state: 'ok', lines: y.lines });
    if (startMonth === FISCAL.startMonth) state.periods = p;
  } catch (error) {
    if (startMonth === FISCAL.startMonth) { state.periods = null; state.periodsError = error.message; }
    setStatus(`Years could not be listed from the middleware: ${error.message} The years since the NetSuite cutover are offered meanwhile (not verified); Data Health → Years can retry.`, true);
  } finally {
    state.periodsBusy = false;
    fillFy();
    renderDiscovery();
  }
}
/** The years offered: the source's listing, or (listing failed or pending) the years since the NetSuite cutover. */
function yearList() {
  if (state.periods?.years?.length) return state.periods.years.map(y => ({ ...y, verified: true }));
  const out = [];
  for (let fy = currentFy(); fy >= fiscalYearOf(DATA_START); fy -= 1) out.push({ fy, from: fiscalMonths(fy)[0] + '-01', to: null, lines: null, verified: false });
  return out;
}
/**
 * Each listed year's GL line count, one request at a time, newest first, while no lines are loading. Errors are kept
 * per year. On request only (Data Health → Years): a count is informational, and a large year takes the middleware
 * most of a minute, so it is not read on every visit.
 */
async function countYears(run, { retry = false } = {}) {
  for (const y of yearList().filter(x => x.verified)) {
    const key = yearKey(y.fy), known = state.yearCounts.get(key);
    if (known?.state === 'ok' || known?.state === 'counting' || (known?.state === 'error' && !retry)) continue;
    if (!(await whileLoading(run))) return;
    if (key !== yearKey(y.fy)) return; // the year basis changed meanwhile
    state.yearCounts.set(key, { state: 'counting' });
    renderDiscovery();
    try {
      const r = await getJson('/api/periods/count', { fy: String(y.fy), startMonth: String(FISCAL.startMonth) });
      noteRequest(r);
      state.yearCounts.set(key, { state: 'ok', lines: r.lines, ms: r.ms, cached: r.cached });
      const listed = state.periodsByBasis.get(r.startMonth)?.years.find(x => x.fy === r.fy);
      if (listed) listed.lines = r.lines;
    } catch (error) {
      state.yearCounts.set(key, { state: 'error', error: error.message });
    }
    fillFy();
    renderDiscovery();
  }
}
/** Reads the natural accounts on the GL lines of each month (one server request per month, newest first). */
async function discoverAccounts(months, { refresh = false } = {}) {
  state.discovery.busy = true;
  state.discovery.error = null;
  try {
    for (const month of months) {
      state.discovery.month = month;
      if (!state.loading) setStatus(`Discovering natural accounts from the general ledger: ${monthLabel(month)}…`);
      renderDiscovery();
      const result = await getJson('/api/accounts', refresh ? { month, refresh: '1' } : { month });
      noteRequest(result);
      addDiscovery(state.directory, result);
      if (result.complete) persistDiscovery();
      state.discovery.incomplete = [...state.directory.months.values()].filter(m => !m.complete).map(m => monthLabel(m.month));
    }
  } catch (error) {
    state.discovery.error = error.message;
    throw error;
  } finally {
    state.discovery.busy = false;
    state.discovery.month = null;
    // Discovery done: the status line returns to the outcome of the last load (it never stays on “Discovering…”).
    if (!state.loading && state.loadStatus) setStatus(state.loadStatus.text, state.loadStatus.warn);
    renderDiscovery();
  }
}
const rememberedScope = () => { try { return JSON.parse(localStorage.getItem(SCOPE_KEY) ?? 'null'); } catch { return null; } };
/** Keeps the completely read months in this browser (metadata only), so the next visit need not wait for discovery. */
function persistDiscovery() {
  try { localStorage.setItem(DISCOVERY_KEY, JSON.stringify(storableDiscovery(state.directory))); } catch { /* storage unavailable or full: read again next time */ }
}
/**
 * Fills the directory from the months stored by an earlier visit. Months still fresh are reused as they are; the
 * current and previous months and older readings are used meanwhile and read again in the background (stale).
 * Returns the number of months restored.
 */
function hydrateDiscovery() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(DISCOVERY_KEY) ?? 'null'); } catch { stored = null; }
  const months = restoreDiscovery(stored, { today: TODAY, startMonth: FISCAL.startMonth }).filter(m => !state.directory.months.get(m.month)?.complete);
  for (const m of months) addDiscovery(state.directory, m);
  state.discovery.restored = { months: months.length, reused: months.filter(m => m.freshness === 'reuse').length, savedAt: stored?.savedAt ?? null };
  return months.length;
}
const staleMonths = () => [...state.directory.months.values()].filter(m => m.stale).map(m => m.month);
/**
 * Sets the scope: the given NetSuite parent, or the remembered one (followed after a rename or move), or the
 * server default. Without any, the scope stays empty and the dashboard asks for the parent. Returns true when set.
 */
function applyScope(root) {
  const choice = root ? { root, how: 'chosen' } : resolveRoot(state.directory, rememberedScope(), state.meta?.scopeRoot ?? null);
  if (!choice.root) { setItScope({ ...EMPTY_SCOPE, note: choice.note ?? null, months: [...state.directory.months.keys()].sort() }); return false; }
  const scope = buildScope(state.directory, choice.root, { how: choice.how, note: choice.note });
  setItScope(scope);
  try { localStorage.setItem(SCOPE_KEY, JSON.stringify(savedScope(scope))); } catch { /* storage unavailable: asked again next time */ }
  return true;
}
/** After another month is read: natural accounts newly found under the scope root are added and their lines loaded. */
function extendScope() {
  if (!IT_MAPPING.parent) return;
  const before = new Set(itAccountIds());
  const scope = buildScope(state.directory, IT_MAPPING.parent, { how: IT_MAPPING.how, note: IT_MAPPING.note });
  const added = scope.accounts.map(a => a.id).filter(id => !before.has(id));
  const removed = [...before].filter(id => !scope.accounts.some(a => a.id === id));
  if (!added.length && !removed.length) { render(); return; }
  setItScope(scope);
  try { localStorage.setItem(SCOPE_KEY, JSON.stringify(savedScope(scope))); } catch { /* ignore */ }
  if (removed.length || !state.po) { void load({ resume: false }); return; }
  const plan = loadPlan(state.fy, TODAY);
  for (const ids of chunked(added, ID_CHUNK)) {
    const accountId = ids.join(',');
    state.chunks.current.push(...plan.current.map(c => chain('current', c, { accountId })));
    state.chunks.prior.push(...plan.prior.map(c => chain('prior', c, { accountId })));
    (state.poExtra ??= []).push(chain('po', { month: null, from: DATA_START, to: TODAY }, { recordType: 'purchaseorder', accountId }));
  }
  void load({ resume: true });
}
let discoveryRun = 0;
// Background reads wait while the scope's lines load, so they never compete with them (the middleware answers 502 under load).
async function whileLoading(run) {
  while (state.loading && run === discoveryRun) await sleep(1000);
  return run === discoveryRun && state.connected;
}
/**
 * In the background, one request at a time and never while lines load (so the executive KPIs are never held up):
 * first the months restored from this browser that must be read again (the current and previous months, and older
 * readings past their reuse period), then the selected year's months not read yet, newest first. Months already read
 * completely, in this session, by the server's cache or within their reuse period in this browser, are not read
 * again. Year line counts are read on request only (Data Health → Years).
 */
async function discoverRemaining() {
  const run = ++discoveryRun;
  const months = [...new Set([...staleMonths().sort().reverse(), ...fyMonthsToDate(state.fy).filter(m => !state.directory.months.get(m)?.complete).reverse()])];
  for (const month of months) {
    if (!(await whileLoading(run))) return;
    if (state.directory.months.get(month)?.complete && !state.directory.months.get(month)?.stale) continue;
    try { await discoverAccounts([month]); } catch { return; }
    if (run !== discoveryRun) return;
    if (IT_MAPPING.parent) extendScope(); else if (applyScope()) { void load({ resume: false }); }
  }
}
/** Coverage of the reporting year by the account discovery: which of its months were read completely. */
function coverageOf() {
  const months = fyMonthsToDate(state.fy);
  const read = months.filter(m => state.directory.months.get(m)?.complete);
  const failed = months.filter(m => state.directory.months.has(m) && !state.directory.months.get(m).complete);
  const unread = months.filter(m => !state.directory.months.has(m));
  const other = [...state.directory.months.keys()].filter(m => !months.includes(m)).sort();
  const st = !months.length ? 'none' : read.length === months.length ? 'complete' : state.discovery.busy ? 'checking' : 'gap';
  const label = list => list.map(monthLabel).join(', ');
  const text = st === 'complete'
    ? `Natural accounts were read from every GL line of all ${months.length} month(s) of ${fyLabel(state.fy)} to date, so no natural account with lines in the year is missing from the scope.`
    : st === 'none' ? `The ${FISCAL.noun} has not started.`
      : `${read.length} of ${months.length} month(s) of ${fyLabel(state.fy)} read${unread.length ? `; not read yet: ${label(unread)}` : ''}${failed.length ? `; read incompletely: ${label(failed)}` : ''}. A natural account used only in an unread month is not in the scope until that month is read.`;
  return { state: st, months, read, failed, unread, other, missing: unread.length + failed.length, text };
}
function renderDiscovery() {
  if (state.connected && !state.loading && state.discovery.busy && state.discovery.month) setStatus(`Discovering natural accounts from the general ledger: ${monthLabel(state.discovery.month)}…`);
  scheduleRender();
}

// ---------- approved budget (read-only budget lines of the selected year) ----------
/**
 * Reads the approved budget lines of the selected year's dates once per year (the server keeps a complete read 10
 * minutes; an incomplete one is never kept). While the read runs, its progress (pages and lines read against the lines
 * the budget records state) is asked for about twice a second and shown. Without the budget:read scope the middleware answers
 * 403: the state keeps the missing scope and the budget stays N/A.
 */
async function loadBudget({ refresh = false } = {}) {
  const { from, to } = fiscalRange(state.fy);
  const key = from + '|' + to;
  // A refusal for missing authorisation (403) is not asked again until Refresh; other errors are retried.
  if (!refresh && state.budget?.key === key && (state.budget.state !== 'error' || state.budget.httpStatus === 403)) return;
  state.budget = { key, state: 'loading', fromDate: from, toDate: to, progress: null };
  let polling = true;
  const poll = async () => {
    await sleep(400);
    while (polling && state.budget?.key === key && state.budget.state === 'loading') {
      try {
        const p = await api.get('/api/budget/progress', { fromDate: from, toDate: to });
        if (polling && state.budget?.key === key && state.budget.state === 'loading' && p?.state === 'reading') { state.budget.progress = p; scheduleRender(); }
      } catch { /* progress is informative only */ }
      await sleep(600);
    }
  };
  void poll();
  try {
    const r = await getJson('/api/budget', refresh ? { fromDate: from, toDate: to, refresh: '1' } : { fromDate: from, toDate: to });
    noteRequest(r);
    if (state.budget?.key !== key) return;
    state.budget = { key, state: 'ok', ...r };
    if (!r.complete) setStatus(`The approved budget lines were read incompletely (${num(r.received)} of ${r.total === null ? 'an unknown number of' : num(r.total)}); budget figures stay N/A. See Data Health → Approved Budget Source.`, true);
    else if (r.excludedCount) setStatus(`${num(r.excludedCount)} approved budget line(s) could not be read exactly and are excluded (Data Health → Approved Budget Source).`, true);
  } catch (error) {
    if (state.budget?.key !== key) return;
    const b = error.body ?? {};
    state.budget = { key, state: 'error', fromDate: from, toDate: to, error: error.message, httpStatus: b.httpStatus ?? error.status ?? null, missingScope: b.missingScope ?? null, requiredScope: b.requiredScope ?? 'budget:read', path: b.path ?? '/api/v1/budget/lines' };
  } finally {
    polling = false;
  }
  scheduleRender();
}
/**
 * Where the scope's IT spend posts, by entity, in the selected fiscal year (all entities, no filters): the evidence the
 * budget-to-entity mapping is verified against (budget.mjs budgetEntityEvidence). From the lines already loaded; no
 * request of its own. Complete once every GL month and the purchase-order lines have loaded.
 */
let entityMemo = { sig: '', ev: null };
function entityEvidence(mapping) {
  const current = state.chunks.current;
  const pos = [state.po, ...(state.poExtra ?? [])].filter(Boolean);
  const complete = current.length > 0 && current.every(c => c.done) && pos.length > 0 && pos.every(c => c.done);
  const sig = [FISCAL.startMonth, state.fy, state.rows.length, state.poRows.length, complete, IT_MAPPING.parent, mapping.accounts.map(a => a.id).join(',')].join('|');
  if (entityMemo.sig !== sig) entityMemo = { sig, ev: budgetEntityEvidence({ rows: state.rows, poRows: state.poRows, mapping, window: commitmentWindow(state.fy), complete }) };
  return entityMemo.ev;
}
// ---------- Finance-confirmed budget ownership (Administration → Financial Configuration) ----------
/** Reads the mappings, their approvals and history from this server (never from the middleware). */
async function loadOwnership() {
  state.ownership = { ...(state.ownership ?? {}), loading: true };
  renderPilotIndicator();
  try {
    const r = await getJson('/api/finance-config/budget-ownership');
    state.ownership = { loading: false, error: null, ...r };
  } catch (error) {
    state.ownership = { loading: false, configured: Boolean(state.meta?.financeConfig), error: error.message, rules: [], history: [], integrity: null };
  }
  state.ownershipVersion += 1;
  renderPilotIndicator();
  scheduleRender();
}
/** Administration: the pilot's configuration status on the sidebar's Financial Configuration link (text, not colour alone). */
function renderPilotIndicator() {
  const node = $('finconfig-status');
  const link = node?.closest('a');
  const ind = pilotIndicator(state.meta, state.ownership);
  if (!node) return;
  node.hidden = !ind;
  if (!ind) return;
  node.textContent = ind.label;
  node.dataset.state = ind.state;
  node.title = `Financial Configuration (optional pilot): ${ind.title}`;
  if (link) link.title = `Financial Configuration — ${ind.title}`;
}
/**
 * What budgetFor receives: the mappings (only approved ones are applied), or a state that keeps an entity's budget
 * N/A or Loading when mappings exist but cannot be trusted yet (being read, unreadable, or a log that does not verify),
 * so a holder's budget is never shown without the allocations Finance approved out of it.
 */
function ownershipForBudget() {
  const o = state.ownership;
  if (!state.meta?.financeConfig) return null; // not set up on this server: nothing recorded, nothing applied
  if (!o || o.loading) return { state: 'loading' };
  if (o.error) return { state: 'unverified', reason: `The Finance-confirmed budget ownership mappings could not be read (${o.error}), so an entity’s budget is not shown: it could leave out an approved allocation.` };
  if (o.integrity && !o.integrity.ok) return { state: 'unverified', reason: o.integrity.error };
  return o.rules ?? [];
}
/** The budget figure for the view: the scope's matched budget, narrowed to the account filters in force. */
function budgetOfView(v, f = state.filters) {
  const result = budgetFor(state.budget, { accounts: v.mapping.accounts, range: v.range, filters: f, version: state.budgetVersion, root: v.mapping.parent, entities: entityEvidence(v.mapping), ownership: ownershipForBudget() });
  v.budget = result;
  // Budget lines are by natural account, period, entity and currency: other filters cannot be applied to them.
  const other = ['project', 'region', 'source', 'search'].filter(k => f[k]);
  if (other.length && typeof result.total === 'number') return na(`The budget lines carry no ${other.join(', ')}, so the budget cannot be narrowed to that filter.`, 'Clear the project, region, source and search filters to compare with the budget.');
  if (result.state !== 'ok' && result.state !== 'partial') return result.total;
  const shown = v.mapping.accounts.filter(a => (!f.category || a.category === f.category) && (!f.account || a.number === f.account));
  return budgetOfAccounts(result, shown.map(a => a.id));
}

// ---------- loading ----------
const chain = (set, c, extra = {}) => ({ ...c, set, cursor: null, done: false, total: null, loaded: 0, busy: false, rows: [], cached: false, ...extra });
function resetData() {
  const plan = loadPlan(state.fy, TODAY);
  // One chain per month and per 50 natural-account ids of the scope (no scope: nothing to load).
  const idChunks = chunked(itAccountIds(), ID_CHUNK).map(ids => ids.join(','));
  const per = (set, c) => idChunks.map(accountId => chain(set, c, { accountId }));
  state.chunks = { current: plan.current.flatMap(c => per('current', c)), prior: plan.prior.flatMap(c => per('prior', c)) };
  state.cachedChains = 0;
  state.po = idChunks.length ? chain('po', { month: null, from: DATA_START, to: TODAY }, { recordType: 'purchaseorder', accountId: idChunks[0] }) : chain('po', { month: null, from: DATA_START, to: TODAY }, { done: true, total: 0 });
  state.poExtra = idChunks.slice(1).map(accountId => chain('po', { month: null, from: DATA_START, to: TODAY }, { recordType: 'purchaseorder', accountId }));

  state.rows = []; state.priorRows = []; state.poRows = [];
  state.vendors = new Map(); state.pendingIds = new Set(); state.vendorLoad = { requested: 0, resolved: 0, done: false };
  state.documents = new Map(); state.docPending = new Map(); state.docRetries = new Map(); state.docLoad = { requested: 0, loaded: 0, failed: 0, retried: 0, busy: 0 };
  state.requests = 0; state.retries = 0; state.failures = 0; state.firstFetchedAt = null; state.lastFetchedAt = null; state.serverCacheHits = 0; state.dedupedRequests = 0;
  state.loadStartedAt = Date.now(); state.kpiReadyAt = null; state.priorStarted = false; state.docAttempts = new Map(); state.cadDiagnosis = null;
  state.explorer.page = 0;
  transactionCache.clear();
  drillCache = null;
  // Closed months already read this session come from the line cache, not the middleware.
  for (const c of [...state.chunks.current, ...state.chunks.prior]) {
    const hit = closedChain(c) ? lineCache.get(chainKey(c)) : null;
    if (!hit) continue;
    (c.set === 'current' ? state.rows : state.priorRows).push(...hit.rows);
    queueVendorIds(hit.rows);
    Object.assign(c, { done: true, total: hit.total, loaded: hit.rows.length, rows: hit.rows, cached: true });
    state.cachedChains += 1;
  }
}
// The newest month's first chain (so Actuals shows a first figure at once) beside the open purchase orders (their
// documents are the slowest part of the KPIs and start as soon as the PO lines are in), then the rest of the selected
// year, newest first, then the prior year for comparison.
const poChains = () => [state.po, ...(state.poExtra ?? [])].filter(Boolean);
// What the executive KPIs need: the purchase-order lines and the selected year's lines (with their headers and the
// open POs' documents). The prior year is for comparisons, read only on request and after them.
const kpiChains = () => [...state.chunks.current.slice(0, 1), ...poChains(), ...state.chunks.current.slice(1)];
const priorKeyNow = () => `${FISCAL.startMonth}|${state.fy}|${IT_MAPPING.parent ?? ''}`;
/** True once the prior-year comparison was requested for the selected year, basis and scope. */
const priorWanted = () => state.priorWantedFor === priorKeyNow();
// The chains a load reads: the KPI chains, and the prior year only once it is requested. Prior months already read
// this session (closed months in the line cache) are used without a request.
const chainOrder = () => [...kpiChains(), ...(priorWanted() ? state.chunks.prior : [])];
/** True once the KPI sources are in: every KPI chain done, no header pending and no open-PO document outstanding. */
function kpiSourcesIn() {
  if (kpiChains().some(c => !c.done)) return false;
  // Headers of the selected year's lines and the POs only (prior-year headers are for comparisons).
  const waiting = id => state.pendingIds.has(id) || (state.vendors.has(id) && state.vendors.get(id) === null);
  if ([...state.rows, ...state.poRows].some(r => waiting(String(r.transactionId)))) return false;
  const poIds = new Set(state.poRows.map(r => String(r.transactionId)));
  return !documentsNeeded({ rows: state.rows, priorRows: [], poRows: state.poRows, headers: state.vendors, documents: state.documents }).some(id => poIds.has(id) || state.docPending.has(id));
}
const loadedLines = () => state.rows.length + state.priorRows.length + state.poRows.length;
const VENDOR_TYPES = /^(vendorbill|vendorcredit|purchaseorder)$/;
// Journal headers carry the stated purpose (memo) and the reversal flag used by the drill-down reports.
const HEADER_TYPES = /^(vendorbill|vendorcredit|purchaseorder|journalentry|advintercompanyjournalentry)$/;

function queueVendorIds(rows) {
  for (const row of rows) {
    const id = String(row.transactionId ?? '');
    // Bills and credits always need their header (settlement status), even when the line already names the vendor.
    if (!HEADER_TYPES.test(row.recordType ?? '') || (row.entity && row.recordType === 'purchaseorder') || !/^\d{1,12}$/.test(id) || state.vendors.has(id)) continue;
    state.pendingIds.add(id);
  }
}
function takeIds() {
  const ids = [...state.pendingIds].slice(0, 100);
  for (const id of ids) { state.pendingIds.delete(id); state.vendors.set(id, null); } // null = requested, not yet answered
  return ids;
}

// Requests of the current load: cancellable, and after Refresh never answered from the server's memory cache.
const loadOpts = () => ({ signal: state.loadAbort?.signal ?? null });
const fresh = params => (state.refreshLoad ? { ...params, refresh: '1' } : params);
async function pageJob(c) {
  c.busy = true;
  try {
    const params = { limit: PAGE_SIZE, accountId: c.accountId, fromDate: c.from, toDate: c.to };
    if (c.recordType) params.recordType = c.recordType;
    if (c.cursor) params.cursor = c.cursor;
    const page = await getJson('/api/lines', fresh(params), loadOpts());
    if (!Array.isArray(page.rows)) throw new HttpError('Invalid response: no financial rows returned.', 502);
    page.rows = readableLines(page.rows);
    return page;
  } finally { c.busy = false; }
}

async function vendorJob(ids) {
  const result = await getJson('/api/transactions', fresh({ transactionId: ids.join(',') }), loadOpts());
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

// Settlement fields: approved open POs first (the hard commitments behind the executive KPIs), then open posted bills
// of the selected year, then those of the prior year; 10 documents per request.
const DOC_BATCH = 10;
function documentIds({ poOnly = false } = {}) {
  const poIds = new Set(state.poRows.map(r => String(r.transactionId)));
  const current = new Set(state.rows.map(r => String(r.transactionId)));
  const rank = id => (poIds.has(id) ? 0 : current.has(id) ? 1 : 2) * 10 + (state.docRetries.get(id) ?? 0);
  return documentsNeeded({ rows: poOnly ? [] : state.rows, priorRows: poOnly ? [] : state.priorRows, poRows: state.poRows, headers: state.vendors, documents: state.documents })
    .filter(id => !state.docPending.has(id) && (!poOnly || poIds.has(id)))
    .sort((a, b) => rank(a) - rank(b));
}
const DOC_RETRIES = 1; // the server already retried each document three times with backoff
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
    const result = await getJson('/api/documents', fresh({ transactionId: ids.join(',') }), loadOpts());
    noteRequest(result.source);
    if (docs !== state.documents) return;
    const byId = new Map((result.rows ?? []).map(d => [String(d.transactionId), d]));
    for (const id of ids) {
      const doc = byId.get(id) ?? { transactionId: id, error: 'Not returned' };
      // Attempts across every request for this document (the server retries each one), shown with a lasting error.
      const attempts = (state.docAttempts.get(id) ?? 0) + (doc.error ? (doc.attempts ?? 1) : 1);
      state.docAttempts.set(id, attempts);
      if (doc.error) doc.attempts = attempts;
      // A transient middleware failure (already retried by the server) is asked again later, at most twice.
      const tries = (state.docRetries.get(id) ?? 0) + 1;
      if (TRANSIENT_DOC_ERRORS.test(doc.error ?? '') && tries <= DOC_RETRIES) { state.docRetries.set(id, tries); state.docLoad.retried += 1; continue; }
      state.documents.set(id, doc);
      if (doc.error) state.docLoad.failed += 1; else state.docLoad.loaded += 1;
    }
  } catch (error) {
    // A settlement failure never stops the ledger load: the documents are marked unavailable, with the reason.
    if (docs !== state.documents || isAbort(error)) return;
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
  if (!resume || !state.loadAbort) {
    // A new load abandons the previous one: its requests still on their way are cancelled (and so are the server's
    // middleware requests for them), instead of being answered and thrown away.
    if (state.loadAbort && state.loading) state.cancelled += api.pending(String(state.generation));
    state.loadAbort?.abort();
    state.loadAbort = new AbortController();
    state.refreshLoad = state.pendingRefresh === true;
    state.pendingRefresh = false;
  }
  if (!resume) { resetData(); void loadBudget(); }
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

  // Order: the newest month beside the purchase-order lines, then the rest of the selected year; as soon as the PO
  // lines are in, the open POs' documents (hard commitments) are read beside the month pages, one batch at a time;
  // then the KPI headers; then the prior year for comparisons; then any remaining headers and bill documents. The KPIs
  // never wait for the prior year, which is read only on request. As before, at most two requests (pages, headers or a
  // document batch) are in flight.
  let priorPages = 0;
  const nextJob = () => {
    if (state.pendingIds.size >= 100) return { type: 'vendors', ids: takeIds() };
    const room = loadedLines() < cap;
    if (!state.docLoad.busy && poChains().every(c => c.done)) { const ids = documentIds({ poOnly: true }).slice(0, DOC_BATCH); if (ids.length) return { type: 'documents', ids }; }
    const k = room ? kpiChains().find(x => !x.done && !x.busy) : null;
    if (k) return { type: 'page', chain: k };
    const kpiBusy = kpiChains().some(x => x.busy);
    // The KPI rows' headers are flushed once, before the prior year starts; after that headers go in batches of 100
    // (or when no chain is busy), so prior-year pages do not each trigger a small header request.
    if (state.pendingIds.size && !kpiBusy && !state.priorStarted) return { type: 'vendors', ids: takeIds() };
    if (!state.docLoad.busy && !kpiBusy) { const ids = documentIds().slice(0, DOC_BATCH); if (ids.length) return { type: 'documents', ids }; }
    const p = room && priorWanted() ? state.chunks.prior.find(x => !x.done && !x.busy) : null;
    if (p) { state.priorStarted = true; priorPages += 1; return { type: 'page', chain: p }; }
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
          c.rows.push(...page.rows);
          queueVendorIds(page.rows);
          if (Number.isFinite(page.total)) c.total = page.total;
          c.loaded += page.rows.length;
          c.cursor = page.nextCursor;
          c.done = !page.hasMore;
          if (c.done && closedChain(c)) lineCache.set(chainKey(c), { rows: c.rows, total: c.total });
        }
      } catch (error) {
        if (generation !== state.generation || isAbort(error)) return;
        state.failures += 1;
        state.error = error;
        if (job.type === 'vendors') for (const id of job.ids) if (state.vendors.get(id) === null) { state.vendors.delete(id); state.pendingIds.add(id); }
        return;
      }
      if (!state.kpiReadyAt && kpiSourcesIn()) state.kpiReadyAt = Date.now();
      updateProgress();
      scheduleRender();
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (generation !== state.generation) return;
  if (!state.kpiReadyAt && kpiSourcesIn()) state.kpiReadyAt = Date.now();
  // The prior year was requested as this load's workers finished: it is read now, in the same bounded way.
  if (!state.error && priorWanted() && !priorPages && state.chunks.prior.some(c => !c.done)) { void load({ resume: true }); return; }

  state.loading = false;
  document.body.classList.remove('is-loading');
  $('refresh').disabled = false;
  const incomplete = chainOrder().some(c => !c.done) || state.pendingIds.size > 0 || documentIds().length > 0;
  state.vendorLoad.done = !incomplete;
  $('more').hidden = !incomplete;
  updateProgress();
  render();
  if (state.error) setLoadStatus(state.error.message + (loadedLines() ? ' Lines already loaded are shown; “Load more” retries the rest.' : ''), true);
  else if (incomplete) setLoadStatus(`Loaded ${num(loadedLines())} lines (up to ${num(MAX_LINES)} per load). Figures are partial: use “Load more”.`, true);
  else setLoadStatus(`Live middleware data loaded: ${num(state.rows.length)} lines on the ${num(itAccountIds().length)} natural accounts in scope for ${fyLabel(state.fy)}, ${priorWanted() || state.chunks.prior.every(c => c.done) ? `${num(state.priorRows.length)} for the prior year` : 'prior-year comparison not loaded (read on request)'}, ${num(state.poRows.length)} purchase-order lines and settlement fields of ${num(state.docLoad.loaded)} open documents${state.docLoad.failed ? ` (${num(state.docLoad.failed)} unavailable)` : ''}${state.cachedChains ? `; ${num(state.cachedChains)} closed month chain(s) reused from this session, not read again` : ''}${kpiTiming()}.`);
  // Documents that still failed (e.g. HTTP 502 after the server's retries) are asked once more, one at a time, after a pause.
  if (!state.error && [...state.documents.values()].some(d => d.error)) void retryFailedDocuments({ auto: true, generation });
}
const kpiTiming = () => (state.kpiReadyAt && state.loadStartedAt ? `; executive KPI sources in after ${Math.max(1, Math.round((state.kpiReadyAt - state.loadStartedAt) / 1000))} s` : '');
/**
 * Asks the middleware again (read-only GET), one document per request, for documents whose settlement or unbilled
 * fields could not be read. Automatically once after a load (after a pause, so the middleware is not under load), and
 * on request (Retry). A document that still fails keeps its error and attempt count.
 */
async function retryFailedDocuments({ auto = false, generation = state.generation, onProgress = () => {} } = {}) {
  if (auto) await sleep(4000);
  if (generation !== state.generation || state.loading) return 0;
  const failed = [...state.documents.values()].filter(d => d.error).map(d => String(d.transactionId));
  for (const [i, id] of failed.entries()) {
    if (generation !== state.generation) return i;
    state.documents.delete(id);
    state.docRetries.set(id, DOC_RETRIES); // this pass is the last: a failure is kept with its error, not queued again
    state.docLoad.failed = Math.max(0, state.docLoad.failed - 1);
    await documentJob([id]);
    onProgress(i + 1, failed.length);
    render();
  }
  const still = [...state.documents.values()].filter(d => d.error).length;
  if (failed.length) setStatus(still ? `${num(still)} of ${num(failed.length)} document(s) still unreadable after another attempt (shown with the middleware error; open POs among them are bounded by their open lines).` : `All ${num(failed.length)} previously unreadable document(s) read on another attempt.`, Boolean(still));
  return failed.length;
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
  const reuse = [state.serverCacheHits ? `${num(state.serverCacheHits)} answered from the server's few-minute memory copy, read at the time shown; Refresh reads again` : null,
    state.dedupedRequests ? `${num(state.dedupedRequests)} duplicate request(s) shared` : null, state.cancelled ? `${num(state.cancelled)} request(s) of an abandoned load cancelled` : null].filter(Boolean);
  $('source').textContent = state.requests
    ? `Source: ${num(state.requests)} read-only GET requests via this server (${num(state.retries)} retried${reuse.length ? '; ' + reuse.join('; ') : ''}) · earliest response ${dateTime(state.firstFetchedAt)} · last response ${dateTime(state.lastFetchedAt)} · financial records held in this browser tab only (the browser keeps only natural-account discovery: account names and line counts per month).`
    : '';
}
/**
 * Every form on this page is handled by script and sends its data with the authenticated request helpers; none may
 * submit natively (the Content Security Policy has form-action 'none'). This listener runs before any form's own and
 * stops a native submission even if a form's handler fails.
 */
document.addEventListener('submit', event => event.preventDefault(), true);
/** The browser–server interface this page expects; the server reports its own in /api/meta (DASHBOARD_API_VERSION). */
const SERVER_API_VERSION = 2;
/** Tells the user to restart a dashboard server whose code is older (or newer) than the page it serves. */
function showServerVersion(meta) {
  const notice = $('server-notice');
  const ok = meta?.apiVersion === SERVER_API_VERSION;
  notice.hidden = ok;
  notice.textContent = ok ? '' : `The dashboard server is running ${meta?.apiVersion ? `interface version ${meta.apiVersion}` : 'older code'}, while this page expects version ${SERVER_API_VERSION}: it was not restarted after an update. Some requests can fail (HTTP 404) until it is. Restart it: stop the dashboard server and run npm run dashboard again, then reload this page.`;
}
function setStatus(text, warn = false) {
  $('status').textContent = text;
  $('status').classList.toggle('warn', warn);
}
/** The outcome of the last load, shown again once background account discovery has finished. */
function setLoadStatus(text, warn = false) {
  state.loadStatus = { text, warn };
  setStatus(text, warn);
}

// ---------- rendering ----------
let renderTimer = null, lastRender = 0;
// While the KPI sources load, the page redraws at most every 0.9 s; once they are in (only the prior-year comparison
// and remaining documents are loading), every 2.5 s, so redrawing does not hold up the browser.
function scheduleRender() {
  if (renderTimer) return;
  const every = state.loading && state.kpiReadyAt ? 2500 : 900;
  renderTimer = setTimeout(() => { renderTimer = null; lastRender = performance.now(); render(); }, Math.max(0, every - (performance.now() - lastRender)));
}

/** All GL lines of one transaction (every account, paged) and its header. Cached for the session. */
/**
 * Data Health → Lines without a CAD equivalent: reads every GL line of the affected transactions (read-only GET,
 * up to 100 transactions a request, 1,000-line pages) and keeps only counts and line numbers per transaction, so the
 * cause can be shown (CAD present on other lines of the same transaction, or on none). Nothing is converted.
 */
async function checkMissingCad(onProgress = () => {}) {
  if (state.cadDiagnosis?.busy) return;
  const missing = (view?.actualRows ?? []).filter(r => itCad(r) === null);
  const ids = [...new Set(missing.map(r => String(r.transactionId)))].filter(id => /^\d{1,12}$/.test(id));
  const known = state.cadDiagnosis?.known ?? new Map();
  state.cadDiagnosis = { busy: true, known, requests: 0, checkedAt: state.cadDiagnosis?.checkedAt ?? null, error: null };
  render();
  const lines = [];
  let error = null;
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100).join(',');
      let cursor = null, pages = 0;
      do {
        const params = { limit: PAGE_SIZE, transactionId: chunk };
        if (cursor) params.cursor = cursor;
        const page = await getJson('/api/lines', params);
        noteRequest(page.source);
        state.cadDiagnosis.requests += 1;
        if (!Array.isArray(page.rows)) throw new Error('Invalid response: no lines returned.');
        // Only what the diagnosis needs; the lines themselves are not kept.
        for (const l of page.rows) lines.push({ transactionId: l.transactionId, lineSequence: l.lineSequence, glPosting: l.glPosting, voided: l.voided, amount: l.amount, baseCurrency: l.baseCurrency, cadAmount: l.cadAmount });
        cursor = page.hasMore ? page.nextCursor : null;
        pages += 1;
        onProgress(`Read ${lines.length} lines of ${Math.min(i + 100, ids.length)} of ${ids.length} transactions…`);
      } while (cursor && pages < 40);
      if (cursor) { error = 'More than 40 pages of lines for one group of transactions; the rest was not read.'; break; }
    }
  } catch (e) { error = e.message; }
  const diag = diagnoseMissingCad(missing, lines, { headers: state.vendors, error });
  state.cadDiagnosis = { busy: false, known: diagnosisMemory(diag, known), requests: state.cadDiagnosis.requests, checkedAt: new Date().toISOString(), error };
  render();
  return diag;
}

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
  openReport: spec => openReport(ctx, { module: ROUTES[state.route]?.label ?? TAB_LABEL[state.tab], ...spec }),
  openDetails: spec => ctx.openReport(spec),
  /**
   * The budget report model behind a budget figure: 'annual' = the full-year approved budget against actuals of the
   * fiscal year to date (the Budget Report page's model); 'period' = the selected period's own budget lines.
   */
  budgetReport: (basis, scope = null) => (basis === 'period'
    ? budgetReport(view, { result: view.budget, total: view.payments?.position?.budget, basis: 'period', poRows: state.poRows, documents: state.documents, vendors: state.vendors, filters: state.filters, poLoaded: view.payments?.poLoaded })
    // An HQ / Consolidated budget figure (budget-scope.mjs) opens the consolidated report: All subsidiaries, same year and filters.
    : scope === 'consolidated' ? consolidatedReportOf(ctx) ?? budgetReportOf(ctx) : budgetReportOf(ctx)),
  openTransaction: row => ctx.openReport({ kind: 'transaction', transactionId: String(row.transactionId), label: `${row.tranId ?? 'Transaction'} · ${recordLabel(row.recordType)}` }),
  fetchTransaction,
  loadDocuments,
  /** Asks the middleware again (read-only GET, one document per request) for documents that could not be read. */
  retryDocuments: (onProgress = () => {}) => retryFailedDocuments({ onProgress }),
  /** Reads all lines of the transactions behind the lines without a CAD equivalent and classifies the gap (counts only). */
  checkMissingCad: (onProgress = () => {}) => checkMissingCad(onProgress),
  cadDiagnosis: () => state.cadDiagnosis,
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
  // Natural account scope and discovery (Data Health and the scope chooser).
  directory: () => state.directory,
  coverage: () => coverageOf(),
  scopeCandidates: () => scopeCandidates(state.directory),
  discoveryBusy: () => state.discovery.busy,
  chooseScope: root => { if (!applyScope(root)) return; void load({ resume: false }); void discoverRemaining(); render(); },
  /** Reads more months for natural accounts (e.g. of a past year), then adds any new scope accounts. */
  discoverMonths: async (months, { refresh = false } = {}) => {
    try { await discoverAccounts(months, { refresh }); } catch (error) { setStatus('Account discovery failed: ' + error.message, true); }
    if (IT_MAPPING.parent) extendScope(); else { applyScope(); render(); }
  },
  fiscalYearMonths: fy => fyMonthsToDate(fy),
  // Years in the source (Data Health → Years): the listing, each year's count, and retries.
  years: () => yearList().map(y => ({ ...y, count: state.yearCounts.get(yearKey(y.fy)) ?? null })),
  yearsState: () => ({ busy: state.periodsBusy, error: state.periodsError, fetchedAt: state.periods?.fetchedAt ?? null, oldestFy: state.periods?.oldestFy ?? null, basis: FISCAL }),
  retryYears: async () => {
    if (!state.periods) await discoverPeriods();
    for (const [k, v] of state.yearCounts) if (v.state === 'error') state.yearCounts.delete(k);
    void countYears(discoveryRun, { retry: true });
  },
  /** Reads each listed year's GL line count (on request; closed years are kept by the server for days). */
  countYears: () => { void countYears(discoveryRun, { retry: true }); },
  // Approved budget source (Data Health) and the budget version, when the source holds several.
  budgetSource: () => state.budget,
  budgetVersion: () => state.budgetVersion,
  // Administration → Financial Configuration: the mappings and their history (from this server), the signed-in Finance
  // user, and what the page needs from the data already loaded (no request of its own to the middleware).
  ownership: () => state.ownership,
  reloadOwnership: () => loadOwnership(),
  financeStatus: () => pilotIndicator(state.meta, state.ownership),
  financeUser: () => (state.financeUser ? { name: state.financeUser.name, roles: [...state.financeUser.roles] } : null),
  financeSignIn: async token => {
    const response = await fetch('/api/finance-config/session', { headers: { Authorization: 'Bearer ' + state.token, 'X-Finance-Token': token, Accept: 'application/json' }, cache: 'no-store' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new HttpError(body.error || `Sign-in failed (HTTP ${response.status}).`, response.status, body);
    state.financeUser = { name: body.name, roles: body.roles, token };
    render();
    return ctx.financeUser();
  },
  financeSignOut: () => { state.financeUser = null; render(); },
  /** One change (propose, approve, reject, withdraw, revoke) as the signed-in Finance user; the answer carries the new state. */
  financeChange: async (path, body) => {
    if (!state.financeUser) throw new HttpError('Sign in as a Finance user first.', 401);
    const response = await fetch(path, { method: 'POST', headers: { Authorization: 'Bearer ' + state.token, 'X-Finance-Token': state.financeUser.token, 'Content-Type': 'application/json', Accept: 'application/json' }, cache: 'no-store', body: JSON.stringify(body ?? {}) });
    const answer = await response.json().catch(() => ({}));
    if (response.status === 401 && /Finance token/.test(answer.error ?? '')) state.financeUser = null;
    if (!response.ok) throw new HttpError(answer.error || `The change was not accepted (HTTP ${response.status}).`, response.status, answer);
    state.ownership = { loading: false, error: null, configured: answer.configured, reason: answer.reason, pilot: answer.pilot, integrity: answer.integrity, rules: answer.rules, history: answer.history };
    state.ownershipVersion += 1;
    renderPilotIndicator();
    render();
    return answer.rule;
  },
  /** The selected fiscal year, the budget lines read for it, the scope's natural accounts and the entities seen. */
  financeData: () => {
    const { from, to } = fiscalRange(state.fy);
    const b = state.budget;
    const accounts = view?.mapping?.accounts ?? itAccounts(IT_MAPPING);
    const entities = [...new Set([...state.rows, ...state.poRows, ...(b?.rows ?? [])].map(r => r.subsidiary).filter(Boolean))].sort();
    const full = view ? periodRange(state.fy, 'full', TODAY) : null;
    // The NetSuite-derived mapping of the whole budget (no Finance mapping applied), shown for comparison only.
    const netsuite = b?.state === 'ok' && full && view ? budgetFor(b, { accounts, range: full, filters: {}, version: state.budgetVersion, root: view.mapping.parent, entities: entityEvidence(view.mapping), ownership: null }) : null;
    return { fy: { label: fyLabel(state.fy), from, to }, fyNumber: state.fy, budget: b, accounts, entities, netsuite, version: state.budgetVersion };
  },
  setBudgetVersion: version => { state.budgetVersion = version || null; render(); },
  // Explicit navigation from a different-entity budget reference. This does not allocate a HQ budget
  // to the selected subsidiary: it switches to the source's all-subsidiaries reporting basis.
  showBudgetHoldingEntity: () => {
    state.filters = { ...state.filters, subsidiary: '', currency: '', project: '', region: '', source: '', search: '' };
    state.explorer.page = 0;
    if (location.hash === '#budgetreport') render();
    else location.hash = '#budgetreport';
  },
  /** Chooses a reporting period of the selected year (e.g. the full fiscal year that contains an annual budget). */
  /** Sets one filter (e.g. clears the entity filter to compare the budget on its own scope) and redraws. */
  setFilter: (key, value) => { if (!(key in state.filters)) return; state.filters[key] = String(value ?? ''); state.explorer.page = 0; render(); },
  setPeriod: period => { if (!periodOptions(state.fy, FISCAL.startMonth).some(([k]) => k === period)) return; state.period = period; state.explorer.page = 0; render(); },
  yearChecks: () => [...state.yearChecks.values()].sort((a, b) => b.fy - a.fy || a.startMonth - b.startMonth),
  /** Loads each listed year since the NetSuite cutover in turn (closed months come from the session cache), so each is reconciled. */
  reconcileAllYears: async (onProgress = () => {}) => {
    const back = state.fy;
    const years = fiscalYears().filter(fy => fy >= fiscalYearOf(DATA_START));
    for (const [i, fy] of years.entries()) {
      onProgress(i, years.length, fy);
      if (state.fy !== fy) { state.fy = fy; state.period = 'ytd'; fillFy(); void load({ resume: false }); void discoverRemaining(); }
      await sleep(300);
      while (state.connected && (state.loading || state.budget?.state === 'loading')) await sleep(1000);
      render();
      if (state.error) break; // a failed load is reported; the remaining years are not forced
    }
    if (state.fy !== back) ctx.selectYear(back);
    onProgress(years.length, years.length, null);
  },
  selectYear: fy => { if (fy === state.fy) return; state.fy = fy; state.period = 'ytd'; fillFy(); void load({ resume: false }); void discoverRemaining(); render(); },
  /**
   * Reads the prior fiscal year for comparisons, on request: after the selected year's pages (a load in progress picks
   * it up next), with the same two requests at most in flight. Months already read this session are not read again.
   */
  loadPrior: () => {
    if (priorWanted() || !state.connected) return;
    state.priorWantedFor = priorKeyNow();
    if (!state.loading && state.chunks.prior.some(c => !c.done)) void load({ resume: true });
    updateProgress();
    render();
  },
  exportLedger: rows => downloadCsv(`ni-mit-it-ledger-${TODAY}.csv`, LEDGER_HEADERS, rows.map(ledgerCsvRow)),
  exportAction: action => runExport(action),
  routeLabel: id => ROUTES[id]?.label ?? id
};

const viewInput = ({ filters = state.filters, period = state.period } = {}) => ({
  rows: state.rows, priorRows: state.priorRows, poRows: state.poRows, vendors: state.vendors, filters,
  fy: state.fy, period, today: TODAY,
  load: {
    current: state.chunks.current, prior: state.chunks.prior,
    po: (() => { const pos = [state.po, ...(state.poExtra ?? [])].filter(Boolean); return { done: pos.every(c => c.done), total: pos.every(c => Number.isFinite(c.total)) ? pos.reduce((t, c) => t + c.total, 0) : null, loaded: pos.reduce((t, c) => t + c.loaded, 0) }; })(),
    priorRequested: priorWanted(),
    vendors: { ...state.vendorLoad, done: state.vendorLoad.done || (!state.loading && !state.pendingIds.size && chainOrder().every(c => c.done)) },
    requests: state.requests, retries: state.retries, failures: state.failures, firstFetchedAt: state.firstFetchedAt, lastFetchedAt: state.lastFetchedAt,
    error: state.error && !state.loading ? state.error.message : null
  },
  sources: state.sources, coverage: coverageOf(), discovery: { ...state.discovery, months: [...state.directory.months.values()], accounts: state.directory.accounts.size, periods: state.periods }
});
/**
 * Once the selected year's lines, purchase orders and budget have loaded, its measures are reconciled for the whole
 * scope (full year, no filters) and kept for the session, so every year loaded can be compared in Data Health.
 */
let yearCheckSig = '';
function noteYearCheck() {
  if (state.loading || !IT_MAPPING.parent || chainOrder().some(c => !c.done) || state.budget?.state === 'loading') return;
  const sig = [FISCAL.startMonth, state.fy, state.rows.length, state.priorRows.length, state.poRows.length, state.documents.size, state.vendors.size, state.budget?.key, state.budget?.state, state.budgetVersion, itAccountIds().join(','), state.ownershipVersion].join('|');
  if (sig === yearCheckSig) return;
  yearCheckSig = sig;
  const filters = blankFilters();
  const full = buildItView(viewInput({ filters, period: 'full' }));
  const payments = paymentPosition(full, { headers: state.vendors, documents: state.documents, poRows: state.poRows, filters, budget: budgetOfView(full, filters) });
  const check = reconcileYear(full, payments, { basis: FISCAL, budgetResult: full.budget });
  state.yearChecks.set(check.key, check);
}

let lastPriorState = '';
// ---------- annual budget basis ----------
/**
 * The full fiscal year, for the annual budget: the selected year's approved budget (NetSuite holds it as one full-year
 * amount per natural account) against the actuals posted in the fiscal year to date and the open purchase orders, with
 * the filters in force. It is the Full fiscal year view itself (same lines, same rules), kept while nothing it depends on
 * changes. Never a phased or pro-rated budget.
 */
const annualMemo = new Map(); // filters → { sig, full }: the filters in force, and the same without the entity filter
function fullYearView(filters = state.filters) {
  const key = JSON.stringify(filters);
  const sig = [FISCAL.startMonth, state.fy, TODAY, state.requests, state.loading, state.rows.length, state.poRows.length, state.documents.size, state.vendors.size,
    chainOrder().filter(c => c.done).length, state.budget?.key, state.budget?.state, state.budget?.complete, state.budget?.fetchedAt, state.budgetVersion,
    key, IT_MAPPING.parent, itAccountIds().join(','), state.sources?.budget?.httpStatus ?? '', state.ownershipVersion].join('|');
  const memo = annualMemo.get(key);
  if (memo?.sig === sig && memo.full) return memo.full;
  const full = buildItView(viewInput({ filters, period: 'full' }));
  applyPayments(full, paymentPosition(full, { headers: state.vendors, documents: state.documents, poRows: state.poRows, filters, budget: budgetOfView(full, filters) }));
  if (annualMemo.size > 4) annualMemo.clear();
  annualMemo.set(key, { sig, full });
  return full;
}
/**
 * With an entity filter whose budget is held at another entity and is not verified as that entity's alone, the budget's
 * own scope: the same full fiscal year without the entity filter (the budget counted once, against every entity it
 * covers). Shown beside the entity's N/A, labelled as the consolidated comparison; never as the entity's own figure.
 */
function consolidatedOf(full) {
  // Not allocated to the entity (not-applicable, finance-blocked), or the entity is the only holder with no IT postings
  // or open POs of its own (own + holderOnly): its own Budget Available is N/A, the consolidated one is not.
  const m = full?.budget?.entity, holderOnly = m?.state === 'own' && m.holderOnly === true;
  if (!state.filters.subsidiary || !(['not-applicable', 'finance-blocked'].includes(m?.state) || holderOnly)) return null;
  const filters = { ...state.filters, subsidiary: '' };
  const all = fullYearView(filters);
  const pos = all.payments.position;
  // view, payments and filters: the consolidated scope itself, for the HQ / Consolidated columns of the Natural Account
  // Financial Summary and the Budget Report (views.mjs), on the same fiscal year, natural accounts and filters.
  return typeof pos.budget === 'number' ? { budget: pos.budget, available: pos.available, availablePct: pos.availablePct, remaining: pos.remaining, totalForecast: pos.totalForecast,
    label: all.budget?.entity?.label ?? null, entities: all.budget?.entity?.entities ?? null, holders: all.budget?.entity?.holders ?? null,
    entity: state.filters.subsidiary, holderOnly, view: all, payments: all.payments, filters } : null;
}
/**
 * The budget basis of the view. The period's own budget when NetSuite states one for it exactly (the full fiscal year, or
 * phased lines). Otherwise, when the period runs from the first day of the fiscal year to date (Year to date), its
 * actuals are the fiscal year's actuals to date, so the budget figures are the full-year budget's, on the annual basis
 * and labelled so. Any other period (a quarter, a month) keeps its budget N/A: an annual budget is never phased.
 */
function budgetBasisOf(v, periodBudget) {
  // While the budget is not read yet (loading, or refused), the full year has nothing to add when its window is the
  // period's (Year to date of the current year): the period view stands for it and the full-year view is not built.
  const settled = state.budget?.state === 'ok';
  const fullRange = v.range.period === 'full' ? v.range : periodRange(state.fy, 'full', TODAY);
  if (v.range.period === 'full' || (!settled && fullRange.from === v.range.from && fullRange.to === v.range.to)) return { full: null, sameWindow: true, basis: 'period', budget: periodBudget };
  const full = fullYearView();
  const sameWindow = !full || (full.range.from === v.range.from && full.range.to === v.range.to);
  const annualBudget = full ? full.payments.position.budget : periodBudget;
  const useAnnual = Boolean(full) && sameWindow && typeof periodBudget !== 'number' && !periodBudget?.loading && typeof annualBudget === 'number';
  return { full, sameWindow, basis: useAnnual ? 'annual' : 'period', budget: useAnnual ? annualBudget : periodBudget };
}
function render({ keepFocus } = {}) {
  if (!state.connected) return;
  view = buildItView(viewInput());
  const periodBudget = budgetOfView(view);
  const b = budgetBasisOf(view, periodBudget);
  if (b.basis === 'annual') view.budget = b.full.budget; // the full year's matched lines, per natural account
  view.budgetBasis = b.basis;
  view.periodBudget = periodBudget;
  applyPayments(view, paymentPosition(view, { headers: state.vendors, documents: state.documents, poRows: state.poRows, filters: state.filters, planning: planningTotal(ctx), budget: b.budget, basis: b.basis }));
  const full = b.full ?? view;
  view.annual = { view: full, sameWindow: b.sameWindow, basis: b.basis, fy: full.fy, from: full.range.from, to: full.range.nominalTo, actualsTo: full.range.to,
    budget: full.payments.position.budget, result: full.budget, position: full.payments.position, payments: full.payments, actual: full.actual.cad,
    consolidated: consolidatedOf(b.full ?? (view.range.period === 'full' ? view : null)) };
  view.alerts = resolveBudgetAlerts(view); // the over-budget alert follows the KPI cards' budget scope
  noteYearCheck();
  // The prior-year comparison state (not loaded, loading, available, unavailable) is on the page for styling and
  // tests; an open report follows it when it changes.
  const priorState = `${view.priorFy.state}|${view.prior.state}`;
  document.body.dataset.prior = view.priorFy.state;
  if (priorState !== lastPriorState) { lastPriorState = priorState; refreshReport(); }
  renderHeader();
  populateOptions();
  const section = $('tab-' + state.tab);
  hideTip();
  layoutFns = [];
  const y = scrollY;
  // Without a natural account scope nothing can be reported: every view asks for the NetSuite parent first.
  // Financial Configuration does not need the scope to show the mappings and their history.
  try { if (!IT_MAPPING.parent && state.tab !== 'finconfig') RENDERERS.scope(section, ctx); else RENDERERS[state.tab](section, ctx); } catch (error) {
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
  renderPilotIndicator();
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
  fillSelect($('f-account'), accounts.map(a => [a.number, a.label]), state.filters.account, 'All natural accounts in scope');
  fillSelect($('f-project'), distinct(rows, r => r.project ?? '(none)').map(v => [v, v === '(none)' ? 'No project' : v]), state.filters.project, 'All projects');
  fillSelect($('f-region'), distinct(rows, r => r.region ?? '(none)').map(v => [v, v === '(none)' ? 'No region' : v]), state.filters.region, 'All regions');
  fillSelect($('f-source'), distinct(rows, r => r.recordType ?? 'other').map(v => [v, v]), state.filters.source, 'All source documents');
  $('f-search').value = state.filters.search;
  fillScope();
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
// Years as the source lists them (years with GL lines; before the NetSuite cutover they hold migration lines only).
// Until the listing answers, or if it fails, the years since the cutover are offered and marked as not verified.
const fiscalYears = () => yearList().map(y => y.fy);
function yearOptionLabel(y) {
  const count = state.yearCounts.get(yearKey(y.fy));
  const notes = [];
  if (!y.verified && state.connected) notes.push(state.periodsBusy ? 'listing…' : 'not verified');
  else if (y.to && y.to < DATA_START) notes.push('before NetSuite cutover');
  if (count?.state === 'ok' && count.lines === 0) notes.push('no GL lines');
  if (count?.state === 'error') notes.push('line count unavailable');
  return fyLabel(y.fy) + (notes.length ? ` (${notes.join(', ')})` : '');
}
function fillFy() {
  const years = yearList();
  if (!years.some(y => y.fy === state.fy)) years.unshift({ fy: state.fy, verified: false }); // a saved or chosen year stays visible
  fillFixed($('f-fy'), years.map(y => [String(y.fy), yearOptionLabel(y)]), String(state.fy));
  $('f-fy-label').textContent = FISCAL.startMonth === 1 ? 'Calendar year' : 'Fiscal year';
  $('f-basis').value = FISCAL.key;
}
function fillScope() {
  const candidates = scopeCandidates(state.directory);
  fillSelect($('f-scope'), candidates.map(c => [c.path, `${c.path} (${c.accounts} account${c.accounts === 1 ? '' : 's'})`]), IT_MAPPING.parent ?? '', state.directory.accounts.size ? 'Choose a NetSuite parent…' : 'Discovering…');
}

function bindFilters() {
  $('f-fy').addEventListener('change', () => { state.fy = Number($('f-fy').value); state.period = 'ytd'; void load({ resume: false }); void discoverRemaining(); render(); });
  $('f-basis').addEventListener('change', () => setBasis($('f-basis').value));
  $('f-scope').addEventListener('change', () => { if ($('f-scope').value) ctx.chooseScope($('f-scope').value); });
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

/**
 * Switches between the April–March fiscal year and the January–December calendar year. Months already read are
 * reused from the session's line cache; the years of the new basis are listed by the source.
 */
function setBasis(key, { fy = null } = {}) {
  if (!YEAR_BASES[key] || key === FISCAL.key) return;
  setYearBasis(key);
  try { localStorage.setItem(BASIS_KEY, key); } catch { /* setting kept for this tab only */ }
  state.fy = fy ?? currentFy();
  state.period = 'ytd';
  state.periods = state.periodsByBasis.get(FISCAL.startMonth) ?? null;
  state.periodsError = null;
  fillFy();
  if (!state.connected) return;
  if (!state.periods) void discoverPeriods();
  void load({ resume: false });
  void discoverRemaining();
  render();
}

// ---------- navigation ----------
function setTabFromHash() {
  const id = location.hash.slice(1);
  state.route = ROUTES[id] ? id : 'overview';
  const route = ROUTES[state.route];
  const changedTab = state.tab !== route.tab;
  state.tab = route.tab;
  for (const t of TABS) $('tab-' + t).hidden = t !== state.tab;
  const navId = route.nav ?? state.route;
  for (const link of document.querySelectorAll('.side-nav [data-route]')) {
    if (link.dataset.route === navId) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
  $('page-title').textContent = route.label;
  $('page-sub').textContent = route.sub ?? '';
  const views = SUBVIEWS[state.route] ?? [];
  $('subnav').replaceChildren(...views.map(v => el('a', { href: '#' + v, 'data-tab': v, 'aria-current': v === state.route ? 'page' : null, text: ROUTES[v].label })));
  if (state.tab !== 'transactions') state.explorer.lineKeys = null;
  document.body.classList.remove('nav-open');
  syncNav();
  // Switching between the Budget entries only scrolls: the module is drawn again only when the module changes.
  if (changedTab || !route.anchor) render();
  if (route.anchor) requestAnimationFrame(() => { const target = $(route.anchor); if (target) { target.scrollIntoView({ block: 'start' }); target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); } });
  else { if (changedTab) scrollTo(0, 0); $('main').focus({ preventScroll: true }); }
}
// The sidebar collapses to an icon rail (remembered in this browser); on narrow screens it is a menu that opens.
const isNarrow = () => matchMedia('(max-width: 900px)').matches;
function syncNav() {
  const open = isNarrow() ? document.body.classList.contains('nav-open') : !document.body.classList.contains('nav-collapsed');
  $('nav-toggle').setAttribute('aria-expanded', String(open));
  const text = isNarrow() ? (open ? 'Close the menu' : 'Open the menu') : (open ? 'Collapse the menu' : 'Expand the menu');
  $('nav-toggle').title = text;
  $('nav-toggle-text').textContent = text;
}
function bindNav() {
  // Collapsed when chosen earlier in this browser, or by default on tablet widths (more room for the figures).
  let saved = null;
  try { saved = localStorage.getItem(NAV_KEY); } catch { /* setting unavailable */ }
  if (saved === 'collapsed' || (!saved && innerWidth <= 1180)) document.body.classList.add('nav-collapsed');
  const sync = syncNav;
  $('nav-toggle').addEventListener('click', () => {
    if (isNarrow()) document.body.classList.toggle('nav-open');
    else {
      const collapsed = document.body.classList.toggle('nav-collapsed');
      try { localStorage.setItem(NAV_KEY, collapsed ? 'collapsed' : 'expanded'); } catch { /* kept for this tab */ }
      requestAnimationFrame(() => { for (const fn of layoutFns) fn(); }); // charts take the new width
    }
    sync();
  });
  matchMedia('(max-width: 900px)').addEventListener('change', () => { document.body.classList.remove('nav-open'); sync(); });
  sync();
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
    runExport(action);
  });
}
/** Exports offered on Reports & Export: the same functions as the Export menu. */
function runExport(action) {
  if (!view) return;
  if (action === 'ledger') ctx.exportLedger(view.inPeriod);
  // The figures of the cards as shown (views.mjs kpiExportRows: the shared budget resolution, HQ / Consolidated labelled).
  if (action === 'kpis') { const k = kpiExportRows(ctx); downloadCsv(`ni-mit-it-kpis-${TODAY}.csv`, k.headers, k.rows); }
  if (action === 'alerts') downloadCsv(`ni-mit-it-alerts-${TODAY}.csv`, ['Severity', 'Alert', 'Detail', 'Records'], view.alerts.map(a => [a.severity, a.title, a.detail, a.lineKeys.length]));
  if (action === 'print') print();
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
  const basis = v.basis ?? 'fiscal';
  if (basis !== FISCAL.key) setBasis(basis, { fy: v.fy ?? null });
  else if (v.fy && v.fy !== state.fy && fiscalYears().includes(v.fy)) { state.fy = v.fy; void load({ resume: false }); void discoverRemaining(); }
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
    all.push({ name, tab: state.route, basis: FISCAL.key, fy: state.fy, period: state.period, filters: state.filters });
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
  const tokenInput = $('token');
  const feedback = $('connect-feedback');
  const submit = $('connect-submit');
  const token = tokenInput.value.trim();
  feedback.hidden = true;
  feedback.textContent = '';
  if (!token) {
    feedback.textContent = 'Enter the private dashboard access token.';
    feedback.hidden = false;
    tokenInput.focus();
    return;
  }
  if (unsendable(token)) {
    feedback.textContent = UNSENDABLE_MESSAGE;
    feedback.hidden = false;
    tokenInput.focus();
    return;
  }
  submit.disabled = true;
  submit.textContent = 'Connecting…';
  state.token = token;
  setStatus('Checking access…');
  try {
    state.meta = await getJson('/api/meta');
    showServerVersion(state.meta);
  } catch (error) {
    state.token = '';
    // A token the dashboard checked and rejected: the check code of what was typed (worked out here, never sent)
    // can be compared with the one the server printed. A refusal in front of the dashboard says so instead.
    const message = error.kind === 'token' ? rejectedMessage(token, await checkCode(token).catch(() => null)) : error.message;
    feedback.textContent = message;
    feedback.hidden = false;
    setStatus(error.kind === 'token' ? 'The access token was not accepted.' : error.message, true);
    tokenInput.focus();
    return;
  } finally {
    submit.disabled = false;
    submit.replaceChildren('Connect ', Object.assign(document.createElement('span'), { textContent: '→' }));
  }
  state.connected = true;
  tokenInput.value = '';
  $('connect').hidden = true;
  document.body.classList.add('is-connected');
  $('user').textContent = state.meta.user ?? 'Access-token session';
  $('env').textContent = state.meta.environment ?? '—';
  void loadOwnership();
  getJson('/api/sources').then(sources => { state.sources = sources; render(); }).catch(() => {
    state.sources = { budget: { path: '/api/v1/budget', available: false, httpStatus: null, reason: 'Source check failed.' } };
  });
  // The remembered scope is applied (synchronously, at the start of start()) before the first render, so the
  // overview's KPI cards appear at once in their loading state instead of the scope chooser flashing first.
  const started = start();
  setTabFromHash();
  await started;
}
/**
 * Years and natural accounts from the source, then the scope's lines; the rest in the background.
 * When this browser remembers the scope and holds completed discovery months, the scope is applied at once and the
 * executive KPIs load immediately; the current and previous months are read again in the background afterwards.
 * Only a first visit (nothing stored) or Refresh waits for the current months to be discovered.
 */
async function start({ refresh = false } = {}) {
  if (refresh) {
    // Refresh reads everything again: the years, the current months' accounts and every line (no cached months).
    lineCache.clear();
    state.periodsByBasis.clear();
    state.yearCounts.clear();
  }
  // The load this starts reads every line, header and document again (not from the server's memory copy).
  state.pendingRefresh = refresh;
  // The years are listed at once (a quick request), so every year is selectable while the lines load.
  void discoverPeriods({ refresh });
  if (refresh) { void loadBudget({ refresh: true }); void loadOwnership(); }
  if (!refresh && hydrateDiscovery() && applyScope()) {
    setStatus(`Natural accounts reused from ${state.discovery.restored.months} month(s) discovered earlier in this browser (no amounts stored); loading the executive KPIs. The current months are checked again in the background.`);
    void load({ resume: false });
    void discoverRemaining();
    return;
  }
  try {
    const now = TODAY.slice(0, 7);
    // The latest complete month and the current month first: the accounts in use now.
    await discoverAccounts([now, monthShift(now, -1)].filter(m => refresh || !state.directory.months.get(m)?.complete || state.directory.months.get(m)?.stale), { refresh });
  } catch (error) {
    setStatus('Natural accounts could not be discovered: ' + error.message, true);
    render();
    return;
  }
  // The remembered parent is followed even if NetSuite renamed or moved it since (resolveRoot).
  if (!applyScope()) {
    setStatus('Choose the NetSuite parent account whose natural accounts this dashboard reports (Natural account scope).', true);
    render();
    void discoverRemaining(); // the rest of the year fills in the choices meanwhile
    return;
  }
  void load({ resume: false });
  void discoverRemaining();
}

// ---------- start ----------
// Connect is disabled in the page until this script has bound it, so pressing Enter before the page has loaded cannot
// submit the form natively (which the Content Security Policy, form-action 'none', would block). It is bound first,
// so login works even if a later start-up step fails; such a step is reported instead of stopping the page.
$('connect').addEventListener('submit', connect);
$('connect-submit').disabled = false;
$('connect-boot')?.remove();
for (const [part, step] of [['year list', fillFy], ['navigation', bindNav], ['filters', bindFilters], ['export', bindExport], ['saved views', bindSavedViews]]) {
  try { step(); } catch (error) {
    console.error(`Dashboard start-up: the ${part} did not start.`, error);
    setStatus(`Part of the dashboard (${part}) did not start: ${error?.message ?? error}. Reload the page; if this stays, report this message.`, true);
  }
}
$('more').addEventListener('click', () => { void load({ resume: true }); });
// Refresh re-reads the current month's accounts (new, renamed or moved accounts) and every scope line.
$('refresh').addEventListener('click', () => { void start({ refresh: true }); });
$('fullscreen').addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => {}); });
addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (isReportOpen() && !document.fullscreenElement) closeReport();
  closeMenus();
});
addEventListener('click', event => { if (!event.target.closest('.menu-wrap')) closeMenus(); });
addEventListener('hashchange', setTabFromHash);
document.querySelector('.shell').addEventListener('click', event => {
  const link = event.target.closest('[data-tab], [data-route]');
  if (link && !state.connected) { event.preventDefault(); setStatus('Connect first to open the modules.', true); }
});
$('today').textContent = formatDate(TODAY);
$('budget-note').textContent = 'Approved budgets come from the NetSuite budget lines (read-only budget:read) and are used only once read completely and reconciled; where they cannot be read, budget figures show N/A with the reason, never zero. No approved forecast source is available, so forecast figures show N/A.';
