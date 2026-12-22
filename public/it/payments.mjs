// IT budget, payment and availability model.
//
// Sources (all read-only GET, through this server):
//  - posted IT GL lines (/api/lines): what was spent, by document, in CAD with the ledger sign;
//  - transaction headers (/api/transactions): source status (e.g. "AP Invoice : Paid In Full") and the ISO due date;
//  - per-document settlement fields (/api/documents → middleware /api/v1/transactions/:id): amount paid, amount
//    unpaid, amount paid by payments that are not yet posted, settlement date, payment hold, and for purchase
//    orders the unbilled amount and every PO line.
//
// Rules:
//  - Paid and unpaid split the posted vendor-bill expenditure; they are never added to it.
//  - Payments in process are a subset of unpaid, never an extra deduction.
//  - Outstanding commitments are the unbilled part of approved, open purchase orders: billed amounts are already
//    posted actuals, so nothing is counted twice. Receipts do not post for these POs and are not deducted.
//  - Remaining = approved budget − posted actuals; Available = remaining − outstanding commitments.
//  - A value without an authoritative source is N/A — Data Required, never zero.
import { IT_MAPPING } from './mapping.mjs';
import { BUDGET_NA, NA_LABEL, applyFilters, daysBetween, formatCad, isNA, itAccount, itCad, na, poState, stageOf, vendorOf } from './model.mjs';

const CENT = 0.005;
const round2 = x => Math.round(x * 100) / 100 + 0;
const sum = (list, fn) => list.reduce((s, x) => s + (fn(x) ?? 0), 0);

export const PAYMENT_STATUS = Object.freeze({
  paid: { label: 'Paid / Settled', tone: 'ok', order: 0 },
  inProcess: { label: 'Payment in Process', tone: 'info', order: 1 },
  scheduled: { label: 'Scheduled for Payment', tone: 'na', order: 2 },
  partial: { label: 'Partially Paid', tone: 'warning', order: 3 },
  unpaid: { label: 'Unpaid', tone: 'warning', order: 4 },
  unknown: { label: 'Settlement not loaded', tone: 'na', order: 5 }
});
export const SCHEDULED_NA = na('The middleware exposes no payment run, payment batch or scheduled payment date for vendor bills, so “scheduled for payment” cannot be established.',
  'Expose the payment-run or scheduled-payment field (or confirm the meaning of the bill’s AP allocation flag) in the middleware.');
export const PAYMENT_DATE_NOTE = 'The settlement date is NetSuite’s close date of a bill paid in full. Dates of individual partial payments, and which payment settled which bill, are not exposed by the middleware.';
export const APPROVED_BUDGET_NA = na(
  'Source-access limitation: GET /api/v1/budget and /api/v1/budget/lines exist on the middleware but answer HTTP 403 for the dashboard key (missing scope budget:read). No other authoritative approved-budget source is available.',
  BUDGET_NA.needs);

const isBill = row => row?.recordType === 'vendorbill';
const isCredit = row => row?.recordType === 'vendorcredit';
const isJournalType = type => /journalentry$/i.test(type ?? '');

/**
 * Payment status of one vendor bill from verified source fields.
 * header: /api/transactions header (status name, ISO dueDate). doc: /api/documents entry (settlement amounts), or
 * null when not loaded. "Paid In Full" is NetSuite's own status: no settlement amounts are needed to know it is paid.
 */
