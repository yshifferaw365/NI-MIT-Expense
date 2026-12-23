// Bounded, expiring, in-memory cache of read-only middleware answers, kept by this server process only.
// Nothing is written to disk or shared with another process: a restart empties it. Entries hold the gzip-compressed
// JSON body exactly as first sent (with its original fetchedAt), so a reused answer never claims to be newer than it is.
// Refresh in the dashboard bypasses it (refresh=1) and stores the new answer in its place.

/** Default lifetimes. Closed months change rarely; the open month, purchase orders, headers and documents change. */
export const CACHE_TTL_MS = {
  closedLines: 30 * 60 * 1000,   // GL line pages wholly before the current month
  openLines: 3 * 60 * 1000,      // pages that include the current month (and open purchase orders)
  headers: 10 * 60 * 1000,       // transaction headers (vendor, status)
  documents: 10 * 60 * 1000      // settlement and unbilled fields of one document
};
// A cached first page is reused only while at least this long remains, so every later page of the same chain
// (same expiry) is still cached when the browser asks for it, and cursors are never mixed between two readings.
export const CHAIN_GRACE_MS = 5 * 60 * 1000;

/**
 * Least-recently-used cache with a weight budget (e.g. compressed bytes). Values are opaque.
 * get(key) → value | null; set(key, value, { ttlMs, weight, expiresAt }); delete(key); deleteWhere(fn); stats().
 */
export function createResponseCache({ maxWeight = 64 * 1024 * 1024, maxEntries = 5000, now = () => Date.now() } = {}) {
  const map = new Map();
  let weight = 0, hits = 0, misses = 0;
  const drop = key => { const e = map.get(key); if (!e) return; weight -= e.weight; map.delete(key); };
  return {
    get(key, { minRemainingMs = 0 } = {}) {
      const e = map.get(key);
      if (!e || e.expiresAt - now() <= minRemainingMs) { if (e && e.expiresAt <= now()) drop(key); misses += 1; return null; }
      map.delete(key); map.set(key, e); // most recently used last
      hits += 1;
      return e;
    },
    set(key, value, { ttlMs, weight: w = 1, expiresAt = null }) {
      drop(key);
      const entry = { value, weight: w, storedAt: now(), expiresAt: expiresAt ?? now() + ttlMs };
      if (w > maxWeight) return entry;
      map.set(key, entry);
      weight += w;
      for (const k of map.keys()) {
        if (weight <= maxWeight && map.size <= maxEntries) break;
        drop(k);
      }
      return entry;
    },
    peek: key => map.get(key) ?? null,
    delete: drop,
    deleteWhere(fn) { for (const [k, e] of [...map]) if (fn(k, e)) drop(k); },
    clear() { map.clear(); weight = 0; },
    stats: () => ({ entries: map.size, weight, hits, misses })
  };
}

/** First day of the current month (YYYY-MM-01) for a YYYY-MM-DD date. */
const monthStart = today => today.slice(0, 7) + '-01';
/**
 * Lifetime of a GL line page: closed months (toDate before the current month) are kept longer; anything else
 * (the open month, open purchase orders, no date bound) briefly. Transaction drill-downs (transactionId) are not kept.
 */
export function linesTtl(params, today) {
  if (params.transactionId) return 0;
  if (params.toDate && params.toDate < monthStart(today)) return CACHE_TTL_MS.closedLines;
  return CACHE_TTL_MS.openLines;
}
/** The chain a page belongs to: the query without its cursor. */
export const chainKey = params => JSON.stringify(Object.keys(params).filter(k => k !== 'cursor').sort().map(k => [k, params[k]]));
export const pageKey = params => 'lines|' + chainKey(params) + '|' + (params.cursor ?? '');
