// Natural Account Financial Summary, levels 3 and 4: a natural account group broken down by one dimension, and the
// records behind each breakdown row. Pure (no DOM, no requests): every figure comes from the posted IT lines and the
// open purchase-order lines the dashboard already holds, read from the middleware with read-only GET requests.
//
//   Level 1  the scope parent (the summary's parent total)
//   Level 2  natural account groups (the summary's group rows)
//   Level 3  the group by natural account (the summary's own account rows), vendor, entity, project, transaction type
//            or fiscal month
//   Level 4  records: posted transactions (vendor bills, journals, vendor credits, …) and open purchase orders
//
// No double counting: each posted line is counted once (by line key), in one natural account and therefore one group,
// and in exactly one breakdown row of that group, because every row is keyed with the same dimension functions as the
// drill-down report (drill.mjs DIMENSIONS). A line without the dimension (no project, no entity, no identified vendor)
// goes to a row shown as N/A, never dropped, so breakdown rows add back to the group. Records split a breakdown row
// by transaction, so they add back to it too. Hard commitments use the same calculation as the groups (payments.mjs
// poCommitments) on each row's own PO lines: exact where a row holds all of a PO's open lines, otherwise the low–high
// range. Budgets are allocated per natural account only, so below the account the budget columns are N/A with the
// reason, never a share invented by the dashboard.
import { DIMENSIONS, recordLabel, round2 } from './drill.mjs';
import { NO_VENDOR, itAccount, itCad, na } from './model.mjs';

export const BREAKDOWNS = Object.freeze([
  { key: 'account', dim: 'account', label: 'Natural account', plural: 'natural accounts' },
  { key: 'vendor', dim: 'vendor', label: 'Vendor', plural: 'vendors' },
  { key: 'entity', dim: 'subsidiary', label: 'Entity', plural: 'entities' },
  { key: 'project', dim: 'project', label: 'Project', plural: 'projects' },
  { key: 'type', dim: 'source', label: 'Transaction type', plural: 'transaction types' },
  { key: 'month', dim: 'month', label: 'Fiscal month', plural: 'months' }
]);
export const breakdownOf = key => BREAKDOWNS.find(b => b.key === key) ?? BREAKDOWNS[0];

/** The key each drill dimension gives a line that lacks the dimension: such a row is labelled N/A. */
const MISSING = Object.freeze({
  subsidiary: new Set(['Unassigned']),
  project: new Set(['No project']),
  vendor: new Set([NO_VENDOR.journal, NO_VENDOR.unresolved])
});
export const isMissingKey = (dim, key) => Boolean(MISSING[dim]?.has(key));
/** Row label: the dimension value, or N/A with what is missing. */
export function breakdownLabel(dim, key) {
  if (!isMissingKey(dim, key)) return DIMENSIONS[dim]?.display ? DIMENSIONS[dim].display(key, []) : key;
  if (dim === 'vendor') return `N/A: ${/^\(.*\)$/.test(key) ? key.slice(1, -1) : key}`;
  return dim === 'project' ? 'N/A: no project on these lines' : 'N/A: no entity on these lines';
}

/** Why a budget is N/A below the natural account (budgets are allocated per natural account only). */
export const BUDGET_NA_BELOW = Object.freeze({
  vendor: 'Budgets are set per natural account, not per vendor: no budget allocation by vendor is available.',
  entity: 'This table does not split budgets by entity. Choose the entity in the Entity filter: its attributed budget applies there (HQ-held budget lines and Finance-confirmed mappings included).',
  project: 'Budgets are matched per natural account: no project allocation of the budget is available.',
  type: 'Budgets are set per natural account, not per transaction type.',
  month: 'No monthly phasing of the budget is available here: the budget is compared per natural account for the selected period.',
  record: 'Budgets are not allocated to individual records.'
});
/** The budget measures of a row without its own budget: N/A objects with the reason (never zero). */
export function budgetNa(reason) {
  const needs = na(`${reason} Needs a budget for this row.`);
  return { budget: na(reason), available: needs, availablePct: needs, remaining: needs, utilization: needs, variance: needs };
}

