import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBudgetLine, normalizeBudgetLines } from '../lib/budget-source.mjs';
import { middlewareGet, readMiddlewareConfig } from '../lib/middleware-client.mjs';
import { budgetFor, budgetOfAccounts, budgetSourceProblem } from '../public/it/budget.mjs';
import { FISCAL, IT_MAPPING, setYearBasis } from '../public/it/mapping.mjs';
import { buildItView, fiscalRange, fyLabel, isNA, periodOptions, periodRange } from '../public/it/model.mjs';
import { budgetPosition, paymentPosition, reconcileYear } from '../public/it/payments.mjs';
import { useSyntheticScope } from './fixtures/synthetic-scope.mjs';

// Synthetic fixtures only: invented account ids, entities, versions and amounts. No NetSuite or middleware value.
useSyntheticScope();
const accounts = () => IT_MAPPING.accounts;
const idOf = number => accounts().find(a => a.number === number).id;
const okSource = (rows, o = {}) => ({ state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true, rows, ...o });
const month = (accountId, m, cad, o = {}) => ({ accountId, accountNumber: null, month: m, from: m + '-01', to: m + '-' + String(new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).getUTCDate()).padStart(2, '0'), granularity: 'month', subsidiary: 'Syn Sub A', currency: 'CAD', cad, version: null, ...o });

test('budget lines are read only under known field names; anything inexact is excluded with its reason', () => {
  assert.deepEqual(normalizeBudgetLine({ accountId: '9101', month: '2026-04', currency: 'CAD', amount: '12.345' }).row,
    { lineId: null, budgetId: null, budgetName: null, accountId: '9101', accountNumber: null, accountName: null, from: '2026-04-01', to: '2026-04-30', month: '2026-04', granularity: 'month', subsidiary: null, subsidiaryId: null, currency: 'CAD', amount: 12.345, cad: 12.35, category: null, version: null, segments: {} });
  // A NetSuite posting-period name and nested account/subsidiary objects.
  const named = normalizeBudgetLine({ account: { id: 9102, number: '7102' }, postingPeriod: 'May 2026', subsidiary: { name: 'Syn Sub A', id: '3' }, currency: 'USD', amount: 10, amountCad: 13.5 });
  assert.deepEqual([named.row.accountId, named.row.month, named.row.subsidiary, named.row.cad], ['9102', '2026-05', 'Syn Sub A', 13.5]);
  // A dated span that is not one month stays a span (never phased).
  assert.equal(normalizeBudgetLine({ accountId: '9103', periodStartDate: '2026-04-01', periodEndDate: '2027-03-31', currency: 'CAD', amount: 1200 }).row.granularity, 'span');
  const reasons = [
    [{ month: '2026-04', currency: 'CAD', amount: 1 }, /No natural account/],
    [{ accountId: '9101', fiscalYear: 2026, currency: 'CAD', amount: 1 }, /fiscal-year number alone/],
    [{ accountId: '9101', month: '2026-04', currency: 'EUR', amount: 1 }, /no exchange rate/],
    [{ accountId: '9101', month: '2026-04', amount: 1 }, /without a currency/],
    [{ accountId: '9101', month: '2026-04', currency: 'CAD', amount: 'twelve' }, /No numeric amount/],
    [{ accountId: '9101', periodStartDate: '2026-05-01', periodEndDate: '2026-04-01', currency: 'CAD', amount: 1 }, /No period dates/],
    ['not an object', /Not an object/]
  ];
  for (const [raw, reason] of reasons) { const r = normalizeBudgetLine(raw); assert.equal(r.ok, false); assert.match(r.reason, reason); }
  const all = normalizeBudgetLines([{ accountId: '9101', month: '2026-04', currency: 'CAD', amount: 1 }, { accountId: '9101', month: '2026-04', currency: 'EUR', amount: 1 }]);
  assert.equal(all.rows.length, 1);
  assert.deepEqual(all.excluded, [{ reason: 'Not in CAD and no CAD amount (no exchange rate is applied)', count: 1 }]);
  assert.deepEqual(all.fieldsUsed.amount, [{ name: 'amount', count: 2 }]);
});

