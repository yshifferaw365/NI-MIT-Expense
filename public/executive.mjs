// Executive Finance Dashboard: pure, in-memory analytics over middleware lines that are
// already loaded in this tab. No data is invented: every figure is a sum or count of
// loaded lines, cross-currency figures use only the middleware's own CAD equivalent.
import { attachVendors, cadEquivalent, cadSignCorrected, filterLines, isExpensePosting } from './analytics.mjs';

// Management-attention thresholds (shown in the UI next to each finding).
export const THRESHOLDS = Object.freeze({
  momChange: 0.2,           // month-over-month spend change worth a review
  vendorShare: 0.2,         // single vendor share of spend worth a review
  largePostingCad: 50_000,  // single expense posting worth a note
  openBillAgeDays: 60,      // open (approved, unpaid) bill age needing action
  pendingAgeDays: 30        // bill pending approval age needing action
});

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---------- dates (string based, timezone safe) ----------
const toUtc = date => Date.parse(date + 'T00:00:00Z');
const fromUtc = ms => new Date(ms).toISOString().slice(0, 10);
export const monthOf = date => date.slice(0, 7);
export function monthStart(month) { return month + '-01'; }
export function monthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  return fromUtc(Date.UTC(y, m, 0));
}
function addMonths(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}
export function daysBetween(a, b) { return Math.round((toUtc(b) - toUtc(a)) / DAY_MS); }

export const PRESETS = Object.freeze({
  mtd: 'Month to date',
  lastMonth: 'Last full month',
  last3: 'Last 3 months',
  last6: 'Last 6 months',
  custom: 'Custom range'
});

export function presetRange(preset, today) {
  const month = monthOf(today);
  switch (preset) {
    case 'mtd': return { fromDate: monthStart(month), toDate: today };
    case 'lastMonth': { const prev = addMonths(month, -1); return { fromDate: monthStart(prev), toDate: monthEnd(prev) }; }
    case 'last6': return { fromDate: monthStart(addMonths(month, -5)), toDate: today };
    case 'last3':
    default: return { fromDate: monthStart(addMonths(month, -2)), toDate: today };
  }
}

// One independent cursor chain per calendar month, newest first, so the latest
// month completes first and each month is either complete or flagged partial.
export function monthChunks(fromDate, toDate) {
  if (!DATE.test(fromDate) || !DATE.test(toDate) || fromDate > toDate) return [];
  const chunks = [];
  for (let month = monthOf(fromDate); month <= monthOf(toDate); month = addMonths(month, 1)) {
    const from = fromDate > monthStart(month) ? fromDate : monthStart(month);
    const to = toDate < monthEnd(month) ? toDate : monthEnd(month);
    chunks.push({ month, from, to, fullMonth: from === monthStart(month) && to === monthEnd(month) });
  }
  return chunks.reverse();
}

// ---------- line and bill classification ----------
export function billStatus(statusName) {
  const s = String(statusName ?? '').toLowerCase();
  if (s.includes('paid in full')) return 'paid';
  if (s.includes('pending approval')) return 'pending';
  if (s.includes('rejected')) return 'rejected';
  if (s.includes('open')) return 'open';
  return 'other';
}

// An expense line of a bill whether or not it has posted (pending/rejected bills do not post).
export function isBillExpenseLine(row) {
  return row?.isMainline === false && row.isTaxLine === false && row.isSummaryLine === false && row.voided !== true &&
    /^(expense|other expense)$/i.test(String(row.accountType ?? '').trim()) &&
    typeof row.amount === 'number' && Number.isFinite(row.amount);
}

export function lineKind(row) {
  if (row.isMainline === true) return 'Payable';
  if (row.isTaxLine === true) return 'Tax';
  if (isExpensePosting(row)) return 'Expense';
  if (isBillExpenseLine(row)) return 'Expense (not posted)';
  return 'Other';
}

function rank(map, total) {
  return [...map.values()]
    .map(item => ({ ...item, share: total ? item.cad / total : null }))
    .sort((a, b) => Math.abs(b.cad) - Math.abs(a.cad));
}

function add(map, key, seed, cad) {
  const entry = map.get(key) ?? { ...seed, cad: 0, lines: 0 };
  entry.cad += cad;
  entry.lines += 1;
  map.set(key, entry);
}

const median = values => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// ---------- the executive view ----------
/**
 * @param rows     all loaded lines (as returned by GET /api/lines)
 * @param filters  { search, account, subsidiary, currency }
 * @param context  { fromDate, toDate, today, chunks: [{month, from, to, fullMonth, done}], totalLines }
 */
