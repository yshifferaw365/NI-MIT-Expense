// Prior-year comparison read on request: the selected year's figures load first, and until the prior fiscal year is
// requested every comparison says “not loaded” — never a zero, never a percentage change, never a partial total.
// Synthetic fixtures only: the scope, identifiers, names and every amount here are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildItView, loadPlan } from '../public/it/model.mjs';
import { fyCompare, priorCompare } from '../public/it/views.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();

const TODAY = '2026-12-22';
let n = 0;
const line = (o = {}) => ({
  lineKey: 'K' + (++n), transactionId: 'T' + n, tranId: 'DOC-' + n, tranDate: '2026-11-10', recordType: 'journalentry',
  status: 'Journal : Approved for Posting', subsidiary: 'Subsidiary A', accountNumber: '7104', accountName: synName('7104'),
  accountType: 'Expense', currency: 'CAD', baseCurrency: 'CAD', amount: 1000, cadAmount: 1000, foreignAmount: 1000,
  isMainline: true, isTaxLine: false, isSummaryLine: false, voided: false, glPosting: true, lastModifiedDate: '2026-12-21 10:00:00', ...o
});
const rows = [line(), line({ tranDate: '2026-05-12', amount: 400, cadAmount: 400, foreignAmount: 400 })];
const priorRows = [line({ tranDate: '2025-11-10', amount: 800, cadAmount: 800, foreignAmount: 800 })];
const plan = loadPlan(2026, TODAY);
const done = chunks => chunks.map(c => ({ ...c, done: true, total: 1, loaded: 1 }));
const open = chunks => chunks.map(c => ({ ...c, done: false, total: null, loaded: 0 }));
const build = (prior, extra = {}) => buildItView({
  rows, priorRows: prior.every(c => !c.done) ? [] : priorRows, poRows: [], vendors: new Map(), fy: 2026, period: 'ytd', today: TODAY,
  load: { current: done(plan.current), prior, lastFetchedAt: '2026-12-22T12:00:00.000Z', ...extra }
});

test('not requested: the prior year is “not loaded”, with no zero, no change and no partial running total', () => {
  const v = build(open(plan.prior), { priorRequested: false });
  assert.equal(v.prior.state, 'notLoaded');
  assert.deepEqual([v.priorFy.state, v.priorFy.requested, v.priorFy.loaded, v.priorFy.months], ['notLoaded', false, 0, 12]);
  assert.equal(v.prior.summary, null);
  assert.equal(v.change, null, 'no percentage change against a year not read');
  assert.equal(v.priorActualRows, null);
  assert.ok(v.series.every(p => p.prior === null && p.priorCumulative === null), 'never zero');
  const actual = v.kpis.find(k => k.id === 'actual');
  assert.equal(actual.change, null);
  assert.equal(actual.changeLabel, 'Prior-year comparison not loaded');
  assert.match(v.summary.headline, /prior-year comparison not loaded/);
  assert.equal(v.health.completeness.priorRequested, false);
});

test('the selected year is complete without the prior year: its figures and states do not wait for it', () => {
  const without = build(open(plan.prior), { priorRequested: false });
  const withPrior = build(done(plan.prior));
  assert.equal(without.loadComplete, true);
  assert.equal(without.actual.cad, withPrior.actual.cad);
  assert.equal(without.fyActual, withPrior.fyActual);
  assert.deepEqual(without.series.map(p => p.cad), withPrior.series.map(p => p.cad));
  assert.deepEqual(without.series.map(p => p.cumulative), withPrior.series.map(p => p.cumulative));
});

test('requested: loading until every month is read, then available; months read earlier this session are used', () => {
  const loading = build(open(plan.prior), { priorRequested: true });
  assert.equal(loading.prior.state, 'loading');
  assert.equal(loading.priorFy.state, 'loading');
  const available = build(done(plan.prior), { priorRequested: true });
  assert.equal(available.prior.state, 'available');
  assert.equal(available.prior.summary.cad, 800);
  assert.equal(available.series.find(p => p.month === '2026-11').prior, 800);
  // Not requested, but every prior month is already in the session cache (for example read as the selected year).
  const cached = build(done(plan.prior), { priorRequested: false });
  assert.equal(cached.prior.state, 'available');
  assert.equal(cached.priorFy.state, 'available');
  // Without the flag (earlier callers) the prior year counts as requested, as before.
  assert.equal(build(open(plan.prior)).prior.state, 'loading');
});

