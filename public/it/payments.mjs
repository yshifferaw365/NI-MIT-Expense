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
import { FISCAL, IT_MAPPING } from './mapping.mjs';
import { BUDGET_NA, NA_LABEL, applyFilters, budgetStatus, dataStatus, daysBetween, fiscalRange, formatCad, formatDate, fyLabel, isNA, itAccount, itCad, ledgerStatus, loadingValue, na, poState, stageOf, vendorOf } from './model.mjs';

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
 * A PO whose document the middleware would not return (after every retry) is bounded by its own open in-scope lines:
 * 0 ≤ in-scope unbilled ≤ in-scope lines. It is never dropped and never counted as zero.
 * CAD uses the PO's own line CAD equivalents (Σ CAD ÷ Σ base amount of the in-scope lines).
 * Hard commitments and the total forecast both use the upper bound (the most that can still be billed); the lower bound
 * is reported beside it, so Actuals + Hard Commitments = Total Forecast holds at either bound.
 * fy: the selected fiscal year. Open POs dated before it (carried forward) or after it, by NetSuite's transaction date,
 * are identified (outsideFy) with their amounts and bounds. restrictToFy (COMMITMENTS_FY_RESTRICTION) decides whether
 * they count: under the policy in force they do (every open PO, as before); under the proposed restriction, pending
 * Finance confirmation, they are validated out of the year's commitments and listed separately, never dropped silently.
 */
/**
 * Commitments policy. false (the policy in force): every approved, open IT purchase order counts in Hard Commitments
 * and Total Forecast, whatever fiscal year it is dated in; those dated outside the selected fiscal year are only
 * identified for review. true (proposed; only once Finance confirms it): they are excluded from that year's figures.
 */
export const COMMITMENTS_FY_RESTRICTION = false;
const commitmentsPolicyText = (restricted = COMMITMENTS_FY_RESTRICTION) => (restricted ? ' dated within the selected fiscal year (open POs dated outside it are listed separately and not counted)' : '');
const commitmentsPolicyNote = (restricted = COMMITMENTS_FY_RESTRICTION) => (restricted ? '' : ' Every open PO counts, whatever fiscal year it is dated in (the commitments policy in force); those dated outside the selected fiscal year are identified for review, as limiting commitments to the PO’s fiscal year awaits Finance confirmation.');
export function commitmentWindow(fy, startMonth = FISCAL.startMonth) {
  return fy === null || fy === undefined ? null : { fy, ...fiscalRange(fy, startMonth), label: fyLabel(fy, startMonth) };
}
const outsideOf = (g, window) => (!window ? null : !g.tranDate ? 'undated' : g.tranDate < window.from ? 'before' : g.tranDate > window.to ? 'after' : null);
/** Totals of the open POs validated out of the fiscal year (carried forward, dated after it, or undated). */
function outsideSummary(list, window, restricted) {
  const part = key => {
    const groups = list.filter(g => g.outsideFy === key);
    const resolved = groups.filter(g => g.low !== null);
    return { count: groups.length, resolved: resolved.length, unresolved: groups.length - resolved.length, groups,
      low: resolved.length ? round2(sum(resolved, g => g.low)) : null, high: resolved.length ? round2(sum(resolved, g => g.high)) : null,
      oldest: groups.length ? groups.map(g => g.tranDate).filter(Boolean).sort()[0] ?? null : null };
  };
  return { window, restricted: Boolean(restricted), count: list.length, before: part('before'), after: part('after'), undated: part('undated') };
}
export function poCommitments(poRows, { documents = new Map(), filters = {}, vendors = new Map(), mapping = IT_MAPPING, fy = null, restrictToFy = COMMITMENTS_FY_RESTRICTION } = {}) {
  const window = commitmentWindow(fy);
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
    if (!doc) {
      Object.assign(g, { basis: 'loading', low: null, high: null, exact: false, note: 'PO unbilled amount not loaded yet.' });
      outstanding.push(g);
      continue;
    }
    if (doc.error || typeof doc.amountUnbilled !== 'number' || !Array.isArray(doc.lines)) {
      // Unreadable after every retry: bounded by the PO's own open in-scope lines (from the GL lines, which did load).
      const why = doc.error ? `${doc.error}${doc.attempts ? ` after ${doc.attempts} attempt${doc.attempts === 1 ? '' : 's'}` : ''}` : 'no unbilled amount in the response';
      const lineHigh = inCad === null ? null : Math.max(0, inCad);
      Object.assign(g, { basis: lineHigh === null ? 'unavailable' : 'unreadable', unreadable: true, readError: why, inBase,
        low: lineHigh === null ? null : 0, high: lineHigh, exact: false, baseCurrency: open[0]?.baseCurrency ?? g.rows[0]?.baseCurrency ?? null,
        note: lineHigh === null ? `The PO document could not be read (${why}) and some of its in-scope lines have no CAD equivalent: not counted.`
          : `The PO document could not be read (${why}), so its unbilled amount is unknown. Bounded by its open in-scope lines: between 0 (all billed) and ${round2(lineHigh)} CAD (nothing billed).` });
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
  // Open POs dated outside the selected fiscal year: identified for review; removed from the year's commitments only
  // under the proposed fiscal-year restriction (restrictToFy), which awaits Finance confirmation.
  const outside = [];
  for (const list of [outstanding, pendingApproval]) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const why = outsideOf(list[i], window);
      if (!why) continue;
      list[i].outsideFy = why;
      if (list === outstanding) outside.push(list[i]);
      if (restrictToFy) list.splice(i, 1);
    }
  }
  const resolved = outstanding.filter(g => g.low !== null);
  const exactList = resolved.filter(g => g.exact), bounded = resolved.filter(g => !g.exact), unresolved = outstanding.filter(g => g.low === null);
  const unreadable = resolved.filter(g => g.unreadable);
  const cmpDate = (a, b) => String(b.tranDate).localeCompare(String(a.tranDate));
  // With no PO resolved the amount is unknown, not zero: the bounds are null until a balance is read.
  const none = outstanding.length > 0 && !resolved.length;
  return {
    outstanding: outstanding.sort(cmpDate), pendingApproval: pendingApproval.sort(cmpDate), settled: settled.sort(cmpDate),
    window, fyRestricted: Boolean(window && restrictToFy), outsideFy: outsideSummary(outside.sort(cmpDate), window, Boolean(window && restrictToFy)),
    total: outstanding.length, resolvedCount: resolved.length,
    exact: none ? null : round2(sum(exactList, g => g.low)), low: none ? null : round2(sum(resolved, g => g.low)), high: none ? null : round2(sum(resolved, g => g.high)),
    exactCount: exactList.length, boundedCount: bounded.length, unresolved: unresolved.length,
    // Bounded only because the PO document was unreadable (a subset of boundedCount), and the range all bounds add.
    unreadableCount: unreadable.length, unreadable: unreadable.map(g => ({ id: g.id, tranId: g.tranId, error: g.readError, high: g.high })),
    range: none ? null : round2(sum(resolved, g => g.high) - sum(resolved, g => g.low)),
    unresolvedLoading: unresolved.filter(g => g.basis === 'loading').length, unresolvedFailed: unresolved.filter(g => g.basis !== 'loading').length,
    unresolvedLineCad: round2(sum(unresolved, g => g.lineCad)),
    pendingApprovalCad: round2(sum(pendingApproval, g => g.lineCad))
  };
}

