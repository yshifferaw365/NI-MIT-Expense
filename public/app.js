import { deriveSnapshot, formatAmount } from './analytics.mjs';

// All data comes from GET /api/lines on this server, which performs one read-only
// GET to the NI middleware per call. Nothing is stored outside this tab's memory.
const PAGE_LIMIT = 100;
const MAX_LOADED_LINES = 3000;

const $ = id => document.getElementById(id);
const state = { rows: [], total: null, nextCursor: null, hasMore: false, requests: [], generation: 0, query: null };
const form = $('controls');
const tokenInput = $('token');
const loadBtn = $('load');
const moreBtn = $('more');
const recordType = $('recordType');
const tbody = $('rows');

function isoDate(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}
const today = new Date();
$('fromDate').value = isoDate(new Date(today.getFullYear(), today.getMonth(), 1));
$('toDate').value = isoDate(today);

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
    subsidiary: $('subsidiary').value,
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
      td(row.accountType), td(row.vendor ?? row.entity), td(row.memo, 'memo'),
      moneyTd(row.foreignAmount, row.currency), moneyTd(row.amount, row.baseCurrency)
    );
    fragment.append(tr);
  }
  tbody.replaceChildren(fragment);
}
function chart(containerId, items, nameFn, amountFn, { secondary = false, limit = 8, ranked = true } = {}) {
  const element = $(containerId);
  element.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'chart-empty';
    empty.textContent = 'No verified expense posting lines among the loaded lines.';
    element.append(empty);
    return;
  }
  const maximum = Math.max(...items.map(item => Math.abs(amountFn(item))), 1);
  for (const item of items.slice(0, limit)) {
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
  const shown = ranked ? `Top ${limit} of ${items.length}. ` : `First ${limit} of ${items.length} periods. `;
  caption.textContent = (items.length > limit ? shown : '') +
    'Bar length shows absolute magnitude; amounts retain their actual sign. Loaded lines only.';
  element.append(caption);
}
function renderSource() {
  const requests = state.requests;
  if (!requests.length) return;
  const last = requests.at(-1);
  const averageSeconds = requests.reduce((sum, r) => sum + r.middlewareMs, 0) / requests.length / 1000;
  const query = state.query;
  setText('source', `Source: ${requests.length} read-only ${last.method} request${requests.length === 1 ? '' : 's'} to ` +
    `${last.path} (${[query.recordType || 'all record types', query.fromDate + ' to ' + query.toDate].join(', ')}) · ` +
    `last response ${new Date(last.fetchedAt).toLocaleTimeString()} · average ${averageSeconds.toFixed(1)} s · ` +
    'held in this browser tab only, nothing stored.');
}
// Explain the scope of live data already loaded; no additional API calls or inferred spending.
function updateExecutivePanels(summary) {
  const loaded = state.rows.length;
  const total = Number.isFinite(state.total) ? state.total : null;
  const range = state.query ? state.query.fromDate + ' to ' + state.query.toDate : 'selected reporting period';
  const scope = total !== null
    ? loaded.toLocaleString() + ' of ' + total.toLocaleString() + ' matching lines loaded'
    : loaded.toLocaleString() + ' lines loaded';
  setText('executiveSummary',
    'For ' + range + ', ' + scope + '. Current filters show ' +
    summary.expenses.length.toLocaleString() + ' qualifying expense posting lines and ' +
    summary.bills.toLocaleString() + ' distinct vendor-bill transactions. ' +
    'KPIs and charts summarize the loaded lines only, not the full organization.');
  const warnings = [];
  if (state.hasMore || (total !== null && loaded < total)) {
    const remaining = total !== null ? 'Approximately ' + Math.max(total - loaded, 0).toLocaleString() + ' matching lines remain.' : 'More matching lines are available.';
    warnings.push('Partial reporting coverage: ' + remaining + ' Use Load more or narrow the date range.');
  }
  if (summary.cadCoverage.withCad < summary.cadCoverage.expenses) {
    warnings.push('CAD equivalents are missing for ' +
      (summary.cadCoverage.expenses - summary.cadCoverage.withCad).toLocaleString() +
      ' displayed expense postings; cross-subsidiary amounts are incomplete.');
  }
  warnings.push('IM/IT spending is not separately classified until the account or cost-centre mapping is verified.');
  setText('managementAttention', warnings.join(' '));
}

