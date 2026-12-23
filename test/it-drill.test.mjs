import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIDENTIFIED, breakdown, changeDecomposition, decodeEntities, dimensionKey, exceptionImpact, fiscalQuarterOf, indexTransactions, missingFields, monthlyTotals, monthsSpanned,
  priorKey, productOf, purposeOf, quarterMonths, readableLines, round2, totals, transactionAnalysis, treatmentOf, treatmentSummary
} from '../public/it/drill.mjs';
import {
  budgetReference, colIndex, detectColumns, extractLines, fiscalTag, measureOf, parseSharedStrings, parseSheet, readXlsx, suggestLine, unzip, writeXlsx, zip
} from '../public/it/workbook.mjs';
import { useSyntheticScope } from './fixtures/synthetic-scope.mjs';

useSyntheticScope();

// Synthetic fixtures only: invented documents, vendors, projects and amounts.
let n = 0;
const line = (o = {}) => ({
  lineKey: 'L' + (++n), transactionId: 'T' + n, tranId: 'DOC-' + n, tranDate: '2026-05-10', postingPeriod: 'May 2026', recordType: 'vendorbill',
  status: 'Bill : Paid In Full', subsidiary: 'Sub A', accountNumber: '7104', accountName: 'Synthetic Expense : Synthetic Technology : Syn Licences',
  accountType: 'Expense', project: 'P1', region: 'R1', entity: null, item: null, memo: null, baseCurrency: 'CAD', currency: 'CAD',
  amount: 100, cadAmount: 100, glPosting: true, voided: false, isSummaryLine: false, ...o
});

// A synthetic correction journal: equal and opposite lines on the same IT account, moving cost between projects.
const je = [
  line({ lineKey: 'J1', transactionId: 'JE', tranId: 'JE-SYN', recordType: 'journalentry', status: 'Journal : Approved for Posting', amount: 700, cadAmount: 700, project: 'P1' }),
  line({ lineKey: 'J2', transactionId: 'JE', tranId: 'JE-SYN', recordType: 'journalentry', status: 'Journal : Approved for Posting', amount: -700, cadAmount: 700, project: 'P2' }),
  line({ lineKey: 'J3', transactionId: 'JE', tranId: 'JE-SYN', recordType: 'journalentry', status: 'Journal : Approved for Posting', amount: 50, cadAmount: 50, accountNumber: '7103', project: 'P1' }),
  line({ lineKey: 'J4', transactionId: 'JE', tranId: 'JE-SYN', recordType: 'journalentry', status: 'Journal : Approved for Posting', amount: -50, cadAmount: 50, accountNumber: '7103', project: 'P2' })
];
const bill = [
  line({ lineKey: 'B1', transactionId: 'VB', tranId: 'BILL-SYN', amount: 300, cadAmount: 300 }),
  line({ lineKey: 'B2', transactionId: 'VB', tranId: 'BILL-SYN', accountNumber: '2110', accountName: 'Accounts Payable', accountType: 'Accounts Payable', amount: -300, cadAmount: 300 })
];
const credit = line({ lineKey: 'C1', transactionId: 'VC', recordType: 'vendorcredit', amount: -40, cadAmount: 40 });
const pending = line({ lineKey: 'P1', transactionId: 'PB', glPosting: false, status: 'Bill : Pending Approval' });
const usd = line({ lineKey: 'U1', transactionId: 'VU', baseCurrency: 'USD', amount: 10, cadAmount: null });
const headers = new Map([['VB', { entity: 'Synthetic Cloud Ltd' }], ['VC', { entity: 'Synthetic Cloud Ltd' }], ['JE', { memo: 'Synthetic project correction', isReversal: false }]]);