/**
 * Data state of the outstanding commitment: Loading (no balance read yet), Partial (some open POs still loading or not
 * countable: never zero), Error (no balance could be read), Complete (every open PO counted: exact, or bounded with
 * the range shown; a zero is a complete zero).
 */
export function commitmentStatus(c, { poLoaded = true } = {}) {
  const loadingPos = c.unresolvedLoading ?? 0, failedPos = c.unresolvedFailed ?? 0, unreadable = c.unreadableCount ?? 0;
  if (!poLoaded && !c.total) return dataStatus('loading', 'Loading open purchase-order lines…');
  if (!c.total) return poLoaded ? dataStatus('zero', 'No approved, open IT purchase orders in scope.') : dataStatus('loading', 'Loading open purchase-order lines…');
  if (!c.resolvedCount) {
    return loadingPos ? dataStatus('loading', `Loading unbilled balances: 0 of ${c.total} open POs read.`)
      : dataStatus('error', `None of the ${c.total} open POs could be counted (middleware errors, or no CAD equivalent on their lines). Shown as N/A, not zero; use Retry.`);
  }
  if (c.unresolved) return dataStatus('partial', `${c.resolvedCount} of ${c.total} open POs counted; ${[loadingPos ? `${loadingPos} still loading` : null, failedPos ? `${failedPos} not countable (no CAD equivalent on their lines)` : null].filter(Boolean).join(', ')}: not in the figure.`);
  if (!poLoaded) return dataStatus('partial', 'Purchase-order lines are still loading.');
  if (unreadable) {
    const errors = [...new Set((c.unreadable ?? []).map(u => u.error))].join('; ');
    return dataStatus('partial', `All ${c.total} open POs counted, but ${unreadable} PO document${unreadable === 1 ? '' : 's'} could not be read (${errors}): bounded between 0 and ${unreadable === 1 ? 'its' : 'their'} open IT lines. Total Forecast uses the upper bound.`);
  }
  if (c.boundedCount) return dataStatus('complete', `All ${c.total} open POs read; ${c.boundedCount} mixed and partly billed, so bounded: the upper bound is used (as in Total Forecast), the lower bound is shown beside it.`);
  if (c.high === 0) return dataStatus('zero', `All ${c.total} open POs read: nothing unbilled.`);
  return dataStatus('complete', `All ${c.total} open POs read; every amount exact.`);
}
/**
 * The commitment figure for display: the upper bound (the same figure Total Forecast adds to actuals), or Loading /
 * N/A with the reason. Never zero for unresolved POs.
 */