export function classifyInvoice(header, doc, today) {
  const sourceStatus = header?.status ?? doc?.status ?? null;
  const dueDate = header?.dueDate ?? doc?.dueDate ?? null;
  const settledDate = doc?.closeDate ?? null;
  const base = { sourceStatus, dueDate, settledDate, hold: doc?.paymentHold === true, currency: doc?.currency ?? header?.currency ?? null,
    total: doc?.total ?? null, paid: doc?.amountPaid ?? null, unpaid: doc?.amountUnpaid ?? null, inProcess: doc?.amountPaidNotPosted ?? null, daysOverdue: 0, overdue: false };
  if (/paid in full/i.test(sourceStatus ?? '') && !(doc && doc.amountUnpaid > CENT)) {
    return { ...base, status: 'paid', paidShare: 1, inProcessShare: 0, basis: doc ? 'Settlement amounts (source document)' : 'Source status “Paid In Full”' };
  }
  if (!doc || doc.error) return { ...base, status: 'unknown', paidShare: null, inProcessShare: null, basis: doc?.error ? `Settlement fields could not be loaded (${doc.error})` : 'Settlement fields not loaded yet' };
  const paid = doc.amountPaid, unpaid = doc.amountUnpaid;
  if (typeof paid !== 'number' || typeof unpaid !== 'number' || paid + unpaid <= CENT) {
    return { ...base, status: 'unknown', paidShare: null, inProcessShare: null, basis: 'Settlement amounts not provided for this document' };
  }
  const total = paid + unpaid;
  const inProcess = Math.min(Math.max(0, doc.amountPaidNotPosted ?? 0), unpaid);
  const status = unpaid <= CENT ? 'paid' : inProcess > CENT ? 'inProcess' : paid > CENT ? 'partial' : 'unpaid';
  const overdue = status !== 'paid' && Boolean(dueDate) && dueDate < today;
  return {
    ...base, status, paidShare: status === 'paid' ? 1 : paid / total, inProcessShare: inProcess / total, inProcess,
    overdue, daysOverdue: overdue ? daysBetween(dueDate, today) : 0, basis: 'Settlement amounts (source document)'
  };
}

/** Lines grouped by transaction, keeping the first line as the document's representative. */
function byTransaction(rows) {
  const out = new Map();
  for (const r of rows) {
    const id = String(r.transactionId);
    const g = out.get(id) ?? { id, tranId: r.tranId ?? null, tranDate: r.tranDate ?? null, recordType: r.recordType, rows: [], cad: 0, missingCad: 0 };
    g.rows.push(r);
    const cad = itCad(r);
    if (cad === null) g.missingCad += 1; else g.cad += cad;
    out.set(id, g);
  }
  for (const g of out.values()) { g.cad = round2(g.cad); if (g.missingCad === g.rows.length) g.cad = null; }
  return [...out.values()];
}

/**
 * Posted IT vendor bills in scope, each with its payment status and its IT amount split into paid, unpaid and in
 * process. NetSuite applies payments to the whole bill, not to lines: for a partially paid bill the IT share of the
 * payment is pro-rata (paid ÷ bill total), and is labelled so. Fully paid and unpaid bills split exactly.
 */
export function invoiceSettlement(actualRows, { headers = new Map(), documents = new Map(), today, vendors = headers } = {}) {
  return byTransaction(actualRows.filter(isBill)).map(g => {
    const header = headers.get(g.id) ?? null;
    const doc = documents.get(g.id) ?? null;
    const c = classifyInvoice(header, doc, today);
    const known = c.paidShare !== null && g.cad !== null;
    const itPaid = known ? round2(g.cad * c.paidShare) : null;
    const itUnpaid = known ? round2(g.cad - itPaid) : null;
    const itInProcess = known ? round2(g.cad * c.inProcessShare) : null;
    const allocation = !known ? 'unknown' : c.paidShare === 0 || c.paidShare === 1 ? 'exact' : 'pro-rata';
    return { ...g, vendor: vendorOf(g.rows[0], vendors).name, header, doc, ...c, itPaid, itUnpaid, itInProcess, itOverdue: c.overdue && known ? itUnpaid : 0, allocation };
  }).sort((a, b) => String(b.tranDate).localeCompare(String(a.tranDate)));
}

/** IT bills awaiting approval: not posted, not payable, not in actuals. Shown so nothing waiting is hidden. */
export function pendingInvoices(notPostedRows, { headers = new Map(), today, vendors = headers } = {}) {
  return byTransaction(notPostedRows.filter(r => isBill(r) && stageOf(r) === 'pending')).map(g => {
    const header = headers.get(g.id) ?? null;
    const dueDate = header?.dueDate ?? null;
    return { ...g, vendor: vendorOf(g.rows[0], vendors).name, header, sourceStatus: header?.status ?? g.rows[0].status ?? null, dueDate, pastDue: Boolean(dueDate) && dueDate < today, daysPastDue: dueDate && dueDate < today ? daysBetween(dueDate, today) : 0 };
  });
}