test('without budget:read the budget stays N/A with the configuration needed, never zero', () => {
  const refused = budgetSourceProblem({ state: 'error', httpStatus: 403, missingScope: 'budget:read', path: '/api/v1/budget/lines' });
  assert.match(refused.reason, /HTTP 403.*missing scope budget:read/);
  assert.match(refused.needs, /budget:read/);
  const r = budgetFor({ state: 'error', httpStatus: 403, missingScope: 'budget:read' }, { accounts: accounts(), range: periodRange(2026, 'full', '2026-12-23') });
  assert.equal(r.state, 'unavailable');
  assert.ok(isNA(r.total) && [...r.byAccount.values()].every(isNA));
  assert.equal(budgetFor(null, { accounts: accounts(), range: periodRange(2026, 'full', '2026-12-23') }).total.loading, true);
  assert.match(budgetSourceProblem({ state: 'ok', complete: false, received: 3, total: 9 }).reason, /incompletely/);
  // The position keeps every budget measure N/A, while total forecast (actuals + commitments) stays live.
  const pos = budgetPosition({ budget: r.total, actual: 100, commitments: { low: 20, high: 20 } });
  assert.equal(pos.totalForecast, 120);
  assert.ok(isNA(pos.budget) && isNA(pos.available) && isNA(pos.availablePct));
});

test('authorised budget lines are matched by natural account, period, entity, currency and version', () => {
  const range = periodRange(2026, 'q1', '2026-12-23'); // April–June 2026
  const rows = [
    month(idOf('7101'), '2026-04', 100), month(idOf('7101'), '2026-05', 100), month(idOf('7101'), '2026-07', 999), // July is outside Q1
    month(idOf('7102'), '2026-06', 50, { subsidiary: 'Syn Sub B' }),
    { ...month(null, '2026-04', 30), accountId: null, accountNumber: '7103' }, // matched by number when no id is given
    month('9900', '2026-04', 777) // an account outside the scope is ignored
  ];
  const r = budgetFor(okSource(rows), { accounts: accounts(), range });
  assert.equal(r.state, 'ok');
  assert.equal(r.total, 280);
  assert.equal(r.byAccount.get(idOf('7101')), 200);
  assert.equal(r.byAccount.get(idOf('7104')), 0);
  assert.ok(r.noLine.has(idOf('7104')) && !r.noLine.has(idOf('7101')));
  assert.equal(budgetOfAccounts(r, [idOf('7101'), idOf('7102')]), 250);
  // Entity filter: only that subsidiary's lines.
  assert.equal(budgetFor(okSource(rows), { accounts: accounts(), range, filters: { subsidiary: 'Syn Sub B' } }).total, 50);
  // Lines without the entity cannot be matched to an entity filter: N/A, not a guess.
  const noEntity = rows.map(x => ({ ...x, subsidiary: null }));
  assert.ok(isNA(budgetFor(okSource(noEntity), { accounts: accounts(), range, filters: { subsidiary: 'Syn Sub A' } }).total));
  // Several versions: N/A until one is chosen; never added together.
  const versioned = [month(idOf('7101'), '2026-04', 100, { version: 'Syn Original' }), month(idOf('7101'), '2026-04', 140, { version: 'Syn Revised' })];
  const ask = budgetFor(okSource(versioned), { accounts: accounts(), range });
  assert.equal(ask.state, 'needs-version');
  assert.deepEqual(ask.versions, ['Syn Original', 'Syn Revised']);
  assert.ok(isNA(ask.total));
  assert.equal(budgetFor(okSource(versioned), { accounts: accounts(), range, version: 'Syn Revised' }).total, 140);
  // A period the loaded budget span does not cover is still loading.
  assert.equal(budgetFor(okSource(rows, { fromDate: '2026-05-01' }), { accounts: accounts(), range }).state, 'loading');
});

test('an annual budget is never phased: N/A for a quarter, exact for the full year', () => {
  const annual = { ...month(idOf('7104'), '2026-04', 1200), month: null, from: '2026-04-01', to: '2027-03-31', granularity: 'span' };
  const quarter = budgetFor(okSource([annual]), { accounts: accounts(), range: periodRange(2026, 'q2', '2026-12-23') });
  assert.equal(quarter.state, 'partial');
  assert.ok(isNA(quarter.total));
  assert.match(quarter.total.reason, /never phases/);
  assert.ok(isNA(quarter.byAccount.get(idOf('7104'))));
  assert.equal(quarter.byAccount.get(idOf('7101')), 0, 'other accounts are still stated');
  const year = budgetFor(okSource([annual]), { accounts: accounts(), range: periodRange(2026, 'full', '2026-12-23') });
  assert.equal(year.total, 1200);
});

test('budget measures follow the NetSuite report formulas', () => {
  const p = budgetPosition({ budget: 1000, actual: 600, commitments: { low: 150, high: 150 } });
  assert.equal(p.totalForecast, 750, 'Total Forecast = Actuals + Hard Commitments');
  assert.equal(p.available, 250, 'Budget Available = Budget − Total Forecast');
  assert.equal(p.availablePct, 0.25, 'Budget Available % = Budget Available ÷ Budget');
  const zero = budgetPosition({ budget: 0, actual: 10, commitments: { low: 0, high: 0 } });
  assert.ok(isNA(zero.availablePct), 'a zero budget has no percentage');
});

