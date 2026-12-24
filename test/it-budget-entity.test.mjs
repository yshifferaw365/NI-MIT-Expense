// Budget-to-entity mapping, duplication across entities, the Over Budget state and fiscal-year validation of purchase-order
// commitments. Synthetic fixtures only: every entity, identifier and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetEntityEvidence, budgetEntityMapping, budgetFor } from '../public/it/budget.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { isNA, periodRange } from '../public/it/model.mjs';
import { budgetPosition, commitmentWindow, outsideFyText, poCommitments } from '../public/it/payments.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();
const accounts = () => IT_MAPPING.accounts;
const idOf = number => accounts().find(a => a.number === number).id;
const HOLD = 'Syn Holding Entity', OPS = 'Syn Operating Entity', OTHER = 'Syn Country Entity';
const FULL = periodRange(2026, 'full', '2026-12-23'); // fiscal year Apr 2026 – Mar 2027
const WINDOW = commitmentWindow(2026);
const okSource = rows => ({ state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true, rows });
const annual = (number, cad, subsidiary = HOLD, o = {}) => ({ lineId: `L-${number}-${subsidiary}-${cad}`, accountId: idOf(number), accountNumber: null, accountName: synName(number),
  month: null, from: '2026-04-01', to: '2027-03-31', granularity: 'span', subsidiary, currency: 'CAD', cad, version: null, ...o });
let n = 0;
const gl = (subsidiary, cad, o = {}) => ({ lineKey: 'G' + (++n), transactionId: String(7000 + n), tranDate: '2026-06-10', recordType: 'vendorbill', subsidiary,
  accountId: '9101', accountNumber: '7101', accountName: synName('7101'), accountType: 'Expense', amount: cad, cadAmount: cad, baseCurrency: 'CAD', glPosting: true, voided: false, ...o });
const poLine = (id, subsidiary, amount, tranDate, o = {}) => ({ lineKey: id + '-1', transactionId: id, tranId: 'PO-' + id, tranDate, recordType: 'purchaseorder', status: 'Purchase Order : Pending Receipt',
  subsidiary, accountId: '9104', accountNumber: '7104', accountName: synName('7104'), accountType: 'Expense', amount, cadAmount: amount, baseCurrency: 'CAD', glPosting: false, isClosed: false, ...o });
const evidence = (rows, poRows = [], complete = true) => budgetEntityEvidence({ rows, poRows, mapping: IT_MAPPING, window: WINDOW, complete });
const BUDGET = [annual('7101', 600), annual('7101', 400), annual('7104', 1000)];

test('the evidence: in-scope IT postings and open PO lines by entity in the fiscal year, from the lines only', () => {
  const ev = evidence([gl(OPS, 900), gl(OPS, -100), gl(OTHER, 100), gl(OPS, 50, { tranDate: '2026-03-31' }), gl(OPS, 70, { accountNumber: '7900', accountId: '9900', accountName: 'Synthetic Expense : Synthetic Travel : Syn Local' })],
    [poLine('P1', OPS, 10, '2026-05-01'), poLine('P2', OTHER, 10, '2026-05-01', { isClosed: true })]);
  assert.deepEqual(ev.entities, [OPS, OTHER], 'largest share first; a closed PO line, a line before the fiscal year and a line outside the scope are not evidence');
  assert.deepEqual([ev.posting.get(OPS).lines, ev.posting.get(OPS).cad, ev.cad, ev.poLines], [2, 1000, 1100, 1], 'absolute CAD, so a credit never hides a share');
});

test('All subsidiaries: the budget held at one entity counts once, with its source label', () => {
  const r = budgetFor(okSource([...BUDGET, BUDGET[0]]), { accounts: accounts(), range: FULL, entities: evidence([gl(OPS, 900), gl(OTHER, 100)]) });
  assert.equal(r.total, 2000, 'a repeated line id counts once');
  assert.equal(r.entity.state, 'held');
  assert.match(r.entity.label, /^Approved budget held at “Syn Holding Entity” \(no IT postings of its own: a budget-holding entity\), counted once\. IT actuals and open POs in FY 2026–27 are at 2 entities\.$/);
});

test('an entity filter: the held budget applies only when that entity carries all of the fiscal year’s IT spend', () => {
  const only = budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 900)], [poLine('P1', OPS, 10, '2026-05-01')]) });
  assert.equal(only.total, 2000, 'the whole budget, not a share');
  assert.equal(only.entity.state, 'applied');
  assert.match(only.entity.label, /held at “Syn Holding Entity”, applied to “Syn Operating Entity” in full: every in-scope IT posting \(1 GL line\) and open PO line \(1 line\) of FY 2026–27 is at “Syn Operating Entity”.*Nothing is allocated or split\./);

  // Spend at another entity too: N/A with the shares read from the lines, never an allocated budget.
  const shared = budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 900), gl(OTHER, 100)], [poLine('P1', OPS, 10, '2026-05-01'), poLine('P2', OTHER, 10, '2026-05-01')]) });
  assert.ok(isNA(shared.total) && !shared.total.loading);
  assert.equal(shared.entity.state, 'not-applicable');
  assert.ok([...shared.byAccount.values()].every(isNA), 'no natural account gets a share either');
  assert.match(shared.total.reason, /^No budget for “Syn Operating Entity” alone: “Syn Operating Entity” carries 90\.0% of the posted IT actuals \(absolute CAD, 1 GL line\) and 1 open PO line of 2 open PO lines in FY 2026–27; IT actuals and open POs are at 2 entities, the rest at “Syn Country Entity”\. The approved IT budget is held at “Syn Holding Entity”, which has no IT postings of its own in FY 2026–27 and covers them all\..*no allocation.*not a zero budget\.$/);
  assert.match(shared.total.needs, /Choose All subsidiaries/);

  // Still loading and all spend so far at the entity: Loading (verifying), never a figure yet.
  const verifying = budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 900)], [], false) });
  assert.equal(verifying.total.loading, true);
  assert.match(verifying.total.reason, /Verifying whether the approved budget held at “Syn Holding Entity” covers “Syn Operating Entity” alone/);
  // No evidence at all: N/A (unverified), and an entity with no IT postings: N/A.
  assert.equal(budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS } }).entity.state, 'unverified');
  assert.match(budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: 'Syn Idle Entity' }, entities: evidence([gl(OPS, 900)]) }).total.reason, /^No budget for “Syn Idle Entity” alone: “Syn Idle Entity” carries 0\.0% of the posted IT actuals/);
  // The holding entity posting IT itself: not an entity-only budget.
  assert.equal(budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 900), gl(HOLD, 5)]) }).entity.state, 'not-applicable');
  // The entity's own budget lines: its own, never the holding entity's added to them.
  const own = budgetFor(okSource([...BUDGET, annual('7102', 300, OPS)]), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 900)]) });
  assert.deepEqual([own.total, own.entity.state], [300, 'own']);
});

