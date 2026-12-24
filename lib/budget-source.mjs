// Approved budgets from the NI middleware (read-only, scope budget:read):
//   GET /api/v1/budget        the budget records: budgetId, version, isCurrent, fiscal year, budget range, currency,
//                             lineCount and totalAmount (one entry per NetSuite budget; no paging);
//   GET /api/v1/budget/lines  the budget lines, paged by number (?page=1.., limit; meta.page, limit, total, totalPages,
//                             hasMore) and filtered by ?budgetId= (fromDate/toDate and fiscalYear are not filters there).
// Both contracts were confirmed with read-only GETs (field names, paging metadata and counts only). A line is read only
// under the field names below; a line whose natural account, period or CAD amount cannot be read is excluded with its
// reason and counted, never guessed, converted or defaulted. Nothing here holds an account, an amount or a budget value.
import { MiddlewareError } from './middleware-client.mjs';

export const BUDGET_LINES_PATH = '/api/v1/budget/lines';
export const BUDGET_HEADERS_PATH = '/api/v1/budget';
export const BUDGET_SCOPE = 'budget:read';

/** Accepted field names per budget field, in order of preference. Dotted names read nested objects. */
export const BUDGET_FIELDS = Object.freeze({
  lineId: ['lineId', 'id', 'budgetLineId'],
  budgetId: ['budgetId', 'budget.id'],
  accountId: ['accountId', 'accountInternalId', 'account.id'],
  accountNumber: ['accountNumber', 'account.number', 'account.acctNumber'],
  accountName: ['accountName', 'account.name'], // NetSuite's full hierarchy path, as on GL lines
  month: ['month', 'periodMonth'],
  periodStart: ['periodStartDate', 'periodStart', 'startDate', 'period.startDate'],
  periodEnd: ['periodEndDate', 'periodEnd', 'endDate', 'period.endDate'],
  postingPeriod: ['postingPeriod', 'periodName', 'period.name'],
  subsidiary: ['subsidiary', 'subsidiaryName', 'subsidiary.name'],
  subsidiaryId: ['subsidiaryId', 'subsidiary.id'],
  currency: ['currency', 'currencyCode', 'currency.symbol'],
  amount: ['amount', 'budgetAmount'],
  amountCad: ['amountCad', 'cadAmount', 'amountCAD'],
  category: ['category', 'budgetCategory', 'category.name'],
  version: ['version', 'budgetVersion', 'scenario', 'scenario.name'],
  budgetName: ['budgetName', 'budget.name']
});
/**
 * NetSuite segments a budget line may carry ({ id, name } on the confirmed contract), read by name. Shown in the budget
 * line report; department, cost centre, location and project also attribute a line to an entity under an entity filter
 * (public/it/budget.mjs budgetAttribution). They never decide whether a line counts, and a name of dashes (NetSuite's
 * “none”) is no value.
 */
export const BUDGET_SEGMENTS = Object.freeze({
  department: ['department.name', 'departmentName'],
  location: ['location.name', 'locationName'],
  project: ['project.name', 'projectName'],
  restriction: ['restriction.name', 'restrictionName'],
  region: ['region.name', 'regionName'],
  costCentre: ['costCentre.name', 'costCenter.name'],
  expenseCategory: ['expenseCategory.name'],
  fundCode: ['fundCode.name'],
  areaOfWork: ['areaOfWork.name'],
  activityCode: ['activityCode.name'],
  budgetLine: ['budgetLine.name']
});

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;
const MONTH = /^(\d{4})-(\d{2})$/;
const NUMBER = /^-?\d+(\.\d+)?$/;
const pad = n => String(n).padStart(2, '0');
const monthEnd = month => { const [y, m] = month.split('-').map(Number); return `${month}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`; };

function read(raw, names) {
  for (const name of names) {
    const value = name.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), raw);
    if (value !== undefined && value !== null && value !== '' && typeof value !== 'object') return { name, value };
  }
  return null;
}
const text = f => (f ? String(f.value).trim().slice(0, 200) : null);
const num = f => (f === null ? null : typeof f.value === 'number' ? (Number.isFinite(f.value) ? f.value : null) : NUMBER.test(String(f.value).trim()) ? Number(f.value) : null);
const dateOf = f => { const m = f ? DATE.exec(String(f.value)) : null; return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };
const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const dayCount = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * A period span from its start and end dates: ISO dates (YYYY-MM-DD), or slash dates (NetSuite writes 04/01/2025 –
 * 03/31/2026). Whether a slash date is month/day or day/month is settled by the pair itself (a 31 can only be a day);
 * a pair that reads validly both ways is ambiguous and is not read. Returns { from, to }, { ambiguous: true } or null.
 */