export function commitmentValue(c, st = commitmentStatus(c)) {
  // While purchase orders are still loading the figure is unknown, even if the partial sum happens to be zero.
  if (st.state === 'loading') return loadingValue(st.text);
  if (c.high === null || c.high === undefined || st.state === 'unavailable' || st.state === 'error') return na(st.text, 'Retry the documents; the middleware answered with errors.');
  return c.high;
}
/** One display rule for the commitment wherever it appears: Loading…, N/A, a low – high range, or the exact amount. */
export function commitmentDisplay(c, format, st = commitmentStatus(c)) {
  if (st.state === 'loading' || st.state === 'unavailable' || st.state === 'error' || c.low === null || c.low === undefined) return { text: st.state === 'loading' ? 'Loading…' : NA_LABEL, value: null, status: st, drawable: false };
  const text = (Math.abs(c.high - c.low) >= 0.01 ? `${format(c.low)} – ${format(c.high)}` : format(c.high)) + (st.state === 'partial' && c.unresolved ? ' (partial)' : '');
  return { text, value: c.high, low: c.low, high: c.high, status: st, drawable: true };
}
/** Data state of the bill settlement split (paid, unpaid, in process, overdue). */
export function settlementStatus(p, value) {
  const t = p.totals, ledger = p.ledger;
  if (ledger.state === 'loading' || ledger.state === 'error') return ledger;
  const known = p.invoices.length - t.unknownCount;
  if (t.unknownLoading && !known) return dataStatus('loading', `Loading settlement fields: 0 of ${p.invoices.length} bills read.`);
  if (t.unknownLoading || t.unknownFailed) return dataStatus('partial', `${known} of ${p.invoices.length} bills classified; ${[t.unknownLoading ? `${t.unknownLoading} loading` : null, t.unknownFailed ? `${t.unknownFailed} unreadable` : null].filter(Boolean).join(', ')}: excluded, not zero.`);
  if (ledger.state === 'partial') return ledger;
  if (value === 0) return dataStatus('zero', `None: all ${p.invoices.length} posted bills classified.`);
  return dataStatus('complete', `All ${p.invoices.length} posted bills classified from source fields.`);
}

/**
 * The budget report measures (NetSuite budget-vs-actual structure). budget is a number or N/A; commitments carries {low, high}.
 *   Total Forecast      = Actuals + Hard Commitments (open, approved PO unbilled amounts); needs no budget.
 *   Budget Available    = Budget − Total Forecast  (= remaining − commitments)
 *   Budget Available %  = Budget Available ÷ Budget × 100
 *   Remaining           = Budget − Actuals;  Utilization = Actuals ÷ Budget
 * Where a mixed PO can only be bounded, the forecast uses the upper bound and the lower bound is kept alongside.
 * basis 'annual': the budget is the full-year approved budget compared with fiscal-year-to-date actuals (the reporting
 * period starts on the first day of the fiscal year). Remaining and available are then annual figures; utilization of
 * the period stays N/A, because the dashboard never phases an annual budget into a period budget.
 */
export const PERIOD_UTILIZATION_NA = na('Period utilization needs a budget for the reporting period. NetSuite holds this budget as one full-year amount per natural account, and the dashboard never phases it; the annual comparison is Budget Available.',
  'Choose the full fiscal year, or NetSuite records phased (monthly) budget lines.');
export function budgetPosition({ budget, actual, commitments, basis = 'period' }) {
  const low = commitments?.low ?? null, high = commitments?.high ?? null;
  const totalForecast = typeof actual !== 'number' ? na('Posted actuals are not available for the period.')
    : high === null ? na('Hard commitments (open purchase orders) are not loaded yet.') : round2(actual + high);
  const totalForecastLow = typeof actual === 'number' && low !== null ? round2(actual + low) : null;
  if (isNA(budget) || typeof budget !== 'number') {
    const reason = isNA(budget) ? budget : APPROVED_BUDGET_NA;
    return {
      budget: reason, totalForecast, totalForecastLow,
      remaining: na('Needs the approved budget. ' + reason.reason, reason.needs),
      available: na('Needs the approved budget (budget − total forecast). ' + reason.reason, reason.needs),
      availablePct: na('Needs the approved budget (budget available ÷ budget). ' + reason.reason, reason.needs),
      utilization: na('Needs the approved budget (posted actuals ÷ approved budget). ' + reason.reason, reason.needs)
    };
  }
  if (typeof actual !== 'number') {
    const pending = na('Posted actuals are not available for the period.');
    return { budget, totalForecast, totalForecastLow, remaining: pending, available: pending, availablePct: pending, utilization: pending };
  }
  const remaining = round2(budget - actual);
  const available = low === null ? na('Outstanding commitments are not loaded yet.') : round2(remaining - high);
  return {
    budget, basis, remaining, totalForecast, totalForecastLow,
    available, availableHigh: low === null ? null : round2(remaining - low), // the range only differs while some PO commitments are bounded
    availablePct: typeof available === 'number' && budget ? available / budget : na('Needs a non-zero approved budget.'),
    utilization: basis === 'annual' ? PERIOD_UTILIZATION_NA : budget ? actual / budget : null
  };
}