/**
 * Outstanding commitment of each approved, open IT purchase order.
 * The middleware gives the PO's unbilled amount (base currency, whole PO) and every PO line, but not billed or received
 * quantities per line. In-scope lines are the IT lines that pass the filters (closed lines excluded: they can no
 * longer be billed). The in-scope unbilled amount is then exact when the PO has no other lines or nothing has been
 * billed; otherwise it is bounded:  max(0, unbilled − other lines) ≤ in-scope unbilled ≤ min(in-scope lines, unbilled).
 * CAD uses the PO's own line CAD equivalents (Σ CAD ÷ Σ base amount of the in-scope lines).
 */
export function poCommitments(poRows, { documents = new Map(), filters = {}, vendors = new Map(), mapping = IT_MAPPING } = {}) {
  const scoped = applyFilters(poRows, filters, vendors, mapping).filter(r => r.recordType === 'purchaseorder' && itAccount(r, mapping));
  const groups = new Map();
  for (const r of scoped) {
    const id = String(r.transactionId);
    const g = groups.get(id) ?? { id, tranId: r.tranId ?? null, tranDate: r.tranDate ?? null, status: r.status ?? null, state: poState(r.status), rows: [] };
    g.rows.push(r);
    groups.set(id, g);
  }
  const outstanding = [], pendingApproval = [], settled = [];
  for (const g of groups.values()) {
    const header = vendors.get(g.id) ?? null;
    g.status = header?.status ?? g.status;
    g.state = poState(g.status);
    g.vendor = vendorOf(g.rows[0], vendors).name;
    const open = g.rows.filter(r => r.isClosed !== true);
    const inBase = sum(open, r => Math.abs(r.amount ?? 0));
    const cads = open.map(itCad);
    const inCad = cads.some(c => c === null) ? null : round2(cads.reduce((s, c) => s + c, 0));
    g.lineCad = inCad;
    g.closedLines = g.rows.length - open.length;
    if (g.state === 'pendingApproval') { pendingApproval.push(g); continue; }
    if (g.state !== 'pendingReceipt' && g.state !== 'partial') { settled.push(g); continue; }
    const doc = documents.get(g.id) ?? null;
    g.doc = doc;
    g.contract = doc?.contract ?? null;
    if (!doc || doc.error || typeof doc.amountUnbilled !== 'number' || !Array.isArray(doc.lines)) {
      Object.assign(g, { basis: !doc ? 'loading' : 'unavailable', low: null, high: null, exact: false,
        note: !doc ? 'PO unbilled amount not loaded yet.' : `The PO’s unbilled amount could not be read${doc.error ? ` (${doc.error})` : ''}.` });
      outstanding.push(g);
      continue;
    }
    const inKeys = new Set(open.map(r => r.lineKey));
    const docLines = doc.lines.filter(l => l.mainline !== true);
    const outBase = sum(docLines.filter(l => !inKeys.has(l.lineKey)), l => Math.abs(l.amount ?? 0));
    const unbilled = Math.max(0, doc.amountUnbilled);
    const lowBase = Math.min(Math.max(0, unbilled - outBase), inBase);
    const highBase = Math.min(inBase, unbilled);
    const rate = inBase > CENT && inCad !== null ? inCad / inBase : inBase <= CENT ? 0 : null;
    const low = rate === null ? null : round2(lowBase * rate), high = rate === null ? null : round2(highBase * rate);
    const exact = low !== null && Math.abs(high - low) < 0.01;
    const billedNothing = typeof doc.baseTotal === 'number' && unbilled >= doc.baseTotal - 0.01;
    Object.assign(g, {
      unbilledBase: unbilled, baseTotal: doc.baseTotal ?? null, baseCurrency: open[0]?.baseCurrency ?? g.rows[0]?.baseCurrency ?? null, inBase, outBase, low, high, exact,
      basis: rate === null ? 'unavailable' : exact ? (outBase <= CENT ? 'whole PO in scope' : billedNothing ? 'nothing billed yet' : 'exact') : 'bounded',
      note: rate === null ? 'Some in-scope PO lines have no CAD equivalent.'
        : exact ? (outBase <= CENT ? 'All open lines of this PO are in scope: its unbilled amount applies in full.' : billedNothing ? 'Nothing billed yet: the in-scope line amounts are outstanding.' : 'The bounds coincide.')
          : 'The PO also has out-of-scope lines and is partly billed; billed amounts per line are not exposed, so only a range is determinable.'
    });
    if (g.closedLines) g.note += ` ${g.closedLines} closed in-scope line${g.closedLines === 1 ? '' : 's'} excluded.`;
    outstanding.push(g);
  }
  const resolved = outstanding.filter(g => g.low !== null);
  const exactList = resolved.filter(g => g.exact), bounded = resolved.filter(g => !g.exact), unresolved = outstanding.filter(g => g.low === null);
  const cmpDate = (a, b) => String(b.tranDate).localeCompare(String(a.tranDate));
  return {
    outstanding: outstanding.sort(cmpDate), pendingApproval: pendingApproval.sort(cmpDate), settled: settled.sort(cmpDate),
    exact: round2(sum(exactList, g => g.low)), low: round2(sum(resolved, g => g.low)), high: round2(sum(resolved, g => g.high)),
    exactCount: exactList.length, boundedCount: bounded.length, unresolved: unresolved.length,
    unresolvedLoading: unresolved.filter(g => g.basis === 'loading').length, unresolvedFailed: unresolved.filter(g => g.basis !== 'loading').length,
    unresolvedLineCad: round2(sum(unresolved, g => g.lineCad)),
    pendingApprovalCad: round2(sum(pendingApproval, g => g.lineCad))
  };
}