const lineKeyOf = r => r.lineKey ?? `${r.transactionId}|${r.line ?? ''}|${r.accountNumber ?? ''}|${r.amount ?? ''}`;
/** Forecast of a row from its actuals and commitments, by the summary's own rule (upper bound; lower bound kept). */
export function forecastOf(actual, commitments) {
  const exact = commitments && commitments.cm.low !== null && commitments.status.state !== 'loading';
  return exact ? { forecast: round2(actual + commitments.cm.high), forecastLow: round2(actual + commitments.cm.low) } : { forecast: null, forecastLow: null };
}

/**
 * Level 3 for every group of the summary, by one dimension.
 *   groups: the summary's groups ({ key, accounts: [{ id }], actual }), already filtered as the summary shows them.
 *   rows: posted IT lines of the view (v.actualRows). poRows: open PO lines (state.poRows).
 *   context: the drill context (ctx.drillContext()): the same keys as the drill-down report.
 *   commitmentsOf(poRows) → { cm, status }: the summary's own commitment calculation.
 * Returns Map(group key → { items, sum, reconciled, duplicates, missingCad, splitPos }) where items are the breakdown
 * rows ({ id, key, label, dim, na, rows, poRows, actual, lines, accounts, transactions, commitments, forecast, … }).
 */
export function breakdownGroups({ groups, rows, poRows = [], by, context, commitmentsOf }) {
  const b = breakdownOf(by);
  const keyOf = r => DIMENSIONS[b.dim].key(r, context);
  const groupOf = new Map();
  for (const g of groups) for (const a of g.accounts) groupOf.set(String(a.id), g.key);
  const out = new Map(groups.map(g => [g.key, { items: new Map(), duplicates: 0, missingCad: 0 }]));
  const bucket = (gk, key) => {
    const items = out.get(gk).items;
    if (!items.has(key)) items.set(key, { id: `${gk}\u0000${b.key}\u0000${key}`, key, label: breakdownLabel(b.dim, key), dim: b.dim, by: b.key, group: gk, na: isMissingKey(b.dim, key), rows: [], poRows: [], actual: 0, lines: 0, missingCad: 0 });
    return items.get(key);
  };
  const seen = new Set();
  const txnLines = new Map();
  for (const r of rows) {
    const acc = itAccount(r, context.mapping);
    const gk = acc ? groupOf.get(String(acc.id)) : undefined;
    if (gk === undefined) continue;
    const lk = lineKeyOf(r);
    if (seen.has(lk)) { out.get(gk).duplicates += 1; continue; } // one line, one count
    seen.add(lk);
    const it = bucket(gk, keyOf(r));
    it.rows.push(r);
    it.lines += 1;
    const cad = itCad(r);
    if (cad === null) { it.missingCad += 1; out.get(gk).missingCad += 1; } else it.actual += cad;
    const id = String(r.transactionId);
    txnLines.set(id, (txnLines.get(id) ?? 0) + 1);
  }
  const poBuckets = new Map(); // PO id → breakdown keys within its group (a PO split across rows gives ranges)
  for (const r of poRows) {
    const acc = itAccount(r, context.mapping);
    const gk = acc ? groupOf.get(String(acc.id)) : undefined;
    if (gk === undefined) continue;
    const key = keyOf(r);
    bucket(gk, key).poRows.push(r);
    const pk = `${gk}\u0000${r.transactionId}`;
    if (!poBuckets.has(pk)) poBuckets.set(pk, new Set());
    poBuckets.get(pk).add(key);
  }
  const result = new Map();
  for (const g of groups) {
    const o = out.get(g.key);
    const items = [];
    for (const it of o.items.values()) {
      it.actual = round2(it.actual);
      it.commitments = commitmentsOf(it.poRows);
      // Only PO lines the commitment calculation would not count (other filters, not open): no row of their own.
      if (!it.rows.length && !it.commitments.cm.total) continue;
      it.accounts = new Set([...it.rows, ...it.poRows].map(r => itAccount(r, context.mapping)?.id).filter(Boolean)).size;
      it.transactions = new Set(it.rows.map(r => String(r.transactionId))).size;
      it.txnLines = txnLines;
      Object.assign(it, forecastOf(it.actual, it.commitments), budgetNa(BUDGET_NA_BELOW[b.key] ?? BUDGET_NA_BELOW.record));
      items.push(it);
    }
    const sum = round2(items.reduce((t, it) => t + it.actual, 0));
    const splitPos = [...poBuckets].filter(([k, keys]) => k.startsWith(`${g.key}\u0000`) && keys.size > 1).length;
    result.set(g.key, { items, sum, reconciled: typeof g.actual !== 'number' || Math.abs(sum - g.actual) < 0.005, duplicates: o.duplicates, missingCad: o.missingCad, splitPos });
  }
  return result;
}

