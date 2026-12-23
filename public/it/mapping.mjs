// IT scope of the NI-MIT IT Budget & Transaction Dashboard: which NetSuite natural accounts (GL accounts) are IT.
//
// IT spend is identified by natural account only, never by vendor name or memo text. This list holds stable
// identifiers only (account number and NetSuite internal id): names, parents and categories are read from NetSuite
// at run time (see accounts.mjs), so nothing here restates the chart of accounts. Every sub-account under the parent
// "Expense : Information Technology" is listed; the dashboard checks at run time that each loaded line's account
// still sits under that parent and that its internal id matches, and reports any mismatch in Data Health.
// Finance owns this list: confirm it, then add or remove accounts here.
export const IT_MAPPING = Object.freeze({
  version: '2026-12-23',
  basis: 'Natural account (NetSuite GL account), named from NetSuite',
  parent: 'Expense : Information Technology',
  status: 'Derived from the NetSuite IT parent account; pending Finance sign-off',
  accounts: Object.freeze([
    Object.freeze({ number: '5151', id: '1455' }),
    Object.freeze({ number: '5152', id: '1456' }),
    Object.freeze({ number: '5153', id: '1457' }),
    Object.freeze({ number: '5154', id: '1458' }),
    Object.freeze({ number: '5155', id: '1459' }),
    Object.freeze({ number: '5156', id: '1460' })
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
