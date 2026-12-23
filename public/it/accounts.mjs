// Natural accounts: the NetSuite GL accounts behind the dashboard, described from the middleware's own records.
//
// The middleware has no Natural Account report, account list, parent filter or Group field (checked with read-only
// GETs: every accounts, natural-account, chart-of-accounts and reports path answers 404). What it does expose, on every
// transaction line, is account {id, number, name, type}, where name is NetSuite's full hierarchy path
// ("<top level> : <parent> : <account>"). So, with nothing typed by hand:
//   natural account = the GL account (internal id and number), discovered from GL lines and named from NetSuite;
//   parent          = the account's parent in the NetSuite hierarchy (its path without the last segment);
//   category/group  = the hierarchy level directly below the scope root (the NetSuite parent chosen as scope).
// The scope (which accounts) is built at run time in scope.mjs from the accounts discovered on GL lines.
/** NetSuite sends some names HTML-escaped (for example "&lt; $5k"); decode the standard entities for display. Text only, never markup. */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const decodeEntities = text => (typeof text === 'string' && text.includes('&')
  ? text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(parseInt(e.slice(1 + (e[1] === 'x' || e[1] === 'X')), e[1] === 'x' || e[1] === 'X' ? 16 : 10) || 32) : ENTITIES[e.toLowerCase()] ?? m)
  : text);
const decodeName = s => decodeEntities(String(s ?? ''));
// Expense account types (NetSuite "Expense" and "Other Expense"). Deferred expense is a balance-sheet type, not spend.
const EXPENSE_TYPE = /^(expense|other ?expense|othexpense)$/i;
export const isExpenseType = type => EXPENSE_TYPE.test(String(type ?? '').trim());
export const accountPath = name => decodeName(name).split(' : ').map(s => s.trim()).filter(Boolean);

/** One line's account, described from its NetSuite path relative to the IT scope root. */
export function describeAccount(row, mapping) {
  const path = accountPath(row?.accountName);
  const root = accountPath(mapping.parent);
  const under = root.length > 0 && path.length >= root.length && root.every((segment, i) => path[i] === segment);
  const below = under ? path.slice(root.length) : [];
  // Lines posted to the scope root itself form their own group, so the parent total still adds up.
  const category = !under ? null : below.length ? below[0] : `${path.at(-1)} (posted to parent)`;
  return {
    id: row?.accountId ?? null, number: String(row?.accountNumber ?? ''), type: row?.accountType ?? null,
    name: path.join(' : ') || null, leaf: path.at(-1) ?? null, parent: path.slice(0, -1).join(' : ') || null,
    underRoot: under, category, depth: below.length
  };
}

const placeholder = number => `GL ${number} (name not loaded)`;
const keyOf = a => (a.id ? 'id:' + a.id : 'n:' + a.number);
/** The scope account a line belongs to: by NetSuite internal id; by number only when the line carries no id. */
export function scopeEntry(row, byId, byNumber) {
  const id = row?.accountId;
  if (id !== null && id !== undefined && id !== '') return byId.get(String(id)) ?? null;
  return byNumber.get(String(row?.accountNumber ?? '')) ?? null;
}
export const scopeIndex = accounts => ({
  byId: new Map(accounts.filter(a => a.id).map(a => [String(a.id), a])),
  byNumber: new Map(accounts.map(a => [String(a.number), a]))
});
/**
 * The scope's accounts, named and grouped from NetSuite. rows: any loaded lines (current, prior, PO).
 * Each account takes the name most often seen on its lines under the scope root, else the name the discovery read.
 */
export function resolveMapping(base, rows) {
  const { byId, byNumber } = scopeIndex(base.accounts);
  const seen = new Map();
  for (const r of rows) {
    const a = scopeEntry(r, byId, byNumber);
    if (!a || !r.accountName) continue;
    const k = keyOf(a);
    const s = seen.get(k) ?? { names: new Map(), ids: new Set(), numbers: new Set(), types: new Set() };
    s.names.set(r.accountName, (s.names.get(r.accountName) ?? 0) + 1);
    if (r.accountId !== null && r.accountId !== undefined) s.ids.add(String(r.accountId));
    if (r.accountNumber !== null && r.accountNumber !== undefined) s.numbers.add(String(r.accountNumber));
    if (r.accountType) s.types.add(r.accountType);
    seen.set(k, s);
  }
  const accounts = base.accounts.map((a, slot) => {
    const s = seen.get(keyOf(a));
    const names = s ? [...s.names] : a.discoveredName ? [[a.discoveredName, 0]] : [];
    const ranked = names.map(([name, count]) => ({ name, count, d: describeAccount({ accountName: name, accountNumber: a.number }, base) }))
      .sort((x, y) => Number(y.d.underRoot) - Number(x.d.underRoot) || y.count - x.count || x.name.localeCompare(y.name));
    const d = ranked[0]?.d ?? null;
    const ids = s ? [...s.ids] : [];
    const numbers = s ? [...s.numbers] : [];
    return Object.freeze({
      ...a, slot, named: Boolean(d), onLines: Boolean(s), name: d?.name ?? null, leaf: d?.leaf ?? null, parent: d?.parent ?? null,
      category: d?.underRoot ? d.category : d ? d.leaf : placeholder(a.number),
      label: d ? `${a.number} · ${d.leaf}` : placeholder(a.number),
      seenIds: ids,
      // Identifier check: the loaded lines carry the same internal id and number as the discovered account.
      idMatches: s ? (ids.every(id => !a.id || id === String(a.id)) && numbers.every(n => n === String(a.number))) : null,
      names: ranked.map(x => decodeName(x.name)), types: s ? [...s.types] : a.type ? [a.type] : []
    });
  });
  const groups = [];
  for (const a of accounts) {
    const g = groups.find(x => x.key === a.category);
    if (g) g.accounts.push(a); else groups.push({ key: a.category, label: a.category, slot: a.slot, accounts: [a] });
  }
  return Object.freeze({ ...base, resolved: true, accounts: Object.freeze(accounts), groups: Object.freeze(groups.map(g => Object.freeze({ ...g, accounts: Object.freeze(g.accounts) }))) });
}