test('treatment keeps the ledger sign and recognises corrections, credits and exclusions', () => {
  const index = indexTransactions([...je, ...bill, credit]);
  const c = { index, headers };
  assert.equal(index.get('JE').netsToZero, true);
  assert.equal(index.get('VB').netsToZero, false);
  assert.equal(treatmentOf(je[1], c).kind, 'reclass');        // a credit line of a correction journal is never a purchase
  assert.equal(treatmentOf(bill[0], c).kind, 'debit');
  assert.equal(treatmentOf(credit, c).kind, 'credit');
  assert.equal(treatmentOf(bill[1], c).kind, 'nonIt');         // accounts payable offset is not IT spend
  assert.equal(treatmentOf(pending, c).kind, 'pending');
  assert.equal(treatmentOf(usd, c).kind, 'missingCad');
  const reversal = line({ transactionId: 'RV', recordType: 'journalentry', amount: -20, cadAmount: 20 });
  assert.equal(treatmentOf(reversal, { headers: new Map([['RV', { isReversal: true }]]) }).kind, 'reversal');
  assert.equal(treatmentOf(reversal, {}).kind, 'journalCredit');
  const summary = treatmentSummary([...je, ...bill, credit, pending], c);
  assert.deepEqual(summary.map(s => s.kind), ['debit', 'credit', 'reclass', 'pending', 'nonIt']);
  assert.equal(summary.find(s => s.kind === 'reclass').cad, 0);
  assert.equal(summary.find(s => s.kind === 'credit').cad, -40);
});

test('totals and breakdowns use ledger-signed CAD and never convert missing CAD', () => {
  const t = totals([...je, bill[0], credit, usd]);
  assert.deepEqual([t.cad, t.debit, t.credit, t.missingCad, t.transactions, t.signCorrected], [260, 1050, -790, 1, 4, 3]);
  assert.equal(totals([usd]).cad, null);   // N/A, not zero
  assert.equal(totals([]).cad, 0);
  const b = breakdown([...je, bill[0], credit], 'project', {});
  assert.deepEqual(b.items.map(i => [i.key, i.cad]), [['P1', 1010], ['P2', -750]]);
  const byTx = breakdown([...je, bill[0]], 'transaction', {});
  assert.equal(byTx.items.find(i => i.key === 'JE').label, 'JE-SYN · Journal entry');
  assert.equal(byTx.items.find(i => i.key === 'JE').cad, 0);
  const months = breakdown([line({ tranDate: '2026-06-01' }), line({ tranDate: '2026-04-30' })], 'month', {});
  assert.deepEqual(months.items.map(i => i.key), ['2026-04', '2026-06']);   // time dimensions sort by period
  assert.throws(() => breakdown([], 'nope', {}));
});

test('product evidence: journals and credits are never assigned to a product without evidence', () => {
  assert.equal(productOf(je[1], { headers }).label, UNIDENTIFIED);
  assert.equal(productOf(bill[0], { headers }).label, UNIDENTIFIED);
  const mirrored = productOf(line({ item: '7104 Syn Licences' }), { headers });
  assert.equal(mirrored.status, 'unidentified');
  assert.match(mirrored.evidence, /mirrors the GL account/);
  assert.deepEqual([productOf(line({ item: 'Synthetic Suite Seat' }), {}).status, productOf(line({ item: 'Synthetic Suite Seat' }), {}).label], ['item', 'Synthetic Suite Seat']);
  const reference = { lines: [
    { group: 'Licences', item: 'Synthetic Cloud Suite', vendor: 'Synthetic Cloud', account: '7104', values: {} },
    { group: 'Licences', item: 'Other Tool', vendor: 'Another Vendor', account: null, values: {} }
  ] };
  const suggested = productOf(bill[0], { headers, reference });
  assert.deepEqual([suggested.status, suggested.label, suggested.group], ['suggested', 'Synthetic Cloud Suite', 'Licences']);
  assert.match(suggested.evidence, /unconfirmed/);
  assert.equal(productOf(je[0], { headers, reference }).label, UNIDENTIFIED);   // journals never link
  // A GL account disagreement blocks the suggestion; two matching items are ambiguous.
  assert.equal(suggestLine(reference, { accountNumber: '7101' }, 'Synthetic Cloud Ltd'), null);
  const twice = { lines: [...reference.lines, { group: 'Services', item: 'Synthetic Cloud Support', vendor: 'Synthetic Cloud', account: null, values: {} }] };
  assert.equal(productOf(bill[0], { headers, reference: twice }).status, 'ambiguous');
  assert.equal(purposeOf(je[0], headers), 'Synthetic project correction');
  assert.equal(purposeOf(bill[0], headers), 'Source document (not a journal)');
  assert.equal(purposeOf(line({ transactionId: 'X', recordType: 'journalentry' }), new Map()), 'Purpose not loaded (header pending)');
});

