// HQ / Consolidated Budget, Budget Available and Budget Available % where an entity's own budget allocation is
// unavailable (the approved budget held centrally, none allocated to the entity). Synthetic fixtures only: every entity,
// identifier and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CONSOLIDATED_LABEL, budgetEntityEvidence, budgetFor, consolidatedBudgetKpi, consolidatedWording } from '../public/it/budget.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { NA_LABEL, isNA, loadingValue, na, periodRange } from '../public/it/model.mjs';
import { budgetPosition, commitmentWindow } from '../public/it/payments.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();
const HOLD = 'Syn Holding Entity', OPS = 'Syn Operating Entity', OTHER = 'Syn Country Entity';
const LOCAL = na(`No budget for “${OPS}” alone (synthetic reason).`, 'Finance records an allocation (synthetic).');
const CONS = { budget: 2000, available: 600, availablePct: 0.3, remaining: 900, totalForecast: 1400, holders: [HOLD], label: `Approved budget held at “${HOLD}”, counted once.` };
const card = (id, value = LOCAL) => Object.freeze({ id, label: id, icon: 'x', value, status: { state: 'unavailable', label: 'Unavailable', text: LOCAL.reason } });

test('Budget Available: the consolidated figure is the value, labelled HQ / Consolidated; the local allocation stays N/A beside it', () => {
  const k = consolidatedBudgetKpi(card('available'), { id: 'available', consolidated: CONS, entity: OPS });
  assert.equal(k.value, 600, 'the calculated consolidated balance, not N/A');
  assert.equal(k.label, 'Budget Available (HQ / Consolidated)');
  assert.equal(k.basis.tag, 'HQ / Consolidated');
  assert.match(k.basis.text, /full-year budget − Total Forecast of all subsidiaries/);
  assert.deepEqual([k.source.kind, k.source.label], ['consolidated', 'HQ / Consolidated']);
  assert.equal(k.source.text, `held at “${HOLD}” · not a “${OPS}” allocation`);
  assert.deepEqual([k.secondary.label, k.secondary.text], [`Local allocation (${OPS})`, NA_LABEL], 'the entity’s own figure is still shown, as N/A');
  assert.match(k.secondary.title, /synthetic reason.*Finance records an allocation/, 'with the reason it is N/A');
  assert.match(k.note, new RegExp(`Not “${OPS}”’s available budget`), 'never presented as the entity’s allocation');
  assert.match(k.formula, /full-year approved budget .* − Total Forecast of all subsidiaries/);
  assert.equal(k.consolidated, true);
  assert.equal(k.reference, false);
  assert.deepEqual([k.hqBalanceLink, k.detailsLabel], [true, 'View consolidated balances →'], 'details open the consolidated Budget Report');
  assert.strictEqual(k.localValue, LOCAL);
  assert.equal(k.over, false);
  assert.equal(k.overText, undefined);
});

test('Budget and Budget Available %: the same presentation; the percentage is the consolidated one', () => {
  const b = consolidatedBudgetKpi(card('budget'), { id: 'budget', consolidated: CONS, entity: OPS });
  assert.equal(b.value, 2000);
  assert.equal(b.label, CONSOLIDATED_LABEL.budget);
  assert.match(b.note, new RegExp(`Not an allocation to “${OPS}”`));
  assert.equal(b.over, false, 'a budget is never over budget');
  const p = consolidatedBudgetKpi(card('availablePct'), { id: 'availablePct', consolidated: CONS, entity: OPS });
  assert.equal(p.value, 0.3);
  assert.equal(p.label, 'Budget Available % (HQ / Consolidated)');
  assert.match(p.formula, new RegExp(`Not a “${OPS}” percentage`));
});