/**
 * The reconciliation behind every payment figure, for the period and filters in view:
 * posted IT actuals = vendor bills (paid + unpaid + settlement not loaded) + vendor credits + journals + other documents.
 */
export function paymentPosition(view, { headers = new Map(), documents = new Map(), poRows = [], filters = view.filters ?? {}, mapping = view.mapping ?? IT_MAPPING, budget = APPROVED_BUDGET_NA, planning = null, basis = 'period' } = {}) {
  const today = view.today;
  const invoices = invoiceSettlement(view.actualRows, { headers, documents, today });
  const known = invoices.filter(i => i.allocation !== 'unknown');
  const unknown = invoices.filter(i => i.allocation === 'unknown');
  const credits = byTransaction(view.actualRows.filter(isCredit));
  const journals = byTransaction(view.actualRows.filter(r => isJournalType(r.recordType)));
  const others = byTransaction(view.actualRows.filter(r => !isBill(r) && !isCredit(r) && !isJournalType(r.recordType)));
  const pending = pendingInvoices(view.notPosted?.rows ?? [], { headers, today });
  const commitments = poCommitments(poRows, { documents, filters, vendors: headers, mapping, fy: view.fy ?? null });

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
  // A selection with no posted IT lines once every month has loaded (ledger state “zero”, as the Actuals card shows it)
  // has actuals of 0, so Total Forecast and Budget Available reconcile within it. Never while lines are loading, and
  // never where lines lack a CAD equivalent: those stay N/A.
  const noLines = !(view.actualRows?.length) && ledgerStatus(view).state === 'zero';
  const actual = typeof view.actual?.cad === 'number' ? view.actual.cad : noLines ? 0 : null;
  const statusTotals = Object.keys(PAYMENT_STATUS).map(key => {
    if (key === 'scheduled') return { key, ...PAYMENT_STATUS[key], value: SCHEDULED_NA, invoices: [] };
    const list = invoices.filter(i => i.status === key);
    return { key, ...PAYMENT_STATUS[key], invoices: list, count: list.length, cad: total(list), itUnpaid: round2(sum(list, i => i.itUnpaid)), itPaid: round2(sum(list, i => i.itPaid)) };
  });
  const position = budgetPosition({ budget, actual, commitments, basis });
  const reconciliationDifference = actual === null ? null : round2(actual - reconciled);
  const poLoaded = view.load?.po ? view.load.po.done !== false : true;
  return {
    ledger: ledgerStatus(view, { componentDifference: unknown.length ? null : reconciliationDifference }), budgetStatus: budgetStatus(view.sources),
    commitmentStatus: commitmentStatus(commitments, { poLoaded }), poLoaded,
    today, invoices, credits, journals, others, pending, commitments, statusTotals, reconciliation, reconciled,
    reconciliationDifference,
    totals: {
      actual, billsCad, paid, unpaid, inProcess, overdue, overdueCount: overdueList.length,
      unknownCount: unknown.length, unknownCad: total(unknown), unknownLoading: unknown.filter(i => !i.doc).length, unknownFailed: unknown.filter(i => i.doc).length, proRata: known.filter(i => i.allocation === 'pro-rata').length,
      onHold: known.filter(i => i.hold && i.itUnpaid > CENT).length,
      pendingCad: total(pending), pendingPastDue: pending.filter(p => p.pastDue).length
    },
    position, planning: planning ? planningPosition(planning, actual, commitments) : null
  };
}

/**
 * Reconciliation of one year's report measures (Data Health → Reconciliation by Year), for the whole scope, no filters.
 * Each check compares two independently summed or computed figures; N/A where a side is unavailable (never zero):
 *   Σ natural account groups = Σ natural accounts = Actuals; lines loaded = lines the middleware reported;
 *   Total Forecast = Actuals + Hard Commitments; Budget Available = Budget − Total Forecast;
 *   Budget Available % = Budget Available ÷ Budget × 100.
 * Agreement with NetSuite's own budget-vs-actual report is confirmed by Finance; the dashboard has no NetSuite access.
 */
