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
export function missingCadEvidence(rows, scopeRows = rows, vendors = null, diagnosis = null) {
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
  // Natural account × source (base) currency: where the gaps are and in which currency the amounts are held.
  const byAccountCurrency = byKey(missing, r => `${r.accountNumber ?? '—'}|${r.baseCurrency ?? '—'}`, r => r.amount).map(e => {
    const first = e.rows[0];
    return { ...e, account: String(first.accountNumber ?? '—'), accountName: first.accountName ?? null, category: itAccount(first)?.category ?? '—', currency: first.baseCurrency ?? '—',
      subsidiaries: [...new Set(e.rows.map(r => r.subsidiary ?? 'Unassigned'))].sort(), recordTypes: [...new Set(e.rows.map(r => r.recordType ?? 'other'))].sort() };
  });
  const bySubsidiary = byKey(missing, r => r.subsidiary ?? 'Unassigned', r => r.amount).map(e => ({ ...e, currency: e.rows[0].baseCurrency ?? '—' }));
  const byRecordType = byKey(missing, r => r.recordType ?? 'other', r => r.amount);
  const withCad = scopeRows.filter(r => itCad(r) !== null);
  return {
    lines: missing.length, transactions: byTransaction(missing, vendors), transactionCount: new Set(missing.map(r => String(r.transactionId))).size,
    byBaseCurrency, byTransactionCurrency, byAccountCurrency, bySubsidiary, byRecordType, accounts, cadImpact: null, rows: missing, diagnosis,
    reconciliation: { scopeLines: scopeRows.length, withCad: withCad.length, withoutCad: scopeRows.length - withCad.length,
      cadOfIncluded: round(withCad.reduce((s, r) => s + itCad(r), 0)) }
  };
}

/** Line numbers as compact ranges: [1,2,3,7] → "1–3, 7". */
export function sequenceRanges(numbers) {
  const sorted = [...new Set(numbers.filter(Number.isFinite))].sort((a, b) => a - b);
  const out = [];
  for (const n of sorted) { const last = out.at(-1); if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]); }
  return out.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(', ');
}

export const MISSING_CAD_REMEDY = 'Ask the middleware owner to populate the CAD equivalent (cadAmount) on these posting lines from NetSuite, as it already does for the other lines of the same transactions, and to re-sync them. The dashboard applies no exchange rate of its own: until then the lines stay in their original currency and out of every CAD total (N/A, not zero).';

/**
 * Why posted lines lack a CAD equivalent, per transaction, from every GL line of those transactions (read-only
 * GET /api/lines?transactionId=…). Counts and line numbers only; no amount is converted or estimated.
 *   cad-on-other-lines    other posting lines of the same transaction carry a CAD equivalent, so the gap is on
 *                         these lines only (a population gap in the feed, not a missing rate in NetSuite);
 *   no-cad-on-transaction no posting line of the transaction has a CAD equivalent;
 *   not-checked           the transaction's lines were not read (check not run, or the read failed).
 * `pattern` is 'trailing' when every line without CAD comes after the last line with CAD.
 */
