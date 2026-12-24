// Natural Account Financial Summary, levels 3 and 4 (public/it/hierarchy.mjs). Synthetic fixtures only: invented
// accounts, vendors, entities, projects, documents and amounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BREAKDOWNS, BUDGET_NA_BELOW, breakdownGroups, breakdownOf, bucketRecords, forecastOf, recordText } from '../public/it/hierarchy.mjs';
import { DIMENSIONS } from '../public/it/drill.mjs';
import { IT_MAPPING } from '../public/it/mapping.mjs';
import { NO_VENDOR, isNA } from '../public/it/model.mjs';
import { commitmentStatus, poCommitments } from '../public/it/payments.mjs';
import { synName, useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();

let n = 0;
const line = (o = {}) => ({
  lineKey: 'L' + (++n), transactionId: 'T' + n, tranId: 'DOC-' + n, tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'vendorbill',
  status: 'Bill : Paid In Full', subsidiary: 'Syn Entity A', accountNumber: '7104', accountName: synName('7104'), accountType: 'Expense', project: 'Syn P1',
  region: null, entity: null, memo: null, baseCurrency: 'CAD', currency: 'CAD', amount: 100, cadAmount: 100, glPosting: true, voided: false, isSummaryLine: false, ...o
});
const po = (o = {}) => line({ recordType: 'purchaseorder', status: 'Purchase Order : Pending Receipt', glPosting: false, isClosed: false, ...o });

// Group G1 holds two natural accounts (7104, 7106); group G2 one (7101).
const groups = () => [
  { key: 'G1', label: 'Syn Group One', accounts: [{ id: '9104' }, { id: '9106' }] },
  { key: 'G2', label: 'Syn Group Two', accounts: [{ id: '9101' }] }
];
const headers = new Map([
  ['VB1', { entity: 'Syn Vendor Alpha' }], ['VB2', { entity: 'Syn Vendor Beta' }], ['VB3', { entity: 'Syn Vendor Alpha' }],
  ['PO1', { entity: 'Syn Vendor Alpha' }], ['PO2', { entity: 'Syn Vendor Beta' }]
]);
const rows = [
  line({ lineKey: 'a1', transactionId: 'VB1', tranId: 'BILL-1', amount: 1000.10, cadAmount: 1000.10 }),
  line({ lineKey: 'a2', transactionId: 'VB1', tranId: 'BILL-1', accountNumber: '7106', accountName: synName('7106'), amount: 200.20, cadAmount: 200.20, project: null }),
  line({ lineKey: 'a3', transactionId: 'VB2', tranId: 'BILL-2', amount: 300.30, cadAmount: 300.30, subsidiary: 'Syn Entity B', tranDate: '2026-06-02' }),
  line({ lineKey: 'a4', transactionId: 'JE1', tranId: 'JE-1', recordType: 'journalentry', status: 'Journal : Approved for Posting', amount: -50.05, cadAmount: 50.05 }),
  line({ lineKey: 'a5', transactionId: 'VC1', tranId: 'CRED-1', recordType: 'vendorcredit', amount: -25, cadAmount: 25, subsidiary: null }),
  line({ lineKey: 'a6', transactionId: 'VB3', tranId: 'BILL-3', accountNumber: '7101', accountName: synName('7101'), amount: 400, cadAmount: 400 }),
  line({ lineKey: 'a7', transactionId: 'VB3', tranId: 'BILL-3', accountNumber: '7101', accountName: synName('7101'), baseCurrency: 'USD', currency: 'USD', amount: 10, cadAmount: null })
];
// PO1: both open lines in G1 on different projects; PO2: one line in G1 (Syn P1), one in G2. Both partly billed.
const poRows = [
  po({ lineKey: 'p1', transactionId: 'PO1', tranId: 'PO-1', amount: 500, cadAmount: 500 }),
  po({ lineKey: 'p2', transactionId: 'PO1', tranId: 'PO-1', amount: 300, cadAmount: 300, project: 'Syn P2' }),
  po({ lineKey: 'p3', transactionId: 'PO2', tranId: 'PO-2', amount: 200, cadAmount: 200 }),
  po({ lineKey: 'p4', transactionId: 'PO2', tranId: 'PO-2', accountNumber: '7101', accountName: synName('7101'), amount: 100, cadAmount: 100 })
];
const documents = new Map([
  ['PO1', { amountUnbilled: 600, baseTotal: 800, lines: [{ lineKey: 'p1', amount: 500 }, { lineKey: 'p2', amount: 300 }] }],
  ['PO2', { amountUnbilled: 150, baseTotal: 300, lines: [{ lineKey: 'p3', amount: 200 }, { lineKey: 'p4', amount: 100 }] }]
]);
const context = { mapping: IT_MAPPING, headers };
const commitmentsOf = list => { const cm = poCommitments(list, { documents, vendors: headers }); return { cm, status: commitmentStatus(cm) }; };
const groupActual = (gs, list) => gs.map(g => ({ ...g, actual: Math.round(list.filter(r => g.accounts.some(a => a.id === '9' + r.accountNumber.slice(1)) && r.cadAmount !== null).reduce((t, r) => t + (r.recordType === 'journalentry' || r.recordType === 'vendorcredit' ? -r.cadAmount : r.cadAmount), 0) * 100) / 100 }));

test('the breakdowns are the drill-down report’s own dimensions', () => {
  assert.deepEqual(BREAKDOWNS.map(b => b.key), ['account', 'vendor', 'entity', 'project', 'type', 'month']);
  for (const b of BREAKDOWNS) assert.ok(DIMENSIONS[b.dim], b.dim);
  assert.equal(breakdownOf('unknown').key, 'account');
});

test('every breakdown adds back to its group, to the cent; missing dimensions are N/A rows, never dropped', () => {
  const gs = groupActual(groups(), rows);
  assert.equal(gs[0].actual, 1425.55); // 1000.10 + 200.20 + 300.30 − 50.05 − 25
  for (const b of BREAKDOWNS) {
    const out = breakdownGroups({ groups: gs, rows, poRows, by: b.key, context, commitmentsOf });
    for (const g of gs) {
      const r = out.get(g.key);
      assert.equal(r.reconciled, true, `${b.key} / ${g.key}`);
      assert.equal(r.sum, g.actual);
      assert.equal(r.duplicates, 0);
      const lines = r.items.reduce((t, it) => t + it.lines, 0);
      assert.equal(lines, rows.filter(x => g.accounts.some(a => a.id === '9' + x.accountNumber.slice(1))).length, 'every line once');
      for (const it of r.items) for (const k of ['budget', 'available', 'availablePct', 'remaining', 'utilization']) assert.ok(isNA(it[k]), `${b.key}: ${k} is N/A`);
    }
  }
  const byProject = breakdownGroups({ groups: gs, rows, poRows, by: 'project', context, commitmentsOf }).get('G1').items;
  const none = byProject.find(it => it.na);
  assert.equal(none.label, 'N/A: no project on these lines');
  assert.equal(none.actual, 200.2);
  const byEntity = breakdownGroups({ groups: gs, rows, poRows, by: 'entity', context, commitmentsOf }).get('G1').items;
  assert.equal(byEntity.find(it => it.na).actual, -25, 'a credit without an entity keeps its sign');
  const byVendor = breakdownGroups({ groups: gs, rows, poRows, by: 'vendor', context, commitmentsOf }).get('G1').items;
  assert.ok(byVendor.some(it => it.na && it.key === NO_VENDOR.journal), 'journal lines: vendor N/A');
  assert.equal(byVendor.find(it => it.key === 'Syn Vendor Alpha').actual, 1200.3);
  const byType = breakdownGroups({ groups: gs, rows, poRows, by: 'type', context, commitmentsOf }).get('G1').items;
  assert.deepEqual(byType.map(it => it.key).sort(), ['Journal entry', 'Purchase order', 'Vendor bill', 'Vendor credit'].sort());
  assert.equal(byType.find(it => it.key === 'Purchase order').actual, 0, 'POs are commitments, not actuals');
  const byMonth = breakdownGroups({ groups: gs, rows, poRows, by: 'month', context, commitmentsOf }).get('G1').items;
  assert.deepEqual(byMonth.map(it => it.key).sort(), ['2026-05', '2026-06']);
  assert.equal(BUDGET_NA_BELOW.entity.includes('Entity filter'), true);
});

test('a line read twice is counted once and reported', () => {
  const gs = groupActual(groups(), rows);
  const out = breakdownGroups({ groups: gs, rows: [...rows, { ...rows[0] }], poRows, by: 'vendor', context, commitmentsOf }).get('G1');
  assert.equal(out.duplicates, 1);
  assert.equal(out.sum, gs[0].actual);
});

test('commitments per row: exact when a row holds the whole PO in the group, a range when the PO is split', () => {
  const gs = groupActual(groups(), rows);
  const group = commitmentsOf(poRows.filter(r => r.accountNumber !== '7101'));
  // By vendor each PO sits in one row: the rows add back to the group exactly.
  const byVendor = breakdownGroups({ groups: gs, rows, poRows, by: 'vendor', context, commitmentsOf }).get('G1');
  const alpha = byVendor.items.find(it => it.key === 'Syn Vendor Alpha'), beta = byVendor.items.find(it => it.key === 'Syn Vendor Beta');
  assert.equal(byVendor.splitPos, 0);
  assert.equal(alpha.commitments.cm.low + beta.commitments.cm.low, group.cm.low);
  assert.equal(alpha.commitments.cm.high + beta.commitments.cm.high, group.cm.high);
  assert.deepEqual(forecastOf(alpha.actual, alpha.commitments), { forecast: Math.round((alpha.actual + alpha.commitments.cm.high) * 100) / 100, forecastLow: Math.round((alpha.actual + alpha.commitments.cm.low) * 100) / 100 });
  // By project PO-1 is split between Syn P1 and Syn P2 and partly billed: each part is a range, never a made-up split.
  const byProject = breakdownGroups({ groups: gs, rows, poRows, by: 'project', context, commitmentsOf }).get('G1');
  assert.equal(byProject.splitPos, 1);
  const p2 = byProject.items.find(it => it.key === 'Syn P2');
  assert.equal(p2.actual, 0);
  assert.ok(p2.commitments.cm.low < p2.commitments.cm.high, 'range kept');
  assert.equal(p2.commitments.cm.low, 100);   // unbilled 600 − the other line 500
  assert.equal(p2.commitments.cm.high, 300);  // at most its own open line
});

test('records add back to their row; partial transactions, missing CAD and POs are shown as such', () => {
  const gs = groupActual(groups(), rows);
  const out = breakdownGroups({ groups: gs, rows, poRows, by: 'account', context, commitmentsOf });
  const licences = out.get('G1').items.find(it => it.key === DIMENSIONS.account.key(rows[0], context));
  const recs = bucketRecords(licences, { context });
  const tx = recs.filter(r => r.kind === 'transaction');
  assert.equal(Math.round(tx.reduce((t, r) => t + r.actual, 0) * 100) / 100, licences.actual);
  const bill1 = tx.find(r => r.tranId === 'BILL-1');
  assert.equal(bill1.partial, true, 'BILL-1 also has a line on another account');
  assert.equal(bill1.lines, 1);
  assert.equal(bill1.linesInScope, 2);
  assert.equal(bill1.vendor, 'Syn Vendor Alpha');
  for (const k of ['budget', 'available', 'remaining', 'utilization']) assert.ok(isNA(bill1[k]));
  const pos = recs.filter(r => r.kind === 'po');
  assert.deepEqual(pos.map(r => r.tranId).sort(), ['PO-1', 'PO-2']);
  assert.equal(Math.round(pos.reduce((t, r) => t + r.po.high, 0) * 100) / 100, licences.commitments.cm.high);
  assert.ok(pos.every(r => r.actual === null), 'a PO is not an actual');
  assert.match(recordText(bill1), /BILL-1 Vendor bill Syn Vendor Alpha/);
  // Missing CAD on every line: N/A, never zero.
  const g2 = out.get('G2').items[0];
  const bill3 = bucketRecords(g2, { context }).find(r => r.tranId === 'BILL-3');
  assert.equal(bill3.actual, 400);
  assert.equal(bill3.missingCad, 1);
  const onlyUsd = bucketRecords({ rows: [rows[6]], commitments: null }, { context })[0];
  assert.equal(onlyUsd.actual, null);
});

test('a PO whose document is not read is N/A at every level, never zero', () => {
  const gs = groupActual(groups(), rows);
  const unread = new Map([...documents].filter(([id]) => id !== 'PO2'));
  const partial = list => { const cm = poCommitments(list, { documents: unread, vendors: headers }); return { cm, status: commitmentStatus(cm) }; };
  const g1 = breakdownGroups({ groups: gs, rows, poRows, by: 'vendor', context, commitmentsOf: partial }).get('G1');
  const beta = g1.items.find(it => it.key === 'Syn Vendor Beta');
  const po2 = bucketRecords(beta, { context }).find(r => r.kind === 'po');
  assert.equal(po2.po.low, null);
  assert.equal(po2.forecast, null);
  assert.equal(beta.commitments.cm.low, null, 'the row’s commitments are unresolved, not zero');
  assert.deepEqual(forecastOf(beta.actual, beta.commitments), { forecast: null, forecastLow: null });
});

test('the summary keeps its columns, export headers, View details and the read-only data path', async () => {
  const { readFileSync } = await import('node:fs');
  const views = readFileSync(new URL('../public/it/views.mjs', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/it/index.html', import.meta.url), 'utf8');
  const original = ['Level', 'Natural account', 'Accounts', 'Budget', 'Actuals (CAD)', 'Hard Commitments (CAD)', 'Hard Commitments, lower bound (CAD)', 'Total Forecast (CAD)', 'Total Forecast, lower bound (CAD)',
    'Budget Available', 'Budget Available %', 'Remaining (variance)', 'Utilization %', 'Status', 'Commitments data state'];
  const headers = views.match(/const CSV_HEADERS = \[([\s\S]*?)\];/)[1].match(/'[^']*'/g).map(s => s.slice(1, -1));
  assert.deepEqual(headers.slice(0, original.length), original, 'existing CSV columns first, unchanged');
  for (const label of ['Budget', 'Actuals', 'Hard Commitments', 'Total Forecast', 'Budget Available', 'Budget Available %', 'Remaining (variance)', 'Utilization %', 'Status']) assert.ok(views.includes(`label: '${label}'`), label);
  assert.match(views, /else if \(d\.kind === 'group'\) openGroup\(ctx, d\.g, SUMMARY_TITLE\)/, 'group View details unchanged');
  assert.match(views, /else if \(d\.kind === 'account'\) openAccount\(d\.r, SUMMARY_TITLE\)/, 'account View details unchanged');
  assert.match(views, /from '\.\/hierarchy\.mjs'/);
  assert.ok(!/fetch\(|method:\s*'(POST|PUT|PATCH|DELETE)'/.test(readFileSync(new URL('../public/it/hierarchy.mjs', import.meta.url), 'utf8')), 'the hierarchy model makes no requests');
  assert.match(html, /\.tree-toggle\[aria-expanded="true"\] \.icon\{transform:rotate\(90deg\)\}/, 'chevron turns when expanded');
  assert.match(html, /\.sum-tree th:first-child,\.sum-tree td:first-child\{position:sticky;left:0/, 'label column stays in view');
});
