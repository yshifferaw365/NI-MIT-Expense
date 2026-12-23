// Natural-account directory and scope, built at run time from NetSuite data. No account, name or amount is typed here.
//
// directory: every GL account the server found on the GL lines of the months read so far (/api/accounts, metadata
//            only: internal id, number, NetSuite name path, type, line counts). Names come from the newest month read.
// scope:     the natural accounts under one NetSuite parent (the scope root), e.g. the parent that holds IT spend.
//            The root is chosen in the dashboard from the discovered hierarchy and remembered in this browser as its
//            name path plus the ids under it, so a renamed parent is followed by its accounts. Groups are the hierarchy
//            level directly below the root (accounts.mjs).
import { accountPath, decodeEntities, isExpenseType } from './accounts.mjs';

export { isExpenseType };

export function emptyDirectory() {
  return { accounts: new Map(), months: new Map() };
}

/**
 * Merges one month of /api/accounts into the directory (names from the newest month win). A month read again
 * replaces its earlier reading, so a refresh never double-counts. Returns the ids added.
 */
export function addDiscovery(dir, result) {
  const previous = dir.months.get(result.month);
  for (const [id, lines] of previous?.byAccount ?? []) {
    const entry = dir.accounts.get(id);
    if (!entry) continue;
    entry.lines -= lines;
    entry.months.delete(result.month);
    if (!entry.months.size) dir.accounts.delete(id);
  }
  const added = [];
  const byAccount = new Map();
  for (const a of result.accounts) {
    const id = String(a.id);
    let entry = dir.accounts.get(id);
    if (!entry) {
      entry = { id, number: a.number ?? null, name: null, type: null, lines: 0, months: new Set(), nameMonth: '' };
      dir.accounts.set(id, entry);
      if (!previous?.byAccount?.has(id)) added.push(id);
    }
    entry.lines += a.lines ?? 0;
    entry.months.add(result.month);
    byAccount.set(id, a.lines ?? 0);
    if (result.month >= entry.nameMonth) {
      entry.nameMonth = result.month;
      entry.name = a.name ? decodeEntities(a.name) : entry.name;
      entry.number = a.number ?? entry.number;
      entry.type = a.type ?? entry.type;
    }
  }
  dir.months.set(result.month, {
    month: result.month, lines: result.lines, expected: result.expected, complete: result.complete, accounts: result.accounts.length,
    withoutAccount: result.withoutAccount ?? null, cached: Boolean(result.cached), fetchedAt: result.fetchedAt, requests: result.requests ?? 0, byAccount,
    // Where the reading came from: read now, the server's cache, or this browser's store of completed months.
    source: result.source ?? (result.cached ? 'server cache' : 'read'), stale: result.freshness === 'reread'
  });
  return added;
}

// The root itself is in scope too: NetSuite lets a parent account carry postings of its own.
const within = (path, root) => path.length >= root.length && root.every((s, i) => path[i] === s);

/**
 * Parents in the discovered hierarchy that hold expense accounts: the possible scope roots.
 * Each: { path, label, accounts (expense accounts below), groups (distinct next-level segments), lines }.
 */
export function scopeCandidates(dir) {
  const nodes = new Map();
  for (const a of dir.accounts.values()) {
    if (!isExpenseType(a.type)) continue;
    const path = accountPath(a.name);
    for (let depth = 1; depth < path.length; depth += 1) {
      const key = path.slice(0, depth).join(' : ');
      const n = nodes.get(key) ?? { path: key, depth, accounts: 0, lines: 0, groups: new Set() };
      n.accounts += 1;
      n.lines += a.lines;
      n.groups.add(path[depth]);
      nodes.set(key, n);
    }
  }
  // A parent account that carries postings of its own counts in its own node too.
  for (const a of dir.accounts.values()) {
    const n = isExpenseType(a.type) ? nodes.get(accountPath(a.name).join(' : ')) : null;
    if (n) { n.accounts += 1; n.lines += a.lines; }
  }
  return [...nodes.values()].map(n => ({ ...n, groups: n.groups.size })).sort((a, b) => a.path.localeCompare(b.path));
}

/** The accounts under a root, in account-number order (colours follow the account, never its rank). */
export function accountsUnder(dir, root) {
  const r = accountPath(root);
  if (!r.length) return [];
  return [...dir.accounts.values()].filter(a => within(accountPath(a.name), r))
    .sort((a, b) => String(a.number ?? '~').localeCompare(String(b.number ?? '~'), undefined, { numeric: true }) || a.id.localeCompare(b.id));
}

/**
 * Which root to use: the remembered one if NetSuite still has it; otherwise the parent that now holds most of the
 * remembered accounts (the parent was renamed or moved); otherwise a server default; otherwise none (ask).
 */
export function resolveRoot(dir, saved, serverDefault = null) {
  const candidates = new Set(scopeCandidates(dir).map(c => c.path));
  if (saved?.root && candidates.has(saved.root)) return { root: saved.root, how: 'saved' };
  if (saved?.ids?.length) {
    const ids = new Set(saved.ids.map(String));
    let best = null;
    for (const c of scopeCandidates(dir)) {
      const inside = accountsUnder(dir, c.path);
      const hits = inside.filter(a => ids.has(a.id)).length;
      // The tightest parent holding at least half of the remembered accounts, with nothing else added in bulk.
      if (hits * 2 >= ids.size && hits * 2 >= inside.length && (!best || c.depth > best.depth || (c.depth === best.depth && hits > best.hits))) best = { path: c.path, depth: c.depth, hits };
    }
    if (best) return { root: best.path, how: 'renamed', note: `The remembered parent “${saved.root}” is no longer in the discovered hierarchy; its accounts are now under “${best.path}”.` };
  }
  if (serverDefault && candidates.has(serverDefault)) return { root: serverDefault, how: 'config' };
  return { root: null, how: null, note: saved?.root ? `The remembered parent “${saved.root}” is not in the discovered hierarchy.` : null };
}

