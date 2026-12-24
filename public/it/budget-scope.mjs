// The one budget-resolution decision of the NI-MIT IT dashboard, shared by every budget figure:
// - the KPI cards and the Annual Budget Reference;
// - Budget vs Actual by Natural Account Group and the Natural Account Financial Summary;
// - the Budget vs. Actual page (IT budget lines, waterfall, gauge and allocation);
// - Management Attention, the Alerts page (over budget), the forecast card, the Budget Report, the budget-line
//   drill-down and every export of them.
// Pure functions: no fetching, no storage, no estimates.
//
// A view's budget figures are resolved once, in one of three ways:
// - own: the view's own approved budget. This covers All subsidiaries, an entity's own budget lines, lines attributed
//   or applied to it from NetSuite dimensions, and a Finance-confirmed allocation. Budget and expenditure cover the
//   same scope.
// - consolidated: an entity filter where the entity has no approved allocation of its own (the budget is held at
//   another entity: not-applicable, finance-blocked), or where the entity is the only holder and has no IT postings or
//   open POs of its own (holderOnly). The budget-side figures (budget, remaining or variance, Budget Available, %,
//   utilization) are those of All subsidiaries for the same fiscal year, natural accounts and filters, labelled
//   HQ / Consolidated, beside the entity's own expenditure.
// - N/A: no budget. Its reason stays the value everywhere, never a zero. Reasons include budget lines that are
//   loading or unreadable, a filter the budget lines cannot carry, and a quarter or month of an annual budget (the
//   dashboard never phases a budget).
// No monthly budget and no allocation to an entity is ever estimated here.
import { formatCad, isNA, na } from './model.mjs';
import { consolidatedWording } from './budget.mjs';

export const HQ_LABEL = 'HQ / Consolidated';
/** Approved budget in Charcoal, actual expenditure in Carmine, in every budget chart. */
export const BUDGET_COLORS = Object.freeze({ budget: '#17374b', actual: '#9d2130' });
/** The budget-based measures of a row; Actuals, Hard Commitments and Total Forecast are expenditure. */
export const BUDGET_SIDE_KEYS = Object.freeze(['budget', 'available', 'availablePct', 'remaining', 'utilization', 'variance']);
/** entity: the entity's own expenditure beside the resolved budget. consolidated: budget and expenditure of All subsidiaries. */
export const COMPARE_MODES = Object.freeze(['entity', 'consolidated']);

const naNotLoading = x => isNA(x) && !x.loading;
const heldText = holders => (holders.length === 1 ? `held at “${holders[0]}”` : holders.length ? `held at ${holders.map(h => `“${h}”`).join(', ')}` : 'held centrally');

/**
 * resolveBudgetScope(view, { anyPeriod, position }): how this view's budget figures are resolved.
 * - view: the dashboard view. view.annual.consolidated is the All-subsidiaries comparison (app.mjs consolidatedOf), built
 *   only where the entity has no allocation of its own or is the only holder without postings of its own.
 * - position: the view's own budget position (default view.payments.position); the Budget Report passes its own total.
 * - anyPeriod: the Budget Report and the annual reference compare the full-year budget with fiscal-year-to-date actuals
 *   whatever the reporting period. Every other view resolves HQ / Consolidated for Year to date and the full year only:
 *   a quarter or a month has no budget of its own, for All subsidiaries as for an entity.
 * Returns { kind: 'own' | 'consolidated', consolidated, holderOnly, cons, entity, label, words, held, holders }.
 */
export function resolveBudgetScope(view, { anyPeriod = false, position = view?.payments?.position } = {}) {
  const a = view?.annual, cons = a?.consolidated ?? null;
  const own = { kind: 'own', consolidated: false, holderOnly: false, cons: null, entity: view?.filters?.subsidiary || null, label: null, words: null, held: null, holders: [] };
  if (!cons || typeof cons.budget !== 'number') return own;
  if (!anyPeriod && !a.sameWindow) return own;
  // The entity's own budget N/A (no allocation), or, for the holder without postings of its own, its own Budget
  // Available N/A (it has no Total Forecast of its own). A figure still loading is never replaced.
  if (!(naNotLoading(position?.budget) || (cons.holderOnly && naNotLoading(position?.available)))) return own;
  const holders = (cons.holders ?? []).filter(Boolean);
  return { kind: 'consolidated', consolidated: true, holderOnly: Boolean(cons.holderOnly), cons, entity: cons.entity, label: HQ_LABEL, words: consolidatedWording(cons), held: heldText(holders), holders };
}

/**
 * One row (the parent, a natural account group or a natural account) with its budget-side measures resolved:
 * - consolidated scope: the HQ / Consolidated measures of the same row (consRow) replace its own N/A ones. For the
 *   holder, they replace its N/A balances; its own budget stays.
 * - own scope: the row follows the view's approved budget. Where that is N/A (for instance a project filter the budget
 *   lines cannot carry), the row's budget-side measures are N/A for the same reason, so no row shows a budget the KPI
 *   does not.
 * Actuals, Hard Commitments and Total Forecast are never changed. Returns a copy.
 */
