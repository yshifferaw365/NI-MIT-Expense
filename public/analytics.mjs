// Read-only, in-memory analytics for rows already returned by the authenticated backend.
// All totals are explicitly limited to the loaded page and subsidiary base currency.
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

export function filterLines(rows, filters = {}) {
  const q = String(filters.search ?? '').trim().toLowerCase();
  return rows.filter(row => {
    if (filters.start && (!row.tranDate || row.tranDate < filters.start)) return false;
    if (filters.end && (!row.tranDate || row.tranDate > filters.end)) return false;
    if (filters.account && String(row.accountNumber ?? '') !== filters.account) return false;
    if (filters.currency && String(row.baseCurrency ?? '') !== filters.currency) return false;
    if (q) {
      const haystack = [row.tranId, row.accountNumber, row.accountName, row.entity, row.memo,
        row.subsidiary, row.postingPeriod, row.recordType, row.status]
        .map(x => String(x ?? '')).join(' ').toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

export function deriveSnapshot(rows, filters = {}) {
  const visible = filterLines(rows, filters);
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
  for (const row of expenses) {
    const currency = row.baseCurrency;
    totals.set(currency, (totals.get(currency) ?? 0) + row.amount);
    const account = [currency, row.accountNumber ?? '—', row.accountName ?? 'Unassigned account'];
    const key = JSON.stringify(account);
    const current = accounts.get(key) ?? { currency, number: account[1], name: account[2], amount: 0, count: 0 };
    current.amount += row.amount;
    current.count += 1;
    accounts.set(key, current);
    const period = /^\d{4}-\d{2}-\d{2}$/.test(row.tranDate ?? '') ? row.tranDate.slice(0, 7) : null;
    if (period) {
      const pk = JSON.stringify([currency, period]);
      const existing = periods.get(pk) ?? { currency, period, amount: 0 };
      existing.amount += row.amount;
      periods.set(pk, existing);
    }
  }
  return {
    visible,
    expenses,
    currencies,
    accountOptions: [...accountKeys].sort((a, b) => a[1].localeCompare(b[1])),
    totals: [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount })),
    accounts: [...accounts.values()].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
    periods: [...periods.values()].sort((a, b) => a.period.localeCompare(b.period) || a.currency.localeCompare(b.currency)),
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
