// Budget-to-entity mapping, duplication across entities, the Over Budget state and fiscal-year validation of purchase-order
// commitments. Synthetic fixtures only: every entity, identifier and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetAttribution, budgetEntityEvidence, budgetEntityMapping, budgetFor, budgetLineOwner } from '../public/it/budget.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { isNA, periodRange } from '../public/it/model.mjs';
import { COMMITMENTS_FY_RESTRICTION, budgetPosition, commitmentWindow, outsideFyText, poCommitments } from '../public/it/payments.mjs';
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
  assert.match(shared.total.reason, /^No budget for “Syn Operating Entity” alone\. The approved IT budget is held at “Syn Holding Entity”, which has no IT postings of its own in FY 2026–27, and covers IT spend at 2 entities: “Syn Operating Entity” carries 90\.0% of the posted IT actuals \(absolute CAD, 1 GL line\) and 1 open PO line of 2 open PO lines in FY 2026–27, the rest at “Syn Country Entity”\. Budget-line attribution by NetSuite dimensions.*3 lines \(100\.0% of the budget\) carrying none of the ownership dimensions.*no allocation of the unattributed lines.*not a zero budget\.$/);
  assert.match(shared.total.needs, /records the department \(or location\) of each IT budget line.*choose All subsidiaries/);

  // Still loading and all spend so far at the entity: Loading (verifying), never a figure yet.
  const verifying = budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 900)], [], false) });
  assert.equal(verifying.total.loading, true);
  assert.match(verifying.total.reason, /Verifying whether the approved budget held at “Syn Holding Entity” covers “Syn Operating Entity” alone/);
  // No evidence at all: N/A (unverified), and an entity with no IT postings: N/A.
  assert.equal(budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS } }).entity.state, 'unverified');
  assert.match(budgetFor(okSource(BUDGET), { accounts: accounts(), range: FULL, filters: { subsidiary: 'Syn Idle Entity' }, entities: evidence([gl(OPS, 900)]) }).total.reason, /^No budget for “Syn Idle Entity” alone\. .*“Syn Idle Entity” carries 0\.0% of the posted IT actuals/);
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

test('commitments policy in force: every open PO counts; POs dated outside the fiscal year are identified, not excluded', () => {
  const rows = [poLine('A', OPS, 100, '2026-05-01'), poLine('B', OPS, 40, '2026-03-15'), poLine('C', OPS, 25, '2027-04-02'), poLine('D', OPS, 7, '2026-04-01', { status: 'Purchase Order : Pending Supervisor Approval' })];
  const doc = (id, amount) => [id, { amountUnbilled: amount, baseTotal: amount, lines: [{ lineKey: id + '-1', amount, mainline: false }] }];
  const documents = new Map([doc('A', 100), doc('B', 40), doc('C', 25)]);
  assert.equal(COMMITMENTS_FY_RESTRICTION, false, 'the fiscal-year restriction stays off until Finance confirms it');
  const all = poCommitments(rows, { documents });
  assert.deepEqual([all.total, all.high, all.outsideFy.count], [3, 165, 0], 'without a fiscal year every open PO counts');
  const fy = poCommitments(rows, { documents, fy: 2026 });
  assert.deepEqual([fy.total, fy.high, fy.low, fy.fyRestricted], [3, 165, 165, false], 'the same figure as without a fiscal year: nothing is excluded');
  assert.deepEqual([fy.outsideFy.before.count, fy.outsideFy.before.high, fy.outsideFy.after.count, fy.outsideFy.after.high], [1, 40, 1, 25], 'identified for review');
  assert.equal(fy.pendingApproval.length, 1);
  assert.match(outsideFyText(fy), /^1 open PO dated before Apr 1, 2026 \(carried forward from an earlier fiscal year; up to CAD 40 unbilled\); 1 dated after Mar 31, 2027 \(up to CAD 25 unbilled\): counted in Hard Commitments and Total Forecast under the current commitments policy; limiting them to POs dated in FY 2026–27 is proposed, pending Finance confirmation$/);
  assert.equal(outsideFyText(poCommitments([rows[0]], { documents, fy: 2026 })), null);
});