export function buildExecutiveView(rows, filters = {}, context = {}) {
  const { fromDate, toDate, today = toDate, chunks = [], totalLines = null } = context;
  const visible = filterLines(attachVendors(rows), filters);
  const expenses = visible.filter(isExpensePosting);
  const loadComplete = chunks.length > 0 && chunks.every(c => c.done);

  // Totals on the CAD equivalent; base currencies stay separate.
  const byAccount = new Map();
  const byVendor = new Map();
  const bySubsidiary = new Map();
  const byCurrency = new Map();
  const byPeriod = new Map();
  const cadValues = [];
  let cadTotal = 0;
  let missingCad = 0;
  const credits = { lines: 0, cad: 0 };
  // Lines whose middleware cadAmount has the opposite sign to the ledger amount (see cadEquivalent):
  // every loaded line is counted, and the expense postings among them with their effect on spend.
  const cadSign = { lines: 0, expenseLines: 0, expenseCad: 0, asSuppliedCad: 0, recordTypes: new Set() };
  for (const row of visible) {
    if (!cadSignCorrected(row)) continue;
    cadSign.lines += 1;
    cadSign.recordTypes.add(row.recordType ?? 'unknown');
  }
  const largePostings = [];
  const spanDays = fromDate && toDate ? daysBetween(fromDate, toDate) : 0;
  const granularity = spanDays > 62 ? 'month' : 'day';

  for (const row of expenses) {
    const currency = row.baseCurrency;
    const cur = byCurrency.get(currency) ?? { currency, subsidiaries: new Set(), lines: 0, amount: 0, cad: 0, missingCad: 0 };
    cur.subsidiaries.add(row.subsidiary ?? 'Unassigned');
    cur.lines += 1;
    cur.amount += row.amount;
    const cad = cadEquivalent(row);
    if (cad === null) {
      cur.missingCad += 1;
      missingCad += 1;
      byCurrency.set(currency, cur);
      continue;
    }
    cur.cad += cad;
    byCurrency.set(currency, cur);
    cadTotal += cad;
    cadValues.push(cad);
    if (cad < 0) { credits.lines += 1; credits.cad += cad; }
    if (cadSignCorrected(row)) { cadSign.expenseLines += 1; cadSign.expenseCad += cad; cadSign.asSuppliedCad += row.cadAmount; }
    if (cad >= THRESHOLDS.largePostingCad) largePostings.push({ ...row, cad });
    add(byAccount, row.accountNumber ?? '', { key: row.accountNumber ?? '', name: [row.accountNumber, row.accountName].filter(Boolean).join(' · ') || 'Unassigned account' }, cad);
    add(byVendor, row.vendor ?? '', { key: row.vendor ?? '', name: row.vendor ?? 'Vendor not in loaded lines' }, cad);
    add(bySubsidiary, row.subsidiary ?? '', { key: row.subsidiary ?? '', name: row.subsidiary ?? 'Unassigned subsidiary', baseCurrency: currency }, cad);
    if (DATE.test(row.tranDate ?? '')) {
      const period = granularity === 'month' ? monthOf(row.tranDate) : row.tranDate;
      add(byPeriod, period, { period }, cad);
    }
  }

  // Bills (vendor bills = transactionId): status, value, age.
  const bills = new Map();
  for (const row of visible) {
    const id = row.transactionId ?? row.tranId;
    if (!id) continue;
    const bill = bills.get(id) ?? { id, tranId: row.tranId, vendor: row.vendor, subsidiary: row.subsidiary, status: billStatus(row.status), statusName: row.status, date: row.tranDate, postedCad: 0, valueCad: 0, posted: false };
    if (row.isMainline === true) { bill.date = row.tranDate ?? bill.date; bill.vendor = row.vendor ?? bill.vendor; }
    if (isBillExpenseLine(row)) {
      const cad = cadEquivalent(row);
      if (cad !== null) bill.valueCad += cad;
      if (isExpensePosting(row)) { bill.posted = true; if (cad !== null) bill.postedCad += cad; }
    }
    bills.set(id, bill);
  }
  const billList = [...bills.values()];
  const statusSummary = Object.fromEntries(['paid', 'open', 'pending', 'rejected', 'other'].map(s => [s, { bills: 0, cad: 0, aged: 0, agedCad: 0 }]));
  for (const bill of billList) {
    const s = statusSummary[bill.status];
    s.bills += 1;
    s.cad += bill.valueCad;
    const age = bill.date && today ? daysBetween(bill.date, today) : 0;
    const limit = bill.status === 'open' ? THRESHOLDS.openBillAgeDays : bill.status === 'pending' ? THRESHOLDS.pendingAgeDays : Infinity;
    if (age > limit) { s.aged += 1; s.agedCad += bill.valueCad; }
  }
  const postedBills = billList.filter(b => b.posted);

  // Periods: every month (or day) in range, flagged partial when not a complete, fully loaded period.
  const chunkByMonth = new Map(chunks.map(c => [c.month, c]));
  const periods = [];
  if (fromDate && toDate) {
    if (granularity === 'month') {
      for (const c of [...chunks].reverse()) {
        const p = byPeriod.get(c.month);
        periods.push({ period: c.month, cad: p?.cad ?? 0, lines: p?.lines ?? 0, partial: !c.fullMonth || !c.done, monthToDate: c.month === monthOf(today) && !c.fullMonth });
      }
    } else {
      for (let ms = toUtc(fromDate); ms <= toUtc(toDate); ms += DAY_MS) {
        const day = fromUtc(ms);
        const p = byPeriod.get(day);
        const c = chunkByMonth.get(monthOf(day));
        periods.push({ period: day, cad: p?.cad ?? 0, lines: p?.lines ?? 0, partial: c ? !c.done : false, monthToDate: false });
      }
    }
  }

  // Month-over-month: the latest two consecutive complete months.
  const fullMonths = [...chunks].reverse().filter(c => c.fullMonth && c.done).map(c => c.month);
  let mom = null;
  for (let i = fullMonths.length - 1; i > 0 && !mom; i--) {
    if (addMonths(fullMonths[i - 1], 1) !== fullMonths[i]) continue;
    const sumMonth = month => expenses.reduce((sum, r) => {
      const cad = cadEquivalent(r);
      return cad !== null && monthOf(r.tranDate ?? '') === month ? sum + cad : sum;
    }, 0);
    const current = { month: fullMonths[i], cad: sumMonth(fullMonths[i]) };
    const previous = { month: fullMonths[i - 1], cad: sumMonth(fullMonths[i - 1]) };
    mom = { current, previous, change: previous.cad ? (current.cad - previous.cad) / Math.abs(previous.cad) : null };
  }

  const accounts = rank(byAccount, cadTotal);
  const vendors = rank(byVendor, cadTotal);
  const subsidiaries = rank(bySubsidiary, cadTotal);
  const currencies = [...byCurrency.values()]
    .map(c => ({ ...c, subsidiaries: [...c.subsidiaries].sort(), share: cadTotal ? c.cad / cadTotal : null }))
    .sort((a, b) => Math.abs(b.cad) - Math.abs(a.cad) || a.currency.localeCompare(b.currency));
  const top5Share = cadTotal ? vendors.slice(0, 5).reduce((s, v) => s + v.cad, 0) / cadTotal : null;
  largePostings.sort((a, b) => b.cad - a.cad);

  const totals = {
    cad: cadValues.length ? cadTotal : null,
    expenseLines: expenses.length,
    withCad: cadValues.length,
    missingCad,
    medianLineCad: median(cadValues),
    bills: postedBills.length,
    avgBillCad: postedBills.length ? postedBills.reduce((s, b) => s + b.postedCad, 0) / postedBills.length : null,
    vendors: new Set(expenses.map(r => r.vendor).filter(Boolean)).size,
    subsidiaries: new Set(expenses.map(r => r.subsidiary).filter(Boolean)).size,
    currencies: byCurrency.size,
    top5Share,
    credits,
    classified: expenses.filter(r => r.costCentre || r.expenseCategory).length
  };

  const view = {
    visible, expenses, totals, periods, granularity, mom, accounts, vendors, subsidiaries, currencies,
    statusSummary, largePostings, bills: billList,
    cadSign: { ...cadSign, recordTypes: [...cadSign.recordTypes].sort() },
    coverage: { loadedLines: rows.length, totalLines, complete: loadComplete }
  };
  view.attention = managementAttention(view);
  view.summary = executiveSummary(view, { fromDate, toDate });
  return view;
}

