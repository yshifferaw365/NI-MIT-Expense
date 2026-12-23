// IT Budget & Transaction Dashboard: pure, tested calculations over middleware lines held in memory.
// Rules:
// - Actuals are GL postings on the natural accounts in scope (all record types), so nothing is counted twice:
//   purchase orders and unapproved documents do not post, and payable/tax lines sit on other accounts.
// - Cross-currency totals use only the middleware's CAD equivalent, signed by the ledger (see itCad).
// - Anything that needs data the middleware does not provide is returned as na(reason), never as zero.
import { formatCad } from '../executive.mjs';
import { DATA_START, FISCAL, IT_MAPPING } from './mapping.mjs';
import { categoriesOf, describeAccount, isExpenseType, naturalAccountFields, resolveMapping, scopeEntry, scopeIndex } from './accounts.mjs';

export { formatCad };

/**
 * CAD equivalent of a line, signed by the ledger.
 * `amount` is debit − credit in the subsidiary's base currency (checked server-side on every posting line).
 * The middleware's `cadAmount` is unsigned on journal-entry credit lines (positive where the ledger amount is
 * negative), so only its magnitude is used and the sign always comes from `amount`. CAD-base lines use `amount`.
 * Returns null when no CAD equivalent is available: such lines are never converted here.
 */
export function itCad(row) {
  const amount = row?.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  if (row.baseCurrency === 'CAD') return amount;
  if (typeof row.cadAmount !== 'number' || !Number.isFinite(row.cadAmount)) return null;
  return amount === 0 ? 0 : Math.sign(amount) * Math.abs(row.cadAmount);
}
/** The middleware's cadAmount disagrees in sign with the ledger amount on this line. */
export const cadSignCorrected = row => typeof row?.cadAmount === 'number' && typeof row.amount === 'number' &&
  row.amount !== 0 && row.cadAmount !== 0 && Math.sign(row.cadAmount) !== Math.sign(row.amount);

export const NA_LABEL = 'N/A — Data Required';
export const na = (reason, needs = null) => Object.freeze({ na: true, reason, needs });
export const isNA = value => Boolean(value && typeof value === 'object' && value.na === true);

export const THRESHOLDS = Object.freeze({
  vendorShare: 0.2,       // one vendor's share of IT spend worth a review
  largeCad: 50_000,       // a single IT posting worth a note
  anomalyRatio: 0.5,      // month more than ±50% from its trailing three-month average
  yoyChange: 0.2,         // change against the same period last year worth a review
  pendingAgeDays: 30,     // IT document waiting for approval
  staleHours: 72          // newest modification seen in the loaded lines
});

export const BUDGET_NA = na('The middleware budget endpoint refuses the dashboard key (HTTP 403, missing scope budget:read). This is a source-access limitation, not a zero budget.',
  'The middleware owner grants the dashboard key the read-only budget:read scope, or Finance confirms another authoritative approved-budget source.');
/** A value that is still loading: shown as “Loading…”, never as zero or N/A. */
export const loadingValue = reason => Object.freeze({ na: true, loading: true, reason, needs: null });

// ---------- data states ----------
// Every figure carries one of five labels, so loading, partial, unavailable and failed data are never confused with
// each other or with a genuine zero:
//   Complete     every source record for the figure was read and reconciles (a zero is a complete zero);
//   Partial      some records are in, others are still to come or excluded (counted, never treated as zero);
//   Loading      nothing usable has arrived yet;
//   Unavailable  the source does not provide it or the dashboard key is not authorised (N/A — Data Required);
//   Error        a request failed after its retries, or a figure does not reconcile with its components.
export const STATES = Object.freeze({
  loading: { label: 'Loading', tone: 'info' },
  partial: { label: 'Partial', tone: 'warning' },
  unavailable: { label: 'Unavailable', tone: 'na' },
  zero: { label: 'Complete', tone: 'ok' },
  complete: { label: 'Complete', tone: 'ok' },
  error: { label: 'Error', tone: 'critical' }
});
export const STATE_LEGEND = Object.freeze([
  ['complete', 'Every source record was read and reconciles; a zero here is a real zero.'],
  ['partial', 'Some records are in, others are still loading or were excluded (counted, never treated as zero).'],
  ['loading', 'Nothing usable has arrived yet.'],
  ['unavailable', 'The middleware does not provide it, or the dashboard key is not authorised (N/A — Data Required).'],
  ['error', 'A request failed after its retries, or the figure does not reconcile with its components.']
]);
export const dataStatus = (state, text) => Object.freeze({ state, text, ...STATES[state] });
/** Data state of the live budget-source check: Unavailable when the key is not authorised or the source is absent, Error when the request failed. */
export const budgetSourceState = b => (!b ? 'loading' : b.available ? 'complete' : [401, 403, 404].includes(b.httpStatus) ? 'unavailable' : 'error');
/** Data state of the budget lines loaded for the view (GET /api/budget): Partial when some lines could not be read exactly. */
export const budgetLoadState = b => (!b || b.state === 'loading' ? 'loading' : b.state === 'error' ? budgetSourceState({ available: false, httpStatus: b.httpStatus }) : b.complete ? 'complete' : 'partial');
/** Status of the approved budget source from the live availability check. */
export function budgetStatus(sources = {}) {
  const b = sources.budget;
  if (!b) return dataStatus('loading', 'Checking the budget source…');
  if (b.httpStatus === 403) return dataStatus('unavailable', 'Budget endpoint answers HTTP 403: the key lacks budget:read.');
  if (b.available) return dataStatus('complete', `Budget endpoint readable (HTTP ${b.httpStatus ?? 200}, read-only budget:read). Approved figures come from its budget lines once read completely and reconciled.`);
  return dataStatus('unavailable', `Budget source unavailable: ${b.reason ?? 'no response'}`);
}
/**
 * Completeness and reconciliation of posted actuals: months loaded, loaded lines against the middleware's reported
 * totals, lines without a CAD equivalent, and (when given) the difference between components and the total.
 */
export function ledgerStatus(view, { componentDifference = null } = {}) {
  const h = view.health ?? {}, m = h.completeness ?? { loadedMonths: 0, months: 0 }, r = h.reconciliation ?? { checkedChains: 0, difference: 0 };
  const rowsIn = view.actualRows ?? [];
  if (!view.health) { // a view without load tracking (e.g. a synthetic scope): only the component check applies
    if (typeof componentDifference === 'number' && Math.abs(componentDifference) >= 0.01) return dataStatus('error', `Components differ from the total by ${formatCad(componentDifference)}.`);
    return rowsIn.length ? dataStatus('complete', 'Components reconcile to the total.') : dataStatus('zero', 'No posted IT lines in scope.');
  }
  if (!m.loadedMonths && !rowsIn.length) return dataStatus('loading', 'Loading ledger lines…');
  if (r.checkedChains && r.difference !== 0) return dataStatus('error', `Loaded lines differ from the middleware's reported totals by ${r.difference} line${Math.abs(r.difference) === 1 ? '' : 's'}.`);
  if (typeof componentDifference === 'number' && Math.abs(componentDifference) >= 0.01) return dataStatus('error', `Components differ from the total by ${formatCad(componentDifference)}.`);
  // A load that stopped on a failed request (after its retries) is an error, not merely partial: the reason is shown.
  if (!view.loadComplete && view.load?.error) return dataStatus('error', `Load stopped: ${view.load.error} ${m.loadedMonths} of ${m.months} months loaded; “Load more” retries the rest.`);
  if (!view.loadComplete) return dataStatus('partial', `${m.loadedMonths} of ${m.months} fiscal-year months loaded.`);
  const missing = view.actual?.missingCad ?? 0;
  if (missing) return dataStatus('partial', `All months loaded; ${missing} line${missing === 1 ? '' : 's'} without a CAD equivalent excluded (CAD impact N/A).`);
  if (!rowsIn.length || view.actual?.cad === 0) return dataStatus('zero', 'No posted IT lines in scope; every month is loaded.');
  return dataStatus('complete', r.checkedChains ? `All ${m.months} months loaded; line counts match the middleware's totals.` : `All ${m.months} months loaded.`);
}
export const FORECAST_NA = na('No approved forecast is available from the middleware.', 'Provide an approved IT forecast source.');
export const COST_CENTRE_NA = na('Cost centre is empty on every line returned by the middleware.', 'Populate cost centre in NetSuite or confirm the IT cost-centre list.');