export function periodSpan(start, end) {
  const iso = [dateOf(start), dateOf(end)];
  if (iso[0] && iso[1]) return iso[0] <= iso[1] ? { from: iso[0], to: iso[1] } : null;
  const parts = [start, end].map(f => (f ? SLASH_DATE.exec(String(f.value).trim()) : null));
  if (!parts[0] || !parts[1]) return null;
  const spans = new Set();
  for (const monthFirst of [true, false]) {
    const dates = parts.map(([, a, b, y]) => {
      const [m, d] = monthFirst ? [Number(a), Number(b)] : [Number(b), Number(a)];
      return m >= 1 && m <= 12 && d >= 1 && d <= dayCount(Number(y), m) ? `${y}-${pad(m)}-${pad(d)}` : null;
    });
    if (dates[0] && dates[1] && dates[0] <= dates[1]) spans.add(dates.join('|'));
  }
  if (spans.size > 1) return { ambiguous: true };
  if (!spans.size) return null;
  const [from, to] = [...spans][0].split('|');
  return { from, to };
}
function postingMonth(f) {
  const m = f ? /^([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/.exec(String(f.value).trim()) : null;
  const i = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  return i < 0 ? null : `${m[2]}-${pad(i + 1)}`;
}

/**
 * One middleware budget line → { ok: true, row, used } or { ok: false, reason, used }. used names the source field read
 * for each budget field (field names only, never values), so Data Health can show the mapping.
 */
export function normalizeBudgetLine(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'Not an object', used: {} };
  const f = Object.fromEntries(Object.entries(BUDGET_FIELDS).map(([k, names]) => [k, read(raw, names)]));
  const used = Object.fromEntries(Object.entries(f).filter(([, v]) => v).map(([k, v]) => [k, v.name]));

  const accountId = f.accountId && /^\d{1,12}$/.test(String(f.accountId.value)) ? String(f.accountId.value) : null;
  const accountNumber = text(f.accountNumber);
  if (!accountId && !accountNumber) return { ok: false, reason: 'No natural account (internal id or number)', used };
  // An excluded line keeps its account, so the dashboard can tell whether it falls in the scope.
  const fail = reason => ({ ok: false, reason, used, account: { id: accountId, number: accountNumber, name: text(f.accountName) } });

  // Period: an explicit month, a dated span, or a NetSuite posting period name. A year number alone is not read:
  // whether “2025” means April 2025 – March 2026 or the year before must be confirmed by Finance.
  let from = null, to = null, month = null;
  const m = f.month && MONTH.exec(String(f.month.value));
  const span = m ? null : periodSpan(f.periodStart, f.periodEnd);
  if (m) month = `${m[1]}-${m[2]}`;
  else if (span?.ambiguous) return fail('Ambiguous period dates (they read as month/day and as day/month)');
  else if (span) ({ from, to } = span);
  else month = postingMonth(f.postingPeriod);
  if (month) { from = month + '-01'; to = monthEnd(month); }
  if (!from || !to || from > to) return fail('No period dates (a fiscal-year number alone is not read)');
  if (!month && from.slice(0, 7) === to.slice(0, 7) && from.endsWith('-01') && to === monthEnd(from.slice(0, 7))) month = from.slice(0, 7);

  // Amount in CAD: the source's CAD amount, or the amount of a CAD line. No exchange rate is applied by the dashboard.
  const currency = text(f.currency)?.toUpperCase() ?? null;
  const cadAmount = num(f.amountCad), amount = num(f.amount);
  let cad = null;
  if (cadAmount !== null) cad = cadAmount;
  else if (amount !== null && currency === 'CAD') cad = amount;
  else if (amount !== null) return fail(currency ? 'Not in CAD and no CAD amount (no exchange rate is applied)' : 'Amount without a currency');
  else return fail('No numeric amount');

  const segments = {};
  for (const [k, names] of Object.entries(BUDGET_SEGMENTS)) {
    const v = text(read(raw, names));
    if (v && !/^-+$|^-\s*(none|no\s+[a-z ]+)\s*-$/i.test(v)) segments[k] = v; // NetSuite shows an empty segment as “- None -” (or “- No Location -”)
  }
  return {
    ok: true, used,
    row: {
      lineId: text(f.lineId), budgetId: text(f.budgetId), budgetName: text(f.budgetName), accountId, accountNumber, accountName: text(f.accountName), from, to, month, granularity: month ? 'month' : 'span',
      subsidiary: text(f.subsidiary), subsidiaryId: text(f.subsidiaryId), currency, amount, cad: Math.round(cad * 100) / 100,
      category: text(f.category), version: text(f.version), segments
    }
  };
}

/** The period span of one raw budget line ({ from, to }), or null when its dates cannot be read exactly. */
export function budgetLineSpan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const m = read(raw, BUDGET_FIELDS.month), mm = m && MONTH.exec(String(m.value));
  if (mm) return { from: `${mm[1]}-${mm[2]}-01`, to: monthEnd(`${mm[1]}-${mm[2]}`) };
  const span = periodSpan(read(raw, BUDGET_FIELDS.periodStart), read(raw, BUDGET_FIELDS.periodEnd));
  if (span && !span.ambiguous) return span;
  const month = span ? null : postingMonth(read(raw, BUDGET_FIELDS.postingPeriod));
  return month ? { from: month + '-01', to: monthEnd(month) } : null;
}

