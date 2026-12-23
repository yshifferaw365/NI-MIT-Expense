// Drill-down engine: progressive breakdowns of any displayed amount down to its source GL lines.
// Pure functions over the middleware lines held in memory (tested in test/it-drill.test.mjs).
// Accounting rules:
// - Every amount keeps its ledger sign (debit positive, credit negative). Credits are never shown as purchases.
// - A product or service is named only from evidence: a genuine NetSuite item on the line, or a unique, unconfirmed
//   suggestion from a session-loaded planning workbook. Otherwise it is "Unidentified product/service".
// - Journals never carry a product: their purpose is the header memo and their offsetting lines.
import { FISCAL, IT_MAPPING } from './mapping.mjs';
import {
  NO_VENDOR, STAGES, addMonths, cadSignCorrected, fiscalYearOf, fyLabel, isBudgetEntry, isItActual, itAccount, itCad,
  monthLabel, monthOf, stageOf, underItParent, vendorOf
} from './model.mjs';
import { suggestLine } from './workbook.mjs';
import { decodeEntities } from './accounts.mjs';
export { decodeEntities };

export const UNIDENTIFIED = 'Unidentified product/service — supporting evidence required';
export const NO_PLANNING_LINK = 'No planning-line link';
const JOURNAL = /journalentry$/i;
export const isJournal = row => JOURNAL.test(row?.recordType ?? '');
export const RECORD_LABEL = Object.freeze({
  journalentry: 'Journal entry', advintercompanyjournalentry: 'Intercompany journal', vendorbill: 'Vendor bill', vendorcredit: 'Vendor credit',
  purchaseorder: 'Purchase order', deposit: 'Deposit', check: 'Cheque', expensereport: 'Expense report', creditcardcharge: 'Credit card charge',
  customtransaction_bm_budget_transaction: 'Budget transaction'
});
export const recordLabel = type => RECORD_LABEL[type] ?? (/budget/i.test(type ?? '') ? 'Budget transaction' : type ?? 'Unknown');

// ---------- fiscal calendar ----------
export function fiscalQuarterOf(date, startMonth = FISCAL.startMonth) {
  const fy = fiscalYearOf(date, startMonth);
  const m = Number(String(date).slice(5, 7));
  const q = Math.floor(((m - startMonth + 12) % 12) / 3) + 1;
  return { fy, q, key: `${fy}-Q${q}`, label: `${fyLabel(fy, startMonth)} Q${q}` };
}
export const quarterMonths = (fy, q, startMonth = FISCAL.startMonth) => [0, 1, 2].map(i => addMonths(`${fy}-${String(startMonth).padStart(2, '0')}`, (q - 1) * 3 + i));

// ---------- transaction index (all loaded IT lines, unfiltered) ----------
const NET_TOLERANCE = 0.005; // |net| within 0.5% of gross: the transaction nets to zero on IT accounts
/** Per transaction: IT lines loaded, ledger debits and credits (CAD), and whether the IT lines net to zero. */
export function indexTransactions(rows, mapping = IT_MAPPING) {
  const index = new Map();
  for (const row of rows) {
    if (!itAccount(row, mapping) || isBudgetEntry(row) || row.recordType === 'purchaseorder') continue;
    const id = String(row.transactionId);
    const t = index.get(id) ?? { transactionId: id, tranId: row.tranId, recordType: row.recordType, tranDate: row.tranDate, lines: 0, debit: 0, credit: 0, net: 0, accounts: new Set(), projects: new Set() };
    const cad = itCad(row);
    t.lines += 1;
    t.accounts.add(row.accountNumber);
    t.projects.add(row.project ?? '(none)');
    if (cad !== null) { t.net += cad; if (cad >= 0) t.debit += cad; else t.credit += cad; }
    index.set(id, t);
  }
  for (const t of index.values()) {
    const gross = t.debit - t.credit;
    t.netsToZero = t.debit > 0 && t.credit < 0 && Math.abs(t.net) <= gross * NET_TOLERANCE;
  }
  return index;
}

