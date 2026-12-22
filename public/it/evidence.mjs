// Financial evidence behind each Management Attention warning: duplicate bills, spending anomalies, documents
// pending approval and lines without a CAD equivalent. Pure functions over middleware lines already in memory, so
// every figure is traceable to transactions and can be tested with synthetic fixtures. Nothing here changes,
// deducts or removes a record: suspected duplicates stay in every total, and unavailable CAD stays N/A.
import { THRESHOLDS, daysBetween, itAccount, itCad, monthOf, vendorOf } from './model.mjs';

const round = x => (x === null ? null : Math.round(x * 100) / 100 + 0);
const sumOrNull = values => (values.some(v => v === null) ? null : round(values.reduce((s, v) => s + v, 0)));
const vendorLabel = (row, vendors) => {
  const v = vendorOf(row, vendors);
  return v.name ?? (v.source === 'journal' ? '(journal: no vendor)' : '(not resolved)');
};
const idOrder = (a, b) => (Number(a.transactionId) - Number(b.transactionId)) || String(a.transactionId).localeCompare(String(b.transactionId));

/** Rows grouped by transaction: ids, dates, vendor, GL accounts, base and CAD amounts (CAD null if any line lacks it). */
export function byTransaction(rows, vendors) {
  const map = new Map();
  for (const r of rows) {
    const id = String(r.transactionId);
    const t = map.get(id) ?? { transactionId: id, tranId: r.tranId ?? null, tranDate: r.tranDate ?? null, recordType: r.recordType ?? null, status: r.status ?? null,
      vendor: vendorLabel(r, vendors), accounts: new Set(), baseCurrency: r.baseCurrency ?? null, amount: 0, cads: [], lines: 0, missingCad: 0, memo: r.memo ?? null, rows: [] };
    t.accounts.add(String(r.accountNumber ?? '—'));
    t.amount += r.amount ?? 0;
    const cad = itCad(r);
    t.cads.push(cad);
    if (cad === null) t.missingCad += 1;
    t.lines += 1;
    t.rows.push(r);
    map.set(id, t);
  }
  return [...map.values()].map(({ cads, ...t }) => ({ ...t, accounts: [...t.accounts].sort(), amount: round(t.amount), cad: sumOrNull(cads) }));
}

/**
 * Possible duplicate bills: per group the vendor, date, amount, every transaction with its GL accounts, and the
 * potential exposure = Σ CAD of the transactions after the first-entered one. Unverified: never deducted.
 */
export function duplicateEvidence(groups, vendors) {
  const out = groups.map((g, i) => {
    const transactions = byTransaction(g.rows, vendors).sort(idOrder);
    const exposure = transactions.length > 1 ? sumOrNull(transactions.slice(1).map(t => t.cad)) : 0;
    return {
      id: `D${i + 1}`, vendor: g.vendor, tranDate: g.tranDate, baseCurrency: g.baseCurrency, amount: g.amount,
      transactions, accounts: [...new Set(transactions.flatMap(t => t.accounts))].sort(), lines: g.rows.length,
      groupCad: sumOrNull(transactions.map(t => t.cad)), exposure, original: transactions[0]?.transactionId ?? null, rows: g.rows
    };
  }).sort((a, b) => Math.abs(b.exposure ?? 0) - Math.abs(a.exposure ?? 0));
  const exposures = out.map(g => g.exposure);
  return {
    groups: out, groupCount: out.length, transactionCount: out.reduce((s, g) => s + g.transactions.length, 0), lines: out.reduce((s, g) => s + g.lines, 0),
    exposure: sumOrNull(exposures), exposureKnown: round(exposures.filter(x => x !== null).reduce((s, x) => s + x, 0)), exposureUnknown: exposures.filter(x => x === null).length,
    verified: false
  };
}