/**
 * Normalizes a page of lines; returns the rows, the exclusions by reason, the excluded lines' natural accounts (so a
 * scope can tell whether its budget is affected; null when the line names none), and the field mapping used.
 */
export function normalizeBudgetLines(list) {
  const rows = [], excluded = new Map(), byAccount = new Map(), used = {};
  for (const raw of list) {
    const r = normalizeBudgetLine(raw);
    for (const [k, name] of Object.entries(r.used)) (used[k] ??= new Map()).set(name, (used[k].get(name) ?? 0) + 1);
    if (r.ok) { rows.push(r.row); continue; }
    excluded.set(r.reason, (excluded.get(r.reason) ?? 0) + 1);
    const a = r.account ?? { id: null, number: null, name: null };
    const k = r.reason + '|' + (a.id ?? '') + '|' + (a.number ?? '');
    const e = byAccount.get(k) ?? { reason: r.reason, accountId: a.id, accountNumber: a.number, accountName: a.name, count: 0 };
    e.count += 1;
    byAccount.set(k, e);
  }
  return {
    rows,
    excluded: [...excluded].map(([reason, count]) => ({ reason, count })),
    excludedAccounts: [...byAccount.values()],
    fieldsUsed: Object.fromEntries(Object.entries(used).map(([k, names]) => [k, [...names].map(([name, count]) => ({ name, count }))]))
  };
}

/**
 * One entry of GET /api/v1/budget → { ok: true, header } or { ok: false, reason }. lineCount and totalAmount are kept
 * as NetSuite states them: they are the completeness and reconciliation checks of the lines read for that budget.
 */
export function normalizeBudgetHeader(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'Not an object' };
  const id = read(raw, ['budgetId', 'id']);
  const budgetId = id && /^[A-Za-z0-9_-]{1,40}$/.test(String(id.value)) ? String(id.value) : null;
  if (!budgetId) return { ok: false, reason: 'No budget id' };
  const count = num(read(raw, ['lineCount']));
  const total = num(read(raw, ['totalAmount']));
  const flag = name => (typeof raw[name] === 'boolean' ? raw[name] : null);
  return {
    ok: true,
    header: {
      budgetId, name: text(read(raw, ['budgetName', 'name'])), version: text(read(raw, BUDGET_FIELDS.version)),
      isCurrent: flag('isCurrent'), isOriginal: flag('isOriginal'), fiscalYear: num(read(raw, ['fiscalYear'])),
      financialYear: text(read(raw, ['financialYear'])), range: text(read(raw, ['budgetRange'])), currency: text(read(raw, ['currency']))?.toUpperCase() ?? null,
      lineCount: Number.isInteger(count) && count >= 0 ? count : null, totalAmount: total
    }
  };
}

const PAGE_CURSOR = /^[A-Za-z0-9+/_=-]{1,512}$/;
const lineIdOf = raw => text(read(raw, BUDGET_FIELDS.lineId));
const budgetIdOf = raw => text(read(raw, BUDGET_FIELDS.budgetId));