test('a prior-year running total stops at the first month not read instead of restarting from zero', () => {
  // The oldest prior month (April) is still open; the later prior months are read.
  const prior = plan.prior.map(c => ({ ...c, done: c.month !== '2025-04', total: 1, loaded: 1 }));
  const v = build(prior, { priorRequested: true });
  assert.equal(v.series[0].prior, null);
  assert.equal(v.series.find(p => p.month === '2026-11').prior, 800, 'a month that is read keeps its figure');
  assert.ok(v.series.every(p => p.priorCumulative === null), 'no cumulative figure built on a missing month');
});

test('a year before the data start stays N/A, not “not loaded”', () => {
  const old = loadPlan(2024, TODAY);
  const v = buildItView({ rows: [], priorRows: [], poRows: [], vendors: new Map(), fy: 2024, period: 'ytd', today: TODAY,
    load: { current: done(old.current), prior: [], priorRequested: false } });
  assert.equal(v.prior.state, 'unavailable');
  assert.equal(v.priorFy.state, 'unavailable');
});

test('report comparisons: “Comparison not loaded” with the load control, and no figure for a period not fully read', () => {
  const notLoaded = build(open(plan.prior), { priorRequested: false });
  const same = priorCompare(notLoaded);
  assert.equal(same.rows, null);
  assert.equal(same.loadPrior, true);
  assert.match(same.reason, /Comparison not loaded/);
  const month = [{ dim: 'month', key: '2026-11' }];
  const missing = fyCompare(notLoaded).missingFor(month);
  assert.equal(missing.loadPrior, true);
  assert.match(missing.reason, /Comparison not loaded/);
  const loading = fyCompare(build(open(plan.prior), { priorRequested: true })).missingFor(month);
  assert.deepEqual([loading.loadPrior, loading.pending], [false, true]);
  const loaded = build(done(plan.prior), { priorRequested: true });
  assert.equal(fyCompare(loaded).missingFor(month), null);
  assert.equal(fyCompare(loaded).missingFor([{ dim: 'quarter', key: '2026-Q3' }]), null);
  assert.equal(fyCompare(loaded).missingFor([{ dim: 'year', key: '2026' }]), null);
  // The year before is compared with a year before the data start: N/A with the reason, not zero.
  const before = fyCompare(loaded).missingFor([{ dim: 'year', key: '2025' }]);
  assert.match(before.reason, /before the middleware data start/);
  assert.ok(!before.loadPrior);
  // One prior month still open is enough to withhold the comparison for its quarter.
  const gap = build(plan.prior.map(c => ({ ...c, done: c.month !== '2025-10', total: 1, loaded: 1 })), { priorRequested: true });
  assert.ok(fyCompare(gap).missingFor([{ dim: 'quarter', key: '2026-Q3' }]));
  assert.equal(fyCompare(gap).missingFor([{ dim: 'month', key: '2026-11' }]), null);
});

test('the loader reads the prior year only on request, bounded like every other page', () => {
  const app = readFileSync(new URL('../public/it/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /const chainOrder = \(\) => \[\.\.\.kpiChains\(\), \.\.\.\(priorWanted\(\) \? state\.chunks\.prior : \[\]\)\];/);
  assert.match(app, /const p = room && priorWanted\(\) \? state\.chunks\.prior\.find/);
  assert.match(app, /const CONCURRENCY = 2;/, 'still two requests in flight at most');
  assert.match(app, /loadPrior: \(\) => \{/);
  assert.match(app, /priorRequested: priorWanted\(\)/);
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  assert.match(views, /'data-action': 'load-prior'/);
  assert.match(views, /root\.replaceChildren\(priorControl\(ctx\), side, periodDrillPanel\(ctx\)/, 'the control sits at the top of Trends & Forecast');
});
