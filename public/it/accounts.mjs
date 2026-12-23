// Natural accounts: the NetSuite GL accounts behind IT spend, described from the middleware's own records.
//
// The middleware has no Natural Account report and no account list or Group field (checked with read-only GETs:
// every accounts, natural-account, chart-of-accounts and reports path answers 404). What it does expose, on every
// transaction line, is account {id, number, name, type}, where name is NetSuite's full hierarchy path
// ("Expense : Information Technology : <account>"). So, with nothing typed by hand:
//   natural account = the GL account (internal id and number), named from NetSuite at run time;
//   parent          = the account's parent in the NetSuite hierarchy (its path without the last segment);
//   category        = the hierarchy level directly below the approved IT scope root. With today's chart of accounts
//                     each IT account sits directly under the root, so each category is one natural account; a deeper
//                     NetSuite hierarchy would group its sub-accounts automatically.
// The scope itself (which accounts are IT) is the Finance-owned list of stable identifiers in mapping.mjs.
/** NetSuite sends some names HTML-escaped (for example "&lt; $5k"); decode the standard entities for display. Text only, never markup. */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const decodeEntities = text => (typeof text === 'string' && text.includes('&')
  ? text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(parseInt(e.slice(1 + (e[1] === 'x' || e[1] === 'X')), e[1] === 'x' || e[1] === 'X' ? 16 : 10) || 32) : ENTITIES[e.toLowerCase()] ?? m)
  : text);
const decodeName = s => decodeEntities(String(s ?? ''));
export const accountPath = name => decodeName(name).split(' : ').map(s => s.trim()).filter(Boolean);

/** One line's account, described from its NetSuite path relative to the IT scope root. */
export function describeAccount(row, mapping) {
  const path = accountPath(row?.accountName);
  const root = accountPath(mapping.parent);
  const under = path.length > root.length && root.every((segment, i) => path[i] === segment);
  const below = under ? path.slice(root.length) : [];
  return {
    id: row?.accountId ?? null, number: String(row?.accountNumber ?? ''), type: row?.accountType ?? null,
    name: path.join(' : ') || null, leaf: path.at(-1) ?? null, parent: path.slice(0, -1).join(' : ') || null,
    underRoot: under, category: below[0] ?? null, depth: below.length
  };
}

const placeholder = number => `GL ${number} (name not loaded)`;
/**
 * The approved IT accounts, named and grouped from NetSuite. rows: any loaded lines (current, prior, PO).
 * Each account takes the name most often seen on its lines under the IT root (falling back to any line).
 * Returns a mapping object usable wherever the identifier-only mapping is.
 */
export function resolveMapping(base, rows) {
  const numbers = new Set(base.accounts.map(a => a.number));
  const seen = new Map();
  for (const r of rows) {
    const n = String(r.accountNumber ?? '');
    if (!numbers.has(n) || !r.accountName) continue;
    const s = seen.get(n) ?? { names: new Map(), ids: new Set(), types: new Set() };
    s.names.set(r.accountName, (s.names.get(r.accountName) ?? 0) + 1);
    if (r.accountId !== null && r.accountId !== undefined) s.ids.add(String(r.accountId));
    if (r.accountType) s.types.add(r.accountType);
    seen.set(n, s);
  }
  const accounts = base.accounts.map((a, slot) => {
    const s = seen.get(a.number);
    const ranked = s ? [...s.names].map(([name, count]) => ({ name, count, d: describeAccount({ accountName: name, accountNumber: a.number }, base) }))
      .sort((x, y) => Number(y.d.underRoot) - Number(x.d.underRoot) || y.count - x.count || x.name.localeCompare(y.name)) : [];
    const d = ranked[0]?.d ?? null;
    const ids = s ? [...s.ids] : [];
    return Object.freeze({
      ...a, slot, named: Boolean(d), name: d?.name ?? null, leaf: d?.leaf ?? null, parent: d?.parent ?? null,
      category: d?.underRoot ? d.category : d ? d.leaf : placeholder(a.number),
      label: d ? `${a.number} · ${d.leaf}` : placeholder(a.number),
      seenIds: ids, idMatches: a.id ? (ids.length ? ids.every(id => id === String(a.id)) : null) : null,
      names: ranked.map(x => decodeName(x.name)), types: s ? [...s.types] : []
    });
  });
  const groups = [];
  for (const a of accounts) {
    const g = groups.find(x => x.key === a.category);
    if (g) g.accounts.push(a); else groups.push({ key: a.category, label: a.category, slot: a.slot, accounts: [a] });
  }
  return Object.freeze({ ...base, resolved: true, accounts: Object.freeze(accounts), groups: Object.freeze(groups.map(g => Object.freeze({ ...g, accounts: Object.freeze(g.accounts) }))) });
}

/** Category order follows the approved account order (colours follow the account, never the rank). */
export const categoriesOf = mapping => [...new Set(mapping.accounts.map(a => a.category ?? placeholder(a.number)))];

/**
 * Field availability of the Natural Account source, for Data Health and the KPI reports.
 * Each entry: { field, status: 'available'|'derived'|'unavailable', source, note }.
 */
export function naturalAccountFields(mapping) {
  const named = mapping.accounts?.filter(a => a.named).length ?? 0;
  return [
    { field: 'Natural account internal ID', status: 'available', source: 'line account.id (GET /api/v1/transactions/lines)', note: `${named} of ${mapping.accounts.length} approved accounts seen on loaded lines.` },
    { field: 'Account number', status: 'available', source: 'line account.number', note: 'Stable identifier of the approved IT scope.' },
    { field: 'Account name', status: 'available', source: 'line account.name (NetSuite hierarchy path)', note: 'Named at run time; never typed in the dashboard.' },
    { field: 'Parent account', status: 'derived', source: 'NetSuite hierarchy path', note: 'The path without its last segment.' },
    { field: 'Account type', status: 'available', source: 'line account.type', note: 'Only expense types count as actual expenditure.' },
    { field: 'Natural Account Group', status: 'unavailable', source: 'No Group field and no Natural Account report in the middleware', note: 'Categories follow the NetSuite hierarchy below the IT parent instead.' },
    { field: 'Subsidiary', status: 'available', source: 'line subsidiary', note: 'Entity filter.' },
    { field: 'Approved budget by natural account', status: 'unavailable', source: 'GET /api/v1/budget and /api/v1/budget/lines answer HTTP 403', note: 'The dashboard key lacks the read-only budget:read scope.' },
    { field: 'Monthly budget phasing', status: 'unavailable', source: 'Same budget endpoints (HTTP 403)', note: 'Monthly budget and planned burn stay N/A; nothing is phased by the dashboard.' },
    { field: 'Cost centre, expense category', status: 'unavailable', source: 'line costCentre, expenseCategory', note: 'Empty on every middleware line.' }
  ];
}