// ---------- accounting treatment ----------
export const TREATMENTS = Object.freeze({
  debit: { label: 'Expense (debit)', included: true },
  credit: { label: 'Credit (reduces spend)', included: true },
  journalDebit: { label: 'Journal debit', included: true },
  journalCredit: { label: 'Journal credit', included: true },
  reclass: { label: 'Correction / reclassification (nets to zero on IT accounts)', included: true },
  reversal: { label: 'Reversal', included: true },
  missingCad: { label: 'Posted, no CAD equivalent (excluded from CAD totals)', included: true },
  pending: { label: 'Excluded: pending approval', included: false },
  rejected: { label: 'Excluded: rejected or cancelled', included: false },
  voided: { label: 'Excluded: voided', included: false },
  po: { label: 'Excluded: purchase order (commitment, not spend)', included: false },
  budget: { label: 'Excluded: budget entry (not spend)', included: false },
  other: { label: 'Excluded: not posted', included: false },
  nonIt: { label: 'Excluded: not an expense line on a natural account in scope', included: false }
});
/**
 * Treatment of one line. `context` = { index (indexTransactions), headers (Map id → header) }.
 * Reversal comes from the header flag; correction/reclassification from the ledger (IT lines netting to zero).
 */
export function treatmentOf(row, context = {}, mapping = IT_MAPPING) {
  const stage = stageOf(row);
  if (!isItActual(row, mapping)) {
    const kind = stage === 'posted' ? 'nonIt' : stage;
    return { kind, ...TREATMENTS[kind] };
  }
  const cad = itCad(row);
  if (cad === null) return { kind: 'missingCad', ...TREATMENTS.missingCad };
  const header = context.headers?.get?.(String(row.transactionId));
  if (header?.isReversal === true) return { kind: 'reversal', ...TREATMENTS.reversal };
  if (isJournal(row)) {
    if (context.index?.get(String(row.transactionId))?.netsToZero) return { kind: 'reclass', ...TREATMENTS.reclass };
    return cad < 0 ? { kind: 'journalCredit', ...TREATMENTS.journalCredit } : { kind: 'journalDebit', ...TREATMENTS.journalDebit };
  }
  return cad < 0 ? { kind: 'credit', ...TREATMENTS.credit } : { kind: 'debit', ...TREATMENTS.debit };
}

// ---------- product / service evidence ----------
const ACCOUNT_ITEM = /^\d{4,6}\b/; // items named after the GL account mirror the account and identify no product
/** Product or service of a line, with the evidence used. Never inferred from memo text. */
export function productOf(row, context = {}) {
  const cache = context.productCache;
  if (cache?.has(row)) return cache.get(row);
  const result = productEvidence(row, context);
  cache?.set(row, result);
  return result;
}
function productEvidence(row, context) {
  if (isJournal(row)) {
    return { status: 'unidentified', label: UNIDENTIFIED, evidence: 'Journal entry: no item or vendor on the line. Its purpose is the journal header memo and its offsetting lines.' };
  }
  if (isBudgetEntry(row)) return { status: 'unidentified', label: UNIDENTIFIED, evidence: 'Budget entry: not a purchase.' };
  if (row.item && !ACCOUNT_ITEM.test(row.item)) return { status: 'item', label: row.item, evidence: 'NetSuite item on the source line' };
  const vendor = vendorOf(row, context.headers).name;
  if (context.reference) {
    const s = suggestLine(context.reference, row, vendor);
    if (s && !s.ambiguous) return { status: 'suggested', label: s.line.item, group: s.line.group, line: s.line, evidence: `Suggested link to planning line (${s.evidence}); planning reference, unconfirmed` };
    if (s?.ambiguous) return { status: 'ambiguous', label: UNIDENTIFIED, evidence: `The vendor matches ${s.count} planning lines; no unique link.` };
  }
  const itemNote = row.item ? ` The line item “${row.item}” mirrors the GL account and does not identify a product.` : '';
  return { status: 'unidentified', label: UNIDENTIFIED, evidence: `No product or service field in the middleware for this line.${itemNote}${context.reference ? ' No planning-line match for the vendor.' : ' Load the planning workbook to see suggested links.'}` };
}

