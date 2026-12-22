import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const js = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');

test('executive dashboard preserves every required live-data control', () => {
  const ids = [
    'controls', 'token', 'recordType', 'fromDate', 'toDate', 'loadSize', 'load', 'more',
    'status', 'source', 'kpiLines', 'kpiExpenses', 'kpiBills', 'kpiAccounts', 'kpiSubsidiaries',
    'currencyTotals', 'accountsChart', 'trendChart', 'trendSub', 'vendorsChart',
    'subsidiariesChart', 'recordCount', 'search', 'account', 'subsidiary', 'currency',
    'expensesOnly', 'rows'
  ];
  for (const id of ids) {
    assert.match(html, new RegExp('\\bid="' + id + '"'), 'Missing source-bound HTML element: ' + id);
    assert.equal((html.match(new RegExp('\\bid="' + id + '"', 'g')) ?? []).length, 1,
      'Duplicate source-bound HTML element: ' + id);
  }
});

test('executive summary and management attention use loaded middleware summary', () => {
  for (const id of ['executiveSummary', 'managementAttention']) assert.ok(html.includes('id="' + id + '"'));
  assert.match(js, /function updateExecutivePanels\(summary\)/);
  assert.match(js, /updateExecutivePanels\(summary\)/);
  assert.match(html, /IM\/IT-specific spending/);
});

test('sidebar links target existing sections and never invent unavailable pages', () => {
  const anchors = ['overview', 'report-settings', 'expense-summary', 'trends', 'transactions'];
  for (const anchor of anchors) {
    assert.ok(html.includes('href="#' + anchor + '"'));
    assert.ok(html.includes('id="' + anchor + '"'));
  }
});

test('style-only revision does not add external scripts or demo data', () => {
  assert.match(html, /type="module" src="\/app\.js"/);
  assert.doesNotMatch(html, /<script[^>]+src="https?:/);
  assert.ok(!html.includes('localStorage'));
  assert.match(html, /No demo records/);
});
