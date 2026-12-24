// Navigation of the NI-MIT IT dashboard: the grouped sidebar's routes (URL hash) and the module each opens.
// Budget Report is the NetSuite budget report (groups → natural accounts → budget lines) on its own page.
// Every earlier module hash still opens (saved views and links keep working). Forecast & Commitments and Budget
// Availability open the Budget vs. Actual module at their panels; Alerts & Exceptions is a view of Data Health &
// Reconciliation; Reports & Export gathers the exports and detailed reports that already exist. Labels only, never data.
export const ROUTES = {
  overview: { tab: 'overview', label: 'Executive Overview', sub: 'The six budget report KPIs, budget vs actual, spending intensity and management attention' },
  analytics: { tab: 'analytics', label: 'IT Expense Analysis', sub: 'IT spend by natural account, region, project, subsidiary, source document and currency' },
  budgetreport: { tab: 'budgetreport', label: 'Budget Report', sub: 'NetSuite budget report by natural account group and natural account: full-year approved budget, actuals, hard commitments, total forecast and budget available' },
  budget: { tab: 'budget', label: 'Budget vs. Actual', sub: 'Budget lines, payment status, commitments and open purchase orders by natural account' },
  commitments: { tab: 'budget', label: 'Forecast & Commitments', anchor: 'panel-commit-waterfall', sub: 'Posted actuals plus outstanding purchase-order commitments (Total Forecast)' },
  availability: { tab: 'budget', label: 'Budget Availability', anchor: 'panel-pay-allocation', sub: 'Budget allocation: paid, unpaid, commitments and the available balance (needs an approved budget)' },
  vendors: { tab: 'vendors', label: 'Spending Analytics', sub: 'Vendor spend, Pareto concentration and year-over-year concentration' },
  transactions: { tab: 'transactions', label: 'Transaction Explorer', sub: 'Every loaded GL line: search, sort, filter, export and drill down to the transaction' },
  trends: { tab: 'trends', label: 'Trends & Forecast', sub: 'Monthly spend vs the prior year, run-rate projection and seasonality' },
  reports: { tab: 'reports', label: 'Reports & Export', sub: 'CSV exports, printable views and the detailed KPI reports' },
  health: { tab: 'health', label: 'Data Health & Reconciliation', nav: 'health', sub: 'Sources, coverage, reconciliation, discovery and data states' },
  alerts: { tab: 'alerts', label: 'Alerts & Exceptions', nav: 'health', sub: 'Exceptions found in the loaded records, each with its evidence' },
  finconfig: { tab: 'finconfig', label: 'Financial Configuration', sub: 'Optional pilot, disabled by default · Finance-confirmed budget ownership: which approved budget held at one entity belongs to another, by fiscal year and natural account, with two-person approval, reconciliation and change history' }
};
// Views shown as tabs under the page title for a route with siblings.
export const SUBVIEWS = { health: ['health', 'alerts'], alerts: ['health', 'alerts'] };
/** The sidebar groups, in order (index.html carries the same links, so navigation shows before any script runs). */
export const NAV_GROUPS = [
  ['Financial Overview', ['overview', 'analytics']],
  ['Budget & Forecast', ['budgetreport', 'budget', 'commitments', 'availability']],
  ['Analysis & Reports', ['vendors', 'transactions', 'trends', 'reports']],
  ['Administration', ['health', 'finconfig']]
];