// ---------- dimensions ----------
const vendorLabel = v => v.name ?? (v.source === 'journal' ? NO_VENDOR.journal : NO_VENDOR.unresolved);
/** Stated purpose of a journal: its header memo (line memos are often empty). */
export function purposeOf(row, headers) {
  if (!isJournal(row)) return 'Source document (not a journal)';
  const header = headers?.get?.(String(row.transactionId));
  if (header?.memo) return header.memo;
  return header ? 'No stated purpose (header memo empty)' : 'Purpose not loaded (header pending)';
}
export const DIMENSIONS = Object.freeze({
  // Natural account group and natural account, as NetSuite names them (see accounts.mjs); offset accounts keep their own name.
  category: { label: 'Natural account group', key: (r, c) => itAccount(r, c.mapping)?.category ?? 'Not an IT account' },
  account: { label: 'Natural account', key: (r, c) => itAccount(r, c?.mapping)?.label ?? (r.accountName ? `${r.accountNumber} · ${r.accountName.split(' : ').at(-1)}` : String(r.accountNumber ?? '—')) },
  product: { label: 'Product / service', key: (r, c) => productOf(r, c).label },
  planningGroup: { label: 'Planning group (workbook)', key: (r, c) => { const p = productOf(r, c); return p.status === 'suggested' ? p.group : NO_PLANNING_LINK; } },
  vendor: { label: 'Vendor', key: (r, c) => vendorLabel(vendorOf(r, c.headers)) },
  transaction: { label: 'Transaction', key: r => String(r.transactionId), display: (k, rows) => `${rows[0].tranId ?? k} · ${recordLabel(rows[0].recordType)}` },
  treatment: { label: 'Accounting treatment', key: (r, c) => treatmentOf(r, c, c.mapping).label },
  source: { label: 'Source document type', key: r => recordLabel(r.recordType) },
  purpose: { label: 'Stated purpose (journal header)', key: (r, c) => purposeOf(r, c.headers) },
  year: { label: 'Fiscal year', key: r => String(fiscalYearOf(r.tranDate)), display: k => fyLabel(Number(k)), sort: 'key', time: true },
  quarter: { label: 'Fiscal quarter', key: r => fiscalQuarterOf(r.tranDate).key, display: k => `${fyLabel(Number(k.slice(0, 4)))} ${k.slice(5)}`, sort: 'key', time: true },
  month: { label: 'Month', key: r => monthOf(r.tranDate), display: k => monthLabel(k), sort: 'key', time: true },
  subsidiary: { label: 'Subsidiary', key: r => r.subsidiary ?? 'Unassigned' },
  project: { label: 'Project', key: r => r.project ?? 'No project' },
  region: { label: 'Region', key: r => r.region ?? 'No region' },
  currency: { label: 'Base currency', key: r => r.baseCurrency ?? '—' },
  status: { label: 'Status', key: r => STAGES[stageOf(r)] },
  mapping: { label: 'Natural account scope check', key: (r, c) => (!itAccount(r, c.mapping) ? 'Not a natural account in scope' : !r.accountName || underItParent(r, c.mapping) ? 'Verified under the scope root' : 'Unmatched: outside the scope root') },
  missing: { label: 'Missing source fields', key: (r, c) => { const m = missingFields(r, c); return m.length ? 'Missing: ' + m.join(', ') : 'No missing fields'; } }
});
/** Source fields a line lacks (N/A in the source, never zero). */
export function missingFields(r, context = {}) {
  const m = [];
  if (!r.costCentre) m.push('cost centre');
  if (!r.project) m.push('project');
  if (!r.region) m.push('region');
  if (!r.location) m.push('location');
  if (itCad(r) === null) m.push('CAD equivalent');
  if (/^vendor(bill|credit)$/.test(r.recordType ?? '') && !vendorOf(r, context.headers).name) m.push('vendor');
  return m;
}
export const dimensionLabel = (dim, key, rows = []) => (DIMENSIONS[dim]?.display ? DIMENSIONS[dim].display(key, rows) : key);
/** The same slice one year earlier, for time dimensions; null where no aligned comparison exists (a transaction). */
export function priorKey(dim, key) {
  if (dim === 'month') return addMonths(key, -12);
  if (dim === 'quarter') return `${Number(key.slice(0, 4)) - 1}${key.slice(4)}`;
  if (dim === 'year') return String(Number(key) - 1);
  if (dim === 'transaction') return null;
  return key;
}
export const dimensionKey = (dim, row, context) => DIMENSIONS[dim].key(row, context);

/** Line totals: ledger-signed CAD, debits, credits, transactions, lines without CAD. */
/** Lines with readable account names (decoded once, when a page arrives). */
export const readableLines = rows => rows.map(r => (typeof r?.accountName === 'string' && r.accountName.includes('&') ? { ...r, accountName: decodeEntities(r.accountName) } : r));

/** Rounded to cents; `+ 0` turns −0 into 0 so a netted-out amount never displays as “−CAD 0”. */
export const round2 = x => Math.round(x * 100) / 100 + 0;