/** Remaining, available and utilization. budget is a number or N/A; commitments carries {low, high}. */
export function budgetPosition({ budget, actual, commitments }) {
  if (isNA(budget) || typeof budget !== 'number') {
    const reason = isNA(budget) ? budget : APPROVED_BUDGET_NA;
    return {
      budget: reason,
      remaining: na('Needs the approved budget. ' + reason.reason, reason.needs),
      available: na('Needs the approved budget (remaining − outstanding commitments). ' + reason.reason, reason.needs),
      utilization: na('Needs the approved budget (posted actuals ÷ approved budget). ' + reason.reason, reason.needs)
    };
  }
  if (typeof actual !== 'number') {
    const pending = na('Posted actuals are not available for the period.');
    return { budget, remaining: pending, available: pending, utilization: pending };
  }
  const remaining = round2(budget - actual);
  const low = commitments?.low ?? null, high = commitments?.high ?? null;
  const available = low === null ? na('Outstanding commitments are not loaded yet.') : round2(remaining - high);
  return {
    budget, remaining,
    available, availableHigh: low === null ? null : round2(remaining - low), // the range only differs while some PO commitments are bounded
    utilization: budget ? actual / budget : null
  };
}

/**
 * The reconciliation behind every payment figure, for the period and filters in view:
 * posted IT actuals = vendor bills (paid + unpaid + settlement not loaded) + vendor credits + journals + other documents.
 */
