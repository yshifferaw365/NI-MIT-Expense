// Renders rows from GET /api/lines. Uses textContent only (no HTML injection from memos or names).
const form = document.getElementById('controls');
const tokenInput = document.getElementById('token');
const recordTypeSelect = document.getElementById('recordType');
const statusEl = document.getElementById('status');
const tbody = document.getElementById('rows');

tokenInput.value = sessionStorage.getItem('dashboardToken') ?? '';

function formatMoney(value, currency) {
  if (typeof value !== 'number') return '';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, currencyDisplay: 'code' }).format(value);
  } catch {
    return `${value.toLocaleString()} ${currency ?? ''}`.trim();
  }
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text ?? '';
  if (className) td.className = className;
  return td;
}

function moneyCell(value, currency) {
  return cell(formatMoney(value, currency), value < 0 ? 'num neg' : 'num');
}

function render(rows) {
  tbody.replaceChildren(...rows.map(row => {
    const tr = document.createElement('tr');
    tr.append(
      cell(row.tranDate),
      cell(row.postingPeriod),
      cell(row.tranId),
      cell(row.recordType),
      cell(row.status),
      cell(row.subsidiary),
      cell([row.accountNumber, row.accountName].filter(Boolean).join(' · ')),
      cell(row.accountType),
      cell(row.entity),
      cell(row.memo, 'memo'),
      moneyCell(row.foreignAmount, row.currency),
      moneyCell(row.amount, row.baseCurrency)
    );
    return tr;
  }));
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  sessionStorage.setItem('dashboardToken', token);
  const query = recordTypeSelect.value ? `?recordType=${encodeURIComponent(recordTypeSelect.value)}` : '';
  setStatus('Loading from middleware (this endpoint usually takes about 10 seconds)…');
  form.querySelector('button').disabled = true;
  try {
    const response = await fetch('/api/lines' + query, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Request failed (HTTP ${response.status}).`);
    render(body.rows);
    const total = typeof body.total === 'number' ? ` of ${body.total.toLocaleString()} matching lines` : '';
    setStatus(`Showing ${body.rows.length}${total}.`);
  } catch (error) {
    tbody.replaceChildren();
    setStatus(error.message, true);
  } finally {
    form.querySelector('button').disabled = false;
  }
});