/**
 * The scope object used by every calculation (same shape as before: accounts carry number and id; names, parents and
 * groups are resolved from the loaded lines in accounts.mjs). Frozen: a new scope is a new object.
 */
export function buildScope(dir, root, { how = 'chosen', note = null } = {}) {
  const months = [...dir.months.keys()].sort();
  const accounts = accountsUnder(dir, root).map(a => Object.freeze({
    id: a.id, number: a.number ?? `#${a.id}`, discoveredName: a.name, type: a.type, firstMonth: [...a.months].sort()[0] ?? null,
    lastMonth: [...a.months].sort().at(-1) ?? null, discoveredLines: a.lines
  }));
  return Object.freeze({
    version: `discovered ${months.at(-1) ?? ''}`.trim(),
    basis: 'Natural accounts discovered from NetSuite GL lines (read-only middleware), named from NetSuite',
    parent: root,
    status: how === 'saved' ? 'Scope root chosen in this browser; accounts discovered from the GL'
      : how === 'renamed' ? 'Scope root followed its accounts after a NetSuite rename or move'
        : how === 'config' ? 'Scope root from the server setting; accounts discovered from the GL'
          : 'Scope root chosen in the dashboard; accounts discovered from the GL',
    how, note, discovered: true, months, accounts: Object.freeze(accounts), projects: Object.freeze([]), costCentres: Object.freeze([])
  });
}

/** What to remember in this browser: the root's name path and the ids under it (identifiers only, never amounts). */
export const savedScope = scope => ({ root: scope.parent, ids: scope.accounts.map(a => a.id) });

// ---------- reuse of completed discovery (browser storage; metadata only, never amounts) ----------
// A month whose GL lines were read completely is kept in this browser as account ids, numbers, NetSuite names, types and
// line counts, so the next visit can apply the remembered scope at once and load the executive KPIs without waiting
// for discovery. The current and previous months are always read again (in the background); other months of the
// current year are reused for 7 days, months of ended years for 30 days. Refresh reads everything again.
export const DISCOVERY_STORE_VERSION = 1;
const MAX_STORED_MONTHS = 36;
const DAY_MS = 86_400_000;
const monthIndex = month => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

/** The directory's completely read months in storable form (no amounts: ids, numbers, names, types, line counts). */
export function storableDiscovery(dir, { savedAt = new Date().toISOString() } = {}) {
  const months = [...dir.months.values()].filter(m => m.complete && m.byAccount).sort((a, b) => b.month.localeCompare(a.month)).slice(0, MAX_STORED_MONTHS);
  const ids = new Set(months.flatMap(m => [...m.byAccount.keys()]));
  const accounts = {};
  for (const id of ids) { const a = dir.accounts.get(id); if (a) accounts[id] = [a.number ?? null, a.name ?? null, a.type ?? null]; }
  return {
    v: DISCOVERY_STORE_VERSION, savedAt, accounts,
    months: Object.fromEntries(months.map(m => [m.month, { lines: m.lines ?? null, expected: m.expected ?? null, withoutAccount: m.withoutAccount ?? null, fetchedAt: m.fetchedAt ?? null, a: [...m.byAccount.entries()] }]))
  };
}

/**
 * Whether a stored month can be reused as it is ('reuse') or must be read again ('reread', still used meanwhile).
 * fetchedAt is when its GL lines were read. startMonth is the first month of the year basis.
 */
export function discoveryFreshness(month, fetchedAt, today, startMonth = 4) {
  const t = monthIndex(today.slice(0, 7)), m = monthIndex(month);
  if (m >= t - 1) return 'reread'; // the current and previous months can still receive postings
  const age = fetchedAt ? (Date.parse(today + 'T23:59:59Z') - Date.parse(fetchedAt)) / DAY_MS : Infinity;
  const [ty, tm] = today.split('-').map(Number);
  const yearStart = monthIndex(`${tm >= startMonth ? ty : ty - 1}-${String(startMonth).padStart(2, '0')}`);
  const maxAge = m >= yearStart ? 7 : 30;
  return Number.isFinite(age) && age >= 0 && age <= maxAge ? 'reuse' : 'reread';
}

/** Stored months as /api/accounts results (source 'browser'), each with its freshness. Invalid entries are skipped. */
export function restoreDiscovery(stored, { today, startMonth = 4 } = {}) {
  if (!stored || stored.v !== DISCOVERY_STORE_VERSION || typeof stored.months !== 'object' || typeof stored.accounts !== 'object') return [];
  const out = [];
  for (const [month, m] of Object.entries(stored.months)) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Array.isArray(m?.a)) continue;
    const accounts = [];
    for (const [id, lines] of m.a) {
      const meta = stored.accounts[id];
      if (!/^\d{1,12}$/.test(String(id)) || !Array.isArray(meta)) continue;
      accounts.push({ id: String(id), number: meta[0] ?? null, name: meta[1] ?? null, type: meta[2] ?? null, lines: Number.isFinite(lines) ? lines : 0 });
    }
    out.push({ month, accounts, lines: m.lines ?? null, expected: m.expected ?? null, withoutAccount: m.withoutAccount ?? null, complete: true, fetchedAt: m.fetchedAt ?? null,
      cached: true, source: 'browser', freshness: discoveryFreshness(month, m.fetchedAt, today, startMonth), requests: 0 });
  }
  return out.sort((a, b) => b.month.localeCompare(a.month));
}