test('each year reconciles: Σ groups = Σ accounts = actuals; the formulas agree; budget checks N/A without a budget', () => {
  const line = (o = {}) => ({ lineKey: 'R' + Math.random(), transactionId: '1', tranId: 'SYN-1', tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'journalentry', status: null,
    subsidiary: 'Syn Sub A', accountNumber: '7101', accountName: 'Synthetic Expense : Synthetic Technology : Syn Voice', accountType: 'Expense', amount: 100, cadAmount: 100, baseCurrency: 'CAD',
    glPosting: true, voided: false, isSummaryLine: false, isClosed: false, ...o });
  const rows = [line(), line({ accountNumber: '7104', accountName: 'Synthetic Expense : Synthetic Technology : Syn Licences', cadAmount: 40, amount: 40 })];
  const view = buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), filters: {}, fy: 2026, period: 'full', today: '2026-06-30',
    load: { current: [{ set: 'current', month: '2026-05', total: 2, loaded: 2, done: true }], prior: [], po: { done: true, total: 0, loaded: 0 } } });
  const budget = budgetFor(okSource([month(idOf('7101'), '2026-05', 500)]), { accounts: view.mapping.accounts, range: view.range });
  const withBudget = reconcileYear(view, paymentPosition(view, { budget: budget.total }), { budgetResult: budget, checkedAt: 'synthetic' });
  assert.equal(withBudget.label, fyLabel(2026));
  assert.deepEqual([withBudget.measures.budget, withBudget.measures.actual, withBudget.measures.totalForecast, withBudget.measures.available], [500, 140, 140, 360]);
  assert.ok(withBudget.checks.every(c => c.state === 'ok'), JSON.stringify(withBudget.checks.filter(c => c.state !== 'ok')));
  const without = reconcileYear(view, paymentPosition(view), { checkedAt: 'synthetic' });
  assert.deepEqual(without.checks.map(c => c.state), ['ok', 'ok', 'ok', 'ok', 'na', 'na']);
  assert.match(without.checks[4].reason, /HTTP 403/);
  // A load that does not add up to the middleware's totals is reported as a difference.
  const short = buildItView({ rows, priorRows: [], poRows: [], vendors: new Map(), filters: {}, fy: 2026, period: 'full', today: '2026-06-30',
    load: { current: [{ set: 'current', month: '2026-05', total: 3, loaded: 2, done: true }], prior: [], po: { done: true, total: 0, loaded: 0 } } });
  assert.equal(reconcileYear(short, paymentPosition(short)).checks[2].state, 'fail');
});

test('calendar-year basis: January–December years, labelled CY, separate from the April–March fiscal year', () => {
  try {
    assert.equal(FISCAL.startMonth, 4);
    assert.equal(fyLabel(2025), 'FY 2025–26');
    setYearBasis('calendar');
    assert.equal(FISCAL.startMonth, 1);
    assert.equal(fyLabel(2025), 'CY 2025');
    assert.deepEqual(fiscalRange(2025), { from: '2025-01-01', to: '2025-12-31' });
    assert.equal(periodOptions(2025)[1][1], 'Full calendar year');
    assert.equal(periodRange(2025, 'q2', '2026-12-23').from, '2025-04-01');
  } finally {
    setYearBasis('fiscal');
  }
  assert.equal(fyLabel(2025), 'FY 2025–26');
  assert.equal(setYearBasis('unknown').key, 'fiscal');
});

test('a 403 body yields only the missing scope name; the rest of the body is never kept', async () => {
  const config = readMiddlewareConfig({ MIDDLEWARE_BASE_URL: 'https://middleware.example.test', MIDDLEWARE_API_KEY: 'synthetic-placeholder-key' });
  const body = JSON.stringify({ message: 'API key "Synthetic label" is not permitted to call this endpoint (missing scope: budget:read)', statusCode: 403 });
  const error = await middlewareGet(config, '/api/v1/budget/lines', {}, async () => new Response(body, { status: 403 })).catch(e => e);
  assert.equal(error.code, 'HTTP_403');
  assert.equal(error.missingScope, 'budget:read');
  assert.ok(!error.message.includes('Synthetic label'));
  const plain = await middlewareGet(config, '/api/v1/budget/lines', {}, async () => new Response('private details', { status: 403 })).catch(e => e);
  assert.equal(plain.missingScope, null);
  assert.match(plain.message, /transaction:read/);
});

test('a month counts as loaded only when every chain of it (one per 50 accounts) is complete', () => {
  const base = { rows: [], priorRows: [], poRows: [], vendors: new Map(), filters: {}, fy: 2026, period: 'full', today: '2026-06-30' };
  const chains = done => ({ current: [{ set: 'current', month: '2026-05', total: 0, loaded: 0, done: true }, { set: 'current', month: '2026-05', total: 0, loaded: 0, done }], prior: [], po: { done: true, total: 0, loaded: 0 } });
  const may = v => v.series.find(p => p.month === '2026-05');
  assert.equal(may(buildItView({ ...base, load: chains(false) })).partial, true);
  assert.equal(may(buildItView({ ...base, load: chains(true) })).partial, false);
});