// ---------- management attention (rule based, thresholds stated) ----------
const pct = share => `${Math.round(share * 100)}%`;
const LEVEL_ORDER = { action: 0, review: 1, note: 2, ok: 3 };

export function managementAttention(view, fmt = defaultFmt) {
  const items = [];
  const { totals, statusSummary: st, mom, vendors, largePostings, coverage } = view;
  if (!coverage.complete) {
    items.push({ level: 'review', title: 'Figures are partial', detail: `${coverage.loadedLines.toLocaleString()} of ${coverage.totalLines?.toLocaleString() ?? 'unknown'} lines in the period are loaded. Use “Load more” to complete the period.` });
  }
  if (st.open.aged) items.push({ level: 'action', title: `${st.open.aged} open bill${st.open.aged === 1 ? '' : 's'} older than ${THRESHOLDS.openBillAgeDays} days`, detail: `${fmt(st.open.agedCad)} approved but not paid in full.` });
  if (st.pending.aged) items.push({ level: 'action', title: `${st.pending.aged} bill${st.pending.aged === 1 ? '' : 's'} pending approval over ${THRESHOLDS.pendingAgeDays} days`, detail: `${fmt(st.pending.agedCad)} not yet posted to the ledger.` });
  if (st.open.bills) items.push({ level: 'review', title: `${st.open.bills} open bill${st.open.bills === 1 ? '' : 's'} awaiting payment`, detail: `${fmt(st.open.cad)} of expense on approved, unpaid bills.` });
  if (st.pending.bills) items.push({ level: 'review', title: `${st.pending.bills} bill${st.pending.bills === 1 ? '' : 's'} pending approval`, detail: `${fmt(st.pending.cad)} not yet in spend.` });
  if (mom && mom.change !== null) {
    const label = `${monthName(mom.current.month)} vs ${monthName(mom.previous.month)}`;
    if (Math.abs(mom.change) >= THRESHOLDS.momChange) {
      items.push({ level: 'review', title: `Spending ${mom.change > 0 ? 'up' : 'down'} ${pct(Math.abs(mom.change))}, ${label}`, detail: `${fmt(mom.previous.cad)} → ${fmt(mom.current.cad)} (review threshold ±${pct(THRESHOLDS.momChange)}).` });
    } else {
      items.push({ level: 'ok', title: `Spending steady, ${label}`, detail: `${mom.change >= 0 ? '+' : '−'}${pct(Math.abs(mom.change))} month over month, within ±${pct(THRESHOLDS.momChange)}.` });
    }
  }
  if (vendors[0]?.share >= THRESHOLDS.vendorShare && vendors[0].key) {
    items.push({ level: 'review', title: `Vendor concentration: ${pct(vendors[0].share)} with one vendor`, detail: `${vendors[0].name} · ${fmt(vendors[0].cad)} (review threshold ${pct(THRESHOLDS.vendorShare)}).` });
  }
  if (largePostings.length) {
    const top = largePostings[0];
    items.push({ level: 'note', title: `${largePostings.length} posting${largePostings.length === 1 ? '' : 's'} of ${fmt(THRESHOLDS.largePostingCad)} or more`, detail: `Largest: ${top.vendor ?? 'unknown vendor'} · bill ${top.tranId ?? '—'} · ${fmt(top.cad)}.` });
  }
  if (st.rejected.bills) items.push({ level: 'note', title: `${st.rejected.bills} rejected bill${st.rejected.bills === 1 ? '' : 's'}`, detail: `${fmt(st.rejected.cad)} excluded from spend.` });
  if (totals.credits.lines) items.push({ level: 'note', title: `${totals.credits.lines} credit or reversal line${totals.credits.lines === 1 ? '' : 's'}`, detail: `${fmt(totals.credits.cad)} reduces spend in the period.` });
  if (view.cadSign?.lines) items.push(cadSignAttention(view.cadSign, fmt));
  if (totals.missingCad) items.push({ level: 'review', title: `${totals.missingCad} expense line${totals.missingCad === 1 ? '' : 's'} without a CAD equivalent`, detail: 'Shown in base-currency reporting only; excluded from CAD totals and charts.' });
  if (totals.expenseLines && !totals.classified) {
    items.push({ level: 'note', title: 'IM/IT spend cannot be isolated yet', detail: `None of the ${totals.expenseLines.toLocaleString()} expense lines carry a cost centre or expense category in the middleware.` });
  }
  return items.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
}