test('transaction analysis shows offsets, balance and segment movement of a correction journal', () => {
  const a = transactionAnalysis(je, { transactionId: 'JE', memo: 'Synthetic project correction', isReversal: false });
  assert.equal(a.kind, 'reclass');
  assert.equal(a.netsToZero, true);
  assert.equal(a.balanced, true);
  assert.equal(a.itNet, 0);
  assert.equal(a.purpose, 'Synthetic project correction');
  assert.deepEqual(a.projects, [{ key: 'P1', net: 750 }, { key: 'P2', net: -750 }]);
  assert.deepEqual(a.accounts.map(x => [x.accountNumber, x.debit, x.credit, x.net]), [['7104', 700, -700, 0], ['7103', 50, -50, 0]]);
  const b = transactionAnalysis(bill, { entity: 'Synthetic Cloud Ltd' });
  assert.equal(b.kind, 'purchase');
  assert.deepEqual(b.offsetAccounts.map(x => x.accountNumber), ['2110']);
  assert.equal(b.balanced, true);
  const transfer = transactionAnalysis([
    line({ transactionId: 'TJ', recordType: 'journalentry', amount: 90, cadAmount: 90 }),
    line({ transactionId: 'TJ', recordType: 'journalentry', accountNumber: '6100', accountName: 'Expense : Programs', amount: -90, cadAmount: 90 })
  ]);
  assert.equal(transfer.kind, 'transferIn');
  assert.equal(transactionAnalysis([line({ amount: 5 })]).balanced, false);   // a missing offset is reported, not assumed
  assert.equal(transactionAnalysis([]).kind, 'none');
  assert.equal(transactionAnalysis([pending]).kind, 'notPosted');
});

test('change decomposition, quarters, monthly totals and exception impact', () => {
  const now = [line({ project: 'P1', amount: 500, cadAmount: 500 }), line({ project: 'P2', amount: 100, cadAmount: 100 })];
  const before = [line({ project: 'P1', amount: 200, cadAmount: 200 }), line({ project: 'P3', amount: 50, cadAmount: 50 })];
  const d = changeDecomposition(now, before, 'project', {});
  assert.equal(d.change, 350);
  assert.deepEqual(d.items.map(i => [i.key, i.change]), [['P1', 300], ['P2', 100], ['P3', -50]]);
  assert.ok(Math.abs(d.items[0].contribution - 300 / 350) < 1e-9);
  assert.deepEqual(fiscalQuarterOf('2026-04-01'), { fy: 2026, q: 1, key: '2026-Q1', label: 'FY 2026–27 Q1' });
  assert.equal(fiscalQuarterOf('2027-03-31').key, '2026-Q4');
  assert.equal(fiscalQuarterOf('2026-12-31').key, '2026-Q3');
  assert.deepEqual(quarterMonths(2026, 4), ['2027-01', '2027-02', '2027-03']);
  assert.deepEqual(monthlyTotals([line({ tranDate: '2026-05-02' }), line({ tranDate: '2026-07-02' })], ['2026-05', '2026-06', '2026-07'], new Set(['2026-05', '2026-06'])), [100, 0, null]);
  assert.deepEqual(monthsSpanned([line({ tranDate: '2026-07-02' }), line({ tranDate: '2026-05-02' })]), ['2026-05', '2026-06', '2026-07']);
  const impact = exceptionImpact(['B1', 'C1', 'B1'], [...bill, credit, bill[0]]);
  assert.deepEqual([impact.lines, impact.cad, impact.accounts], [2, 260, ['7104']]);
});