test('proposed fiscal-year restriction (off until Finance confirms): POs dated outside the year are listed, not counted', () => {
  const rows = [poLine('A', OPS, 100, '2026-05-01'), poLine('B', OPS, 40, '2026-03-15'), poLine('C', OPS, 25, '2027-04-02'), poLine('D', OPS, 7, '2026-04-01', { status: 'Purchase Order : Pending Supervisor Approval' })];
  const doc = (id, amount) => [id, { amountUnbilled: amount, baseTotal: amount, lines: [{ lineKey: id + '-1', amount, mainline: false }] }];
  const documents = new Map([doc('A', 100), doc('B', 40), doc('C', 25)]);
  const fy = poCommitments(rows, { documents, fy: 2026, restrictToFy: true });
  assert.deepEqual([fy.total, fy.high, fy.low, fy.fyRestricted], [1, 100, 100, true], 'only the PO dated in FY 2026–27 is a commitment of that year');
  assert.deepEqual([fy.outsideFy.before.count, fy.outsideFy.before.high, fy.outsideFy.after.count, fy.outsideFy.after.high], [1, 40, 1, 25]);
  assert.deepEqual(fy.outsideFy.before.groups.map(g => g.id), ['B']);
  assert.equal(fy.pendingApproval.length, 1, 'a pending-approval PO dated in the year stays listed');
  assert.match(outsideFyText(fy), /: validated out of FY 2026–27, not in its Hard Commitments or Total Forecast$/);
  const prior = poCommitments(rows, { documents, fy: 2025, restrictToFy: true });
  assert.deepEqual([prior.total, prior.high, prior.outsideFy.after.count], [1, 40, 2]);
});

// ---------- budget-line attribution by NetSuite dimensions ----------
const DEPT_OPS = 'Syn Dept Ops', DEPT_OTHER = 'Syn Dept Country', PROJ_OPS = 'Syn Project Ops', PROJ_SHARED = 'Syn Project Shared', PROJ_OTHER = 'Syn Project Country';
const withDims = (number, cad, segments) => annual(number, cad, HOLD, { lineId: `D-${number}-${cad}-${Object.values(segments).join('-')}`, segments });

test('a budget line is attributed to an entity only where its dimension values post IT spend at that entity alone', () => {
  const ev = evidence([gl(OPS, 900, { department: DEPT_OPS, project: PROJ_OPS }), gl(OPS, 50, { project: PROJ_SHARED }), gl(OTHER, 100, { department: DEPT_OTHER, project: PROJ_SHARED })]);
  assert.deepEqual([...ev.dims.department.get(DEPT_OPS)], [[OPS, 1]], 'value → entity → lines, from the GL lines');
  const owner = line => budgetLineOwner(line, ev);
  assert.deepEqual([owner(withDims('7101', 1, { department: DEPT_OPS })).status, owner(withDims('7101', 1, { department: DEPT_OPS })).owner], ['owner', OPS]);
  assert.equal(owner(withDims('7101', 1, { project: PROJ_SHARED })).status, 'shared', 'a value posting at two entities attributes the line to neither');
  assert.equal(owner(withDims('7101', 1, { department: DEPT_OPS, project: PROJ_SHARED })).owner, OPS, 'one value alone at an entity, the other consistent with it');
  assert.equal(owner(withDims('7101', 1, { department: DEPT_OPS, project: 'Syn Unposted' })).owner, OPS, 'a value without postings does not contradict');
  const contradict = budgetLineOwner(withDims('7101', 1, { department: DEPT_OPS, location: 'Syn Loc' }), evidence([gl(OPS, 1, { department: DEPT_OPS }), gl(OTHER, 1, { location: 'Syn Loc' })]));
  assert.deepEqual([contradict.status, contradict.conflict], ['shared', true], 'two values pointing at different entities: not attributed');
  assert.equal(owner(withDims('7101', 1, { project: 'Syn Unposted' })).status, 'unposted');
  assert.equal(owner(withDims('7101', 1, { restriction: 'Syn R', region: 'Syn Region' })).status, 'none', 'restriction and region are not entity dimensions');
  assert.equal(owner(withDims('7101', 1, { department: '- None -', location: '- No Location -', project: '----' })).status, 'none', 'NetSuite’s empty values are no value');
});

