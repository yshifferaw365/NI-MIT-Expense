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
    withoutAccount: result.withoutAccount ?? null, cached: Boolean(result.cached), fetchedAt: result.fetchedAt, requests: result.requests ?? 0, byAccount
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
