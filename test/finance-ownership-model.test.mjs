// Finance-confirmed budget ownership mappings applied to the approved budget (public/it/ownership.mjs through
// budgetFor). Synthetic fixtures only: every entity, identifier, person, reference and amount here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetEntityEvidence, budgetFor } from '../public/it/budget.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { isNA, periodRange } from '../public/it/model.mjs';
import { appliedMappings, financeOwnership, reconciliationRows } from '../public/it/ownership.mjs';
import { budgetPosition, commitmentWindow } from '../public/it/payments.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();
const accounts = () => IT_MAPPING.accounts;
const idOf = number => accounts().find(a => a.number === number).id;
const HOLD = 'Syn Holding Entity', OPS = 'Syn Operating Entity', OTHER = 'Syn Country Entity';
const FULL = periodRange(2026, 'full', '2026-12-23'); // fiscal year Apr 2026 – Mar 2027
const Q1 = periodRange(2026, 'q1', '2026-12-23');
const FY = { label: 'FY 2026–27', from: '2026-04-01', to: '2027-03-31' };
const okSource = rows => ({ state: 'ok', fromDate: '2026-04-01', toDate: '2027-03-31', complete: true, rows });
const annual = (number, cad, subsidiary = HOLD, o = {}) => ({ lineId: `L-${number}-${subsidiary}-${cad}`, accountId: idOf(number), accountNumber: null, accountName: synName(number),
  month: null, from: '2026-04-01', to: '2027-03-31', granularity: 'span', subsidiary, currency: 'CAD', cad, amount: cad, version: null, ...o });
const monthly = (number, cad, month, subsidiary = HOLD) => {
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return annual(number, cad, subsidiary, { lineId: `M-${number}-${month}`, month, from: `${month}-01`, to: end, granularity: 'month' });
};
let gid = 0;
const gl = (subsidiary, cad) => ({ lineKey: 'G' + (++gid), transactionId: String(7000 + gid), tranDate: '2026-06-10', recordType: 'vendorbill', subsidiary,
  accountId: '9101', accountNumber: '7101', accountName: synName('7101'), accountType: 'Expense', amount: cad, cadAmount: cad, baseCurrency: 'CAD', glPosting: true, voided: false });
const evidence = (rows, complete = true) => budgetEntityEvidence({ rows, poRows: [], mapping: IT_MAPPING, window: commitmentWindow(2026), complete });
const BUDGET = [annual('7101', 600), annual('7101', 400), annual('7104', 1000)]; // 2,000 held at the holding entity
let rid = 0;
const mapping = (o = {}) => ({ id: `BOM-${String(++rid).padStart(4, '0')}`, fiscalYear: FY, holder: HOLD, target: OPS, account: { id: idOf('7101'), number: '7101', name: 'Syn Voice' },
  basis: 'share', value: 60, status: 'approved', verified: true, proposedBy: 'Syn Editor', proposedAt: '2026-12-01T10:00:00.000Z',
  approvedBy: 'Syn Approver', approvedAt: '2026-12-02T09:00:00.000Z', reference: 'SYN-MEMO-1', ...o });
const run = (rows, ownership, subsidiary = '', o = {}) => budgetFor(okSource(rows), { accounts: accounts(), range: o.range ?? FULL, filters: { subsidiary }, entities: o.entities ?? evidence([gl(OPS, 900), gl(OTHER, 100)]), ownership });

test('only approved mappings from a verified log are applied', () => {
  const rules = [mapping(), mapping({ status: 'draft', approvedBy: null }), mapping({ verified: false }), mapping({ status: 'revoked' }), mapping({ status: 'superseded' })];
  assert.deepEqual(appliedMappings(rules).map(r => r.id), [rules[0].id]);
  // A draft alone changes nothing: the NetSuite-derived mapping stands (N/A for the operating entity here).
  const draft = run(BUDGET, [mapping({ status: 'draft' })], OPS);
  assert.ok(isNA(draft.total));
  assert.equal(draft.entity.state, 'not-applicable');
});