test('entity filter: the lines verified as the entity’s own are its budget, without the entity carrying all IT spend', () => {
  const lines = [withDims('7101', 600, { department: DEPT_OPS }), withDims('7104', 300, { project: PROJ_OPS }), withDims('7101', 100, { department: DEPT_OTHER })];
  const ev = evidence([gl(OPS, 700, { department: DEPT_OPS, project: PROJ_OPS }), gl(OTHER, 300, { department: DEPT_OTHER })], [poLine('P1', OPS, 50, '2026-05-01', { department: DEPT_OPS })]);
  const r = budgetFor(okSource(lines), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: ev });
  assert.equal(r.entity.state, 'attributed');
  assert.equal(r.total, 900, 'its two attributed lines; the other entity’s line is not counted');
  assert.match(r.entity.label, /^Approved budget held at “Syn Holding Entity”: 2 budget lines of 3 lines \(90\.0% of the budget\) attributed to “Syn Operating Entity” by NetSuite department \(1 value\), project \(1 value\)\. .*nothing is split, estimated or counted twice\.$/);
  const other = budgetFor(okSource(lines), { accounts: accounts(), range: FULL, filters: { subsidiary: OTHER }, entities: ev });
  assert.deepEqual([other.entity.state, other.total], ['attributed', 100]);
  const all = budgetFor(okSource(lines), { accounts: accounts(), range: FULL, entities: ev });
  assert.equal(all.total, 1000, 'All subsidiaries: every line once; the entity budgets partition it');
  assert.equal(all.total, r.total + other.total);
  assert.match(all.entity.attribution.text, /3 lines \(100\.0% of the budget\) attributable to one entity each/);
  // Over budget on the attributed basis keeps its sign.
  const pos = budgetPosition({ budget: r.total, actual: 900, commitments: { low: 50, high: 50 }, basis: 'annual' });
  assert.deepEqual([pos.available, pos.availablePct], [-50, -50 / 900]);
});

test('entity filter: unattributable lines that could be the entity’s keep it N/A, named; loading stays Loading', () => {
  const ev = evidence([gl(OPS, 700, { department: DEPT_OPS, project: PROJ_SHARED }), gl(OTHER, 300, { project: PROJ_SHARED })]);
  const noDim = budgetFor(okSource([withDims('7101', 600, { department: DEPT_OPS }), annual('7104', 400)]), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: ev });
  assert.ok(isNA(noDim.total) && !noDim.total.loading);
  assert.match(noDim.total.reason, /1 line \(60\.0% of the budget\) attributed to “Syn Operating Entity”; 1 line \(40\.0% of the budget\) carrying none of the ownership dimensions/);
  const shared = budgetFor(okSource([withDims('7101', 600, { department: DEPT_OPS }), withDims('7104', 400, { project: PROJ_SHARED })]), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: ev });
  assert.match(shared.total.reason, /1 line \(40\.0% of the budget\) on a dimension value whose IT postings are shared by “Syn Operating Entity” and other entities/);
  // A line shared by other entities only does not block: it cannot be this entity's.
  const evThree = evidence([gl(OPS, 700, { department: DEPT_OPS }), gl(OTHER, 200, { project: PROJ_OTHER }), gl('Syn Third Entity', 100, { project: PROJ_OTHER })]);
  const othersOnly = budgetFor(okSource([withDims('7101', 600, { department: DEPT_OPS }), withDims('7104', 400, { project: PROJ_OTHER })]), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evThree });
  assert.deepEqual([othersOnly.entity.state, othersOnly.total], ['attributed', 600]);
  // While the postings load, an attribution that could still change is Loading, never a figure.
  const loading = budgetFor(okSource([withDims('7101', 600, { department: DEPT_OPS })]), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 1, { department: DEPT_OPS })], [], false) });
  assert.equal(loading.total.loading, true);
  // Every line attributed elsewhere: N/A for this entity, not zero.
  const none = budgetFor(okSource([withDims('7101', 600, { department: DEPT_OTHER })]), { accounts: accounts(), range: FULL, filters: { subsidiary: OPS }, entities: evidence([gl(OPS, 1, { department: DEPT_OPS }), gl(OTHER, 1, { department: DEPT_OTHER })]) });
  assert.ok(isNA(none.total));
  assert.match(none.total.reason, /attributed by NetSuite dimensions to other entities; none to “Syn Operating Entity”/);
  // The attribution summary partitions the lines.
  const att = budgetAttribution([withDims('7101', 600, { department: DEPT_OPS }), annual('7104', 400)], OPS, ev);
  assert.deepEqual([att.mine.length, att.none.length, att.blocking.length, att.final.length], [1, 1, 1, 1]);
});