const RECORD_TYPE_NAMES = {
  journalentry: 'journal entries', advintercompanyjournalentry: 'intercompany journals',
  vendorcredit: 'vendor credits', vendorbill: 'vendor bills'
};
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// Discloses lines whose CAD equivalent was signed by the ledger rather than taken as supplied.
function cadSignAttention(cadSign, fmt) {
  const types = cadSign.recordTypes.map(t => RECORD_TYPE_NAMES[t] ?? t).join(', ');
  const effect = cadSign.expenseLines
    ? `${plural(cadSign.expenseLines, 'is an expense posting', 'are expense postings')}: ${fmt(cadSign.expenseCad)} in spend signed by the ledger (as supplied: ${fmt(cadSign.asSuppliedCad)}).`
    : 'None is an expense posting, so spend totals are unaffected.';
  return {
    level: 'note',
    title: `CAD sign taken from the ledger on ${plural(cadSign.lines, 'line', 'lines')}`,
    detail: `The middleware's CAD equivalent has the opposite sign to the ledger amount on these lines (${types}); the dashboard uses the ledger sign. ` +
      `${effect} They are marked † in the transaction explorer; choose the line type “CAD sign corrected” to list them.`
  };
}

// ---------- executive summary sentences ----------
export function monthName(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
export function formatRange(fromDate, toDate) {
  const f = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return `${f(fromDate)} – ${f(toDate)}`;
}

export function executiveSummary(view, { fromDate, toDate }, fmt = defaultFmt) {
  const { totals, mom, accounts, vendors, subsidiaries, periods, coverage } = view;
  if (totals.cad === null) return [];
  const lines = [];
  lines.push(`${formatRange(fromDate, toDate)}: ${fmt(totals.cad)} of expense postings on ${totals.bills.toLocaleString()} vendor bills from ${totals.vendors.toLocaleString()} vendors across ${totals.subsidiaries} subsidiar${totals.subsidiaries === 1 ? 'y' : 'ies'}.`);
  if (mom && mom.change !== null) {
    lines.push(`${monthName(mom.current.month)} spending was ${fmt(mom.current.cad)}, ${mom.change >= 0 ? 'up' : 'down'} ${pct(Math.abs(mom.change))} on ${monthName(mom.previous.month)} (${fmt(mom.previous.cad)}).`);
  }
  if (accounts[0]) lines.push(`Largest expense account: ${accounts[0].name}, ${fmt(accounts[0].cad)} (${pct(accounts[0].share)} of spend).`);
  if (vendors[0] && vendors[0].key) lines.push(`Top vendor: ${vendors[0].name}, ${pct(vendors[0].share)} of spend; the top five vendors account for ${pct(totals.top5Share)}.`);
  if (subsidiaries[0]) {
    const second = subsidiaries[1] ? `, followed by ${subsidiaries[1].name} (${pct(subsidiaries[1].share)})` : '';
    lines.push(`${subsidiaries[0].name} carries ${pct(subsidiaries[0].share)} of spend${second}.`);
  }
  const mtd = periods.find(p => p.monthToDate);
  if (mtd) lines.push(`${monthName(mtd.period)} is month to date.`);
  if (!coverage.complete) lines.push('Figures are partial until every month in the period has finished loading.');
  return lines;
}

// ---------- formatting ----------
export function formatCad(amount, { compact = false } = {}) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat('en-CA', {
    style: 'currency', currency: 'CAD', currencyDisplay: 'code',
    ...(compact ? { notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: Math.abs(amount) >= 1000 ? 1 : 0 } : { minimumFractionDigits: 0, maximumFractionDigits: 0 })
  }).format(amount).replace(/\u00a0/g, ' ');
}
const defaultFmt = amount => formatCad(amount, { compact: true });