test('budgets at two entities: added when separate, withheld when one may consolidate the other', () => {
  const ev = evidence([gl(OPS, 900), gl(OTHER, 100)]);
  // Different natural accounts at the two entities: separate budgets, each line once.
  const separate = budgetFor(okSource([annual('7101', 600), annual('7104', 300, OPS)]), { accounts: accounts(), range: FULL, entities: ev });
  assert.deepEqual([separate.total, separate.entity.state], [900, 'separate']);
  // The same natural account at an entity without IT postings and at an operating entity: not added (could be twice).
  const dup = budgetFor(okSource([annual('7101', 600), annual('7101', 600, OPS)]), { accounts: accounts(), range: FULL, entities: ev });
  assert.ok(isNA(dup.total));
  assert.equal(dup.entity.state, 'duplicate');
  assert.match(dup.total.reason, /held both at “Syn Holding Entity”, which has no IT postings in FY 2026–27, and at “Syn Operating Entity”.*count one budget twice.*not a zero budget/);
  // Both entities post IT: separate budgets of the same account, added.
  const both = budgetFor(okSource([annual('7101', 600, OTHER), annual('7101', 600, OPS)]), { accounts: accounts(), range: FULL, entities: ev });
  assert.deepEqual([both.total, both.entity.state], [1200, 'separate']);
  // While the postings that decide it are loading: Loading, not added.
  assert.equal(budgetFor(okSource([annual('7101', 600), annual('7101', 600, OPS)]), { accounts: accounts(), range: FULL, entities: evidence([gl(OPS, 900)], [], false) }).total.loading, true);
  // The mapping alone, for an empty scope: no holder, nothing to say.
  assert.equal(budgetEntityMapping([], '', ev).mapping.state, 'none');
});

test('Over budget: a negative Budget Available and % keep their sign; the formulas are unchanged', () => {
  const pos = budgetPosition({ budget: 1000, actual: 900, commitments: { low: 300, high: 300 }, basis: 'annual' });
  assert.deepEqual([pos.totalForecast, pos.available, pos.availablePct, pos.remaining], [1200, -200, -0.2, 100]);
});

test('commitments are validated against the selected fiscal year: POs dated outside it are listed, not counted', () => {
  const rows = [poLine('A', OPS, 100, '2026-05-01'), poLine('B', OPS, 40, '2026-03-15'), poLine('C', OPS, 25, '2027-04-02'), poLine('D', OPS, 7, '2026-04-01', { status: 'Purchase Order : Pending Supervisor Approval' })];
  const doc = (id, amount) => [id, { amountUnbilled: amount, baseTotal: amount, lines: [{ lineKey: id + '-1', amount, mainline: false }] }];
  const documents = new Map([doc('A', 100), doc('B', 40), doc('C', 25)]);
  const all = poCommitments(rows, { documents });
  assert.deepEqual([all.total, all.high, all.outsideFy.count], [3, 165, 0], 'without a fiscal year every open PO counts, as before');
  const fy = poCommitments(rows, { documents, fy: 2026 });
  assert.deepEqual([fy.total, fy.high, fy.low], [1, 100, 100], 'only the PO dated in FY 2026–27 is a commitment of that year');
  assert.deepEqual([fy.outsideFy.before.count, fy.outsideFy.before.high, fy.outsideFy.after.count, fy.outsideFy.after.high], [1, 40, 1, 25]);
  assert.deepEqual(fy.outsideFy.before.groups.map(g => g.id), ['B']);
  assert.equal(fy.pendingApproval.length, 1, 'a pending-approval PO dated in the year stays listed');
  assert.match(outsideFyText(fy), /^1 open PO dated before Apr 1, 2026 \(carried forward from an earlier fiscal year; up to CAD 40 unbilled\); 1 dated after Mar 31, 2027 \(up to CAD 25 unbilled\): validated out of FY 2026–27, not in its Hard Commitments or Total Forecast$/);
  // The previous fiscal year sees the carried-forward PO as its own, and the later ones as after it.
  const prior = poCommitments(rows, { documents, fy: 2025 });
  assert.deepEqual([prior.total, prior.high, prior.outsideFy.after.count], [1, 40, 2]);
  assert.equal(outsideFyText(poCommitments([rows[0]], { documents, fy: 2026 })), null);
});