export function diagnoseMissingCad(missingRows, transactionLines = null, { headers = null, error = null, known = null } = {}) {
  const groups = new Map();
  for (const r of missingRows) {
    const id = String(r.transactionId);
    const g = groups.get(id) ?? { transactionId: id, tranId: r.tranId ?? null, tranDate: r.tranDate ?? null, recordType: r.recordType ?? null, subsidiary: r.subsidiary ?? null,
      currency: r.baseCurrency ?? null, accounts: new Set(), inScope: 0 };
    g.accounts.add(String(r.accountNumber ?? '—'));
    g.inScope += 1;
    groups.set(id, g);
  }
  const linesOf = new Map();
  for (const l of transactionLines ?? []) {
    if (l.glPosting === false || l.voided === true) continue;
    const id = String(l.transactionId);
    if (!groups.has(id)) continue;
    (linesOf.get(id) ?? linesOf.set(id, []).get(id)).push(l);
  }
  const transactions = [...groups.values()].map(g => {
    const lines = linesOf.get(g.transactionId);
    const header = headers?.get?.(g.transactionId) ?? null;
    const base = { ...g, accounts: [...g.accounts].sort(), headerRate: typeof header?.exchangeRate === 'number' ? true : header ? false : null };
    const earlier = known?.get?.(g.transactionId);
    if (earlier && !lines?.length) return { ...base, ...earlier };
    if (!transactionLines || !lines?.length) return { ...base, classification: 'not-checked', postingLines: null, withCad: null, withoutCad: null, missingRanges: null, withCadRanges: null, pattern: null };
    const has = lines.filter(l => itCad(l) !== null), lacks = lines.filter(l => itCad(l) === null);
    const seqHas = has.map(l => l.lineSequence), seqLacks = lacks.map(l => l.lineSequence);
    const trailing = has.length > 0 && lacks.length > 0 && seqHas.every(Number.isFinite) && seqLacks.every(Number.isFinite) && Math.min(...seqLacks) > Math.max(...seqHas);
    return { ...base, classification: has.length ? 'cad-on-other-lines' : 'no-cad-on-transaction', postingLines: lines.length, withCad: has.length, withoutCad: lacks.length,
      missingRanges: sequenceRanges(seqLacks), withCadRanges: sequenceRanges(seqHas), pattern: has.length ? (trailing ? 'trailing' : 'interleaved') : 'all' };
  }).sort((a, b) => b.inScope - a.inScope || String(a.tranId).localeCompare(String(b.tranId)));
  const count = c => transactions.filter(t => t.classification === c);
  const lineCount = list => list.reduce((s, t) => s + t.inScope, 0);
  const partial = count('cad-on-other-lines'), none = count('no-cad-on-transaction'), unchecked = count('not-checked');
  return {
    checked: Boolean(transactionLines) || transactions.some(t => t.classification !== 'not-checked'), error, transactions,
    summary: { transactions: transactions.length, lines: lineCount(transactions),
      cadOnOtherLines: { transactions: partial.length, lines: lineCount(partial), trailing: partial.filter(t => t.pattern === 'trailing').length },
      noCad: { transactions: none.length, lines: lineCount(none) }, notChecked: { transactions: unchecked.length, lines: lineCount(unchecked) } },
    remedy: MISSING_CAD_REMEDY
  };
}

/** One sentence on the cause, for the KPI and alert text. */
export function missingCadCause(diag) {
  if (!diag?.checked) return 'Cause not checked yet: read the affected transactions in Data Health → Lines without a CAD equivalent.';
  const s = diag.summary, parts = [];
  if (s.cadOnOtherLines.transactions) parts.push(`${s.cadOnOtherLines.lines} line${s.cadOnOtherLines.lines === 1 ? '' : 's'} on ${s.cadOnOtherLines.transactions} transaction${s.cadOnOtherLines.transactions === 1 ? '' : 's'} where other lines of the same transaction have a CAD equivalent${s.cadOnOtherLines.trailing ? ` (${s.cadOnOtherLines.trailing} with the gap in a trailing block of lines)` : ''}`);
  if (s.noCad.transactions) parts.push(`${s.noCad.lines} line${s.noCad.lines === 1 ? '' : 's'} on ${s.noCad.transactions} transaction${s.noCad.transactions === 1 ? '' : 's'} with no CAD equivalent on any line`);
  if (s.notChecked.transactions) parts.push(`${s.notChecked.lines} line${s.notChecked.lines === 1 ? '' : 's'} not checked${diag.error ? ` (${diag.error})` : ''}`);
  return parts.length ? `The middleware left cadAmount empty: ${parts.join('; ')}.` : 'No lines without a CAD equivalent.';
}

/** The line-level part of a diagnosis, by transaction id, kept between checks (counts and line numbers only). */
export const diagnosisMemory = (diag, into = new Map()) => {
  for (const t of diag.transactions) if (t.classification !== 'not-checked') {
    const { transactionId, classification, postingLines, withCad, withoutCad, missingRanges, withCadRanges, pattern } = t;
    into.set(transactionId, { classification, postingLines, withCad, withoutCad, missingRanges, withCadRanges, pattern });
  }
  return into;
};
