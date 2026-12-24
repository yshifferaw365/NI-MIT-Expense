// Administration → Financial Configuration status indicator (optional pilot, disabled by default). Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pilotIndicator } from '../public/it/finconfig.mjs';

const pilot = (status, extra = {}) => ({ mode: 'pilot', status, reason: null, settings: {}, users: null, twoPersonReady: null, lastChangeAt: null, ...extra });
const rule = (id, status, verified = true) => ({ id, status, verified });

test('the indicator is hidden before connecting and shows Off by default', () => {
  assert.equal(pilotIndicator(null, null), null);
  const off = pilotIndicator({ financeConfig: false, financeConfigStatus: 'disabled' }, null);
  assert.deepEqual([off.state, off.label, off.tone, off.title], ['disabled', 'Off', 'na', 'Disabled (default)']);
  assert.match(off.text, /No Finance-confirmed mapping is recorded or applied/);
  // A server without the status field: the boolean alone still says disabled.
  assert.equal(pilotIndicator({ financeConfig: false }, null).state, 'disabled');
  assert.equal(pilotIndicator({ financeConfig: false }, { configured: false, pilot: pilot('disabled') }).label, 'Off');
});

test('incomplete or invalid settings, a log being read, a log that does not verify, an unreadable status', () => {
  const bad = pilotIndicator({ financeConfig: false, financeConfigStatus: 'misconfigured' }, { pilot: pilot('misconfigured', { reason: 'Financial Configuration is incomplete on this server (missing X).' }) });
  assert.deepEqual([bad.state, bad.label, bad.tone], ['misconfigured', 'Check', 'warning']);
  assert.match(bad.text, /^Financial Configuration is incomplete on this server \(missing X\)\. Budgets follow/);
  assert.equal(pilotIndicator({ financeConfig: false, financeConfigStatus: 'misconfigured' }, null).state, 'misconfigured');
  assert.equal(pilotIndicator({ financeConfig: true, financeConfigStatus: 'enabled' }, { loading: true }).state, 'checking');
  const blocked = pilotIndicator({ financeConfig: true }, { configured: true, pilot: pilot('blocked'), rules: [rule('BOM-0001', 'approved', false)] });
  assert.deepEqual([blocked.state, blocked.label, blocked.tone, blocked.approved], ['blocked', 'Blocked', 'critical', 0]);
  assert.match(blocked.text, /No Finance-confirmed mapping is applied/);
  const unknown = pilotIndicator({ financeConfig: true }, { error: 'HTTP 500' });
  assert.deepEqual([unknown.state, unknown.label], ['unknown', 'Check']);
  assert.match(unknown.text, /HTTP 500.*entity filter, budgets show N\/A/);
});

test('active: counts approved (applied) and pending mappings; flags a setup where nobody can approve another’s proposal', () => {
  const rules = [rule('BOM-0001', 'approved'), rule('BOM-0002', 'draft'), rule('BOM-0003', 'revoked'), rule('BOM-0004', 'approved')];
  const on = pilotIndicator({ financeConfig: true }, { configured: true, pilot: pilot('active', { twoPersonReady: true }), rules });
  assert.deepEqual([on.state, on.label, on.tone, on.approved, on.pending], ['active', 'Pilot', 'info', 2, 1]);
  assert.match(on.text, /^2 approved mappings applied · 1 awaiting approval \(not applied\)\. Only mappings approved by a second person are applied\.$/);
  const solo = pilotIndicator({ financeConfig: true }, { configured: true, pilot: pilot('active', { twoPersonReady: false }), rules: [] });
  assert.deepEqual([solo.state, solo.label, solo.tone], ['not-ready', 'Pilot', 'warning']);
  assert.match(solo.text, /four-eyes rule needs two Finance users/);
});