const groupCad = (rows, keyOf) => {
  const m = new Map();
  for (const r of rows) {
    const cad = itCad(r);
    if (cad === null) continue;
    const k = keyOf(r);
    m.set(k, (m.get(k) ?? 0) + cad);
  }
  return m;
};
/** Contribution of each key (category, vendor, account) to the change of a month against the trailing average. */
function contributions(monthRows, windowRows, windowMonths, keyOf, difference) {
  const now = groupCad(monthRows, keyOf), before = groupCad(windowRows, keyOf);
  const keys = new Set([...now.keys(), ...before.keys()]);
  return [...keys].map(key => {
    const cad = round(now.get(key) ?? 0), average = round((before.get(key) ?? 0) / windowMonths);
    const diff = round(cad - average);
    return { key, cad, average, difference: diff, share: difference ? diff / difference : null, rows: monthRows.filter(r => keyOf(r) === key) };
  }).sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference) || String(a.key).localeCompare(String(b.key)));
}

/**
 * A spending anomaly: the month's actual CAD, the three trailing complete months and their average, the CAD
 * difference and % deviation, and the categories, accounts, vendors and transactions behind the change.
 */
export function anomalyEvidence({ series, rows, month, vendors, mapping }) {
  const i = series.findIndex(p => p.month === month);
  if (i < 0) return null;
  const point = series[i];
  const window = series.slice(Math.max(0, i - 3), i).filter(p => p.cad !== null && !p.partial);
  if (point.cad === null || window.length < 3) return { month, cad: point.cad, window, average: null, difference: null, deviation: null, complete: false, categories: [], accounts: [], vendors: [], transactions: [] };
  const average = round(window.reduce((s, p) => s + p.cad, 0) / window.length);
  const difference = round(point.cad - average);
  const deviation = average ? difference / Math.abs(average) : null;
  const inMonth = r => monthOf(r.tranDate) === month;
  const windowSet = new Set(window.map(p => p.month));
  const monthRows = rows.filter(inMonth), windowRows = rows.filter(r => windowSet.has(monthOf(r.tranDate)));
  const category = r => itAccount(r, mapping)?.category ?? 'Unmapped';
  const account = r => String(r.accountNumber ?? '—');
  const vendor = r => vendorLabel(r, vendors);
  const transactions = byTransaction(monthRows, vendors).sort((a, b) => Math.abs(b.cad ?? 0) - Math.abs(a.cad ?? 0));
  return {
    month, cad: point.cad, window: window.map(p => ({ month: p.month, cad: p.cad })), average, difference, deviation, complete: true,
    direction: difference >= 0 ? 'above' : 'below', lines: monthRows.length, missingCad: monthRows.filter(r => itCad(r) === null).length,
    categories: contributions(monthRows, windowRows, window.length, category, difference),
    accounts: contributions(monthRows, windowRows, window.length, account, difference),
    vendors: contributions(monthRows, windowRows, window.length, vendor, difference),
    transactions, monthRows
  };
}

const AGE_BUCKETS = [[0, 30, '0–30 days'], [31, 60, '31–60 days'], [61, 90, '61–90 days'], [91, Infinity, 'Over 90 days']];
/**
 * Documents pending approval (not posted): per transaction the vendor, accounts, status, approval status from the
 * header, age in days and CAD (N/A where the line has none). Posted expenditure is reported separately, never mixed in.
 */
