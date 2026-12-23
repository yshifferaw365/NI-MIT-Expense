// Approved budget lines from the NI middleware (GET /api/v1/budget/lines, read-only, scope budget:read).
// The endpoint's response contract is not published: it answers HTTP 403 to a key without budget:read before it
// validates anything. A line is therefore read only under the field names below. A line whose natural account,
// period or CAD amount cannot be read is excluded with its reason and counted, never guessed, converted or defaulted.
// Nothing here holds an account, an amount or a budget value.

export const BUDGET_LINES_PATH = '/api/v1/budget/lines';
export const BUDGET_SCOPE = 'budget:read';

/** Accepted field names per budget field, in order of preference. Dotted names read nested objects. */
export const BUDGET_FIELDS = Object.freeze({
  lineId: ['id', 'lineId', 'budgetLineId'],
  accountId: ['accountId', 'accountInternalId', 'account.id'],
  accountNumber: ['accountNumber', 'account.number', 'account.acctNumber'],
  month: ['month', 'periodMonth'],
  periodStart: ['periodStartDate', 'periodStart', 'startDate'],
  periodEnd: ['periodEndDate', 'periodEnd', 'endDate'],
  postingPeriod: ['postingPeriod', 'periodName', 'period.name'],
  subsidiary: ['subsidiary', 'subsidiaryName', 'subsidiary.name'],
  subsidiaryId: ['subsidiaryId', 'subsidiary.id'],
  currency: ['currency', 'currencyCode', 'currency.symbol'],
  amount: ['amount', 'budgetAmount'],
  amountCad: ['amountCad', 'cadAmount', 'amountCAD'],
  category: ['category', 'budgetCategory', 'category.name'],
  version: ['version', 'budgetVersion', 'scenario', 'scenario.name']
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

  // Period: an explicit month, a dated span, or a NetSuite posting period name. A year number alone is not read:
  // whether “2025” means April 2025 – March 2026 or the year before must be confirmed by Finance.
  let from = null, to = null, month = null;
  const m = f.month && MONTH.exec(String(f.month.value));
  if (m) month = `${m[1]}-${m[2]}`;
  else if (dateOf(f.periodStart) && dateOf(f.periodEnd)) { from = dateOf(f.periodStart); to = dateOf(f.periodEnd); }
  else month = postingMonth(f.postingPeriod);
  if (month) { from = month + '-01'; to = monthEnd(month); }
  if (!from || !to || from > to) return { ok: false, reason: 'No period dates (a fiscal-year number alone is not read)', used };
  if (!month && from.slice(0, 7) === to.slice(0, 7) && from.endsWith('-01') && to === monthEnd(from.slice(0, 7))) month = from.slice(0, 7);

  // Amount in CAD: the source's CAD amount, or the amount of a CAD line. No exchange rate is applied by the dashboard.
  const currency = text(f.currency)?.toUpperCase() ?? null;
  const cadAmount = num(f.amountCad), amount = num(f.amount);
  let cad = null;
  if (cadAmount !== null) cad = cadAmount;
  else if (amount !== null && currency === 'CAD') cad = amount;
  else if (amount !== null) return { ok: false, reason: currency ? 'Not in CAD and no CAD amount (no exchange rate is applied)' : 'Amount without a currency', used };
  else return { ok: false, reason: 'No numeric amount', used };

  return {
    ok: true, used,
    row: {
      lineId: text(f.lineId), accountId, accountNumber, from, to, month, granularity: month ? 'month' : 'span',
      subsidiary: text(f.subsidiary), subsidiaryId: text(f.subsidiaryId), currency, amount, cad: Math.round(cad * 100) / 100,
      category: text(f.category), version: text(f.version)
    }
  };
}

/** Normalizes a page of lines; returns the rows, the exclusions by reason, and the field mapping used. */
export function normalizeBudgetLines(list) {
  const rows = [], excluded = new Map(), used = {};
  for (const raw of list) {
    const r = normalizeBudgetLine(raw);
    for (const [k, name] of Object.entries(r.used)) (used[k] ??= new Map()).set(name, (used[k].get(name) ?? 0) + 1);
    if (r.ok) rows.push(r.row); else excluded.set(r.reason, (excluded.get(r.reason) ?? 0) + 1);
  }
  return {
    rows,
    excluded: [...excluded].map(([reason, count]) => ({ reason, count })),
    fieldsUsed: Object.fromEntries(Object.entries(used).map(([k, names]) => [k, [...names].map(([name, count]) => ({ name, count }))]))
  };
}