function render() {
  if (!state.rows.length) return;
  const summary = deriveSnapshot(state.rows, currentFilters());
  updateExecutivePanels(summary);
  const shown = $('expensesOnly').checked ? summary.expenses : summary.visible;
  renderRows(shown);
  setText('recordCount', shown.length + ' of ' + state.rows.length.toLocaleString() + ' loaded lines shown' +
    (Number.isFinite(state.total) ? ' · ' + state.total.toLocaleString() + ' lines match in the middleware' : ''));
  setText('kpiLines', summary.visible.length.toLocaleString());
  setText('kpiExpenses', summary.expenses.length.toLocaleString());
  setText('kpiBills', summary.bills.toLocaleString());
  setText('kpiAccounts', summary.distinctAccounts.toLocaleString());
  setText('kpiSubsidiaries', summary.subsidiaries.toLocaleString());
  const box = $('currencyTotals');
  box.replaceChildren();
  const card = (labelText, amount, currency, noteText, featured = false) => {
    const article = document.createElement('article');
    article.className = 'panel kpi' + (featured ? ' featured' : '');
    const label = document.createElement('div');
    label.className = 'kpi-label';
    label.textContent = labelText;
    const value = document.createElement('div');
    value.className = 'kpi-value money';
    value.textContent = formatAmount(amount, currency);
    const note = document.createElement('div');
    note.className = 'kpi-note';
    note.textContent = noteText;
    article.append(label, value, note);
    box.append(article);
  };
  if (!summary.totals.length) {
    const empty = document.createElement('p');
    empty.className = 'chart-empty';
    empty.textContent = 'No qualifying expense postings among the loaded lines.';
    box.append(empty);
  } else {
    const { withCad, expenses } = summary.cadCoverage;
    if (summary.cadTotal !== null) {
      card('All subsidiaries · CAD equivalent', summary.cadTotal, 'CAD',
        `${withCad.toLocaleString()} of ${expenses.toLocaleString()} expense lines · middleware cadAmount`, true);
    }
    for (const item of summary.totals) {
      card(item.currency + ' · base currency', item.amount, item.currency, 'Loaded lines only · signed base amount');
    }
  }
  setText('trendSub', `Loaded lines · CAD equivalent by ${summary.trendGranularity === 'day' ? 'day' : 'month'} of transaction date`);
  chart('accountsChart', summary.accounts, r => r.number + ' · ' + r.name, r => r.amount);
  chart('trendChart', summary.periods, r => r.period, r => r.amount, { secondary: true, limit: 31, ranked: false });
  chart('vendorsChart', summary.vendors, r => r.name, r => r.amount);
  chart('subsidiariesChart', summary.subsidiaryTotals, r => r.name + ' (' + r.baseCurrency + ' base)', r => r.amount, { secondary: true });
}
function updateDimensionOptions() {
  const summary = deriveSnapshot(state.rows);
  addOptions('account', summary.accountOptions.map(([num, name]) => [num, num + ' · ' + name]), 'All loaded accounts');
  addOptions('subsidiary', summary.subsidiaryOptions.map(value => [value, value]), 'All subsidiaries');
  addOptions('currency', summary.currencies.map(value => [value, value]), 'All currencies');
}
function resetView(message) {
  Object.assign(state, { rows: [], total: null, nextCursor: null, hasMore: false, requests: [], query: null });
  tbody.replaceChildren();
  setText('recordCount', 'No records loaded');
  setText('executiveSummary', 'Load financial records to see a verified summary of the selected period and loaded transaction coverage.');
  setText('managementAttention', 'Full reporting coverage and IM/IT expense mapping must be verified before figures are treated as official financial results.');
  for (const id of ['kpiLines', 'kpiExpenses', 'kpiBills', 'kpiAccounts', 'kpiSubsidiaries']) setText(id, '—');
  for (const id of ['accountsChart', 'trendChart', 'vendorsChart', 'subsidiariesChart', 'currencyTotals']) $(id).replaceChildren();
  if (message) setStatus(message, true);
}