// ---------- workbook ----------
test('xlsx round trip: inline strings, numbers, sheet names; ZIP stored and deflated', async () => {
  const bytes = await writeXlsx([
    { name: 'Summary', rows: [['Group', 'FY27 Budget'], ['Licences', 1000], ['=cmd', null]] },
    { name: 'Line Analysis', rows: [['A & B <c>', 2.5, true === true ? 'x' : null]] }
  ]);
  const sheets = await readXlsx(bytes.buffer);
  assert.deepEqual(sheets.map(s => s.name), ['Summary', 'Line Analysis']);
  assert.deepEqual(sheets[0].rows, [['Group', 'FY27 Budget'], ['Licences', 1000], ['=cmd']]);   // text stays text, never a formula
  assert.deepEqual(sheets[1].rows, [['A & B <c>', 2.5, 'x']]);
  const deflated = await zip([{ name: 'a.txt', data: 'hello hello hello hello' }], { deflate: true });
  const files = await unzip(deflated.buffer);
  assert.equal(new TextDecoder().decode(files.get('a.txt')), 'hello hello hello hello');
  await assert.rejects(readXlsx(new Uint8Array([1, 2, 3]).buffer), /Not an .xlsx/);
});

test('sheet XML: shared strings, rich text, merged cells, booleans and gaps', () => {
  const shared = parseSharedStrings('<sst><si><t>Group</t></si><si><r><t>Soft</t></r><r><t xml:space="preserve">ware</t></r><rPh><t>x</t></rPh></si><si><t>A&amp;B</t></si></sst>');
  assert.deepEqual(shared, ['Group', 'Software', 'A&B']);
  const rows = parseSheet('<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="B3"><v>12.5</v></c><c r="C3" t="b"><v>1</v></c><c r="D3" t="str"><v>x&lt;y</v></c><c r="E3" t="e"><v>#REF!</v></c></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells>', shared);
  assert.deepEqual(rows, [['Group', 'Group', 'Software'], [], [null, 12.5, true, 'x<y', null]]);
  assert.equal(colIndex('AA10'), 26);
});

test('budget structure: headers, FY tags, measures, subtotals and consistency checks', () => {
  assert.equal(fiscalTag('FY27 Budget'), 27);
  assert.equal(fiscalTag('FY 2026-27 Outlook'), 27);
  assert.equal(fiscalTag('2027/28 Proposed'), 28);
  assert.equal(fiscalTag('Notes'), null);
  assert.deepEqual(['FY27 Variance', 'Outlook FY27', 'YTD Actual', 'FY28 Proposed Budget', 'Vendor'].map(measureOf), ['variance', 'outlook', 'actual', 'budget', null]);
  const lineRows = [
    ['Synthetic IT review', null, null, null, null, null],
    [],
    ['Group', 'License / Activity', 'Vendor', 'GL Account', 'FY27 Budget', 'FY27 Outlook', 'FY28 Budget'],
    ['Licences', 'Suite A', 'Vendor One', '7104 Syn Licences', 100, 90, 120],
    [null, 'Suite B', 'Vendor Two', '7104', 50, 60, 55],
    ['Total Licences', null, null, null, 150, 150, 175],
    ['Services', 'Helpdesk', 'Vendor Three', null, 30, 30, 35]
  ];
  const mapping = detectColumns(lineRows);
  assert.equal(mapping.headerRow, 2);
  assert.deepEqual(mapping.columns.map(c => c.role ?? `${c.measure}:${c.fy}`), ['group', 'item', 'vendor', 'account', 'budget:27', 'outlook:27', 'budget:28']);
  const { lines, subtotals } = extractLines(lineRows, mapping, 'Line Analysis');
  assert.deepEqual(lines.map(l => [l.group, l.item, l.account, l.values['budget:27']]), [['Licences', 'Suite A', '7104', 100], ['Licences', 'Suite B', '7104', 50], ['Services', 'Helpdesk', null, 30]]);
  assert.equal(subtotals.length, 1);   // never summed with the lines
  const summaryRows = [['Group', 'FY27 Budget', 'FY28 Budget'], ['Licences', 150, 180], ['Services', 30, 35]];
  const ref = budgetReference({ fileName: 'synthetic.xlsx', sheets: [{ name: 'Summary', rows: summaryRows }, { name: 'Line Analysis', rows: lineRows }], mappings: { Summary: detectColumns(summaryRows), 'Line Analysis': mapping } });
  assert.deepEqual(ref.groups.map(g => [g.group, g.totals['budget:27'], g.items.length]), [['Licences', 150, 2], ['Services', 30, 1]]);
  const diff = ref.checks.find(c => c.group === 'Licences' && c.measure === 'budget:28');
  assert.deepEqual([diff.stated, diff.fromLines, diff.difference], [180, 175, -5]);
  assert.equal(ref.checks.find(c => c.group === 'Services' && c.measure === 'budget:27').difference, 0);
  assert.equal(detectColumns([['just', 'text'], [1, 2]]), null);
});