// ---------- explorer helpers ----------
const SORTERS = {
  tranDate: r => r.tranDate ?? '',
  tranId: r => r.tranId ?? '',
  vendor: r => (r.vendor ?? '').toLowerCase(),
  subsidiary: r => r.subsidiary ?? '',
  account: r => r.accountNumber ?? '',
  amount: r => r.amount ?? -Infinity,
  cad: r => cadEquivalent(r) ?? -Infinity
};

export function exploreLines(rows, { kind = 'all', sort = 'tranDate', dir = 'desc', page = 0, pageSize = 50 } = {}) {
  const filtered = kind === 'all' ? rows : rows.filter(kind === 'cadSign' ? cadSignCorrected : r => {
    const k = lineKind(r);
    return kind === 'expense' ? k === 'Expense' : kind === 'payable' ? k === 'Payable' : !['Expense', 'Payable'].includes(k);
  });
  const key = SORTERS[sort] ?? SORTERS.tranDate;
  const sign = dir === 'asc' ? 1 : -1;
  const sorted = [...filtered].sort((a, b) => {
    const x = key(a), y = key(b);
    return (x < y ? -1 : x > y ? 1 : 0) * sign || String(a.lineKey).localeCompare(String(b.lineKey));
  });
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(Math.max(0, page), pages - 1);
  return { total: sorted.length, page: current, pages, rows: sorted.slice(current * pageSize, (current + 1) * pageSize) };
}
