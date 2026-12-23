// Approved budget per natural account, from the read-only middleware budget lines (/api/budget on this server,
// which reads GET /api/v1/budget/lines with scope budget:read). Lines are matched to the scope by natural account
// internal id (or number when the line carries no id), and to the reporting period, entity, ledger currency and budget
// version by the lines' own fields. Nothing is guessed: a budget that cannot be matched exactly is N/A with the reason,
// an annual budget is never phased, and no exchange rate is applied. This file holds no account or amount.
import { loadingValue, na } from './model.mjs';

export const BUDGET_CONFIGURATION = 'Configuration needed (middleware owner): add the read-only budget:read scope to the dashboard’s existing middleware API key, or issue a read-only key with transaction:read and budget:read and store it as the private MIDDLEWARE_API_KEY secret. No write scope is needed. Then confirm the budget-line fields (natural account internal id, period dates or month, subsidiary, currency or CAD amount, budget version) and press Refresh.';

const round2 = x => Math.round(x * 100) / 100;
const monthEndOf = month => { const [y, m] = month.split('-').map(Number); return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };

/** Why the budget is not available from the source state (loading, refused, failed or incomplete). Null when readable. */
export function budgetSourceProblem(source) {
  if (!source || source.state === 'idle' || source.state === 'loading') return loadingValue('Approved budget lines are loading.');
  if (source.state === 'error') {
    if (source.httpStatus === 403 || source.httpStatus === 401) {
      return na(`Source-access limitation: GET ${source.path ?? '/api/v1/budget/lines'} answers HTTP ${source.httpStatus} for the dashboard key (missing scope ${source.missingScope ?? source.requiredScope ?? 'budget:read'}). This is not a zero budget.`, BUDGET_CONFIGURATION);
    }
    return na(`The budget lines could not be read: ${source.error ?? 'request failed'}. This is not a zero budget.`, 'Retry with Refresh; if it persists, the middleware owner checks /api/v1/budget/lines.');
  }
  if (!source.complete) return na(`The budget lines were read incompletely (${source.received ?? 0} of ${source.total ?? 'an unknown number of'} lines). A partial budget is not shown.`, 'Retry with Refresh.');
  return null;
}

/**
 * The approved budget of the period for the scope's natural accounts.
 * source: { state, rows, complete, fromDate, toDate, ... } from /api/budget.
 * Returns { state, total, byAccount: Map(accountId → number | N/A), noLine: Set(accountId), versions, matched, notes }.
 * state: loading | unavailable | needs-version | partial | ok. total is a number only when every account matched exactly.
 */
export function budgetFor(source, { accounts = [], range, filters = {}, version = null } = {}) {
  const empty = (state, value, extra = {}) => ({ state, total: value, byAccount: new Map(accounts.map(a => [a.id, value])), noLine: new Set(), versions: [], matched: [], notes: [], ...extra });
  const problem = budgetSourceProblem(source);
  if (problem) return empty(problem.loading ? 'loading' : 'unavailable', problem);
  if (!range?.months?.length) return empty('unavailable', na('The period has not started.'));
  // The budget of the period as NetSuite states it: the whole quarter, month or year (its nominal end); year to date
  // runs to the end of the current month.
  const from = range.months[0] + '-01', to = range.period !== 'ytd' && range.nominalTo ? range.nominalTo : monthEndOf(range.months.at(-1));
  if (source.fromDate > from || source.toDate < to) return empty('loading', loadingValue('Budget lines for this period are loading.'));

  const byId = new Map(accounts.map(a => [String(a.id), a]));
  const byNumber = new Map(accounts.filter(a => a.number).map(a => [String(a.number), a]));
  const accountOf = r => (r.accountId ? byId.get(r.accountId) : byNumber.get(String(r.accountNumber))) ?? null;
  let rows = source.rows.filter(r => accountOf(r) && r.to >= from && r.from <= to);
  const notes = [];

  // Entity and ledger currency: matched on the lines' own fields; a line without the field cannot be matched.
  for (const [key, field, label] of [['subsidiary', 'subsidiary', 'entity'], ['currency', 'currency', 'currency']]) {
    if (!filters[key]) continue;
    if (rows.some(r => !r[field])) return empty('unavailable', na(`Budget lines carry no ${label}, so a budget for the ${label} “${filters[key]}” cannot be matched.`, `Clear the ${label} filter, or the budget source provides the ${label} on each line.`));
    rows = rows.filter(r => r[field] === filters[key]);
  }
  // Budget version: one, or the one chosen. Several versions are never added together or picked automatically.
  const versions = [...new Set(rows.map(r => r.version).filter(Boolean))].sort();
  if (versions.length > 1 && !versions.includes(version)) {
    return empty('needs-version', na(`The budget source holds ${versions.length} budget versions for this period (${versions.join(', ')}). Choose the approved version; versions are never combined or picked automatically.`), { versions });
  }
  if (versions.length > 1) rows = rows.filter(r => r.version === version);

  // Period: monthly lines inside the period count; a line spanning beyond the period (e.g. an annual budget against
  // a quarter) is not phased, so that account's budget is N/A for the period.
  const byAccount = new Map(accounts.map(a => [a.id, 0]));
  const noLine = new Set(accounts.map(a => a.id));
  for (const r of rows) {
    const a = accountOf(r);
    noLine.delete(a.id);
    if (r.from < from || r.to > to) {
      byAccount.set(a.id, na(`An approved budget line for ${a.label ?? a.number} spans ${r.from} – ${r.to}, beyond the period; the dashboard never phases a budget.`, 'Choose a period that contains the whole budget line (e.g. the full year), or the budget source provides monthly lines.'));
      continue;
    }
    const cur = byAccount.get(a.id);
    if (typeof cur === 'number') byAccount.set(a.id, round2(cur + r.cad));
  }
  const unmatched = [...byAccount].filter(([, v]) => typeof v !== 'number');
  if (unmatched.length) notes.push(`${unmatched.length} natural account(s) have a budget line beyond the period (not phased).`);
  if (noLine.size) notes.push(`${noLine.size} natural account(s) in scope have no approved budget line for the period (budget 0).`);
  const total = unmatched.length ? na(`The budget of ${unmatched.length} natural account(s) cannot be stated for this period: ${unmatched[0][1].reason}`, unmatched[0][1].needs)
    : round2([...byAccount.values()].reduce((t, v) => t + v, 0));
  return { state: unmatched.length ? 'partial' : 'ok', total, byAccount, noLine, versions, version: versions.length > 1 ? version : versions[0] ?? null, matched: rows, notes };
}

/** Sum of the budgets of some accounts: a number only when each is a number. */
export function budgetOfAccounts(result, ids) {
  let total = 0;
  for (const id of ids) {
    const v = result.byAccount.get(id);
    if (typeof v !== 'number') return v ?? result.total;
    total += v;
  }
  return round2(total);
}