export function reconcileYear(view, payments, { basis = FISCAL, budgetResult = null, checkedAt = new Date().toISOString() } = {}) {
  const a = view.actual, pos = payments.position, c = payments.commitments;
  const actual = typeof a.cad === 'number' ? a.cad : null;
  const num = x => (typeof x === 'number' ? x : null);
  const check = (label, left, right, formula, naReason = null) => {
    const l = num(left), r = num(right);
    const state = l === null || r === null ? 'na' : Math.abs(l - r) < 0.005 ? 'ok' : 'fail';
    return { label, formula, left: l, right: r, difference: state === 'na' ? null : round2(l - r), state, reason: state === 'na' ? (naReason ?? 'A side is not available.') : null };
  };
  const chains = view.health.reconciliation.chains.filter(ch => ch.set === 'current');
  const reported = chains.every(ch => ch.reported !== null) ? chains.reduce((t, ch) => t + ch.reported, 0) : null;
  const loaded = chains.reduce((t, ch) => t + ch.loaded, 0);
  const budget = num(pos.budget), forecast = num(pos.totalForecast), available = num(pos.available);
  const budgetNA = isNA(pos.budget) ? pos.budget.reason : null;
  return {
    key: `${basis.startMonth}|${view.fy}`, fy: view.fy, startMonth: basis.startMonth, label: fyLabel(view.fy, basis.startMonth), basis: basis.basis, checkedAt,
    period: { from: view.range.from, to: view.range.to, label: view.range.label, partial: view.range.partial },
    entities: a.subsidiaries.map(x => x.label), currencies: a.currencies.map(x => x.key), currency: 'CAD equivalent (middleware), ledger sign',
    version: budgetResult?.version ?? null, budgetState: budgetResult?.state ?? 'unavailable',
    measures: { budget: pos.budget, actual, commitments: c.high, commitmentsLow: c.low, totalForecast: pos.totalForecast, available: pos.available, availablePct: pos.availablePct, lines: a.lines },
    checks: [
      check('Σ natural account groups = Actuals', round2(sum(a.categories, x => x.cad)), actual, 'Sum of the group totals against the posted-actuals total.'),
      check('Σ natural accounts = Actuals', round2(sum(a.accounts, x => x.cad)), actual, 'Sum of the account totals against the posted-actuals total.'),
      check('GL lines loaded = lines reported by the middleware', loaded, reported, 'Lines read for the year against meta.total of each month request.', 'The middleware did not report a total for every month.'),
      check('Total Forecast = Actuals + Hard Commitments', forecast, actual === null || c.high === null ? null : round2(actual + c.high), 'Actuals + unbilled amount of approved, open purchase orders.', 'Hard commitments are not loaded.'),
      check('Budget Available = Budget − Total Forecast', available, budget === null || forecast === null ? null : round2(budget - forecast), 'Approved budget − (actuals + hard commitments).', budgetNA ?? 'Needs the approved budget and the total forecast.'),
      check('Budget Available % = Budget Available ÷ Budget × 100', num(pos.availablePct) === null ? null : round2(pos.availablePct * 100), budget && available !== null ? round2(available / budget * 100) : null, 'Budget available ÷ approved budget × 100.', budgetNA ?? 'Needs a non-zero approved budget.')
    ]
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

/** Overview commitments KPI from the PO commitment model (replaces "pending receipt lines only"). */
export function commitmentKpiText(c) {
  const parts = [`${c.exactCount + c.boundedCount} open IT PO${c.exactCount + c.boundedCount === 1 ? '' : 's'} with an unbilled balance`];
  const mixed = c.boundedCount - (c.unreadableCount ?? 0);
  if (mixed) parts.push(`${mixed} mixed, partly billed (bounded)`);
  if (c.unreadableCount) parts.push(`${c.unreadableCount} unreadable after retries (bounded by open lines)`);
  if (c.boundedCount && typeof c.range === 'number') parts.push(`upper bound shown; lower bound ${formatCad(c.range, { compact: true })} less`);
  if (c.unresolvedLoading) parts.push(`${c.unresolvedLoading} still loading`);
  if (c.unresolvedFailed) parts.push(`${c.unresolvedFailed} not countable (not in the figure)`);
  const outside = outsideFyText(c);
  if (outside) parts.push(outside);
  return parts.join(' · ');
}
/**
 * The open POs dated outside the selected fiscal year, as one line: how many, dated when, up to how much is still
 * unbilled on them, and whether they count (policy in force) or not (proposed restriction). Null when every open PO is
 * dated inside the fiscal year (or no fiscal year was given).
 */
export function outsideFyText(c, { long = false } = {}) {
  const o = c?.outsideFy;
  if (!o?.count) return null;
  const amount = x => (x.high === null ? 'balance loading' : `up to ${formatCad(x.high, { compact: !long })} unbilled${x.unresolved ? ` (${x.unresolved} not read yet)` : ''}`);
  const parts = [
    o.before.count ? `${o.before.count} open PO${o.before.count === 1 ? '' : 's'} dated before ${formatDate(o.window.from)} (carried forward from an earlier fiscal year; ${amount(o.before)})` : null,
    o.after.count ? `${o.after.count} dated after ${formatDate(o.window.to)} (${amount(o.after)})` : null,
    o.undated.count ? `${o.undated.count} without a transaction date (${amount(o.undated)})` : null
  ].filter(Boolean);
  return o.restricted
    ? `${parts.join('; ')}: validated out of ${o.window.label}, not in its Hard Commitments or Total Forecast${long ? ' (listed in the commitments report)' : ''}`
    : `${parts.join('; ')}: counted in Hard Commitments and Total Forecast under the current commitments policy; limiting them to POs dated in ${o.window.label} is proposed, pending Finance confirmation${long ? ' (listed in the commitments report)' : ''}`;
}
/**
 * Brings the payment position into the existing view: the Overview commitments KPI uses the unbilled-PO model,
 * and payment exceptions join the alerts. The partially-received alert of the line-based model is replaced.
 */
export function applyPayments(view, payments) {
  view.payments = payments;
  const c = payments.commitments;
  view.kpis = view.kpis.map(k => k.id !== 'commitments' ? k : {
    ...k, label: 'Outstanding PO Commitments', value: commitmentValue(c, payments.commitmentStatus), status: payments.commitmentStatus,
    secondary: c.range ? { label: 'Lower bound', value: c.low } : null,
    note: commitmentKpiText(c), partial: payments.commitmentStatus.state === 'partial',
    formula: `Σ unbilled amount (NetSuite amountunbilled) of approved, open IT purchase orders${commitmentsPolicyText()}, IT share in CAD at the PO’s own CAD rate. Billed amounts are posted actuals, so nothing is counted twice. Where the IT share can only be bounded (a PO mixing IT and other lines that is partly billed, or a PO whose document the middleware would not return), the upper bound is shown, the same figure Total Forecast adds to actuals, and the lower bound beneath it.${commitmentsPolicyNote()}`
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
  const pos = payments.position;
  if (typeof pos.budget === 'number') {
    const i = alerts.findIndex(a => a.rule === 'overBudget');
    if (i >= 0) alerts.splice(i, 1); // the “budget alerts unavailable” notice no longer applies
    const annual = pos.basis === 'annual';
    if (typeof pos.available === 'number' && pos.available < 0) alerts.push({ rule: 'overBudget', severity: 'critical', title: annual ? 'Total forecast exceeds the full-year approved budget' : 'Total forecast exceeds the approved budget', detail: `Budget available ${formatCad(pos.available, { compact: true })}: actuals + hard commitments exceed the approved budget for ${annual ? 'the full fiscal year' : 'the period'}.`, lineKeys: view.actualRows.map(r => r.lineKey) });
    else if (typeof pos.availablePct === 'number' && pos.availablePct < 0.1) alerts.push({ rule: 'overBudget', severity: 'warning', title: annual ? 'Less than 10% of the full-year approved budget available' : 'Less than 10% of the approved budget available', detail: `Budget available ${formatCad(pos.available, { compact: true })} (${Math.round(pos.availablePct * 1000) / 10}% of ${annual ? 'the full-year budget' : 'budget'}).`, lineKeys: view.actualRows.map(r => r.lineKey) });
  } else if (isNA(pos.budget)) {
    const i = alerts.findIndex(a => a.rule === 'overBudget');
    if (i >= 0) alerts[i] = { ...alerts[i], title: pos.budget.loading ? 'Budget-based alerts: budget loading' : alerts[i].title, detail: `${pos.budget.reason}${pos.budget.needs ? ' ' + pos.budget.needs : ''}` };
  }
  if (c.boundedCount) {
    const why = [c.boundedCount - (c.unreadableCount ?? 0) ? `${c.boundedCount - (c.unreadableCount ?? 0)} mix IT and other lines and are partly billed` : null, c.unreadableCount ? `${c.unreadableCount} could not be read from the middleware after retries` : null].filter(Boolean).join('; ');
    alerts.push({ rule: 'partialPo', severity: c.unreadableCount ? 'warning' : 'info', lineKeys: keysOf(c.outstanding.filter(g => g.low !== null && !g.exact)), title: `${c.boundedCount} open IT PO${c.boundedCount === 1 ? '' : 's'} bounded, not exact`,
      detail: `${why}. Their outstanding IT share is between ${formatCad(round2(c.low - c.exact), { compact: true })} and ${formatCad(round2(c.high - c.exact), { compact: true })}; Hard Commitments and Total Forecast use the upper bound, ${formatCad(c.range, { compact: true })} above the lower bound.` });
  }
  const order = { critical: 0, warning: 1, info: 2, ok: 3 };
  view.alerts = alerts.sort((a, b) => order[a.severity] - order[b.severity]);
  if (view.summary?.points) {
    const cs = payments.commitmentStatus;
    const text = cs.state === 'loading' || cs.state === 'unavailable' || cs.state === 'error' ? `Outstanding PO commitments: ${cs.state === 'loading' ? 'loading' : NA_LABEL} (${cs.text})`
      : `Outstanding PO commitments: ${c.range ? `up to ${formatCad(c.high, { compact: true })} (lower bound ${formatCad(c.low, { compact: true })})` : formatCad(c.high, { compact: true })} unbilled on ${plural(c.resolvedCount, 'open IT PO')}${cs.state === 'partial' ? ` (partial: ${cs.text})` : ''}.`;
    view.summary = { ...view.summary, points: [...view.summary.points.slice(0, 3), text, ...view.summary.points.slice(3)] };
  }
  return view;
}
const plural = (n, word) => `${n.toLocaleString('en-CA')} ${word}${n === 1 ? '' : 's'}`;
/** The ten Budget & Payment Monitoring KPI cards. Unavailable values are N/A objects, never zero. */
export function paymentKpis(p) {
  const t = p.totals, c = p.commitments, pos = p.position, plan = p.planning;
  const waiting = (t.unknownLoading ? ` · ${plural(t.unknownLoading, 'bill')} awaiting settlement fields` : '') + (t.unknownFailed ? ` · ${plural(t.unknownFailed, 'bill')} without readable settlement fields` : '');
  const unpaidBills = p.invoices.filter(i => i.itUnpaid > CENT).length;
  const cs = p.commitmentStatus;
  const settled = value => (settlementStatus(p, value).state === 'loading' ? loadingValue('Settlement fields are loading.') : value);
  const st = value => settlementStatus(p, value);
  const needsBudget = pos.budget?.loading ? dataStatus('loading', pos.budget.reason) : dataStatus('unavailable', isNA(pos.budget) ? 'Needs the approved budget: ' + pos.budget.reason : 'Needs the approved budget.');
  return [
    { id: 'budget', label: 'Approved Budget', icon: 'budget', value: pos.budget, status: typeof pos.budget === 'number' ? dataStatus(pos.budget === 0 ? 'zero' : 'complete', pos.budget === 0 ? 'No approved budget line for the period (authorised budget source).' : 'Authorised budget source (middleware budget lines).') : pos.budget?.loading ? dataStatus('loading', pos.budget.reason) : dataStatus('unavailable', pos.budget?.reason ?? p.budgetStatus.text), note: isNA(pos.budget) && !pos.budget.loading ? pos.budget.reason : null,
      secondary: plan ? { label: `Planning reference (workbook, unverified) ${plan.label}`, value: plan.value } : null,
      formula: 'Σ approved budget lines on the natural accounts in scope for the period (matched by natural account, period, entity, ledger currency and budget version), CAD, from the authorised middleware budget lines. Never phased, converted or combined across versions.' },
    { id: 'actual', label: 'Actual Expenditure (posted)', icon: 'actual', value: p.ledger.state === 'loading' ? loadingValue('Ledger lines are loading.') : p.ledger.state === 'zero' ? 0 : t.actual, status: p.ledger, partial: p.ledger.state === 'partial',
      note: `${plural(p.invoices.length, 'vendor bill')} · ${plural(p.journals.length, 'journal')} · ${plural(p.credits.length, 'vendor credit')}`,
      formula: 'Σ CAD equivalent of posted, non-voided GL lines on the natural accounts in scope dated in the period (ledger sign). Purchase orders and unapproved documents do not post.' },
    { id: 'paid', label: 'Paid Expenditure', icon: 'paid', value: settled(t.paid), status: st(t.paid), partial: st(t.paid).state === 'partial',
      note: `${plural(p.invoices.filter(i => i.itPaid > CENT).length, 'bill')} settled${t.proRata ? ` · ${t.proRata} pro-rata` : ''}${waiting}`,
      formula: 'Σ IT amount of posted vendor bills × share settled. “Paid In Full” bills (source status) count in full; for open bills the share is amount paid ÷ bill total from the source document. Cash payments are not themselves expenditure.' },
    { id: 'unpaid', label: 'Unpaid Posted Invoices', icon: 'clock', value: settled(t.unpaid), status: st(t.unpaid), partial: st(t.unpaid).state === 'partial',
      note: `${plural(unpaidBills, 'bill')} with an unpaid balance${t.onHold ? ` · ${t.onHold} on hold` : ''}${waiting}`,
      formula: 'Σ IT amount of posted vendor bills × (amount unpaid ÷ bill total). Includes payments in process.' },
    { id: 'inProcess', label: 'Payments in Process', icon: 'process', value: settled(t.inProcess), status: st(t.inProcess), partial: st(t.inProcess).state === 'partial',
      note: 'Part of unpaid: payments entered but not yet posted',
      formula: 'Σ IT amount × (amount paid by not-yet-posted payments ÷ bill total), capped at the unpaid balance. A subset of unpaid posted invoices, never an additional deduction.' },
    { id: 'commitments', label: 'Outstanding PO Commitments', icon: 'commit', value: commitmentValue(c, cs), status: cs, partial: cs.state === 'partial',
      secondary: c.range ? { label: 'Lower bound', value: c.low } : null, note: commitmentKpiText(c),
      formula: `Σ unbilled amount (NetSuite amountunbilled) of approved, open IT purchase orders${commitmentsPolicyText()}, IT share in CAD at the PO’s own CAD rate. Billed amounts are posted actuals, so nothing is counted twice. Where the IT share can only be bounded (a PO mixing IT and other lines that is partly billed, or a PO whose document the middleware would not return), the upper bound is shown, the same figure Total Forecast adds to actuals, and the lower bound beneath it.${commitmentsPolicyNote()}` },
    { id: 'totalForecast', label: 'Total Forecast', icon: 'trend', value: isNA(pos.totalForecast) && cs.state === 'loading' ? loadingValue('Hard commitments are loading.') : pos.totalForecast,
      status: isNA(pos.totalForecast) ? (cs.state === 'loading' || cs.state === 'error' ? cs : dataStatus('unavailable', pos.totalForecast.reason))
        : (p.ledger.state === 'complete' || p.ledger.state === 'zero') && (cs.state === 'complete' || cs.state === 'zero') ? dataStatus('complete', c.range ? 'Actuals + hard commitments at their upper bound (lower bound beneath).' : 'Actuals + hard commitments.')
          : p.ledger.state !== 'complete' && p.ledger.state !== 'zero' ? p.ledger : cs,
      partial: p.ledger.state === 'partial' || cs.state === 'partial',
      secondary: typeof pos.totalForecastLow === 'number' && typeof pos.totalForecast === 'number' && pos.totalForecastLow !== pos.totalForecast ? { label: 'Lower bound', value: pos.totalForecastLow } : null,
      note: 'Actuals + hard commitments (no approved forecast source)',
      formula: 'Posted actuals + hard commitments (unbilled amount of approved, open purchase orders), as in the NetSuite budget-vs-actual report. Not an approved forecast: none is exposed by the middleware.' },
    { id: 'remaining', label: 'Remaining Budget', icon: 'remaining', value: pos.remaining, status: isNA(pos.remaining) ? needsBudget : dataStatus('complete', 'Approved budget − posted actuals.'),
      secondary: plan ? { label: 'Against planning reference (unverified)', value: plan.remaining } : null,
      note: isNA(pos.remaining) ? 'Approved budget − posted actuals: needs the approved budget.' : null,
      formula: 'Approved budget − posted actuals.' },
    { id: 'available', label: 'Available Budget', icon: 'gauge', value: pos.available, status: isNA(pos.available) ? needsBudget : cs.state === 'complete' || cs.state === 'zero' ? dataStatus('complete', 'Remaining − outstanding commitments.') : cs,
      secondary: plan && plan.available !== null ? { label: 'Against planning reference (unverified)', value: plan.available } : null,
      note: isNA(pos.available) ? 'Remaining − outstanding commitments: needs the approved budget.' : typeof pos.availableHigh === 'number' && pos.availableHigh !== pos.available ? `Up to ${formatCad(pos.availableHigh, { compact: true })} if bounded POs resolve low` : null,
      formula: 'Remaining budget − outstanding PO commitments. Paid, unpaid and in-process amounts are already inside posted actuals and are not deducted again.' },
    { id: 'availablePct', label: 'Budget Available %', icon: 'gauge', value: pos.availablePct, format: 'pct', status: isNA(pos.availablePct) ? needsBudget : cs.state === 'complete' || cs.state === 'zero' ? dataStatus('complete', 'Budget available ÷ budget.') : cs,
      note: isNA(pos.availablePct) ? 'Budget available ÷ budget × 100: needs the approved budget.' : null,
      formula: 'Budget available ÷ approved budget × 100, where budget available = budget − total forecast.' },
    { id: 'utilization', label: 'Budget Utilization', icon: 'gauge', value: pos.utilization, format: 'pct', status: isNA(pos.utilization) ? needsBudget : p.ledger,
      note: isNA(pos.utilization) ? 'Posted actuals ÷ approved budget: needs the approved budget.' : null,
      formula: 'Posted actuals ÷ approved budget. Committed utilization adds outstanding commitments to the numerator.' },
    { id: 'overdue', label: 'Overdue Invoices', icon: 'alert', value: settled(t.overdue), status: st(t.overdue), partial: st(t.overdue).state === 'partial',
      note: `${plural(t.overdueCount, 'bill')} past due${t.pendingPastDue ? ` · +${t.pendingPastDue} awaiting approval past due` : ''}`,
      formula: 'Σ IT unpaid amount of posted vendor bills whose due date (source header) is before today.' }
  ];
}
export { NA_LABEL };
