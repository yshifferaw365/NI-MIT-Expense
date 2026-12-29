// Read-only, in-memory analytics for rows already returned by the authenticated backend.
// All totals are explicitly limited to the loaded lines and kept per subsidiary base currency.
export function isExpensePosting(row) {
  return row?.glPosting === true &&
    row.isMainline === false &&
    row.isTaxLine === false &&
    row.isSummaryLine === false &&
    row.voided !== true &&
    /^(expense|other expense)$/i.test(String(row.accountType ?? '').trim()) &&
    typeof row.amount === 'number' && Number.isFinite(row.amount) &&
    typeof row.baseCurrency === 'string' && row.baseCurrency.trim().length > 0;
}

// Vendor bills carry the vendor only on the payable mainline; expense lines of the same bill
// (same transactionId) inherit it so they can be searched and grouped by vendor.
export function attachVendors(rows) {
  const vendorByTransaction = new Map();
  for (const row of rows) {
    if (row.isMainline === true && row.transactionId && row.entity) vendorByTransaction.set(row.transactionId, row.entity);
  }
  return rows.map(row => ({ ...row, vendor: row.entity || vendorByTransaction.get(row.transactionId) || null }));
}

export function filterLines(rows, filters = {}) {
  const q = String(filters.search ?? '').trim().toLowerCase();
  return rows.filter(row => {
    if (filters.start && (!row.tranDate || row.tranDate < filters.start)) return false;
    if (filters.end && (!row.tranDate || row.tranDate > filters.end)) return false;
    if (filters.account && String(row.accountNumber ?? '') !== filters.account) return false;
    if (filters.subsidiary && String(row.subsidiary ?? '') !== filters.subsidiary) return false;
    if (filters.currency && String(row.baseCurrency ?? '') !== filters.currency) return false;
    if (q) {
      const haystack = [row.tranId, row.accountNumber, row.accountName, row.entity, row.vendor, row.memo,
        row.subsidiary, row.postingPeriod, row.recordType, row.status]
        .map(x => String(x ?? '')).join(' ').toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

const finite = value => typeof value === 'number' && Number.isFinite(value);

// CAD equivalent of a line, signed by the ledger. Shared rule with the IT dashboard (itCad).
// `amount` is debit − credit in the subsidiary's base currency. The middleware's `cadAmount` does not follow
// that sign on every line: it is positive on the credit lines of journal entries, intercompany journals and
// vendor credits, where `amount` is negative. So only its magnitude is used and the sign always comes from
// `amount`. A CAD-base line is already in CAD and uses `amount` itself.
// Returns null when no CAD equivalent is available (or no ledger amount to sign it), so no exchange rate
// is ever invented here.
export function cadEquivalent(row) {
  const amount = row?.amount;
  if (!finite(amount)) return null;
  if (row.baseCurrency === 'CAD') return amount;
  if (!finite(row.cadAmount)) return null;
  return amount === 0 || row.cadAmount === 0 ? 0 : Math.sign(amount) * Math.abs(row.cadAmount);
}

// The middleware's cadAmount has the opposite sign to the ledger amount on this line, so the CAD
// equivalent shown and summed is not the figure as supplied. Used to disclose corrected lines.
export function cadSignCorrected(row) {
  return finite(row?.amount) && finite(row.cadAmount) && row.amount !== 0 && row.cadAmount !== 0 &&
    Math.sign(row.amount) !== Math.sign(row.cadAmount);
}

function addTo(map, key, seed, amount) {
  const id = JSON.stringify(key);
  const entry = map.get(id) ?? { ...seed, amount: 0, count: 0 };
  entry.amount += amount;
  entry.count += 1;
  map.set(id, entry);
}

const DAY_MS = 86_400_000;
const byMagnitude = (a, b) => Math.abs(b.amount) - Math.abs(a.amount);

export function deriveSnapshot(rows, filters = {}) {
  const visible = filterLines(attachVendors(rows), filters);
  const expenses = visible.filter(isExpensePosting);
  const currencies = [...new Set(visible.map(r => r.baseCurrency).filter(Boolean))].sort();
  const accountKeys = new Map();
  for (const row of visible) {
    if (row.accountNumber && !accountKeys.has(String(row.accountNumber))) {
      accountKeys.set(String(row.accountNumber), row.accountName || String(row.accountNumber));
    }
  }
  const totals = new Map();
  const accounts = new Map();
  const periods = new Map();
  const vendors = new Map();
  const subsidiaryTotals = new Map();
  // Daily trend when the loaded expense dates span two months or less, otherwise monthly.
  const expenseDates = expenses.map(r => r.tranDate).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '')).sort();
  const spanDays = expenseDates.length ? (Date.parse(expenseDates.at(-1)) - Date.parse(expenseDates[0])) / DAY_MS : 0;
  const trendGranularity = spanDays <= 62 ? 'day' : 'month';
  let cadTotal = 0;
  let withCad = 0;
  for (const row of expenses) {
    const currency = row.baseCurrency;
    totals.set(currency, (totals.get(currency) ?? 0) + row.amount);
    // Charts use one comparable scale: the middleware's own CAD equivalent of each line.
    const cad = cadEquivalent(row);
    if (cad === null) continue;
    cadTotal += cad;
    withCad += 1;
    addTo(accounts, [row.accountNumber ?? ''], { currency: 'CAD', number: row.accountNumber ?? '—', name: row.accountName ?? 'Unassigned account' }, cad);
    addTo(vendors, [row.vendor ?? ''], { currency: 'CAD', name: row.vendor ?? 'Vendor not in loaded lines' }, cad);
    addTo(subsidiaryTotals, [row.subsidiary ?? ''], { currency: 'CAD', name: row.subsidiary ?? 'Unassigned subsidiary', baseCurrency: currency }, cad);
    const period = /^\d{4}-\d{2}-\d{2}$/.test(row.tranDate ?? '')
      ? (trendGranularity === 'day' ? row.tranDate : row.tranDate.slice(0, 7)) : null;
    if (period) addTo(periods, [period], { currency: 'CAD', period }, cad);
  }
  return {
    visible,
    expenses,
    currencies,
    accountOptions: [...accountKeys].sort((a, b) => a[1].localeCompare(b[1])),
    totals: [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount })),
    accounts: [...accounts.values()].sort(byMagnitude),
    periods: [...periods.values()].sort((a, b) => a.period.localeCompare(b.period)),
    cadTotal: withCad ? cadTotal : null,
    cadCoverage: { withCad, expenses: expenses.length },
    trendGranularity,
    vendors: [...vendors.values()].sort(byMagnitude),
    subsidiaryTotals: [...subsidiaryTotals.values()].sort(byMagnitude),
    subsidiaryOptions: [...new Set(visible.map(r => r.subsidiary).filter(Boolean))].sort(),
    bills: new Set(visible.map(r => r.transactionId).filter(Boolean)).size,
    subsidiaries: new Set(visible.map(r => r.subsidiary).filter(Boolean)).size,
    distinctAccounts: accountKeys.size,
    postingLines: visible.filter(row => row.glPosting === true && row.isMainline === false && row.isTaxLine === false && row.isSummaryLine === false && row.voided !== true).length
  };
}

export function formatAmount(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  if (!currency) return amount.toLocaleString(undefined, { maximumFractionDigits: 2 });
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency', currency, currencyDisplay: 'code', maximumFractionDigits: 2
    }).format(amount);
  } catch {
    return amount.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + currency;
  }
}