export function totals(rows) {
  const t = { cad: 0, lines: rows.length, debit: 0, credit: 0, missingCad: 0, transactions: 0, signCorrected: 0 };
  const ids = new Set();
  for (const r of rows) {
    ids.add(String(r.transactionId));
    const cad = itCad(r);
    if (cad === null) { t.missingCad += 1; continue; }
    t.cad += cad;
    if (cad >= 0) t.debit += cad; else t.credit += cad;
    if (cadSignCorrected(r)) t.signCorrected += 1;
  }
  t.transactions = ids.size;
  t.cad = round2(t.cad); t.debit = round2(t.debit); t.credit = round2(t.credit);
  if (t.missingCad === rows.length) t.cad = rows.length ? null : 0;
  return t;
}

/** Rows grouped by a dimension, largest absolute CAD first (or by key for time dimensions). */
export function breakdown(rows, dim, context = {}) {
  const d = DIMENSIONS[dim];
  if (!d) throw new Error('Unknown dimension: ' + dim);
  const groups = new Map();
  for (const row of rows) {
    const key = d.key(row, context);
    const g = groups.get(key) ?? [];
    g.push(row);
    groups.set(key, g);
  }
  const all = totals(rows);
  const items = [...groups].map(([key, list]) => {
    const t = totals(list);
    return { key, label: d.display ? d.display(key, list) : key, ...t, share: all.cad && t.cad !== null ? t.cad / all.cad : null, rows: list };
  });
  items.sort(d.sort === 'key' ? (a, b) => String(a.key).localeCompare(String(b.key)) : (a, b) => Math.abs(b.cad ?? 0) - Math.abs(a.cad ?? 0) || String(a.label).localeCompare(String(b.label)));
  return { dim, label: d.label, items, totals: all };
}

