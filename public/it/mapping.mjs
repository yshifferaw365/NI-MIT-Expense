// IT classification for the NI-MIT IT Budget & Transaction Dashboard.
//
// IT spend is identified by GL account only, never by vendor name or memo text.
// Source: the chart of accounts as reported by the middleware. Every sub-account under the parent
// "Expense : Information Technology" is mapped below. The dashboard checks at runtime that each
// loaded line's account still sits under that parent, and reports any mismatch in Data Health.
// Finance owns this list: confirm it, then add, remove or re-categorise accounts here.
export const IT_MAPPING = Object.freeze({
  version: '2026-12-22',
  basis: 'GL account (chart of accounts)',
  parent: 'Expense : Information Technology',
  status: 'Derived from the chart-of-accounts IT parent; pending Finance sign-off',
  accounts: Object.freeze([
    Object.freeze({ number: '5151', category: 'Telecom & internet' }),
    Object.freeze({ number: '5152', category: 'Mobile & cellular' }),
    Object.freeze({ number: '5153', category: 'IT hardware & software < $5k' }),
    Object.freeze({ number: '5154', category: 'Software licensing' }),
    Object.freeze({ number: '5155', category: 'IT consumables' }),
    Object.freeze({ number: '5156', category: 'Outsourced IT services' })
  ]),
  // Optional, for later: project or cost-centre rules once Finance verifies them. Empty means unused.
  projects: Object.freeze([]),
  costCentres: Object.freeze([])
});

// NI fiscal year runs April to March. Change startMonth if Finance reports on another basis.
export const FISCAL = Object.freeze({ startMonth: 4, basis: 'April–March fiscal year' });

// Earliest date with operational data in the middleware (system cutover).
// Earlier periods are reported as unavailable, never as zero.
export const DATA_START = '2025-03-31';

// Categorical colours follow the GL account (fixed order, never re-ranked).
// This order passed the palette validator for the light surface, including the donut wrap-around.
export const CATEGORY_COLORS = Object.freeze(['#A4343A', '#257de0', '#00b894', '#f2a600', '#6a4ce2', '#ee7fac']);