test('a share of one natural account: the entity gets its allocation, the holder keeps the rest, All counts once', () => {
  const rules = [mapping()]; // 60 % of 7101 (1,000) → 600
  const ops = run(BUDGET, rules, OPS);
  assert.equal(ops.total, 600);
  assert.equal(ops.entity.state, 'finance');
  assert.equal(ops.entity.source, 'finance');
  assert.equal(ops.byAccount.get(idOf('7101')), 600);
  assert.equal(ops.byAccount.get(idOf('7104')), 0, 'an account Finance did not allocate has no budget line for the entity');
  assert.match(ops.entity.label, /^Finance-confirmed budget ownership \(FY 2026–27\): CAD 600(\.00)? of the approved budget held at “Syn Holding Entity” allocated to “Syn Operating Entity” by 1 approved mapping \(BOM-\d{4}, approved by Syn Approver on Dec 2, 2026 \(ref\. SYN-MEMO-1\)\)\. Reconciled with the consolidated NetSuite budget: allocations \+ retained = CAD 2,000(\.00)? held at “Syn Holding Entity”;.*never counted twice\. Supersedes the NetSuite-derived attribution for these lines\.$/);
  assert.ok(ops.matched.every(l => l.ownership?.source === 'finance' && l.ownership.heldAt === HOLD && l.subsidiary === OPS), 'each allocated line says where it is held');

  const hold = run(BUDGET, rules, HOLD);
  assert.equal(hold.total, 1400, 'the holder retains 400 of 7101 and all of 7104');
  assert.match(hold.entity.label, /“Syn Holding Entity” retains CAD 1,400(\.00)? of its CAD 2,000(\.00)? budget after the approved allocations to “Syn Operating Entity”/);

  const all = run(BUDGET, rules, '');
  assert.equal(all.total, 2000, 'All subsidiaries: the consolidated budget, once');
  assert.equal(all.entity.state, 'finance');
  assert.match(all.entity.label, /^Finance-confirmed budget ownership: CAD 600(\.00)? of the CAD 2,000(\.00)? budget held at “Syn Holding Entity” is allocated to “Syn Operating Entity” by 1 approved mapping; CAD 1,400(\.00)? is retained/);
  assert.equal(ops.total + hold.total, all.total, 'no duplication: entity budgets add up to the consolidated budget');

  // An entity no mapping names gets no budget (N/A, never zero) while the holder's budget is Finance-governed.
  const other = run(BUDGET, rules, OTHER);
  assert.ok(isNA(other.total) && !other.total.loading);
  assert.match(other.total.reason, /^No approved budget for “Syn Country Entity”: the Finance-confirmed mappings allocate the budget held at “Syn Holding Entity” to “Syn Operating Entity”, none to “Syn Country Entity”.*not a zero budget\.$/);
});

test('Finance-confirmed mappings take precedence over the NetSuite-derived mapping, never both', () => {
  // Every IT posting at the operating entity would apply the whole budget to it (NetSuite-derived); Finance says 60 %.
  const only = { entities: evidence([gl(OPS, 900)]) };
  assert.equal(run(BUDGET, [], OPS, only).total, 2000);
  const ops = run(BUDGET, [mapping()], OPS, only);
  assert.equal(ops.total, 600);
  assert.equal(ops.entity.state, 'finance');
});

test('all accounts, amounts and several entities reconcile to the consolidated budget to the cent', () => {
  const rules = [
    mapping({ account: { id: '*', number: null, name: null }, value: 50 }), // 50 % of every account → OPS
    mapping({ target: OTHER, account: { id: idOf('7104'), number: '7104', name: 'Syn Licences' }, basis: 'amount', value: 123.45, currency: 'CAD' })
  ];
  const ops = run(BUDGET, rules, OPS), other = run(BUDGET, rules, OTHER), hold = run(BUDGET, rules, HOLD), all = run(BUDGET, rules, '');
  assert.deepEqual([ops.total, other.total, hold.total, all.total], [1000, 123.45, 876.55, 2000]);
  assert.equal(Math.round((ops.total + other.total + hold.total) * 100) / 100, all.total);
  const fo = financeOwnership({ all: BUDGET, lines: BUDGET, accountOf: l => accounts().find(a => a.id === l.accountId) ?? null, accounts: accounts(), rules, source: okSource(BUDGET) });
  const rows = reconciliationRows(fo);
  assert.deepEqual(rows.map(r => [r.budget, r.allocated, r.retained, r.status]), [[1000, 500, 500, 'ok'], [1000, 623.45, 376.55, 'ok']]);

  // Thirds of an uneven budget: the allocation is carried to the cent over the lines (the last line absorbs rounding).
  const thirds = [annual('7101', 333.33, HOLD, { lineId: 'T1' }), annual('7101', 333.33, HOLD, { lineId: 'T2' }), annual('7101', 333.34, HOLD, { lineId: 'T3' })];
  const third = run(thirds, [mapping({ value: 33.3333 })], OPS);
  assert.equal(third.total, 333.33);
  assert.equal(run(thirds, [mapping({ value: 33.3333 })], HOLD).total, 666.67);
});

