// Rules of the NI-MIT IT Budget & Transaction Dashboard. This file holds no natural account, account name, group or
// amount: the scope is built at run time (scope.mjs) from the accounts discovered in NetSuite GL lines through the
// read-only middleware, under the NetSuite parent account chosen in the dashboard. IT spend is identified by natural
// account only, never by vendor name or memo text.

/** Before discovery: no scope. Every figure that needs the scope stays loading or N/A until one is set. */
export const EMPTY_SCOPE = Object.freeze({
  version: null,
  basis: 'Natural accounts discovered from NetSuite GL lines (read-only middleware), named from NetSuite',
  parent: null,
  status: 'No natural account scope yet: discovering accounts from the general ledger',
  discovered: false,
  months: Object.freeze([]),
  accounts: Object.freeze([]),
  projects: Object.freeze([]),
  costCentres: Object.freeze([])
});

/**
 * The active natural-account scope (a live binding: every module that imports IT_MAPPING sees the current scope).
 * Set only by the controller after discovery, or by tests with synthetic scopes.
 */
export let IT_MAPPING = EMPTY_SCOPE;
export function setItScope(scope) { IT_MAPPING = scope ?? EMPTY_SCOPE; }

// Year bases. NI's fiscal year runs April to March (Finance reporting rule) and is the default; the calendar year
// (January to December) is offered separately for calendar-year reporting. A year is named by its first calendar year.
export const YEAR_BASES = Object.freeze({
  fiscal: Object.freeze({ key: 'fiscal', startMonth: 4, basis: 'April–March fiscal year', noun: 'fiscal year' }),
  calendar: Object.freeze({ key: 'calendar', startMonth: 1, basis: 'January–December calendar year', noun: 'calendar year' })
});
/** The active year basis (a live binding, like IT_MAPPING). Set only by the controller's Year basis control or by tests. */
export let FISCAL = YEAR_BASES.fiscal;
export function setYearBasis(key) { FISCAL = YEAR_BASES[key] ?? YEAR_BASES.fiscal; return FISCAL; }

// NetSuite go-live in the middleware (system cutover, not a financial figure). Earlier dates hold only migration lines
// (the source's own line counts per fiscal year are shown in Data Health), so comparisons that reach before this date
// are reported as unavailable, never as zero.
export const DATA_START = '2025-03-31';

// Categorical colours follow the natural account's position in the scope (fixed order, never re-ranked).
// This order passed the palette validator for the light surface, including the donut wrap-around.
export const CATEGORY_COLORS = Object.freeze(['#9D2130', '#257de0', '#00b894', '#f2a600', '#6a4ce2', '#ee7fac']);