export function pendingEvidence({ rows, headers, today, postedCad = null, ageDays = THRESHOLDS.pendingAgeDays }) {
  const transactions = byTransaction(rows, headers).map(t => {
    const h = headers?.get?.(t.transactionId) ?? null;
    return { ...t, approvalStatus: h?.approvalStatus ?? null, headerStatus: h?.status ?? null, dueDate: h?.dueDate ?? null,
      age: t.tranDate ? daysBetween(t.tranDate, today) : null };
  }).sort((a, b) => (b.age ?? -1) - (a.age ?? -1) || idOrder(a, b));
  const known = transactions.filter(t => t.cad !== null);
  const buckets = AGE_BUCKETS.map(([lo, hi, label]) => {
    const list = transactions.filter(t => t.age !== null && t.age >= lo && t.age <= hi);
    return { label, transactions: list.length, cad: round(list.filter(t => t.cad !== null).reduce((s, t) => s + t.cad, 0)), missingCad: list.filter(t => t.cad === null).length, list };
  });
  const by = keyOf => {
    const m = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      const e = m.get(k) ?? { key: k, lines: 0, cad: 0, missingCad: 0, transactions: new Set(), rows: [] };
      const cad = itCad(r);
      e.lines += 1; e.transactions.add(String(r.transactionId)); e.rows.push(r);
      if (cad === null) e.missingCad += 1; else e.cad += cad;
      m.set(k, e);
    }
    return [...m.values()].map(e => ({ ...e, cad: round(e.cad), transactions: e.transactions.size })).sort((a, b) => Math.abs(b.cad) - Math.abs(a.cad));
  };
  return {
    transactions, count: transactions.length, lines: rows.length,
    cad: known.length ? round(known.reduce((s, t) => s + t.cad, 0)) : (transactions.length ? null : 0),
    complete: known.length === transactions.length, missingCadTransactions: transactions.length - known.length,
    aged: transactions.filter(t => t.age !== null && t.age > ageDays), ageDays, oldest: transactions[0]?.age ?? null, buckets,
    byVendor: by(r => vendorLabel(r, headers)), byAccount: by(r => String(r.accountNumber ?? '—')),
    postedCad, separation: 'Pending documents are not posted: they are not in actual expenditure, and posted actuals do not include them.'
  };
}

/**
 * Lines without a CAD equivalent: counts, original amounts by currency (never converted), affected GL accounts and
 * transactions, and a reconciliation of the scope. The CAD impact is unavailable (null), not zero.
 */
export function missingCadEvidence(rows, scopeRows = rows, vendors = null) {
  const missing = rows.filter(r => itCad(r) === null);
  const byKey = (list, keyOf, amountOf) => {
    const m = new Map();
    for (const r of list) {
      const k = keyOf(r);
      const e = m.get(k) ?? { key: k, lines: 0, amount: 0, transactions: new Set(), rows: [] };
      e.lines += 1; e.amount += amountOf(r) ?? 0; e.transactions.add(String(r.transactionId)); e.rows.push(r);
      m.set(k, e);
    }
    return [...m.values()].map(e => ({ ...e, amount: round(e.amount), transactions: e.transactions.size })).sort((a, b) => b.lines - a.lines || String(a.key).localeCompare(String(b.key)));
  };
  const byBaseCurrency = byKey(missing, r => r.baseCurrency ?? '—', r => r.amount);
  const byTransactionCurrency = byKey(missing.filter(r => r.currency), r => r.currency, r => r.foreignAmount);
  const accounts = [...new Set(missing.map(r => String(r.accountNumber ?? '—')))].sort().map(a => {
    const list = missing.filter(r => String(r.accountNumber ?? '—') === a);
    const amounts = byKey(list, r => r.baseCurrency ?? '—', r => r.amount);
    return { account: a, category: itAccount(list[0])?.category ?? '—', lines: list.length, transactions: new Set(list.map(r => String(r.transactionId))).size, amounts, rows: list };
  });
  const withCad = scopeRows.filter(r => itCad(r) !== null);
  return {
    lines: missing.length, transactions: byTransaction(missing, vendors), transactionCount: new Set(missing.map(r => String(r.transactionId))).size,
    byBaseCurrency, byTransactionCurrency, accounts, cadImpact: null, rows: missing,
    reconciliation: { scopeLines: scopeRows.length, withCad: withCad.length, withoutCad: scopeRows.length - withCad.length,
      cadOfIncluded: round(withCad.reduce((s, r) => s + itCad(r), 0)) }
  };
}
