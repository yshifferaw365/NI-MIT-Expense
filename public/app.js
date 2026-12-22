import { deriveSnapshot, filterLines, formatAmount } from './analytics.mjs';

const $ = id => document.getElementById(id);
const state = { rows: null, total: null };
const form = $('controls');
const tokenInput = $('token');
const loadBtn = $('load');
const recordType = $('recordType');
const tbody = $('rows');

function setText(id, text) { $(id).textContent = text; }
function setStatus(message, error = false) {
  setText('status', message);
  $('status').classList.toggle('error', error);
}
function td(content, className = '') {
  const el = document.createElement('td');
  el.textContent = content ?? '';
  el.className = className;
  return el;
}
function moneyTd(value, currency) {
  return td(formatAmount(value, currency), 'amount' + (typeof value === 'number' && value < 0 ? ' negative' : ''));
}
function addOptions(id, entries, defaultText) {
  const select = $(id);
  const selected = select.value;
  select.replaceChildren();
  select.add(new Option(defaultText, ''));
  for (const [value, label] of entries) select.add(new Option(label, value));
  if (entries.some(([v]) => v === selected)) select.value = selected;
}
function currentFilters() {
  return {
    search: $('search').value,
    account: $('account').value,
    currency: $('currency').value,
    start: $('fromDate').value,
    end: $('toDate').value
  };
}
function renderRows(rows) {
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.append(
      td(row.tranDate), td(row.postingPeriod), td(row.tranId), td(row.recordType),
      td(row.status), td(row.subsidiary),
      td([row.accountNumber, row.accountName].filter(Boolean).join(' · ')),
      td(row.accountType), td(row.entity), td(row.memo, 'memo'),
      moneyTd(row.foreignAmount, row.currency), moneyTd(row.amount, row.baseCurrency)
    );
    fragment.append(tr);
  }
  tbody.replaceChildren(fragment);
}
function chart(containerId, items, nameFn, amountFn, secondary = false) {
  const element = $(containerId);
  element.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'chart-empty';
    empty.textContent = 'No verified expense posting lines in this loaded page.';
    element.append(empty);
    return;
  }
  const maximum = Math.max(...items.map(item => Math.abs(amountFn(item))), 1);
  for (const item of items.slice(0, 8)) {
    const line = document.createElement('div');
    line.className = 'barline';
    const name = document.createElement('div');
    name.className = 'barname';
    name.textContent = nameFn(item);
    name.title = name.textContent;
    const track = document.createElement('div');
    track.className = 'track';
    const bar = document.createElement('div');
    bar.className = 'bar' + (secondary ? ' secondary' : '');
    bar.style.width = Math.max(1, Math.abs(amountFn(item)) / maximum * 100) + '%';
    track.append(bar);
    const value = document.createElement('span');
    value.className = 'barvalue';
    value.textContent = formatAmount(amountFn(item), item.currency);
    line.append(name, track, value);
    element.append(line);
  }
  const caption = document.createElement('p');
  caption.className = 'chart-caption';
  caption.textContent = 'Bar length shows absolute magnitude; amounts retain their actual sign. Current page only.';
  element.append(caption);
}
function render() {
  if (!state.rows) return;
  const summary = deriveSnapshot(state.rows, currentFilters());
  renderRows(summary.visible);
  setText('recordCount', summary.visible.length + ' of ' + state.rows.length + ' loaded lines visible' +
    (Number.isFinite(state.total) ? ' · middleware reports ' + state.total.toLocaleString() + ' matching lines' : ''));
  setText('kpiLines', String(summary.visible.length));
  setText('kpiExpenses', String(summary.expenses.length));
  setText('kpiAccounts', String(summary.distinctAccounts));
  setText('kpiSubsidiaries', String(summary.subsidiaries));
  const box = $('currencyTotals');
  box.replaceChildren();
  if (!summary.totals.length) {
    const empty = document.createElement('p');
    empty.className = 'chart-empty';
    empty.textContent = 'No qualifying expense postings in the currently loaded records.';
    box.append(empty);
  } else {
    for (const item of summary.totals) {
      const card = document.createElement('article');
      card.className = 'panel kpi';
      const label = document.createElement('div');
      label.className = 'kpi-label';
      label.textContent = item.currency + ' · expense postings';
      const value = document.createElement('div');
      value.className = 'kpi-value';
      value.textContent = formatAmount(item.amount, item.currency);
      const note = document.createElement('div');
      note.className = 'kpi-note';
      note.textContent = 'Current page only · signed base amount';
      card.append(label, value, note);
      box.append(card);
    }
  }
  chart('accountsChart', summary.accounts, r => r.number + ' · ' + r.name + ' (' + r.currency + ')', r => r.amount);
  chart('trendChart', summary.periods, r => r.period + ' · ' + r.currency, r => r.amount, true);
}
function updateDimensionOptions() {
  const summary = deriveSnapshot(state.rows ?? []);
  addOptions('account', summary.accountOptions.map(([num, name]) => [num, num + ' · ' + name]), 'All loaded accounts');
  addOptions('currency', summary.currencies.map(value => [value, value]), 'All currencies');
}
async function load() {
  const token = tokenInput.value.trim();
  if (!token) { setStatus('Enter the private dashboard access token.', true); return; }
  const params = new URLSearchParams();
  if (recordType.value) params.set('recordType', recordType.value);
  loadBtn.disabled = true;
  setStatus('Loading real middleware financial lines (the API may take 10–15 seconds)…');
  try {
    const response = await fetch('/api/lines' + (params.size ? '?' + params.toString() : ''), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      cache: 'no-store'
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Request failed (HTTP ' + response.status + ').');
    if (!Array.isArray(result.rows)) throw new Error('Invalid response: no financial rows returned.');
    state.rows = result.rows;
    state.total = result.total;
    updateDimensionOptions();
    render();
    setStatus('Live middleware response loaded. ' + result.rows.length +
      ' financial lines received. All summaries reflect this loaded page only.');
  } catch (error) {
    state.rows = null;
    state.total = null;
    tbody.replaceChildren();
    setText('recordCount', 'No records loaded');
    for (const id of ['kpiLines', 'kpiExpenses', 'kpiAccounts', 'kpiSubsidiaries']) setText(id, '—');
    for (const id of ['accountsChart', 'trendChart', 'currencyTotals']) $(id).replaceChildren();
    setStatus(error.message, true);
  } finally { loadBtn.disabled = false; }
}
form.addEventListener('submit', event => { event.preventDefault(); void load(); });
for (const id of ['search', 'account', 'currency', 'fromDate', 'toDate']) {
  $(id).addEventListener(id === 'search' || id === 'fromDate' || id === 'toDate' ? 'input' : 'change', render);
}