/** Category order follows the account-number order (colours follow the account, never the rank). */
export const categoriesOf = mapping => [...new Set(mapping.accounts.map(a => a.category ?? placeholder(a.number)))];

/**
 * Field availability of the Natural Account source, for Data Health and the KPI reports.
 * Each entry: { field, status: 'available'|'derived'|'unavailable', source, note }.
 */
export function naturalAccountFields(mapping, { sources = {}, coverage = null } = {}) {
  const onLines = mapping.accounts?.filter(a => a.onLines).length ?? 0;
  const months = mapping.months?.length ? `${mapping.months.length} month(s) read: ${mapping.months[0]} – ${mapping.months.at(-1)}` : 'no month read yet';
  const accountsEndpoint = sources.naturalAccounts?.httpStatus ? `GET ${sources.naturalAccounts.path} answers HTTP ${sources.naturalAccounts.httpStatus}` : 'No natural-account endpoint in the middleware';
  return [
    { field: 'Natural account list (chart of accounts)', status: 'derived', source: 'Distinct accounts on GL lines (GET /api/v1/transactions/lines, all accounts)', note: `${accountsEndpoint}; accounts are discovered from the GL instead (${months}). An account with no lines in the months read is not listed.` },
    { field: 'Natural account internal ID', status: 'available', source: 'line account.id', note: `${mapping.accounts?.length ?? 0} account(s) in scope; ${onLines} on loaded lines.` },
    { field: 'Account number', status: 'available', source: 'line account.number', note: 'Shown with the name; the internal id is the key.' },
    { field: 'Account name', status: 'available', source: 'line account.name (NetSuite hierarchy path)', note: 'Named at run time from the newest lines; a rename shows after refresh.' },
    { field: 'Parent account', status: 'derived', source: 'NetSuite hierarchy path', note: 'The path without its last segment. The parent’s own internal id and number are not exposed.' },
    { field: 'Account type', status: 'available', source: 'line account.type', note: 'Only expense types count as actual expenditure.' },
    { field: 'Active / inactive flag', status: 'unavailable', source: 'Not on GL lines; no account endpoint', note: 'A deactivated account shows by its last month with lines.' },
    { field: 'Natural Account Group', status: 'unavailable', source: 'No Group field and no Natural Account report in the middleware', note: 'Groups follow the NetSuite hierarchy below the scope root instead.' },
    { field: 'Coverage of the reporting period', status: coverage?.state === 'complete' ? 'available' : 'derived', source: 'Months read completely (lines read = the middleware’s meta.total)', note: coverage?.text ?? 'Shown once the months of the reporting year have been read.' },
    { field: 'Subsidiary', status: 'available', source: 'line subsidiary', note: 'Entity filter.' },
    { field: 'Approved budget by natural account, fiscal year, period and version', status: 'unavailable', source: 'GET /api/v1/budget and /api/v1/budget/lines answer HTTP 403', note: 'The dashboard key lacks the read-only budget:read scope. Budget, Budget Available and Budget Available % stay N/A.' },
    { field: 'Monthly budget phasing', status: 'unavailable', source: 'Same budget endpoints (HTTP 403)', note: 'Monthly budget and planned burn stay N/A; nothing is phased by the dashboard.' },
    { field: 'Hard commitments (open PO unbilled)', status: 'available', source: 'PO lines + GET /api/v1/transactions/:id amountunbilled', note: 'Approved, open purchase orders on the scope’s natural accounts.' },
    { field: 'Approved forecast', status: 'unavailable', source: 'No forecast endpoint (GET /api/v1/forecast answers 404)', note: 'Total Forecast is computed as Actuals + Hard Commitments, as in the NetSuite report structure.' },
    { field: 'Cost centre, expense category', status: 'unavailable', source: 'line costCentre, expenseCategory', note: 'Empty on every middleware line.' }
  ];
}