// ---------- dates (UTC, string based) ----------
const DAY_MS = 86_400_000;
const pad = n => String(n).padStart(2, '0');
const toUtc = date => Date.parse(date + 'T00:00:00Z');
const fromUtc = ms => new Date(ms).toISOString().slice(0, 10);
export const monthOf = date => String(date).slice(0, 7);
export function addMonths(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
export function monthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  return fromUtc(Date.UTC(y, m, 0));
}
export const daysBetween = (a, b) => Math.round((toUtc(b) - toUtc(a)) / DAY_MS);
const minDate = (a, b) => (a < b ? a : b);
export function shiftYear(date, delta) {
  const [y, m, d] = date.split('-').map(Number);
  const last = Number(monthEnd(`${y + delta}-${pad(m)}`).slice(8));
  return `${y + delta}-${pad(m)}-${pad(Math.min(d, last))}`;
}
export const monthShort = month => new Date(month + '-01T00:00:00Z').toLocaleString('en-CA', { month: 'short', timeZone: 'UTC' });
export const monthLabel = month => new Date(month + '-01T00:00:00Z').toLocaleString('en-CA', { month: 'short', year: 'numeric', timeZone: 'UTC' });
export const monthLong = month => new Date(month + '-01T00:00:00Z').toLocaleString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
export const formatDate = date => (date ? new Date(date + 'T00:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—');

// ---------- fiscal calendar ----------
export function fiscalYearOf(date, startMonth = FISCAL.startMonth) {
  const [y, m] = date.split('-').map(Number);
  return m >= startMonth ? y : y - 1;
}
export function fiscalMonths(fy, startMonth = FISCAL.startMonth) {
  const first = `${fy}-${pad(startMonth)}`;
  return Array.from({ length: 12 }, (_, i) => addMonths(first, i));
}
export function fiscalRange(fy, startMonth = FISCAL.startMonth) {
  const months = fiscalMonths(fy, startMonth);
  return { from: months[0] + '-01', to: monthEnd(months[11]) };
}
export function fyLabel(fy, startMonth = FISCAL.startMonth) {
  return startMonth === 1 ? `CY ${fy}` : `FY ${fy}–${pad((fy + 1) % 100)}`;
}
export function periodOptions(fy, startMonth = FISCAL.startMonth) {
  const months = fiscalMonths(fy, startMonth);
  const quarter = i => [`q${i + 1}`, `Q${i + 1} (${monthShort(months[i * 3])}–${monthShort(months[i * 3 + 2])})`];
  return [['ytd', 'Year to date'], ['full', startMonth === 1 ? 'Full calendar year' : 'Full fiscal year'], ...[0, 1, 2, 3].map(quarter), ...months.map(m => ['m:' + m, monthLong(m)])];
}

/** The reporting window for a fiscal year and period, never past `today`. */
export function periodRange(fy, period = 'ytd', today, startMonth = FISCAL.startMonth) {
  const months = fiscalMonths(fy, startMonth);
  const year = fiscalRange(fy, startMonth);
  let from = year.from, to = year.to, label = startMonth === 1 ? 'Full calendar year' : 'Full fiscal year';
  if (period === 'ytd') label = 'Year to date';
  else if (/^q[1-4]$/.test(period)) {
    const i = Number(period[1]) - 1;
    from = months[i * 3] + '-01';
    to = monthEnd(months[i * 3 + 2]);
    label = `Q${i + 1}`;
  } else if (period.startsWith('m:') && months.includes(period.slice(2))) {
    from = period.slice(2) + '-01';
    to = monthEnd(period.slice(2));
    label = monthLong(period.slice(2));
  }
  const capped = minDate(to, today);
  return {
    fy, period, label, from, to: capped, nominalTo: to,
    future: from > today, partial: capped < to,
    months: from > today ? [] : months.filter(m => m >= monthOf(from) && m <= monthOf(capped))
  };
}

/** The same window one year earlier. Unavailable (not zero) when it starts before the data start. */
export function priorRange(range, dataStart = DATA_START) {
  const from = shiftYear(range.from, -1), to = shiftYear(range.to, -1);
  const months = range.months.map(m => addMonths(m, -12));
  return { from, to, months, available: !range.future && from >= dataStart };
}

/** Month-by-month load plan: current fiscal year to today, and the prior fiscal year for comparison. */
export function loadPlan(fy, today, startMonth = FISCAL.startMonth, dataStart = DATA_START) {
  const chunk = (month, set) => ({ set, month, from: month + '-01', to: minDate(monthEnd(month), today) });
  const current = fiscalMonths(fy, startMonth).filter(m => m + '-01' <= today).reverse().map(m => chunk(m, 'current'));
  const prior = fiscalMonths(fy - 1, startMonth).filter(m => m + '-01' >= dataStart && m + '-01' <= today).reverse().map(m => chunk(m, 'prior'));
  return { current, prior, priorUnavailable: fiscalMonths(fy - 1, startMonth).filter(m => m + '-01' < dataStart) };
}

// ---------- classification ----------
const accountCache = new WeakMap();
function accountIndex(mapping) {
  let index = accountCache.get(mapping);
  if (!index) { index = scopeIndex(mapping.accounts.map((a, slot) => (a.slot === undefined ? { ...a, slot } : a))); accountCache.set(mapping, index); }
  return index;
}
export const itAccountNumbers = (mapping = IT_MAPPING) => mapping.accounts.map(a => a.number);
/** NetSuite internal ids of the scope's natural accounts (the line filter used to load them). */
export const itAccountIds = (mapping = IT_MAPPING) => mapping.accounts.map(a => a.id).filter(Boolean).map(String);
// The approved list holds identifiers only; names and categories come from NetSuite. Once lines are loaded,
// resolveItMapping names every account from them, and itAccount(row) then answers from that resolution even when
// called with the identifier-only list, so every view, report and export groups the same way.
const resolutions = new WeakMap();
const resolvedFrom = new WeakMap();
/** lists: arrays of loaded lines (current, prior, PO). Re-resolved only when a list changes. */
export function resolveItMapping(base = IT_MAPPING, ...lists) {
  const sig = lists.map(l => l.length);
  const last = resolvedFrom.get(base);
  if (last && last.lists.length === lists.length && last.lists.every((l, i) => l === lists[i] && last.sig[i] === sig[i])) return last.resolved;
  const resolved = resolveMapping(base, lists.flat());
  resolutions.set(base, resolved);
  resolvedFrom.set(base, { lists, sig, resolved });
  return resolved;
}
export const currentMapping = (base = IT_MAPPING) => resolutions.get(base) ?? base;
const rowNamed = new WeakMap();
/** An identifier-only account named from one line's own NetSuite path (before any resolution). */
function nameFromRow(entry, row, mapping) {
  let cache = rowNamed.get(mapping);
  if (!cache) { cache = new Map(); rowNamed.set(mapping, cache); }
  const key = entry.number + '|' + (row?.accountName ?? '');
  let named = cache.get(key);
  if (!named) {
    const d = describeAccount({ ...row, accountNumber: entry.number }, mapping);
    const category = d.underRoot ? d.category : d.leaf ?? `GL ${entry.number} (name not loaded)`;
    named = Object.freeze({ ...entry, named: Boolean(d.leaf), name: d.name, leaf: d.leaf, parent: d.parent, category, label: d.leaf ? `${entry.number} · ${d.leaf}` : category });
    cache.set(key, named);
  }
  return named;
}
export function itAccount(row, mapping = IT_MAPPING) {
  const active = mapping.resolved ? mapping : resolutions.get(mapping) ?? mapping;
  const { byId, byNumber } = accountIndex(active);
  const entry = scopeEntry(row, byId, byNumber);
  if (!entry || entry.category) return entry;
  return nameFromRow(entry, row, active);
}
/** The scope's accounts as named and grouped from NetSuite (identifier-only placeholders until lines load). */
export const itAccounts = (mapping = IT_MAPPING) => {
  const active = mapping.resolved ? mapping : resolutions.get(mapping) ?? resolveMapping(mapping, []);
  return active.accounts;
};
/** The account still sits under the scope root in the NetSuite hierarchy (runtime check of the discovered scope). */
export function underItParent(row, mapping = IT_MAPPING) {
  return describeAccount(row, mapping).underRoot;
}

/** A posted GL line on an expense-type natural account in scope: the only lines counted as actual expenditure. */
export function isItActual(row, mapping = IT_MAPPING) {
  return row?.glPosting === true && row.voided !== true && row.isSummaryLine !== true && !isBudgetEntry(row) &&
    itAccount(row, mapping) !== null && isExpenseType(row.accountType) &&
    typeof row.amount === 'number' && Number.isFinite(row.amount);
}

export const STAGES = Object.freeze({
  posted: 'Posted', pending: 'Pending approval', rejected: 'Rejected or cancelled', voided: 'Voided', po: 'Purchase order',
  budget: 'Budget entry (not spend)', other: 'Not posted'
});
/** Budget records (e.g. customtransaction_bm_budget_transaction) travel in the transaction feed: they are never spend. */
export const isBudgetEntry = row => /budget/i.test(row?.recordType ?? '');
export function stageOf(row) {
  if (row.recordType === 'purchaseorder') return 'po';
  if (isBudgetEntry(row)) return 'budget';
  if (row.voided === true) return 'voided';
  if (row.glPosting === true) return 'posted';
  const status = String(row.status ?? '');
  if (/pending (supervisor )?approval/i.test(status)) return 'pending';
  if (/rejected|cancel/i.test(status)) return 'rejected';
  return 'other';
}

export function poState(status) {
  const s = String(status ?? '').toLowerCase();
  if (s.includes('pending receipt')) return 'pendingReceipt';
  if (s.includes('partially received') || s.includes('pending bill')) return 'partial';
  if (s.includes('fully billed')) return 'billed';
  if (s.includes('closed')) return 'closed';
  if (s.includes('approval')) return 'pendingApproval';
  if (s.includes('rejected')) return 'rejected';
  return 'other';
}

export const NO_VENDOR = Object.freeze({ journal: 'Journal entries (no vendor on line)', unresolved: 'Vendor not resolved' });
/** Vendor from the transaction header (entity), then the line; never inferred from memo text. */
export function vendorOf(row, vendors) {
  const header = vendors?.get?.(row.transactionId);
  if (header?.entity) return { name: header.entity, source: 'Transaction header' };
  if (row.entity) return { name: row.entity, source: 'Line entity' };
  if (/journalentry$/i.test(row.recordType ?? '')) return { name: null, source: 'journal' };
  return { name: null, source: header ? 'none' : 'unresolved' };
}
const vendorKey = v => v.name ?? (v.source === 'journal' ? NO_VENDOR.journal : NO_VENDOR.unresolved);
export const regionCode = region => (/^[A-Z]{3}\b/.test(region ?? '') ? region.slice(0, 3) : null);

// ---------- filters ----------
export const FILTER_KEYS = ['subsidiary', 'currency', 'category', 'account', 'project', 'region', 'source', 'search'];
export function applyFilters(rows, filters = {}, vendors, mapping = IT_MAPPING) {
  const q = String(filters.search ?? '').trim().toLowerCase();
  return rows.filter(row => {
    if (filters.subsidiary && row.subsidiary !== filters.subsidiary) return false;
    if (filters.currency && row.baseCurrency !== filters.currency) return false;
    if (filters.account && String(row.accountNumber) !== filters.account) return false;
    if (filters.category && itAccount(row, mapping)?.category !== filters.category) return false;
    if (filters.project && (row.project ?? '(none)') !== filters.project) return false;
    if (filters.region && (row.region ?? '(none)') !== filters.region) return false;
    if (filters.source && row.recordType !== filters.source) return false;
    if (q) {
      const vendor = vendorOf(row, vendors).name;
      const haystack = [row.tranId, row.memo, row.accountNumber, row.accountName, vendor, row.project, row.subsidiary, row.region, row.status, row.postingPeriod]
        .map(x => String(x ?? '')).join(' ').toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}
export const inRange = (row, range) => Boolean(row.tranDate) && row.tranDate >= range.from && row.tranDate <= range.to;

// ---------- aggregation ----------
function add(map, key, seed, cad) {
  let entry = map.get(key);
  if (!entry) { entry = { ...seed, cad: 0, lines: 0 }; map.set(key, entry); }
  else if (seed.slot !== undefined && seed.slot < entry.slot) entry.slot = seed.slot;
  entry.lines += 1;
  if (cad !== null) entry.cad += cad;
  return entry;
}
const ranked = (map, total) => [...map.values()]
  .map(e => ({ ...e, share: total ? e.cad / total : null }))
  .sort((a, b) => Math.abs(b.cad) - Math.abs(a.cad) || String(a.label).localeCompare(String(b.label)));

/** Totals of posted IT lines. Lines without a CAD equivalent are counted, never converted. */
export function summarize(rows, vendors, mapping = IT_MAPPING) {
  const s = {
    cad: 0, lines: rows.length, withCad: 0, missingCad: 0, credits: { lines: 0, cad: 0 }, large: [],
    byMonth: new Map(), byCategory: new Map(), byAccount: new Map(), byVendor: new Map(), bySubsidiary: new Map(),
    byProject: new Map(), byRegion: new Map(), byCurrency: new Map(), bySource: new Map()
  };
  for (const row of rows) {
    const cad = itCad(row);
    const account = itAccount(row, mapping);
    const currency = add(s.byCurrency, row.baseCurrency ?? '—', { key: row.baseCurrency ?? '—', label: row.baseCurrency ?? '—', amount: 0, missingCad: 0, subsidiaries: new Set() }, cad);
    currency.amount += row.amount;
    currency.subsidiaries.add(row.subsidiary ?? 'Unassigned');
    if (cad === null) { s.missingCad += 1; currency.missingCad += 1; continue; }
    s.cad += cad;
    s.withCad += 1;
    if (cad < 0) { s.credits.lines += 1; s.credits.cad += cad; }
    if (cad >= THRESHOLDS.largeCad) s.large.push(row);
    const vendor = vendorOf(row, vendors);
    add(s.byMonth, monthOf(row.tranDate), { key: monthOf(row.tranDate), label: monthOf(row.tranDate) }, cad);
    add(s.byCategory, account.category, { key: account.category, label: account.category, slot: account.slot, accounts: new Set() }, cad).accounts.add(account.number);
    add(s.byAccount, account.number, { key: account.number, label: account.label ?? account.number, category: account.category, slot: account.slot }, cad);
    add(s.byVendor, vendorKey(vendor), { key: vendorKey(vendor), label: vendorKey(vendor), named: Boolean(vendor.name), source: vendor.source }, cad);
    add(s.bySubsidiary, row.subsidiary ?? 'Unassigned', { key: row.subsidiary ?? 'Unassigned', label: row.subsidiary ?? 'Unassigned', baseCurrency: row.baseCurrency }, cad);
    add(s.byProject, row.project ?? '(none)', { key: row.project ?? '(none)', label: row.project ?? 'No project' }, cad);
    add(s.byRegion, row.region ?? '(none)', { key: row.region ?? '(none)', label: row.region ?? 'No region', code: regionCode(row.region) }, cad);
    add(s.bySource, row.recordType ?? 'other', { key: row.recordType ?? 'other', label: row.recordType ?? 'other' }, cad);
  }
  s.large.sort((a, b) => itCad(b) - itCad(a));
  const total = s.withCad ? s.cad : 0;
  s.cad = s.withCad ? s.cad : null;
  // Category order follows the account-number order, so colours follow the category, never its rank.
  s.categories = [...s.byCategory.values()].sort((a, b) => a.slot - b.slot)
    .map(c => ({ ...c, accounts: [...c.accounts], share: total ? c.cad / total : null }));
  s.accounts = ranked(s.byAccount, total);
  s.vendors = ranked(s.byVendor, total);
  s.namedVendors = s.vendors.filter(v => v.named);
  s.subsidiaries = ranked(s.bySubsidiary, total);
  s.projects = ranked(s.byProject, total);
  s.regions = ranked(s.byRegion, total);
  s.sources = ranked(s.bySource, total);
  s.currencies = [...s.byCurrency.values()].map(c => ({ ...c, subsidiaries: [...c.subsidiaries].sort(), share: total ? c.cad / total : null }))
    .sort((a, b) => Math.abs(b.cad) - Math.abs(a.cad));
  return s;
}

/** Named vendors ranked by share of vendor-attributed spend, with the running (cumulative) share.
 *  Journal lines without a vendor are reported separately, not spread across vendors. */
export function pareto(vendors, limit = 10) {
  const named = vendors.filter(v => v.named);
  const total = named.reduce((s, v) => s + v.cad, 0);
  let running = 0;
  const items = named.map(v => {
    running += v.cad;
    return { ...v, share: total ? v.cad / total : null, cumulative: total ? running / total : null };
  });
  const toEighty = items.findIndex(v => v.cumulative !== null && v.cumulative >= 0.8);
  const unattributed = vendors.filter(v => !v.named).reduce((s, v) => s + v.cad, 0);
  return { items: items.slice(0, limit), all: items, count: items.length, total, unattributed, toEighty: toEighty === -1 ? null : toEighty + 1 };
}

/** Run-rate projection: arithmetic extrapolation of actuals by elapsed days; not a forecast. */
export function runRate(actualCad, fy, today, startMonth = FISCAL.startMonth) {
  if (typeof actualCad !== 'number') return null;
  const { from, to } = fiscalRange(fy, startMonth);
  const total = daysBetween(from, to) + 1;
  if (today >= to) return { complete: true, elapsedDays: total, totalDays: total, projection: actualCad, perDay: actualCad / total };
  const elapsed = daysBetween(from, today) + 1;
  return { complete: false, elapsedDays: elapsed, totalDays: total, projection: actualCad / elapsed * total, perDay: actualCad / elapsed };
}

/** Months whose spend is more than ±ratio from the average of the three complete months before them. */
export function anomalies(series, ratio = THRESHOLDS.anomalyRatio) {
  const out = [];
  series.forEach((point, i) => {
    if (point.cad === null || point.partial) return;
    const window = series.slice(Math.max(0, i - 3), i).filter(p => p.cad !== null && !p.partial);
    if (window.length < 3) return;
    const avg = window.reduce((s, p) => s + p.cad, 0) / window.length;
    if (!avg) return;
    const change = (point.cad - avg) / Math.abs(avg);
    if (Math.abs(change) > ratio) out.push({ month: point.month, cad: point.cad, average: avg, change });
  });
  return out;
}

/** Bills with the same vendor, date, currency and amount on different transactions. */
export function possibleDuplicates(rows, vendors) {
  const groups = new Map();
  for (const row of rows) {
    if (!/^vendor(bill|credit)$/.test(row.recordType ?? '')) continue;
    const vendor = vendorOf(row, vendors).name;
    if (!vendor) continue;
    const key = [vendor, row.tranDate, row.baseCurrency, Math.round(row.amount * 100)].join('|');
    const group = groups.get(key) ?? { vendor, tranDate: row.tranDate, amount: row.amount, baseCurrency: row.baseCurrency, transactions: new Set(), rows: [] };
    group.transactions.add(row.transactionId);
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].filter(g => g.transactions.size > 1).map(g => ({ ...g, transactions: [...g.transactions] }));
}

/** Open purchase-order lines on IT accounts. Only lines pending receipt are a determinable commitment. */
export function commitments(poRows, filters, vendors, mapping = IT_MAPPING) {
  const out = { pendingReceipt: { cad: 0, lines: 0, missingCad: 0, pos: new Set(), rows: [] }, partial: { cad: 0, lines: 0, missingCad: 0, pos: new Set(), rows: [] }, pendingApproval: { cad: 0, lines: 0, missingCad: 0, pos: new Set(), rows: [] } };
  for (const row of applyFilters(poRows, filters, vendors, mapping)) {
    if (row.recordType !== 'purchaseorder' || !itAccount(row, mapping) || row.isClosed === true) continue;
    const bucket = out[poState(row.status)];
    if (!bucket) continue;
    const cad = itCad(row);
    bucket.lines += 1;
    bucket.pos.add(row.transactionId);
    bucket.rows.push(row);
    if (cad === null) bucket.missingCad += 1; else bucket.cad += cad;
  }
  for (const b of Object.values(out)) b.pos = b.pos.size;
  return out;
}

/** CAD by row key × month. Null marks a month that is not (fully) loaded, as distinct from zero spend. */
export function heatmap(rows, months, rowKey, loadedMonths, order = null) {
  const cells = new Map();
  for (const row of rows) {
    const cad = itCad(row);
    if (cad === null) continue;
    const key = rowKey(row);
    const month = monthOf(row.tranDate);
    if (!months.includes(month)) continue;
    const values = cells.get(key) ?? new Map();
    values.set(month, (values.get(month) ?? 0) + cad);
    cells.set(key, values);
  }
  const keys = order ? order.filter(k => cells.has(k)) : [...cells.keys()].sort();
  const out = keys.map(key => ({ key, values: months.map(m => (loadedMonths.has(m) ? (cells.get(key)?.get(m) ?? 0) : null)) }));
  const max = Math.max(0, ...out.flatMap(r => r.values.filter(v => v !== null)));
  return { rows: out, months, max };
}

// ---------- the dashboard view ----------
/**
 * input: { rows, priorRows, poRows, vendors: Map, filters, fy, period, today, startMonth, mapping,
 *          load: { current: chunks[], prior: chunks[], priorRequested?: boolean (default true), po: {done,total,loaded},
 *                  vendors: {requested,resolved,done},
 *                  requests, retries, failures, firstFetchedAt, lastFetchedAt }, sources: { budget } }
 */
export function buildItView(input) {
  const {
    rows = [], priorRows = [], poRows = [], vendors = new Map(), filters = {}, fy, period = 'ytd', today,
    startMonth = FISCAL.startMonth, load = {}, sources = {}, coverage = null, discovery = null
  } = input;
  // Natural accounts named and grouped from NetSuite (the loaded lines), never from text typed in the dashboard.
  const mapping = input.mapping?.resolved ? input.mapping : resolveItMapping(input.mapping ?? IT_MAPPING, rows, priorRows, poRows);
  const range = periodRange(fy, period, today, startMonth);
  const prior = priorRange(range);
  const fyMonths = fiscalMonths(fy, startMonth);
  const currentChunks = load.current ?? [];
  const priorChunks = load.prior ?? [];
  // A month is loaded when every chain of it (one per 50 natural accounts) is complete.
  const monthsDone = chunks => { const by = new Map(); for (const c of chunks) by.set(c.month, (by.get(c.month) ?? true) && Boolean(c.done)); return new Set([...by].filter(([, d]) => d).map(([m]) => m)); };
  const doneMonths = monthsDone(currentChunks);
  const priorDone = monthsDone(priorChunks);
  const monthToDate = monthOf(today);

  const scoped = applyFilters(rows, filters, vendors, mapping);
  const inPeriod = scoped.filter(r => inRange(r, range));
  const actualRows = inPeriod.filter(r => isItActual(r, mapping));
  const actual = summarize(actualRows, vendors, mapping);
  const fyActualRows = scoped.filter(r => isItActual(r, mapping));

  // Prior-year comparison: unavailable before the data start; read only when the user asks for it (not loaded until
  // then, never a zero); loading until every month of the same period last year is in. Months already read this
  // session (for example as the selected year earlier) make it available without a request.
  const priorRequested = load.priorRequested !== false;
  const priorScoped = applyFilters(priorRows, filters, vendors, mapping).filter(r => isItActual(r, mapping));
  const priorLoaded = prior.months.every(m => priorDone.has(m));
  let priorState = 'available';
  if (!prior.available) priorState = 'unavailable';
  else if (!priorLoaded) priorState = priorRequested ? 'loading' : 'notLoaded';
  // The whole prior fiscal year (for fiscal-year comparisons, seasonality and the on-demand control).
  const priorFyMonths = [...new Set(priorChunks.map(c => c.month))];
  const priorFyDone = priorFyMonths.filter(m => priorDone.has(m)).length;
  const priorFy = { fy: fy - 1, months: priorFyMonths.length, loaded: priorFyDone, requested: priorRequested,
    state: !priorFyMonths.length ? 'unavailable' : priorFyDone === priorFyMonths.length ? 'available' : priorRequested ? 'loading' : 'notLoaded' };
  const priorSummary = priorState === 'available' ? summarize(priorScoped.filter(r => inRange(r, prior)), vendors, mapping) : null;
  const change = priorSummary && typeof actual.cad === 'number' && priorSummary.cad ? (actual.cad - priorSummary.cad) / Math.abs(priorSummary.cad) : null;

  // Monthly series across the fiscal year (current and prior), flagged partial or out of period.
  const fyByMonth = summarize(fyActualRows, vendors, mapping).byMonth;
  const priorByMonth = summarize(priorScoped, vendors, mapping).byMonth;
  const series = fyMonths.map(month => {
    const priorMonth = addMonths(month, -12);
    const loaded = doneMonths.has(month);
    const future = month + '-01' > today;
    return {
      month,
      cad: future ? null : loaded || fyByMonth.has(month) ? (fyByMonth.get(month)?.cad ?? 0) : null,
      lines: fyByMonth.get(month)?.lines ?? 0,
      prior: priorDone.has(priorMonth) ? (priorByMonth.get(priorMonth)?.cad ?? 0) : null,
      partial: !future && (!loaded || month === monthToDate),
      monthToDate: month === monthToDate,
      future,
      inPeriod: range.months.includes(month)
    };
  });
  // A prior-year running total stops at the first month not read (not loaded, or before the data start): a sum that
  // skipped a month would read as a complete cumulative figure.
  let running = 0, priorRunning = 0, priorGap = false;
  for (const p of series) {
    p.cumulative = p.cad === null ? null : (running += p.cad);
    if (p.prior === null) priorGap = true;
    p.priorCumulative = priorGap ? null : (priorRunning += p.prior);
  }
  const fyActual = series.every(p => p.future || p.cad !== null) ? series.reduce((s, p) => s + (p.cad ?? 0), 0) : null;
  const projection = range.period === 'ytd' || range.period === 'full' ? runRate(fyActual, fy, today, startMonth) : null;

  const commit = commitments(poRows, filters, vendors, mapping);
  const notPosted = inPeriod.filter(r => itAccount(r, mapping) && !isItActual(r, mapping) && r.recordType !== 'purchaseorder' && !isBudgetEntry(r));
  const pendingRows = notPosted.filter(r => stageOf(r) === 'pending');
  const loadComplete = currentChunks.length > 0 && currentChunks.every(c => c.done);
  const heatMonths = fyMonths.filter(m => m + '-01' <= today);
  const heat = heatmap(fyActualRows, heatMonths, r => itAccount(r, mapping).category, doneMonths, categoriesOf(mapping));
  const heatAccount = heatmap(fyActualRows, heatMonths, r => itAccount(r, mapping).number, doneMonths, mapping.accounts.map(a => a.number));

  const view = {
    range, prior: { ...prior, state: priorState, summary: priorSummary }, priorFy, fy, today, filters, mapping,
    inPeriod, actualRows, actual, change, series, projection, fyActual,
    // Row sets behind the figures, for drill-down reports.
    scopedRows: scoped, fyActualRows, priorFyActualRows: priorScoped,
    priorActualRows: priorState === 'available' ? priorScoped.filter(r => inRange(r, prior)) : null,
    pareto: pareto(actual.vendors),
    commitments: commit,
    notPosted: { rows: notPosted, pending: summarize(pendingRows, vendors, mapping), byStage: countBy(notPosted, stageOf) },
    heat, heatAccount, anomalies: anomalies(series.map(p => ({ ...p, partial: p.partial || p.future }))),
    duplicates: possibleDuplicates(actualRows, vendors),
    budgetEntries: budgetEntries(scoped, mapping),
    loadComplete, load, sources, coverage, discovery
  };
  view.health = dataHealth(view, { rows: scoped, actualRows: fyActualRows, poRows, vendors, mapping });
  view.kpis = kpis(view);
  view.alerts = alerts(view);
  view.summary = executiveSummary(view);
  return view;
}

function countBy(rows, fn) {
  const out = {};
  for (const row of rows) { const k = fn(row); out[k] = (out[k] ?? 0) + 1; }
  return out;
}

/** Budget transactions on IT accounts in the loaded fiscal year, one entry per transaction. Never summed across
 *  transactions: they can be alternative versions, and only approved ones could stand for an approved budget. */
export function budgetEntries(rows, mapping = IT_MAPPING) {
  const byTx = new Map();
  for (const row of rows) {
    if (!isBudgetEntry(row) || !itAccount(row, mapping)) continue;
    const e = byTx.get(row.transactionId) ?? { transactionId: row.transactionId, tranId: row.tranId, tranDate: row.tranDate, postingPeriod: row.postingPeriod,
      status: row.status, lines: 0, cad: 0, missingCad: 0, subsidiaries: new Set(), rows: [] };
    e.lines += 1;
    const cad = itCad(row);
    if (cad === null) e.missingCad += 1; else e.cad += cad;
    e.subsidiaries.add(row.subsidiary ?? 'Unassigned');
    e.rows.push(row);
    byTx.set(row.transactionId, e);
  }
  const list = [...byTx.values()].map(e => ({ ...e, subsidiaries: [...e.subsidiaries], approved: /approved/i.test(e.status ?? '') && !/pending/i.test(e.status ?? '') }))
    .sort((a, b) => String(b.tranDate).localeCompare(String(a.tranDate)));
  return { list, lines: list.reduce((n, e) => n + e.lines, 0), approved: list.filter(e => e.approved).length, pending: list.filter(e => !e.approved).length };
}

// ---------- KPIs ----------
function kpis(view) {
  const { actual, change, projection, prior, range } = view;
  const priorLabel = prior.state === 'available' ? `vs same period last year (${formatCad(prior.summary.cad, { compact: true })})`
    : prior.state === 'loading' ? 'Prior-year comparison loading…' : prior.state === 'notLoaded' ? 'Prior-year comparison not loaded'
      : 'Prior year: N/A before data start';
  const budget = budgetStatus(view.sources);
  const needsBudget = dataStatus('unavailable', `Needs the approved budget (${budget.text})`);
  const ledger = ledgerStatus(view);
  const runRate = projection && !projection.complete ? { label: 'Run-rate projection (arithmetic, not a forecast)', value: projection.projection }
    : projection?.complete ? null : { label: 'Run-rate projection (arithmetic, not a forecast)', text: view.loadComplete ? 'N/A for this period' : 'Loading…' };
  return [
    {
      id: 'budget', label: 'Approved Budget', icon: 'budget', value: BUDGET_NA, status: budget,
      note: 'Source-access limitation, not a zero budget.' + (view.budgetEntries.list.length ? ` ${view.budgetEntries.list.length} IT budget transaction${view.budgetEntries.list.length === 1 ? '' : 's'} in the feed, ${view.budgetEntries.approved ? `${view.budgetEntries.approved} approved` : 'none approved'}; not used.` : ''),
      formula: 'Σ approved budget for the fiscal year on the natural accounts in scope (matched by account, fiscal year, period, entity, currency and budget version), from an authorised budget source.'
    },
    {
      id: 'actual', label: 'Actual Expenditure', icon: 'actual', value: ledger.state === 'loading' ? loadingValue('Ledger lines are loading.') : ledger.state === 'zero' ? 0 : actual.cad, change, changeLabel: priorLabel,
      status: ledger, partial: ledger.state === 'partial',
      note: `${actual.lines.toLocaleString()} posted GL lines · ${range.label}`,
      formula: 'Σ CAD equivalent of posted, non-voided GL lines on the natural accounts in scope dated in the period (ledger sign). Purchase orders and unapproved documents do not post and are excluded.'
    },
    // Replaced by the purchase-order commitment model once settlement documents are applied (payments.mjs).
    { id: 'commitments', label: 'Outstanding PO Commitments', icon: 'commit', value: loadingValue('Open purchase-order balances are loading.'), status: dataStatus('loading', 'Loading open purchase orders…'),
      formula: 'Σ unbilled amount of approved, open IT purchase orders (IT share, CAD).' },
    { id: 'remaining', label: 'Remaining Budget', icon: 'remaining', value: BUDGET_NA, status: needsBudget, formula: 'Approved budget − posted actuals. Outstanding commitments are deducted separately, in Available Budget (Budget & Payments).' },
    { id: 'utilization', label: 'Budget Utilization', icon: 'gauge', value: BUDGET_NA, status: needsBudget, formula: 'Posted actuals ÷ approved budget.' },
    {
      id: 'forecast', label: 'Approved Forecast (Year-End)', icon: 'forecast', value: FORECAST_NA, status: dataStatus('unavailable', 'No approved forecast source.'),
      secondary: runRate,
      formula: 'Approved year-end forecast: no source is available. The run-rate projection beneath is a separate arithmetic figure (fiscal-year actual ÷ days elapsed × days in the fiscal year), not a forecast.'
    },
    { id: 'variance', label: 'Variance (Budget − Forecast)', icon: 'variance', value: BUDGET_NA, status: dataStatus('unavailable', 'Needs the approved budget and an approved forecast.'), formula: 'Approved budget − approved year-end forecast.' }
  ];
}

// ---------- alerts ----------
const SEVERITY = { critical: 0, warning: 1, info: 2, ok: 3 };
export const RULES = Object.freeze([
  { id: 'overBudget', label: 'IT budget line over 100% utilized', needs: 'budget' },
  { id: 'nearBudget', label: 'IT budget line at 90–99% utilization', needs: 'budget' },
  { id: 'missingBudget', label: 'IT account without an approved budget', needs: 'budget' },
  { id: 'costCentre', label: 'IT transaction without a cost centre', needs: 'costCentre' },
  { id: 'load', label: 'Data not fully loaded for the period' },
  { id: 'scope', label: 'Natural account scope not selected, or followed a NetSuite rename' },
  { id: 'coverage', label: 'GL lines in the period on natural accounts not yet discovered' },
  { id: 'mapping', label: 'Scope account no longer under the scope root (NetSuite reorganization)' },
  { id: 'yoy', label: `Spend changed ±${THRESHOLDS.yoyChange * 100}% or more on the same period last year` },
  { id: 'anomaly', label: `Month more than ±${THRESHOLDS.anomalyRatio * 100}% from its trailing 3-month average` },
  { id: 'vendor', label: `One vendor with ${THRESHOLDS.vendorShare * 100}% or more of IT spend` },
  { id: 'duplicate', label: 'Possible duplicate bills (same vendor, date and amount)' },
  { id: 'pending', label: 'IT documents pending approval (not yet posted)' },
  { id: 'missingCad', label: 'IT lines without a CAD equivalent' },
  { id: 'cadSign', label: 'Middleware CAD equivalent with the opposite sign to the ledger amount' },
  { id: 'vendorUnresolved', label: 'Bill lines whose vendor could not be resolved' },
  { id: 'large', label: `Single IT posting of ${formatCad(THRESHOLDS.largeCad)} or more` },
  { id: 'stale', label: `Newest modification older than ${THRESHOLDS.staleHours} hours` },
  { id: 'partialPo', label: 'Open IT purchase orders whose outstanding amount can only be bounded' },
  { id: 'overdueInvoice', label: 'Posted IT invoices past their due date with an unpaid balance' },
  { id: 'paymentHold', label: 'Unpaid IT invoices on payment hold' },
  { id: 'pendingPastDue', label: 'IT invoices awaiting approval past their due date' }
]);

function alerts(view) {
  const out = [];
  const { actual, health, load } = view;
  const keys = rows => rows.map(r => r.lineKey);
  const push = (rule, severity, title, detail, lineKeys = [], extra = {}) => out.push({ rule, severity, title, detail, lineKeys, ...extra });
  if (!view.loadComplete) push('load', 'critical', 'Figures are partial', `${health.completeness.loadedMonths} of ${health.completeness.months} months loaded for the fiscal year. Use “Load more” to complete them.`);
  if (!view.mapping.parent) push('scope', 'critical', 'Natural account scope not selected', 'Choose the NetSuite parent account whose natural accounts this dashboard reports. Until then every figure is N/A.');
  if (view.mapping.note) push('scope', 'info', 'Natural account scope followed a NetSuite change', view.mapping.note);
  if (view.coverage?.state === 'gap') push('coverage', 'warning', `${num0(view.coverage.missing)} GL line(s) in the period are on accounts not yet discovered`, `${view.coverage.text} They may or may not belong to the scope: discover the months they fall in (Data Health).`);
  if (view.discovery?.incomplete?.length) push('coverage', 'warning', `Account discovery incomplete for ${view.discovery.incomplete.join(', ')}`, 'The middleware did not return every line of these months; accounts used only there may be missing. Retry from Data Health.');
  if (health.mapping.idMismatch.length) push('mapping', 'critical', `${health.mapping.idMismatch.length} natural account(s) whose lines carry a different internal id or number`, `${health.mapping.idMismatch.map(a => `${a.number}: discovered id ${a.id}, seen ${a.seenIds.join('/')}`).join('; ')}. Refresh the account discovery.`);
  if (!health.categories.reconciled) push('load', 'critical', 'Natural account groups do not add back to posted actual', `Σ groups ${formatCad(health.categories.sum)} vs actual ${formatCad(health.categories.total)}.`);
  if (health.mapping.mismatched.length) push('mapping', 'critical', `${health.mapping.mismatched.length} line(s) on scope accounts now outside “${view.mapping.parent}”`, 'NetSuite reorganized these accounts after they were discovered. Refresh the account discovery.', keys(health.mapping.mismatched));
  if (view.duplicates.length) push('duplicate', 'warning', `${view.duplicates.length} possible duplicate bill group${view.duplicates.length === 1 ? '' : 's'}`, 'Same vendor, date, currency and amount on different bills.', view.duplicates.flatMap(g => keys(g.rows)));
  if (view.change !== null && Math.abs(view.change) >= THRESHOLDS.yoyChange) push('yoy', 'warning', `IT spend ${view.change > 0 ? 'up' : 'down'} ${Math.round(Math.abs(view.change) * 100)}% on last year`, `${formatCad(view.prior.summary.cad, { compact: true })} → ${formatCad(actual.cad, { compact: true })} for the same period.`);
  for (const a of view.anomalies.filter(x => view.range.months.includes(x.month))) {
    push('anomaly', 'warning', `${monthLabel(a.month)} spend ${a.change > 0 ? 'above' : 'below'} trend by ${Math.round(Math.abs(a.change) * 100)}%`, `${formatCad(a.cad, { compact: true })} against a 3-month average of ${formatCad(a.average, { compact: true })}.`, [], { month: a.month, average: a.average });
  }
  const topVendor = view.pareto.items[0];
  if (topVendor && topVendor.share >= THRESHOLDS.vendorShare) push('vendor', 'warning', `Vendor concentration: ${Math.round(topVendor.share * 100)}% with ${topVendor.label}`, `${formatCad(topVendor.cad, { compact: true })} of ${formatCad(view.pareto.total, { compact: true })} vendor-attributed IT spend.`, [], { vendor: topVendor.key });
  const pending = view.notPosted.pending;
  if (pending.lines) {
    const aged = pending.lines && view.notPosted.rows.filter(r => stageOf(r) === 'pending' && daysBetween(r.tranDate, view.today) > THRESHOLDS.pendingAgeDays);
    push('pending', aged.length ? 'warning' : 'info', `${pending.lines} IT line${pending.lines === 1 ? '' : 's'} pending approval`, `${formatCad(pending.cad, { compact: true })} not yet posted${aged.length ? `; ${aged.length} older than ${THRESHOLDS.pendingAgeDays} days` : ''}.`, keys(view.notPosted.rows.filter(r => stageOf(r) === 'pending')));
  }
  if (actual.missingCad) push('missingCad', 'warning', `${actual.missingCad} IT line${actual.missingCad === 1 ? '' : 's'} without a CAD equivalent`, 'Reported in base currency only and excluded from CAD totals.', keys(view.actualRows.filter(r => itCad(r) === null)));
  const signed = health.cad.signCorrected.filter(r => inRange(r, view.range));
  if (signed.length) push('cadSign', 'info', `CAD sign taken from the ledger on ${signed.length} line${signed.length === 1 ? '' : 's'}`, 'The middleware cadAmount is unsigned on these journal credit lines; the dashboard uses its magnitude with the sign of debit − credit.', keys(signed));
  if (health.vendors.unresolved) push('vendorUnresolved', 'info', `${health.vendors.unresolved} bill line${health.vendors.unresolved === 1 ? '' : 's'} with an unresolved vendor`, 'Vendor lookup did not return an entity for these transactions.');
  if (actual.large.length) push('large', 'info', `${actual.large.length} IT posting${actual.large.length === 1 ? '' : 's'} of ${formatCad(THRESHOLDS.largeCad, { compact: true })} or more`, `Largest: ${actual.large[0].tranId ?? '—'} · ${formatCad(itCad(actual.large[0]), { compact: true })}.`, keys(actual.large));
  if (health.freshness.ageHours !== null && health.freshness.ageHours > THRESHOLDS.staleHours) push('stale', 'warning', 'Source data may be stale', `Newest modification in the loaded lines is about ${Math.round(health.freshness.ageHours)} hours old.`);
  push('costCentre', 'info', 'Cost-centre rules unavailable', COST_CENTRE_NA.reason);
  { const bs = view.sources?.budget; push('overBudget', 'info', 'Budget-based alerts unavailable', bs?.httpStatus === 403 ? BUDGET_NA.reason + ' ' + BUDGET_NA.needs : 'They need the approved budget for the period and natural accounts in view; until it is stated, no account is reported as over or under budget.'); }
  return out.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
}

const num0 = n => Number(n ?? 0).toLocaleString('en-CA');

// ---------- data health ----------
function dataHealth(view, { rows, actualRows, poRows, vendors, mapping }) {
  const itRows = rows.filter(r => itAccount(r, mapping));
  const mismatched = itRows.filter(r => r.accountName && !underItParent(r, mapping));
  const populated = field => ({ populated: itRows.filter(r => r[field] !== null && r[field] !== undefined && r[field] !== '').length, total: itRows.length });
  const billLines = actualRows.filter(r => /^vendor(bill|credit)$/.test(r.recordType ?? ''));
  const unresolved = billLines.filter(r => !vendorOf(r, vendors).name).length;
  const cur = view.load.current ?? [], pri = view.load.prior ?? [];
  const chainRows = [...cur, ...pri].map(c => ({ set: c.set, month: c.month, reported: Number.isFinite(c.total) ? c.total : null, loaded: c.loaded ?? 0, done: Boolean(c.done) }));
  const reconciled = chainRows.filter(c => c.done && c.reported !== null);
  const ledgerChecked = itRows.filter(r => r.ledgerCheck !== null && r.ledgerCheck !== undefined);
  const newest = rows.reduce((max, r) => (r.lastModifiedDate && r.lastModifiedDate > max ? r.lastModifiedDate : max), '');
  const fetchedAt = view.load.lastFetchedAt ?? null;
  const ageHours = newest && fetchedAt ? (Date.parse(fetchedAt) - Date.parse(newest.replace(' ', 'T') + 'Z')) / 3_600_000 : null;
  const withCad = actualRows.filter(r => itCad(r) !== null).length;
  const signCorrected = actualRows.filter(cadSignCorrected);
  return {
    mapping: {
      accounts: mapping.accounts.length, basis: mapping.basis, status: mapping.status, version: mapping.version,
      lines: itRows.length, verified: itRows.length - mismatched.length, mismatched,
      coverage: itRows.length ? (itRows.length - mismatched.length) / itRows.length : null,
      // Natural accounts as NetSuite names them; approved ids checked against the ids on the lines.
      items: mapping.accounts, groups: mapping.groups ?? [],
      unseen: mapping.accounts.filter(a => a.named === false), idMismatch: mapping.accounts.filter(a => a.idMatches === false),
      fields: naturalAccountFields(mapping, { sources: view.sources, coverage: view.coverage }),
      parent: mapping.parent, how: mapping.how ?? null, note: mapping.note ?? null, months: mapping.months ?? []
    },
    // Category totals must add back to posted IT expenditure (every actual line has exactly one category).
    categories: (() => {
      const sum = view.actual.categories.reduce((t, c) => t + c.cad, 0);
      const total = view.actual.cad ?? 0;
      return { sum, total, difference: sum - total, reconciled: Math.abs(sum - total) < 0.005, count: view.actual.categories.length };
    })(),
    fields: {
      costCentre: populated('costCentre'), expenseCategory: populated('expenseCategory'), project: populated('project'),
      region: populated('region'), location: populated('location')
    },
    cad: { lines: actualRows.length, withCad, coverage: actualRows.length ? withCad / actualRows.length : null, signCorrected },
    vendors: { billLines: billLines.length, unresolved, coverage: billLines.length ? (billLines.length - unresolved) / billLines.length : null, ...(view.load.vendors ?? {}) },
    reconciliation: {
      chains: chainRows,
      difference: reconciled.reduce((s, c) => s + (c.loaded - c.reported), 0),
      checkedChains: reconciled.length,
      ledger: { checked: ledgerChecked.length, failed: ledgerChecked.filter(r => r.ledgerCheck === false).length },
      financeControl: na('No finance control total is available to reconcile against.', 'Provide the IT GL control total from Finance (trial balance by account).')
    },
    completeness: {
      months: cur.length, loadedMonths: cur.filter(c => c.done).length,
      priorMonths: pri.length, priorLoaded: pri.filter(c => c.done).length, priorRequested: view.priorFy?.requested ?? true,
      po: view.load.po ?? null
    },
    freshness: { fetchedAt, firstFetchedAt: view.load.firstFetchedAt ?? null, newestModified: newest || null, ageHours },
    budget: view.sources.budget ?? null,
    requests: { count: view.load.requests ?? 0, retries: view.load.retries ?? 0, failures: view.load.failures ?? 0 }
  };
}

// ---------- executive summary ----------
function executiveSummary(view) {
  const { actual, range, fy, prior, change, projection } = view;
  if (actual.cad === null) return { headline: 'No posted IT expenditure in the selected scope.', points: [] };
  const points = [];
  const priorText = prior.state === 'available'
    ? `, ${change === null ? 'with no spend' : `${change >= 0 ? 'up' : 'down'} ${Math.round(Math.abs(change) * 100)}%`} on the same period last year (${formatCad(prior.summary.cad, { compact: true })})`
    : prior.state === 'notLoaded' ? ' (prior-year comparison not loaded)' : '';
  const headline = `IT spend is ${formatCad(actual.cad, { compact: true })} for ${fyLabel(fy)} ${range.label.toLowerCase()}${priorText}.`;
  points.push('Approved budget, remaining budget, utilization and variance are N/A — Data Required: the budget endpoint answers HTTP 403 for the dashboard key (budget:read). This is a source-access limitation, not a zero budget.');
  const topCategory = [...actual.categories].sort((a, b) => b.cad - a.cad)[0];
  if (topCategory) points.push(`Largest IT category: ${topCategory.label}, ${formatCad(topCategory.cad, { compact: true })} (${Math.round(topCategory.share * 100)}%).`);
  const top = view.pareto.items[0];
  if (top) points.push(`Top vendor: ${top.label} (${Math.round(top.share * 100)}% of vendor-attributed spend). ${view.pareto.toEighty ? `${view.pareto.toEighty} vendors make up 80% of vendor-attributed spend.` : ''}`.trim());
  if (projection && !projection.complete) points.push(`Run-rate projection (arithmetic, not an approved forecast): ${formatCad(projection.projection, { compact: true })} for the full fiscal year. Approved forecast: N/A.`);
  if (!view.loadComplete) points.push('Figures are partial until every month has loaded.');
  return { headline, points };
}

// ---------- transaction explorer ----------
const SORTERS = {
  tranDate: r => r.tranDate ?? '',
  postingPeriod: r => r.tranDate ?? '',
  tranId: r => r.tranId ?? '',
  vendor: (r, v) => (vendorOf(r, v).name ?? '~').toLowerCase(),
  category: (r, v, m) => itAccount(r, m)?.category ?? '~',
  account: r => r.accountNumber ?? '',
  project: r => r.project ?? '~',
  subsidiary: r => r.subsidiary ?? '',
  amount: r => r.amount ?? -Infinity,
  cad: r => itCad(r) ?? -Infinity,
  stage: r => stageOf(r)
};
export function queryLedger(rows, { stage = 'all', sort = 'tranDate', dir = 'desc', page = 0, pageSize = 50, vendors, lineKeys = null, mapping = IT_MAPPING } = {}) {
  let list = lineKeys ? rows.filter(r => lineKeys.has(r.lineKey)) : rows;
  if (stage === 'posted') list = list.filter(r => isItActual(r, mapping));
  else if (stage === 'notposted') list = list.filter(r => !isItActual(r, mapping) && r.recordType !== 'purchaseorder' && !isBudgetEntry(r));
  else if (stage === 'budget') list = list.filter(isBudgetEntry);
  else if (stage === 'po') list = list.filter(r => r.recordType === 'purchaseorder');
  const key = SORTERS[sort] ?? SORTERS.tranDate;
  const sign = dir === 'asc' ? 1 : -1;
  const sorted = list.map(r => [key(r, vendors, mapping), r]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) * sign || String(a[1].lineKey).localeCompare(String(b[1].lineKey))).map(x => x[1]);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(Math.max(0, page), pages - 1);
  return { total: sorted.length, page: current, pages, rows: sorted.slice(current * pageSize, (current + 1) * pageSize), all: sorted };
}

// ---------- export ----------
/** CSV with quoting and spreadsheet-formula protection for text cells. */
export function toCsv(headers, rows) {
  const cell = value => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    let text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  return [headers, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
}