async function fetchPage(token, query, cursor) {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT), fromDate: query.fromDate, toDate: query.toDate });
  if (query.recordType) params.set('recordType', query.recordType);
  if (cursor) params.set('cursor', cursor);
  const response = await fetch('/api/lines?' + params, {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + token },
    cache: 'no-store'
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Request failed (HTTP ' + response.status + ').');
  if (!Array.isArray(result.rows) || !result.source) throw new Error('Invalid response: no financial rows returned.');
  return result;
}

// Sequential, bounded paging with the middleware's own cursor: one request at a time.
async function loadLines({ append }) {
  const token = tokenInput.value.trim();
  if (!token) { setStatus('Enter the private dashboard access token.', true); return; }
  if (!append) {
    if (!form.reportValidity()) return;
    if ($('fromDate').value > $('toDate').value) { setStatus('The start date must not be after the end date.', true); return; }
    resetView();
    state.query = { recordType: recordType.value, fromDate: $('fromDate').value, toDate: $('toDate').value };
  }
  const generation = ++state.generation;
  const target = Math.min(state.rows.length + Number($('loadSize').value), MAX_LOADED_LINES);
  loadBtn.disabled = moreBtn.disabled = true;
  try {
    do {
      setStatus(`Loading live middleware lines… ${state.rows.length.toLocaleString()} received so far ` +
        '(each request can take a few seconds).');
      const page = await fetchPage(token, state.query, append || state.rows.length ? state.nextCursor : null);
      if (generation !== state.generation) return; // a newer load replaced this one
      state.rows.push(...page.rows);
      if (Number.isFinite(page.total)) state.total = page.total; // the middleware sends total on the first page only
      state.nextCursor = page.nextCursor;
      state.hasMore = page.hasMore;
      state.requests.push(page.source);
      updateDimensionOptions();
      render();
      renderSource();
    } while (state.hasMore && state.rows.length < target);
    const remaining = Number.isFinite(state.total) ? state.total - state.rows.length : null;
    const more = remaining > 0 ? `${remaining.toLocaleString()} more` : 'more';
    setStatus(`Live middleware data loaded: ${state.rows.length.toLocaleString()} lines` +
      (state.hasMore ? ` (${more} in this date range; use “Load more”).` : ' (all lines in this date range).') +
      (state.rows.length >= MAX_LOADED_LINES ? ` The in-browser limit is ${MAX_LOADED_LINES.toLocaleString()} lines; narrow the dates to see more.` : ''));
  } catch (error) {
    if (generation !== state.generation) return;
    if (state.rows.length) setStatus(error.message + ' Lines already loaded are still shown.', true);
    else resetView(error.message);
  } finally {
    if (generation === state.generation) {
      loadBtn.disabled = false;
      moreBtn.disabled = !(state.hasMore && state.rows.length < MAX_LOADED_LINES);
    }
  }
}

form.addEventListener('submit', event => { event.preventDefault(); void loadLines({ append: false }); });
moreBtn.addEventListener('click', () => { void loadLines({ append: true }); });
for (const id of ['search', 'account', 'subsidiary', 'currency', 'fromDate', 'toDate', 'expensesOnly']) {
  $(id).addEventListener(id === 'search' || id === 'fromDate' || id === 'toDate' ? 'input' : 'change', render);
}