export function paymentPosition(view, { headers = new Map(), documents = new Map(), poRows = [], filters = view.filters ?? {}, mapping = view.mapping ?? IT_MAPPING, budget = APPROVED_BUDGET_NA, planning = null } = {}) {
  const today = view.today;
  const invoices = invoiceSettlement(view.actualRows, { headers, documents, today });
  const known = invoices.filter(i => i.allocation !== 'unknown');
  const unknown = invoices.filter(i => i.allocation === 'unknown');
  const credits = byTransaction(view.actualRows.filter(isCredit));
  const journals = byTransaction(view.actualRows.filter(r => isJournalType(r.recordType)));
  const others = byTransaction(view.actualRows.filter(r => !isBill(r) && !isCredit(r) && !isJournalType(r.recordType)));
  const pending = pendingInvoices(view.notPosted?.rows ?? [], { headers, today });
  const commitments = poCommitments(poRows, { documents, filters, vendors: headers, mapping });

  const total = list => round2(sum(list, g => g.cad));
  const billsCad = total(invoices);
  const paid = round2(sum(known, i => i.itPaid));
  const unpaid = round2(sum(known, i => i.itUnpaid));
  const inProcess = round2(sum(known, i => i.itInProcess));
  const overdueList = known.filter(i => i.overdue);
  const overdue = round2(sum(overdueList, i => i.itUnpaid));
  const reconciliation = [
    { key: 'paid', label: 'Vendor bills · paid / settled', cad: paid, documents: known.filter(i => i.itPaid).length },
    { key: 'unpaid', label: 'Vendor bills · unpaid balance (includes payments in process)', cad: unpaid, documents: known.filter(i => i.itUnpaid).length },
    unknown.length ? { key: 'unknown', label: 'Vendor bills · settlement not loaded', cad: total(unknown), documents: unknown.length } : null,
    { key: 'credits', label: 'Vendor credits (reduce payables; not a payment)', cad: total(credits), documents: credits.length },
    { key: 'journals', label: 'Journal entries (accruals, allocations, reclassifications; no payment status)', cad: total(journals), documents: journals.length },
    others.length ? { key: 'other', label: 'Other posted documents (e.g. deposits and refunds)', cad: total(others), documents: others.length } : null
  ].filter(Boolean);
  const reconciled = round2(sum(reconciliation, r => r.cad));
  const actual = typeof view.actual?.cad === 'number' ? view.actual.cad : null;
  const statusTotals = Object.keys(PAYMENT_STATUS).map(key => {
    if (key === 'scheduled') return { key, ...PAYMENT_STATUS[key], value: SCHEDULED_NA, invoices: [] };
    const list = invoices.filter(i => i.status === key);
    return { key, ...PAYMENT_STATUS[key], invoices: list, count: list.length, cad: total(list), itUnpaid: round2(sum(list, i => i.itUnpaid)), itPaid: round2(sum(list, i => i.itPaid)) };
  });
  const position = budgetPosition({ budget, actual, commitments });
  return {
    today, invoices, credits, journals, others, pending, commitments, statusTotals, reconciliation, reconciled,
    reconciliationDifference: actual === null ? null : round2(actual - reconciled),
    totals: {
      actual, billsCad, paid, unpaid, inProcess, overdue, overdueCount: overdueList.length,
      unknownCount: unknown.length, unknownCad: total(unknown), unknownLoading: unknown.filter(i => !i.doc).length, unknownFailed: unknown.filter(i => i.doc).length, proRata: known.filter(i => i.allocation === 'pro-rata').length,
      onHold: known.filter(i => i.hold && i.itUnpaid > CENT).length,
      pendingCad: total(pending), pendingPastDue: pending.filter(p => p.pastDue).length
    },
    position, planning: planning ? planningPosition(planning, actual, commitments) : null
  };
}

/** Planning workbook comparison: clearly a dated, unverified reference, never the approved budget. */
export function planningPosition(planning, actual, commitments) {
  if (!planning || typeof planning.value !== 'number' || typeof actual !== 'number') return null;
  const remaining = round2(planning.value - actual);
  return { label: planning.label, value: planning.value, remaining, available: commitments?.low === null ? null : round2(remaining - commitments.high), availableHigh: commitments?.low === null ? null : round2(remaining - commitments.low) };
}

/** Which documents still need settlement fields: posted bills not paid in full, and approved open POs. */
export function documentsNeeded({ rows = [], priorRows = [], poRows = [], headers = new Map(), documents = new Map() }) {
  const want = new Set();
  for (const r of [...rows, ...priorRows]) {
    if (!isBill(r) || r.glPosting !== true || r.voided === true) continue;
    const id = String(r.transactionId);
    const h = headers.get(id);
    if (!h || documents.has(id) || /paid in full/i.test(h.status ?? '')) continue;
    want.add(id);
  }
  for (const r of poRows) {
    const id = String(r.transactionId);
    if (r.recordType !== 'purchaseorder' || documents.has(id)) continue;
    const state = poState(headers.get(id)?.status ?? r.status);
    if (state === 'pendingReceipt' || state === 'partial') want.add(id);
  }
  return [...want].filter(id => /^\d{1,12}$/.test(id));
}

/** The commitments figure, or N/A when no open PO balance could be established (loading, or unreadable). */
const commitmentValueOf = c => (c.unresolved && !c.exactCount && !c.boundedCount
  ? na(c.unresolvedLoading ? 'Open purchase-order balances are still loading.' : 'The unbilled amounts of the open purchase orders could not be read from the middleware.', 'Retry the load; the middleware answered with errors.')
  : c.low);
/** Overview commitments KPI from the PO commitment model (replaces "pending receipt lines only"). */
export function commitmentKpiText(c) {
  const parts = [`${c.exactCount + c.boundedCount} open IT PO${c.exactCount + c.boundedCount === 1 ? '' : 's'} with an unbilled balance`];
  if (c.boundedCount) parts.push(`${c.boundedCount} mixed, partly billed: up to ${formatCad(c.high - c.low, { compact: true })} more`);
  if (c.unresolvedLoading) parts.push(`${c.unresolvedLoading} still loading`);
  if (c.unresolvedFailed) parts.push(`${c.unresolvedFailed} unavailable (not counted)`);
  return parts.join(' · ');
}
/**
 * Brings the payment position into the existing view: the Overview commitments KPI uses the unbilled-PO model,
 * and payment exceptions join the alerts. The partially-received alert of the line-based model is replaced.
 */