/**
 * Level 4: the records behind one breakdown row (or natural account): its posted transactions (its own lines only,
 * so a transaction with lines elsewhere is marked as partial) and its open purchase orders with their commitments.
 */
export function bucketRecords(item, { context } = {}) {
  const byTxn = new Map();
  for (const r of item.rows) {
    const id = String(r.transactionId);
    if (!byTxn.has(id)) byTxn.set(id, []);
    byTxn.get(id).push(r);
  }
  const records = [];
  const na4 = budgetNa(BUDGET_NA_BELOW.record);
  for (const [id, lines] of byTxn) {
    const first = lines[0];
    const cads = lines.map(itCad);
    const known = cads.filter(c => c !== null);
    const actual = known.length ? round2(known.reduce((t, c) => t + c, 0)) : null;
    const inScope = item.txnLines?.get(id) ?? lines.length;
    records.push({
      kind: 'transaction', id, transactionId: id, tranId: first.tranId ?? id, recordType: first.recordType, type: recordLabel(first.recordType),
      label: `${first.tranId ?? id} · ${recordLabel(first.recordType)}`,
      date: lines.map(r => r.tranDate).filter(Boolean).sort()[0] ?? null, vendor: DIMENSIONS.vendor.key(first, context ?? {}), entity: first.subsidiary ?? null,
      lines: lines.length, linesInScope: inScope, partial: inScope > lines.length, missingCad: cads.length - known.length,
      accounts: new Set(lines.map(r => itAccount(r, context?.mapping)?.id).filter(Boolean)).size,
      actual, commitments: null, forecast: actual, forecastLow: actual, ...na4
    });
  }
  for (const g of item.commitments?.cm?.outstanding ?? []) {
    const resolved = g.low !== null && g.low !== undefined;
    records.push({
      kind: 'po', id: g.id, transactionId: g.id, tranId: g.tranId ?? g.id, recordType: 'purchaseorder', type: recordLabel('purchaseorder'),
      label: `${g.tranId ?? g.id} · ${recordLabel('purchaseorder')}`, date: g.tranDate ?? null, vendor: g.vendor ?? NO_VENDOR.unresolved,
      entity: g.rows?.[0]?.subsidiary ?? null, status: String(g.status ?? '').replace('Purchase Order : ', '') || null, lines: g.rows?.length ?? 0,
      accounts: new Set((g.rows ?? []).map(r => itAccount(r, context?.mapping)?.id).filter(Boolean)).size,
      actual: null, po: { low: resolved ? g.low : null, high: resolved ? g.high : null, exact: Boolean(g.exact), basis: g.basis ?? null, note: g.note ?? '', outsideFy: g.outsideFy ?? null, loading: g.basis === 'loading' },
      commitments: { cm: { low: resolved ? g.low : null, high: resolved ? g.high : null, total: 1 }, status: null },
      forecast: resolved ? g.high : null, forecastLow: resolved ? g.low : null, ...na4
    });
  }
  return records;
}

/** Text a record is found by in the summary's search. */
export const recordText = r => [r.tranId, r.type, r.vendor, r.entity, r.date, r.status].filter(Boolean).join(' ');