test('budget guards: no budget for the period, another entity, a repeated line, an account outside the scope, an unreadable line', () => {
  const root = IT_MAPPING.parent;
  const full = periodRange(2026, 'full', '2026-12-23');
  const annual = (id, cad, o = {}) => ({ ...month(id, '2026-04', cad), month: null, from: '2026-04-01', to: '2027-03-31', granularity: 'span', lineId: 'L' + id + '-' + cad, accountName: o.accountName ?? null, ...o });
  const base = [annual(idOf('7101'), 600), annual(idOf('7101'), 400), annual(idOf('7104'), 1000)];
  const ok = budgetFor(okSource(base, { budgets: [{ budgetId: 'S1', from: '2026-04-01', to: '2027-03-31' }] }), { accounts: accounts(), range: full, root });
  assert.equal(ok.total, 2000, 'several lines of one account are summed: they are distinct budget lines');
  assert.deepEqual([ok.reconciliation.matched, ok.reconciliation.lines, ok.reconciliation.lineTotal, ok.reconciliation.accountTotal, ok.reconciliation.ok], [3, 3, 2000, 2000, true]);
  // The same line twice (one line id) counts once.
  assert.equal(budgetFor(okSource([...base, base[0]]), { accounts: accounts(), range: full, root }).total, 2000);
  // No budget line of any account in the period: not a zero budget.
  const none = budgetFor(okSource(base, { fromDate: '2025-04-01', toDate: '2026-03-31', budgets: [{ from: '2026-04-01', to: '2027-03-31' }] }), { accounts: accounts(), range: periodRange(2025, 'full', '2026-12-23'), root });
  assert.equal(none.state, 'unavailable');
  assert.match(none.total.reason, /No approved budget is recorded in NetSuite.*not a zero budget/);
  // An entity that holds no budget line: N/A, never 0.
  const entity = budgetFor(okSource(base), { accounts: accounts(), range: full, filters: { subsidiary: 'Syn Sub Z' }, root });
  assert.ok(isNA(entity.total));
  assert.match(entity.total.reason, /held at “Syn Sub A”, not at “Syn Sub Z”.*not a zero budget/);
  // A line on an account under the scope parent that is not in the scope: the scope budget would be understated.
  const outside = budgetFor(okSource([...base, annual('9199', 50, { accountNumber: '7199', accountName: `${root} : Syn Unposted` })]), { accounts: accounts(), range: full, root });
  assert.ok(isNA(outside.total));
  assert.match(outside.total.reason, /not in the scope.*7199 · Syn Unposted/);
  // A line under another parent is simply not IT and is ignored.
  assert.equal(budgetFor(okSource([...base, annual('9900', 50, { accountName: 'Synthetic Expense : Synthetic Travel : Syn Local' })]), { accounts: accounts(), range: full, root }).total, 2000);
  // A line of a scope account the source could not read exactly: that account (and the total) are N/A.
  const unreadable = budgetFor(okSource(base, { excludedAccounts: [{ reason: 'No numeric amount', accountId: idOf('7104'), accountNumber: '7104', accountName: null, count: 1 }] }), { accounts: accounts(), range: full, root });
  assert.ok(isNA(unreadable.byAccount.get(idOf('7104'))));
  assert.ok(isNA(unreadable.total));
  assert.equal(unreadable.byAccount.get(idOf('7101')), 1000);
  // The year to date: the annual lines run beyond the period, so the budget is N/A with the span that contains them.
  const ytd = budgetFor(okSource(base), { accounts: accounts(), range: periodRange(2026, 'ytd', '2026-12-23'), root });
  assert.ok(isNA(ytd.total));
  assert.deepEqual(ytd.spans, [{ from: '2026-04-01', to: '2027-03-31' }]);
  assert.match(ytd.total.reason, /never phases/);
  // An incomplete read is never used, and says why.
  const partial = budgetSourceProblem({ state: 'ok', complete: false, received: 1000, total: 2636, problems: ['Budget S1: Page 2 was answered as page 1.'] });
  assert.match(partial.reason, /1,000 of 2,636 lines\). Budget S1: Page 2 was answered as page 1\. A partial budget is not shown/);
  assert.match(budgetSourceProblem({ state: 'loading', progress: { state: 'reading', phase: 'lines', received: 2000, expected: 4500, pages: 2, budgets: 1 } }).reason, /2,000 of 4,500 budget lines read \(2 pages, 1 budget\)/);
});