test('time keys shift one year for like-for-like comparison; data-quality dimensions', () => {
  assert.equal(priorKey('month', '2026-04'), '2025-04');
  assert.equal(priorKey('quarter', '2026-Q3'), '2025-Q3');
  assert.equal(priorKey('year', '2026'), '2025');
  assert.equal(priorKey('transaction', 'T1'), null);
  assert.equal(priorKey('vendor', 'Vendor A'), 'Vendor A');
  assert.equal(dimensionKey('quarter', line({ tranDate: '2027-01-15' }), {}), '2026-Q4');
  assert.equal(dimensionKey('year', line({ tranDate: '2026-03-31' }), {}), '2025');
  const quarters = breakdown([line({ tranDate: '2026-04-02' })], 'quarter', {});
  assert.equal(quarters.items[0].label, 'FY 2026–27 Q1');
  assert.deepEqual(missingFields(line({ project: null, cadAmount: null, baseCurrency: 'USD' }), { headers: new Map() }), ['cost centre', 'project', 'location', 'CAD equivalent', 'vendor']);
  assert.equal(dimensionKey('mapping', line({ accountName: 'Expense : Office : Moved' }), {}), 'Unmatched: outside the scope root');
  assert.equal(dimensionKey('mapping', line(), {}), 'Verified under the scope root');
  assert.equal(dimensionKey('mapping', line({ accountNumber: '6100' }), {}), 'Not a natural account in scope');
  const cache = new WeakMap(), row = line();
  assert.equal(productOf(row, { productCache: cache }), productOf(row, { productCache: cache }));   // cached per line
});

test('workbook: forced header row and explicitly chosen sheets', () => {
  const rows = [['Notes', 'Vendor'], ['Item', 'FY27 Budget'], ['Suite', 10]];
  assert.equal(detectColumns(rows, { headerRow: 1 }).headerRow, 1);
  const mapping = detectColumns(rows, { headerRow: 1 });
  const ref = budgetReference({ fileName: 'x.xlsx', sheets: [{ name: 'Plan B', rows }], mappings: { 'Plan B': mapping }, lineSheetName: 'Plan B' });
  assert.equal(ref.lineSheet, 'Plan B');
  assert.deepEqual(ref.lines.map(l => [l.item, l.values['budget:27']]), [['Suite', 10]]);
  assert.equal(ref.summarySheet, null);
});

test('netted-out amounts are a true zero and escaped account names are readable', () => {
  const rows = [line({ amount: 0.1, cadAmount: 0.1 }), line({ amount: 0.2, cadAmount: 0.2 }), line({ amount: -0.3, cadAmount: 0.3 })];
  const t = totals(rows);
  assert.equal(Object.is(t.cad, -0), false);
  assert.equal(t.cad, 0);
  assert.equal(Object.is(round2(-0.001), -0), false);
  assert.equal(round2(1.005 + 2.004), 3.01);
  assert.equal(decodeEntities('Hardware &amp; Software &lt; $5k &#39;A&#x27; &unknown;'), "Hardware & Software < $5k 'A' &unknown;");
  const [a, b] = readableLines([{ accountName: 'IT &lt; $5k' }, { accountName: 'Plain' }]);
  assert.equal(a.accountName, 'IT < $5k');
  assert.equal(b.accountName, 'Plain');
});