/**
 * Reads every page of one budget's lines and says whether the read is complete. fetchPage({ page, cursor }) returns a
 * middleware payload { data, meta }. Pages are numbered from 1 (meta.page, limit, total, totalPages, hasMore); a
 * meta.nextCursor is followed instead when the source sends one. Lines are kept once by their line id.
 *
 * The read is complete only when every check holds: each page is the one asked for; no page repeats lines already
 * read; no cursor repeats; meta.total does not change during the read; the distinct lines equal meta.total (and the
 * budget record's lineCount, when given); every line carries a line id (and the budget id asked for, when filtered).
 * The page bound is a safety stop, sized from the expected count: reaching it makes the read incomplete.
 * onProgress({ pages, totalPages, received, unique, total }) is called after each page.
 */
export async function readBudgetPages(fetchPage, { expected = null, budgetId = null, maxPages = 200, onProgress = () => {} } = {}) {
  const lines = new Map(), problems = [], cursors = new Set();
  let total = null, totalPages = null, received = 0, pages = 0, cursor = null, withoutId = 0, otherBudget = 0;
  for (let page = 1; ; page += 1) {
    if (page > maxPages) { problems.push(`Stopped at the safety bound of ${maxPages} pages.`); break; }
    const payload = await fetchPage({ page, cursor });
    pages += 1;
    if (!Array.isArray(payload?.data)) {
      // Field names only (never values), so the response contract can be confirmed.
      throw new MiddlewareError('UNEXPECTED_SHAPE', `Unexpected budget response shape (top-level fields: ${Object.keys(payload ?? {}).slice(0, 12).join(', ') || 'none'}).`);
    }
    const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
    if (Number.isInteger(meta.total)) {
      if (total === null) total = meta.total;
      else if (meta.total !== total) { problems.push(`The line count changed during the read (${total} → ${meta.total}); read again.`); total = meta.total; }
    }
    if (Number.isInteger(meta.totalPages)) totalPages ??= meta.totalPages;
    if (!cursor && Number.isInteger(meta.page) && meta.page !== page) { problems.push(`Page ${page} was answered as page ${meta.page}; the source ignores page numbers.`); break; }
    let fresh = 0;
    for (const raw of payload.data) {
      received += 1;
      const id = lineIdOf(raw);
      if (id === null) { withoutId += 1; continue; }
      if (budgetId !== null && budgetIdOf(raw) !== budgetId) otherBudget += 1;
      if (!lines.has(id)) { lines.set(id, raw); fresh += 1; }
    }
    onProgress({ pages, totalPages, received, unique: lines.size, total });
    if (payload.data.length && !fresh && !withoutId) { problems.push(`Page ${page} repeated lines already read (duplicate page).`); break; }
    const next = typeof meta.nextCursor === 'string' && PAGE_CURSOR.test(meta.nextCursor) ? meta.nextCursor : null;
    if (next) {
      if (cursors.has(next)) { problems.push('The source repeated a page cursor.'); break; }
      cursors.add(next);
      cursor = next;
      continue;
    }
    cursor = null;
    const more = meta.hasMore === true || (typeof meta.hasMore !== 'boolean' && totalPages !== null && page < totalPages);
    if (!more) break;
    if (!payload.data.length) { problems.push(`Page ${page} was empty while the source stated more lines.`); break; }
  }
  if (withoutId) problems.push(`${withoutId} line(s) carry no line id, so duplicates cannot be ruled out.`);
  if (otherBudget) problems.push(`${otherBudget} line(s) belong to another budget: the budget filter was not applied.`);
  if (total === null) problems.push('The source stated no line count (meta.total), so completeness cannot be confirmed.');
  else if (lines.size !== total) problems.push(`${lines.size} distinct line(s) read of ${total}.`);
  if (expected !== null && total !== null && expected !== total) problems.push(`The budget record states ${expected} line(s); the line route states ${total}.`);
  return { lines: [...lines.values()], received, unique: lines.size, duplicates: received - withoutId - lines.size, total, pages, totalPages, problems, complete: !problems.length };
}

/** Σ amount of raw budget lines against the budget record's totalAmount, to the cent. Null when either is missing. */
export function reconcileBudgetTotal(rawLines, totalAmount) {
  if (typeof totalAmount !== 'number' || !Number.isFinite(totalAmount)) return { reconciled: null, lineTotal: null, headerTotal: null };
  let sum = 0;
  for (const raw of rawLines) {
    const v = num(read(raw, BUDGET_FIELDS.amount));
    if (v === null) return { reconciled: false, lineTotal: null, headerTotal: totalAmount };
    sum += v;
  }
  const lineTotal = Math.round(sum * 100) / 100, headerTotal = Math.round(totalAmount * 100) / 100;
  return { reconciled: Math.abs(lineTotal - headerTotal) < 0.005, lineTotal, headerTotal };
}