export function resolveBudgetRow(row, consRow, scope, rootBudget = null) {
  if (!row) return row;
  if (scope?.consolidated) {
    if (!consRow) return row;
    // The only holder without postings of its own: every row takes the consolidated balances (as its Budget Available
    // KPI does), never its budget less its own zero spend. A loading row stays loading.
    const replace = naNotLoading(row.budget) || (scope.holderOnly && (naNotLoading(row.available) || (typeof row.budget === 'number' && !row.available?.loading)));
    if (!replace) return row;
    const own = scope.holderOnly && typeof row.budget === 'number';
    return { ...row, budget: own ? row.budget : consRow.budget, available: consRow.available, availablePct: consRow.availablePct, remaining: consRow.remaining,
      utilization: consRow.utilization, variance: consRow.remaining ?? consRow.variance, consolidated: true, ...(consRow.budgetLines ? { budgetLines: consRow.budgetLines } : {}) };
  }
  if (isNA(rootBudget) && typeof row.budget === 'number') {
    const why = rootBudget.loading ? rootBudget : na(rootBudget.reason, rootBudget.needs);
    return { ...row, budget: why, available: why, availablePct: why, remaining: why, utilization: why, variance: why };
  }
  return row;
}

/**
 * Natural account budget totals against the approved budget KPI. groups: the resolved group rows (each with budget).
 * root: the resolved parent budget. kpi: the Budget KPI value. state:
 * - reconciled: Σ groups = parent = KPI;
 * - difference: they differ, and the difference is shown;
 * - na: no budget for this scope (every row N/A);
 * - loading.
 */
export function reconcileBudget({ groups = [], root = null, kpi = null } = {}) {
  const loading = [root, kpi, ...groups.map(g => g.budget)].some(x => x?.loading);
  if (loading) return { state: 'loading', groupsSum: null, root: null, kpi: null, difference: null };
  const nums = groups.map(g => g.budget).filter(x => typeof x === 'number');
  if (typeof kpi !== 'number' || typeof root !== 'number' || !groups.length || nums.length !== groups.length) {
    return { state: typeof kpi !== 'number' && !nums.length ? 'na' : 'difference', groupsSum: nums.length ? round2(nums.reduce((t, x) => t + x, 0)) : null,
      root: typeof root === 'number' ? root : null, kpi: typeof kpi === 'number' ? kpi : null, difference: null };
  }
  const groupsSum = round2(nums.reduce((t, x) => t + x, 0));
  const tol = 0.01 * Math.max(1, groups.length);
  const difference = round2(groupsSum - kpi);
  return { state: Math.abs(difference) <= tol && Math.abs(root - kpi) <= 0.01 ? 'reconciled' : 'difference', groupsSum, root, kpi, difference };
}

/** Labels of the budget and actual series and columns, for the scope and comparison mode. */
export function budgetSeriesLabels(scope, mode = 'entity') {
  if (!scope?.consolidated) return { budget: 'Approved budget', actual: 'Actual expenditure', actualShort: 'Actuals', scopeNote: null };
  if (mode === 'consolidated') {
    return { budget: `Approved budget (${HQ_LABEL})`, actual: 'Actual expenditure (all subsidiaries)', actualShort: 'Actuals (all subsidiaries)',
      scopeNote: `Consolidated comparison: the approved budget ${scope.held} against the actuals and open purchase orders of all subsidiaries. Budget and expenditure cover the same scope.` };
  }
  return { budget: `Approved budget (${HQ_LABEL})`, actual: `Actual expenditure (${scope.entity})`, actualShort: `Actuals (${scope.entity})`,
    scopeNote: `${scope.words.why}. The approved budget bars and the budget-based measures are the ${HQ_LABEL} figures (all subsidiaries; budget ${scope.held}): ${scope.words.notOwn}. The actual bars, actuals and commitments are “${scope.entity}”’s own expenditure. For budget and expenditure on the same scope, choose the consolidated comparison.` };
}

const round2 = x => Math.round(x * 100) / 100;

/**
 * The over-budget alert, resolved like the KPI cards. Where the view's budget scope is HQ / Consolidated, the
 * "budget-based alerts unavailable" notice for the entity's own N/A budget is replaced by the alert of the
 * consolidated balance (All subsidiaries, labelled HQ / Consolidated, never the entity's allocation):
 * - critical when Budget Available is negative;
 * - warning when less than 10 % of the budget is available;
 * - otherwise no over-budget alert, as for a budget of its own.
 * The thresholds and wording follow the existing alert (payments.mjs). Returns the alerts list, changed or not.
 */
export function resolveBudgetAlerts(view) {
  const alerts = view?.alerts ?? [];
  const scope = resolveBudgetScope(view);
  if (!scope.consolidated) return alerts;
  const { cons } = scope;
  if (typeof cons.available !== 'number') return alerts;
  const rest = alerts.filter(a => a.rule !== 'overBudget' || a.scope === 'consolidated');
  if (rest.some(a => a.rule === 'overBudget')) return alerts;
  const whole = 'the full-year HQ / Consolidated budget'; // the consolidated comparison is always the full-year budget
  const who = `HQ / Consolidated (all subsidiaries; budget ${scope.held}): not “${scope.entity}”’s allocation.`;
  const keys = (cons.view?.actualRows ?? []).map(r => r.lineKey);
  const pct = typeof cons.availablePct === 'number' ? cons.availablePct : null;
  let alert = null;
  if (cons.available < 0) alert = { severity: 'critical', title: `Consolidated Total Forecast exceeds ${whole}`, detail: `Budget available ${formatCad(cons.available, { compact: true })}: actuals + hard commitments of all subsidiaries exceed ${whole}. ${who}` };
  else if (pct !== null && pct < 0.1) alert = { severity: 'warning', title: `Less than 10% of ${whole} available`, detail: `Budget available ${formatCad(cons.available, { compact: true })} (${Math.round(pct * 1000) / 10}% of ${whole}). ${who}` };
  if (!alert) return rest;
  const order = { critical: 0, warning: 1, info: 2 };
  return [...rest, { rule: 'overBudget', scope: 'consolidated', lineKeys: keys, ...alert }].sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3));
}