/** Lines split by treatment, included first: explains what is in (and out of) an amount. */
export function treatmentSummary(rows, context = {}) {
  const out = new Map();
  for (const row of rows) {
    const t = treatmentOf(row, context, context.mapping);
    const e = out.get(t.kind) ?? { kind: t.kind, label: t.label, included: t.included, rows: [] };
    e.rows.push(row);
    out.set(t.kind, e);
  }
  const order = Object.keys(TREATMENTS);
  return [...out.values()].map(e => ({ ...e, ...totals(e.rows) })).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** Change between two aligned sets (e.g. this period vs the same period last year) by dimension. */
export function changeDecomposition(current, prior, dim, context = {}) {
  const a = breakdown(current, dim, context), b = breakdown(prior, dim, context);
  const keys = new Map([...a.items, ...b.items].map(i => [i.key, i.label]));
  const now = new Map(a.items.map(i => [i.key, i])), then = new Map(b.items.map(i => [i.key, i]));
  const total = (a.totals.cad ?? 0) - (b.totals.cad ?? 0);
  const items = [...keys].map(([key, label]) => {
    const c = now.get(key)?.cad ?? 0, p = then.get(key)?.cad ?? 0;
    return { key, label, current: c, prior: p, change: c - p, changePct: p ? (c - p) / Math.abs(p) : null, contribution: total ? (c - p) / total : null, currentRows: now.get(key)?.rows ?? [], priorRows: then.get(key)?.rows ?? [] };
  }).sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
  return { dim, current: a.totals, prior: b.totals, change: total, items };
}

/** CAD per month for the given months; null where a month is outside the loaded data. */
export function monthlyTotals(rows, months, loaded = null) {
  const sums = new Map(months.map(m => [m, 0]));
  for (const r of rows) {
    const cad = itCad(r);
    const m = monthOf(r.tranDate);
    if (cad !== null && sums.has(m)) sums.set(m, sums.get(m) + cad);
  }
  return months.map(m => (loaded && !loaded.has(m) ? null : sums.get(m)));
}
export function monthsSpanned(rows) {
  const ms = rows.map(r => monthOf(r.tranDate)).filter(Boolean).sort();
  if (!ms.length) return [];
  const out = [];
  for (let m = ms[0]; m <= ms.at(-1) && out.length < 60; m = addMonths(m, 1)) out.push(m);
  return out;
}

// ---------- one transaction, all of its GL lines ----------
/**
 * Analysis of a transaction from all its lines (GET /api/lines?transactionId=) and its header.
 * Shows the ledger sign of every account, what offsets the IT lines and how they move between segments.
 */
export function transactionAnalysis(lines, header = null, mapping = IT_MAPPING) {
  const posting = lines.filter(l => l.glPosting === true && l.isSummaryLine !== true);
  const first = lines[0] ?? {};
  const byAccount = new Map();
  for (const l of lines) {
    const key = String(l.accountNumber ?? '—');
    const a = byAccount.get(key) ?? { accountNumber: l.accountNumber, accountName: l.accountName, accountType: l.accountType, it: Boolean(itAccount(l, mapping)), category: itAccount(l, mapping)?.category ?? null, lines: 0, debit: 0, credit: 0, net: 0, cadNet: 0, missingCad: 0, currencies: new Set() };
    a.lines += 1;
    a.currencies.add(l.baseCurrency ?? '—');
    if (typeof l.amount === 'number') { a.net += l.amount; if (l.amount >= 0) a.debit += l.amount; else a.credit += l.amount; }
    const cad = itCad(l);
    if (cad === null) a.missingCad += 1; else a.cadNet += cad;
    byAccount.set(key, a);
  }
  const accounts = [...byAccount.values()].map(a => ({ ...a, debit: round2(a.debit), credit: round2(a.credit), net: round2(a.net), cadNet: round2(a.cadNet), currencies: [...a.currencies] })).sort((x, y) => Number(y.it) - Number(x.it) || Math.abs(y.cadNet) - Math.abs(x.cadNet) || (y.debit - y.credit) - (x.debit - x.credit));
  const it = accounts.filter(a => a.it), other = accounts.filter(a => !a.it);
  const sum = (list, f) => list.reduce((s, a) => s + a[f], 0);
  const itNet = sum(it, 'cadNet'), itDebit = it.reduce((s, a) => s + Math.max(0, a.cadNet > 0 ? a.cadNet : 0), 0);
  const itLines = lines.filter(l => itAccount(l, mapping));
  const itTotals = totals(itLines);
  // Balance per subsidiary (one base currency each): debits − credits of posting lines.
  const bySubsidiary = new Map();
  for (const l of posting) {
    const k = l.subsidiary ?? 'Unassigned';
    const s = bySubsidiary.get(k) ?? { subsidiary: k, currency: l.baseCurrency, net: 0, lines: 0 };
    s.net += typeof l.amount === 'number' ? l.amount : 0;
    s.lines += 1;
    bySubsidiary.set(k, s);
  }
  const balance = [...bySubsidiary.values()].map(s => ({ ...s, net: round2(s.net), balanced: Math.abs(s.net) < 0.01 }));
  // Movement of IT amounts between projects (and regions): who gains, who gives up.
  const moveBy = field => {
    const m = new Map();
    for (const l of itLines) { const cad = itCad(l); if (cad === null) continue; const k = l[field] ?? `No ${field}`; m.set(k, (m.get(k) ?? 0) + cad); }
    return [...m].map(([key, net]) => ({ key, net: round2(net) })).filter(x => x.net !== 0).sort((a, b) => b.net - a.net);
  };
  const gross = itTotals.debit - itTotals.credit;
  const netsToZero = itTotals.debit > 0 && itTotals.credit < 0 && Math.abs(itTotals.cad ?? 0) <= gross * NET_TOLERANCE;
  const type = first.recordType ?? header?.recordType ?? null;
  let kind, narrative;
  if (!lines.length) { kind = 'none'; narrative = 'No lines were returned for this transaction.'; }
  else if (isBudgetEntry(first)) { kind = 'budget'; narrative = 'A budget record: it does not post to the general ledger and is never counted as spend.'; }
  else if (type === 'purchaseorder') { kind = 'commitment'; narrative = 'A purchase order: a commitment, not a GL posting. Spend is recognised when the vendor bill posts.'; }
  else if (!posting.length) { kind = 'notPosted'; narrative = `Not posted to the general ledger (${String(first.status ?? 'status unknown')}). Excluded from actuals.`; }
  else if (header?.isReversal) { kind = 'reversal'; narrative = 'Flagged as a reversal in the transaction header: it cancels an earlier posting. The IT effect is shown with its ledger sign.'; }
  else if (isJournal(first) && netsToZero) { kind = 'reclass'; narrative = 'A correction / reclassification journal: its IT lines net to zero, so it moves amounts between segments (for example projects or regions) without changing total IT spend. It is not a purchase and is not assigned to a product.'; }
  else if (isJournal(first) && it.length && other.length) { kind = itNet >= 0 ? 'transferIn' : 'transferOut'; narrative = `A journal that ${itNet >= 0 ? 'moves cost into' : 'moves cost out of'} IT accounts, offset on non-IT accounts listed below. It is not a purchase; the product or service cannot be established from the journal.`; }
  else if (isJournal(first)) { kind = 'journal'; narrative = 'A journal on IT accounts only. It is not a purchase; the product or service cannot be established from the journal.'; }
  else if (type === 'vendorcredit') { kind = 'credit'; narrative = 'A vendor credit: it reduces IT spend (credit on the IT accounts, debit to accounts payable).'; }
  else if (type === 'vendorbill') { kind = itNet >= 0 ? 'purchase' : 'credit'; narrative = itNet >= 0 ? 'A vendor bill: IT expense debited, offset by accounts payable (and tax where applicable).' : 'A vendor bill with a net credit on IT accounts.'; }
  else { kind = 'other'; narrative = `A ${recordLabel(type).toLowerCase()} posting to IT accounts.`; }
  return {
    transactionId: String(first.transactionId ?? header?.transactionId ?? ''), tranId: first.tranId ?? header?.tranId ?? null, recordType: type,
    tranDate: first.tranDate ?? header?.tranDate ?? null, postingPeriod: first.postingPeriod ?? header?.postingPeriod ?? null, status: first.status ?? header?.status ?? null,
    purpose: header?.memo ?? null, isReversal: header?.isReversal ?? null, header,
    lines: lines.length, postingLines: posting.length, accounts, itAccounts: it, offsetAccounts: other, it: itTotals, itNet: round2(itNet), itDebit,
    netsToZero, balance, balanced: balance.length > 0 && balance.every(b => b.balanced),
    projects: moveBy('project'), regions: moveBy('region'), subsidiaries: [...new Set(lines.map(l => l.subsidiary ?? 'Unassigned'))],
    kind, narrative
  };
}

// ---------- exceptions: impact and recommended action ----------
export const RECOMMENDATIONS = Object.freeze({
  load: 'Use “Load more” until every month is loaded before relying on totals.',
  mapping: 'Refresh the account discovery (Data Health); NetSuite moved these accounts, so the scope follows the current hierarchy.',
  scope: 'Choose the NetSuite parent account that holds the scope (Natural account scope, in the filters); it is remembered in this browser.',
  coverage: 'Discover the months that hold the undiscovered lines (Data Health) until coverage is complete.',
  duplicate: 'Compare vendor invoice numbers and PO references in NetSuite; credit or void a confirmed duplicate.',
  yoy: 'Review the change decomposition by category, vendor and treatment; confirm large movements with the budget holders.',
  anomaly: 'Open the month and review its largest transactions, reversals and reclassifications.',
  vendor: 'Review contract terms and renewal dates with the vendor; consider concentration risk.',
  pending: 'Follow up with approvers; documents waiting more than 30 days delay recognition of spend.',
  missingCad: 'Ask Finance for the CAD equivalent (consolidation rate) of these lines; until then they are excluded from CAD totals.',
  cadSign: 'No adjustment needed in the dashboard. Report the unsigned cadAmount on journal credit lines to the middleware owner.',
  vendorUnresolved: 'Check the entity on the transaction header in NetSuite.',
  large: 'Confirm the supporting document (invoice, contract or journal approval) for each large posting.',
  stale: 'Refresh the data; if it stays stale, check the middleware synchronisation.',
  partialPo: 'Request received and billed quantities from the middleware so the outstanding commitment can be measured.',
  costCentre: 'Populate cost centre in NetSuite or confirm the IT cost-centre list with Finance.',
  overBudget: 'Review the natural accounts whose total forecast exceeds the approved budget with Finance (budget transfer, deferral or approval). Where the budget is N/A, the dashboard middleware key needs the read-only budget:read scope.'
});
/** Impact of an exception: the affected lines, their CAD, transactions and accounts. */
export function exceptionImpact(lineKeys, rows) {
  const keys = new Set(lineKeys);
  const affected = [...new Map(rows.filter(r => keys.has(r.lineKey)).map(r => [r.lineKey, r])).values()];
  const t = totals(affected);
  const accounts = [...new Set(affected.map(r => r.accountNumber))].sort();
  return { rows: affected, ...t, accounts };
}