export function applyPayments(view, payments) {
  view.payments = payments;
  const c = payments.commitments;
  view.kpis = view.kpis.map(k => k.id !== 'commitments' ? k : {
    ...k, label: 'Outstanding PO Commitments', value: commitmentValueOf(c),
    secondary: c.boundedCount ? { label: 'Upper bound', value: c.high } : null,
    note: commitmentKpiText(c), partial: c.unresolved > 0 || c.boundedCount > 0,
    formula: 'Σ unbilled amount of approved, open IT purchase orders (NetSuite amountunbilled), IT share in CAD. Billed amounts are already posted actuals, so nothing is counted twice. Where a PO mixes IT and other lines and is partly billed, the IT share is bounded; the lower bound is shown with the upper bound beneath.'
  });
  const alerts = view.alerts.filter(a => a.rule !== 'partialPo');
  const keysOf = list => list.flatMap(i => i.rows.map(r => r.lineKey));
  const t = payments.totals;
  const overdue = payments.invoices.filter(i => i.overdue);
  if (overdue.length) alerts.push({ rule: 'overdueInvoice', severity: 'warning', title: `${overdue.length} overdue IT invoice${overdue.length === 1 ? '' : 's'}`, detail: `${formatCad(t.overdue, { compact: true })} unpaid past the due date (oldest ${Math.max(...overdue.map(i => i.daysOverdue))} days).`, lineKeys: keysOf(overdue) });
  const held = payments.invoices.filter(i => i.hold && i.itUnpaid > CENT);
  if (held.length) alerts.push({ rule: 'paymentHold', severity: 'info', title: `${held.length} unpaid IT invoice${held.length === 1 ? '' : 's'} on payment hold`, detail: 'NetSuite payment hold is set on these bills.', lineKeys: keysOf(held) });
  const late = payments.pending.filter(p => p.pastDue);
  if (late.length) alerts.push({ rule: 'pendingPastDue', severity: 'warning', title: `${late.length} IT invoice${late.length === 1 ? '' : 's'} awaiting approval past due`, detail: `${formatCad(round2(sum(late, p => p.cad)), { compact: true })} not yet posted or payable; oldest ${Math.max(...late.map(p => p.daysPastDue))} days past due.`, lineKeys: keysOf(late) });
  if (c.boundedCount) alerts.push({ rule: 'partialPo', severity: 'info', lineKeys: keysOf(c.outstanding.filter(g => g.low !== null && !g.exact)), title: `${c.boundedCount} open IT PO${c.boundedCount === 1 ? '' : 's'} bounded, not exact`, detail: `Mixed IT and non-IT lines, partly billed: outstanding IT share between ${formatCad(round2(c.low - c.exact), { compact: true })} and ${formatCad(round2(c.high - c.exact), { compact: true })}.` });
  const order = { critical: 0, warning: 1, info: 2, ok: 3 };
  view.alerts = alerts.sort((a, b) => order[a.severity] - order[b.severity]);
  return view;
}
const plural = (n, word) => `${n.toLocaleString('en-CA')} ${word}${n === 1 ? '' : 's'}`;
/** The ten Budget & Payment Monitoring KPI cards. Unavailable values are N/A objects, never zero. */
export function paymentKpis(p) {
  const t = p.totals, c = p.commitments, pos = p.position, plan = p.planning;
  const waiting = (t.unknownLoading ? ` · ${plural(t.unknownLoading, 'bill')} awaiting settlement fields` : '') + (t.unknownFailed ? ` · ${plural(t.unknownFailed, 'bill')} without readable settlement fields` : '');
  const unpaidBills = p.invoices.filter(i => i.itUnpaid > CENT).length;
  const commitmentValue = commitmentValueOf(c);
  return [
    { id: 'budget', label: 'Approved Budget', icon: 'budget', value: pos.budget, note: isNA(pos.budget) ? 'Source-access limitation: budget endpoint answers HTTP 403 (missing budget:read).' : null,
      secondary: plan ? { label: `Planning reference (workbook, unverified) ${plan.label}`, value: plan.value } : null,
      formula: 'Σ approved IT budget for the fiscal year, from an authorised budget source.' },
    { id: 'actual', label: 'Actual Expenditure (posted)', icon: 'actual', value: t.actual,
      note: `${plural(p.invoices.length, 'vendor bill')} · ${plural(p.journals.length, 'journal')} · ${plural(p.credits.length, 'vendor credit')}`,
      formula: 'Σ CAD equivalent of posted, non-voided GL lines on mapped IT accounts dated in the period (ledger sign). Purchase orders and unapproved documents do not post.' },
    { id: 'paid', label: 'Paid Expenditure', icon: 'paid', value: t.paid, partial: t.unknownCount > 0,
      note: `${plural(p.invoices.filter(i => i.itPaid > CENT).length, 'bill')} settled${t.proRata ? ` · ${t.proRata} pro-rata` : ''}${waiting}`,
      formula: 'Σ IT amount of posted vendor bills × share settled. “Paid In Full” bills (source status) count in full; for open bills the share is amount paid ÷ bill total from the source document. Cash payments are not themselves expenditure.' },
    { id: 'unpaid', label: 'Unpaid Posted Invoices', icon: 'clock', value: t.unpaid, partial: t.unknownCount > 0,
      note: `${plural(unpaidBills, 'bill')} with an unpaid balance${t.onHold ? ` · ${t.onHold} on hold` : ''}${waiting}`,
      formula: 'Σ IT amount of posted vendor bills × (amount unpaid ÷ bill total). Includes payments in process.' },
    { id: 'inProcess', label: 'Payments in Process', icon: 'process', value: t.inProcess, partial: t.unknownCount > 0,
      note: 'Part of unpaid: payments entered but not yet posted',
      formula: 'Σ IT amount × (amount paid by not-yet-posted payments ÷ bill total), capped at the unpaid balance. A subset of unpaid posted invoices, never an additional deduction.' },
    { id: 'commitments', label: 'Outstanding PO Commitments', icon: 'commit', value: commitmentValue, partial: c.unresolved > 0 || c.boundedCount > 0,
      secondary: c.boundedCount ? { label: 'Upper bound', value: c.high } : null, note: commitmentKpiText(c),
      formula: 'Σ unbilled amount (NetSuite amountunbilled) of approved, open IT purchase orders, IT share in CAD at the PO’s own CAD rate. Billed amounts are posted actuals, so nothing is counted twice.' },
    { id: 'remaining', label: 'Remaining Budget', icon: 'remaining', value: pos.remaining,
      secondary: plan ? { label: 'Against planning reference (unverified)', value: plan.remaining } : null,
      note: isNA(pos.remaining) ? 'Approved budget − posted actuals: needs the approved budget.' : null,
      formula: 'Approved budget − posted actuals.' },
    { id: 'available', label: 'Available Budget', icon: 'gauge', value: pos.available,
      secondary: plan && plan.available !== null ? { label: 'Against planning reference (unverified)', value: plan.available } : null,
      note: isNA(pos.available) ? 'Remaining − outstanding commitments: needs the approved budget.' : typeof pos.availableHigh === 'number' && pos.availableHigh !== pos.available ? `Up to ${formatCad(pos.availableHigh, { compact: true })} if bounded POs resolve low` : null,
      formula: 'Remaining budget − outstanding PO commitments. Paid, unpaid and in-process amounts are already inside posted actuals and are not deducted again.' },
    { id: 'utilization', label: 'Budget Utilization', icon: 'gauge', value: pos.utilization, format: 'pct',
      note: isNA(pos.utilization) ? 'Posted actuals ÷ approved budget: needs the approved budget.' : null,
      formula: 'Posted actuals ÷ approved budget. Committed utilization adds outstanding commitments to the numerator.' },
    { id: 'overdue', label: 'Overdue Invoices', icon: 'alert', value: t.overdue, partial: t.unknownCount > 0,
      note: `${plural(t.overdueCount, 'bill')} past due${t.pendingPastDue ? ` · +${t.pendingPastDue} awaiting approval past due` : ''}`,
      formula: 'Σ IT unpaid amount of posted vendor bills whose due date (source header) is before today.' }
  ];
}
export { NA_LABEL };
