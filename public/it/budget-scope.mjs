// The budget resolution of the NI-MIT IT dashboard, shared by every budget figure:
// - the Executive Overview KPI cards and the Annual Budget Reference;
// - Budget vs Actual by Natural Account Group and the Natural Account Financial Summary;
// - the Budget vs. Actual page (IT budget lines, waterfall, gauge and allocation);
// - Management Attention, the Alerts page, the forecast card, the Budget Report, the budget-line drill-down and every
//   export of them.
// Pure functions: no fetching, no storage, no estimates.
//
// Strict entity filtering:
// - With an entity selected, every figure is the selected entity's own: budget, actuals, hard commitments, Total
//   Forecast, Budget Available and Budget Available %. Its budget is its verified budget (budget.mjs
//   budgetEntityMapping): budget lines held at the entity, lines attributed to it by NetSuite dimensions, a budget
//   applied to it in full, or a Finance-confirmed allocation. Where none is verified, the budget and every measure that
//   needs it are N/A with the reason. A consolidated figure never stands in for an entity's.
// - With All subsidiaries, every figure is the consolidated one (each budget line counted once).
// - The HQ / Consolidated Budget card (the first Executive Overview KPI, app.mjs hqBudgetOf) is the only figure that
//   ignores the entity filter. It is labelled as such and never used to calculate an entity's figure.
// - N/A stays N/A with its reason, never a zero. Reasons include budget lines that are loading or unreadable, a budget
//   held centrally with no verified ownership, a filter the budget lines cannot carry, and a quarter or a month of an
//   annual budget (the dashboard never phases a budget).
// No monthly budget and no allocation to an entity is ever estimated here.
import { isNA, na } from './model.mjs';

export const HQ_LABEL = 'HQ / Consolidated';
export const ALL_ENTITIES = 'All subsidiaries';
/** Approved budget in Charcoal, actual expenditure in Carmine, in every budget chart. */
export const BUDGET_COLORS = Object.freeze({ budget: '#17374b', actual: '#9d2130' });
/** The budget-based measures of a row; Actuals, Hard Commitments and Total Forecast are expenditure. */
export const BUDGET_SIDE_KEYS = Object.freeze(['budget', 'available', 'availablePct', 'remaining', 'utilization', 'variance']);

/** The selected entity of a view, or null for All subsidiaries. */
export const selectedEntity = view => view?.filters?.subsidiary || null;
/** The name of a view's scope, for KPI subtitles and graph headings: the selected entity, or All subsidiaries. */
export const scopeName = view => selectedEntity(view) ?? ALL_ENTITIES;

/**
 * The budget scope of a view: the selected entity, or All subsidiaries. Always the view's own figures.
 * Returns { kind: 'entity' | 'all', entity, name }.
 */
export function resolveBudgetScope(view) {
  const entity = selectedEntity(view);
  return { kind: entity ? 'entity' : 'all', entity, name: entity ?? ALL_ENTITIES };
}

/**
 * One row (the parent, a natural account group or a natural account) with its budget-side measures following the
 * view's approved budget. Where that is N/A (no verified budget for the entity, or a filter the budget lines cannot
 * carry, such as a project), the row's budget-side measures are N/A for the same reason, so no row shows a budget the
 * Budget KPI does not. Actuals, Hard Commitments and Total Forecast are never changed. Returns a copy, or the row.
 */
export function resolveBudgetRow(row, rootBudget = null) {
  if (!row) return row;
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

/** Labels of the budget and actual series and columns, named for the view's scope (the entity, or All subsidiaries). */
export function budgetSeriesLabels(scope) {
  const name = scope?.name ?? ALL_ENTITIES;
  return { budget: `Approved budget (${name})`, actual: `Actual expenditure (${name})`, actualShort: 'Actuals',
    scopeNote: scope?.entity ? `Selected entity “${scope.entity}”: the approved budget, actuals, hard commitments and balances are “${scope.entity}”’s own. The HQ / Consolidated budget is shown only in the first Executive Overview card.` : null };
}

const round2 = x => Math.round(x * 100) / 100;