test('a negative consolidated balance keeps the red value and the Over Budget indicator, stated against the consolidated forecast', () => {
  const over = { ...CONS, available: -250, availablePct: -0.125 };
  for (const id of ['available', 'availablePct']) {
    const k = consolidatedBudgetKpi(card(id), { id, consolidated: over, entity: OPS });
    assert.ok(k.value < 0);
    assert.equal(k.over, true, id);
    assert.equal(k.overText, 'Consolidated Total Forecast exceeds the full-year HQ budget');
  }
});

test('scopes that match keep their own calculated value: the card is returned unchanged', () => {
  const opts = { id: 'available', consolidated: CONS, entity: OPS };
  const own = card('available', 125); // the entity's own, attributed, applied or Finance-confirmed budget
  assert.strictEqual(consolidatedBudgetKpi(own, opts), own);
  const negative = card('available', -40);
  assert.strictEqual(consolidatedBudgetKpi(negative, opts), negative, 'its own negative value too');
});

test('never a figure while loading, never zero when unavailable', () => {
  const loadingLocal = card('available', loadingValue('Verifying the mapping (synthetic).'));
  assert.strictEqual(consolidatedBudgetKpi(loadingLocal, { id: 'available', consolidated: CONS, entity: OPS }), loadingLocal, 'the entity’s mapping still loading: wait');
  const consLoading = consolidatedBudgetKpi(card('available'), { id: 'available', consolidated: { ...CONS, available: loadingValue('Hard commitments are loading (synthetic).') }, entity: OPS });
  assert.equal(consLoading.value.loading, true, 'the consolidated figure still loading: Loading…, labelled');
  assert.equal(consLoading.status.state, 'loading');
  for (const consolidated of [null, { ...CONS, available: na('Not available (synthetic).') }, { ...CONS, budget: na('No budget (synthetic).') }]) {
    const c = card('available');
    assert.strictEqual(consolidatedBudgetKpi(c, { id: 'available', consolidated, entity: OPS }), c, 'no consolidated figure: the N/A stays, with its reason');
  }
  const c = card('available');
  assert.strictEqual(consolidatedBudgetKpi(c, { id: 'available', consolidated: CONS, entity: '' }), c, 'no entity filter: nothing to label');
  assert.strictEqual(consolidatedBudgetKpi(c, { id: 'actual', consolidated: CONS, entity: OPS }), c, 'only the budget-side cards');
});

test('the data state of the consolidated figure is kept and labelled', () => {
  const partial = { state: 'partial', tone: 'warning', label: 'Partial', text: '1 open PO not countable (synthetic).' };
  const k = consolidatedBudgetKpi(card('available'), { id: 'available', consolidated: CONS, entity: OPS, status: partial });
  assert.deepEqual([k.status.state, k.status.label], ['partial', 'Partial'], 'a partial total is never reported as final');
  assert.equal(k.status.text, 'HQ / Consolidated (all subsidiaries): 1 open PO not countable (synthetic).');
  const fallback = consolidatedBudgetKpi(card('available'), { id: 'available', consolidated: CONS, entity: OPS, status: { state: 'unavailable', label: 'Unavailable', text: 'x' } });
  assert.equal(fallback.status.state, 'complete');
});

test('several holders: named, never called one HQ', () => {
  const k = consolidatedBudgetKpi(card('budget'), { id: 'budget', consolidated: { ...CONS, holders: [HOLD, OTHER] }, entity: OPS });
  assert.equal(k.source.text, `held at “${HOLD}”, “${OTHER}” · not a “${OPS}” allocation`);
});