test('phased budget lines keep their NetSuite phasing; an annual amount is never phased by the dashboard', () => {
  const months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03'];
  const phased = months.map(m => monthly('7101', 100, m)); // 1,200 phased monthly at the holder
  const rules = [mapping({ basis: 'amount', value: 600, currency: 'CAD' })]; // half of the year's 1,200
  assert.equal(run(phased, rules, OPS).total, 600);
  assert.equal(run(phased, rules, OPS, { range: Q1 }).total, 150, 'Q1 follows the holder’s own monthly phasing (3 × 50)');
  // An annual line against a quarter stays N/A (never phased), with or without a Finance mapping.
  const q = run(BUDGET, [mapping()], OPS, { range: Q1 });
  assert.ok(isNA(q.total));
});

test('allocations that do not reconcile are not applied to the entities concerned (N/A, never zero)', () => {
  // Over-allocation: 60 % (600) + CAD 500 of a 1,000 budget.
  const over = [mapping(), mapping({ target: OTHER, basis: 'amount', value: 500, currency: 'CAD' })];
  for (const e of [OPS, OTHER, HOLD]) {
    const r = run(BUDGET, over, e);
    assert.ok(isNA(r.total) && !r.total.loading, e);
    assert.equal(r.entity.state, 'finance-blocked');
    assert.match(r.total.reason, /Finance-confirmed allocations of 7101 · Syn Voice \(FY 2026–27\) add to CAD 1,100(\.00)?, more than the consolidated budget of CAD 1,000(\.00)? held at “Syn Holding Entity”.*not applied to “.*” until it reconciles; this is not a zero budget\.$/);
  }
  assert.equal(run(BUDGET, over, '').total, 2000, 'the consolidated budget itself is unchanged');

  // A mapping of an in-scope account the holder has no budget line on: cannot be reconciled.
  const none = run(BUDGET, [mapping({ account: { id: idOf('7102'), number: '7102', name: 'Syn Mobile' } })], OPS);
  assert.ok(isNA(none.total));
  assert.match(none.total.reason, /matches no budget line of “Syn Holding Entity” in NetSuite for that fiscal year/);

  // The entity budgets the same account itself: holder's allocation and own line are not added (possible duplicate).
  const dup = run([...BUDGET, annual('7101', 50, OPS)], [mapping()], OPS);
  assert.ok(isNA(dup.total));
  assert.match(dup.total.reason, /“Syn Operating Entity” holds 1 budget line of its own on 7101 · Syn Voice in FY 2026–27.*not added, so no budget is counted twice/);
});

test('a mapping for another fiscal year or another holder does not apply', () => {
  const prior = mapping({ fiscalYear: { label: 'FY 2025–26', from: '2025-04-01', to: '2026-03-31' } });
  assert.equal(run(BUDGET, [prior], OPS).entity.state, 'not-applicable', 'the NetSuite-derived mapping stands');
  assert.equal(run(BUDGET, [mapping({ holder: 'Syn Elsewhere' })], OPS).entity.state, 'not-applicable');
});

test('mappings being read or unverifiable keep entity budgets Loading or N/A; the consolidated budget does not wait', () => {
  const loading = run(BUDGET, { state: 'loading' }, OPS);
  assert.equal(loading.total.loading, true);
  const unverified = run(BUDGET, { state: 'unverified', reason: 'The approval log does not verify at entry 3 of 3.' }, HOLD);
  assert.ok(isNA(unverified.total) && !unverified.total.loading);
  assert.match(unverified.total.reason, /^The approval log does not verify at entry 3 of 3\. This is not a zero budget\.$/);
  assert.equal(run(BUDGET, { state: 'loading' }, '').total, 2000);
});

test('Budget Available and Budget Available % on a Finance-confirmed budget keep their sign (Over Budget)', () => {
  const ops = run(BUDGET, [mapping()], OPS); // 600
  const over = budgetPosition({ budget: ops.total, actual: 700, commitments: { low: 100, high: 100 }, basis: 'annual' });
  assert.deepEqual([over.totalForecast, over.available, Math.round(over.availablePct * 1000) / 1000], [800, -200, -0.333]);
  const under = budgetPosition({ budget: ops.total, actual: 300, commitments: { low: 0, high: 0 }, basis: 'annual' });
  assert.deepEqual([under.available, under.availablePct], [300, 0.5]);
});