test('end to end with budget lines: the entity’s budget is N/A, the consolidated figure is the whole budget against every entity’s forecast', () => {
  const idOf = number => IT_MAPPING.accounts.find(a => a.number === number).id;
  const line = (number, cad) => ({ lineId: `L-${number}-${cad}`, accountId: idOf(number), accountNumber: null, accountName: synName(number), month: null, from: '2026-04-01', to: '2027-03-31',
    granularity: 'span', subsidiary: HOLD, currency: 'CAD', cad, version: null });
  const gl = (subsidiary, cad, k) => ({ lineKey: 'G' + k, transactionId: String(8100 + k), tranDate: '2026-06-10', recordType: 'vendorbill', subsidiary, accountId: '9101', accountNumber: '7101',
    accountName: synName('7101'), accountType: 'Expense', amount: cad, cadAmount: cad, baseCurrency: 'CAD', glPosting: true, voided: false });
  const source = { state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true, rows: [line('7101', 1200), line('7104', 800)] };
  const rows = [gl(OPS, 900, 1), gl(OTHER, 300, 2)];
  const entities = budgetEntityEvidence({ rows, poRows: [], mapping: IT_MAPPING, window: commitmentWindow(2026), complete: true });
  const range = periodRange(2026, 'full', '2026-12-23');
  const mine = budgetFor(source, { accounts: IT_MAPPING.accounts, range, filters: { subsidiary: OPS }, entities });
  assert.equal(mine.entity.state, 'not-applicable', 'spend at two entities: no allocation to the entity');
  assert.ok(isNA(mine.total) && !mine.total.loading);
  const all = budgetFor(source, { accounts: IT_MAPPING.accounts, range, entities });
  assert.equal(all.total, 2000);
  const own = budgetPosition({ budget: mine.total, actual: 900, commitments: { low: 0, high: 0 } });
  const cons = budgetPosition({ budget: all.total, actual: 1200, commitments: { low: 0, high: 0 } }); // every entity's actuals
  const k = consolidatedBudgetKpi({ id: 'available', value: own.available }, { id: 'available', consolidated: { ...cons, holders: all.entity.holders, label: all.entity.label }, entity: OPS });
  assert.equal(k.value, 800, 'budget 2,000 − Total Forecast of all subsidiaries 1,200');
  assert.notEqual(k.value, 2000 - 900, 'never the consolidated budget against the entity’s own forecast');
  assert.equal(k.source.text, `held at “${HOLD}” · not a “${OPS}” allocation`);
});

test('the holding entity itself, with no IT postings or open POs of its own: own budget kept, its N/A balances show HQ / Consolidated', () => {
  const idOf = number => IT_MAPPING.accounts.find(a => a.number === number).id;
  const line = (number, cad) => ({ lineId: `H-${number}-${cad}`, accountId: idOf(number), accountNumber: null, accountName: synName(number), month: null, from: '2026-04-01', to: '2027-03-31',
    granularity: 'span', subsidiary: HOLD, currency: 'CAD', cad, version: null });
  const gl = (subsidiary, cad, k) => ({ lineKey: 'H' + k, transactionId: String(8200 + k), tranDate: '2026-06-10', recordType: 'vendorbill', subsidiary, accountId: '9101', accountNumber: '7101',
    accountName: synName('7101'), accountType: 'Expense', amount: cad, cadAmount: cad, baseCurrency: 'CAD', glPosting: true, voided: false });
  const source = { state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true, rows: [line('7101', 1200), line('7104', 800)] };
  const range = periodRange(2026, 'full', '2026-12-23');
  const evidence = (rows, complete = true) => budgetEntityEvidence({ rows, poRows: [], mapping: IT_MAPPING, window: commitmentWindow(2026), complete });
  const holderOf = (rows, complete) => budgetFor(source, { accounts: IT_MAPPING.accounts, range, filters: { subsidiary: HOLD }, entities: evidence(rows, complete) });
  const spend = [gl(OPS, 900, 1), gl(OTHER, 300, 2)];
  const mine = holderOf(spend, true);
  assert.equal(mine.entity.state, 'own');
  assert.equal(mine.entity.holderOnly, true, 'the only holder, with no IT postings of its own');
  assert.equal(mine.total, 2000, 'its own budget is the whole budget');
  assert.equal(holderOf([...spend, gl(HOLD, 50, 3)], true).entity.holderOnly, false, 'postings of its own: its own comparison stands');
  assert.equal(holderOf(spend, false).entity.holderOnly, false, 'never while the postings are still loading');
  // Its own Budget Available: N/A (no Total Forecast of its own). The consolidated one: the same budget against every entity.
  const own = budgetPosition({ budget: mine.total, actual: null, commitments: { low: 0, high: 0 } });
  assert.ok(isNA(own.available));
  const cons = { ...budgetPosition({ budget: 2000, actual: 1200, commitments: { low: 0, high: 0 } }), holders: [HOLD], label: 'synthetic', holderOnly: true };
  const k = consolidatedBudgetKpi({ id: 'available', value: own.available }, { id: 'available', consolidated: cons, entity: HOLD });
  assert.equal(k.value, 800);
  assert.equal(k.label, CONSOLIDATED_LABEL.available);
  assert.equal(k.source.text, `held at “${HOLD}” · covers all subsidiaries`, 'never “not a … allocation” for the holder itself');
  assert.equal(k.secondary.label, `Own postings only (${HOLD})`);
  assert.match(k.note, /has no IT postings or open purchase orders of its own/);
  const b = { id: 'budget', value: 2000 };
  assert.equal(consolidatedBudgetKpi(b, { id: 'budget', consolidated: cons, entity: HOLD }), b, 'its own budget (a number) stays');
  assert.match(consolidatedWording({ entity: HOLD, holderOnly: true }).why, /holds the approved IT budget but has no IT postings/);
  assert.equal(consolidatedWording({ entity: OPS }).notOwn, `not “${OPS}”’s allocation`);
});

test('wired into the Executive Overview, the Budget Report and the Natural Account Financial Summary', () => {
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/it/app.mjs', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../public/it/ui.mjs', import.meta.url), 'utf8');
  assert.match(views, /const consKpi = consolidatedCard\(ctx, out, id\);/, 'Overview cards');
  assert.match(views, /const k = consolidatedCard\(ctx, kp\[id\], id, \{ anyPeriod: true \}\) \?\?/, 'Budget Report cards (annual basis)');
  // One shared resolution (budget-scope.mjs, test/budget-scope.test.mjs) behind the summary, the Budget Report and the cards.
  const scope = readFileSync(new URL('../public/it/budget-scope.mjs', import.meta.url), 'utf8');
  assert.match(views, /const summaryRows = budgetRows\(ctx, \{ mode: 'entity' \}\);/, 'summary budget columns');
  assert.match(views, /const consRep = reportScope\.consolidated \? consolidatedReportOf\(ctx\) : null;/, 'Budget Report table');
  assert.match(views, /const reportScope = resolveBudgetScope\(v, \{ anyPeriod: true, position: t \}\);/);
  assert.match(views, /const scope = resolveBudgetScope\(v\);\n  const m = scope\.consolidated/, 'the summary follows the period rule: a quarter or month keeps N/A (never phased)');
  assert.match(scope, /if \(!anyPeriod && !a\.sameWindow\) return own;/, 'Overview cards follow the same period rule');
  assert.match(scope, /naNotLoading\(position\?\.budget\) \|\| \(cons\.holderOnly && naNotLoading\(position\?\.available\)\)/, 'only an N/A budget (or a holder’s N/A balance) is resolved');
  assert.match(app, /entity: state\.filters\.subsidiary, holderOnly, view: all, payments: all\.payments, filters \}/, 'the consolidated scope travels with the comparison');
  assert.match(app, /\(\['not-applicable', 'finance-blocked'\]\.includes\(m\?\.state\) \|\| holderOnly\)/, 'only where the entity has no allocation, or is the only holder without postings of its own');
  assert.match(app, /holderOnly = m\?\.state === 'own' && m\.holderOnly === true/);
  assert.match(app, /if \(!state\.meta\?\.financeConfig\) return null; \/\/ not set up on this server/, 'Finance-confirmed ownership stays optional');
  assert.match(ui, /'data-scope': kpi\.consolidated \? 'consolidated' : null/);
});
