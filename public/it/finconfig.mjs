// Administration → Financial Configuration: Finance-confirmed budget ownership mappings, an optional pilot that is
// disabled by default (nothing is recorded or applied until the server operator sets it up).
//
// Everyone with the dashboard token sees the mappings, their approvals, the reconciliation with the consolidated
// NetSuite budget and the change history. Changing them needs a Finance user's personal token (kept in this tab's
// memory only) and the role for the action: editors propose and withdraw, approvers approve, reject and revoke, and
// nobody approves their own proposal (enforced by the server). Only approved mappings are applied to the budget.
// Nothing here writes to NetSuite or the middleware.
import { MAPPING_STATUS, accountText, allocationText, appliedMappings, financeOwnership, reconciliationRows } from './ownership.mjs';
import { formatDate } from './model.mjs';
import { cad, chip, dataTable, dateTime, downloadCsv, el, icon } from './ui.mjs';

// The page's own state, kept between redraws (the dashboard redraws while data loads).
const page = { form: blankForm(), action: null, message: null, error: null, busy: false, tokenError: null };
function blankForm() { return { holder: '', account: '*', target: '', basis: 'share', value: '', note: '', supersedes: null }; }

const STATUS_TONE = { approved: 'ok', draft: 'warning', rejected: 'na', withdrawn: 'na', revoked: 'na', superseded: 'na' };
const ACTION_LABEL = { approve: 'Approve', reject: 'Reject', withdraw: 'Withdraw', revoke: 'Revoke' };
const day = iso => (iso ? formatDate(iso.slice(0, 10)) : '—');
const round2 = x => Math.round(x * 100) / 100;

/** Budget lines of the selected fiscal year on the scope's natural accounts, each with its account. */
function scopeLines(data) {
  const b = data.budget;
  if (b?.state !== 'ok' || !Array.isArray(b.rows)) return { all: [], lines: [], accountOf: () => null };
  const byId = new Map(data.accounts.map(a => [String(a.id), a]));
  const byNumber = new Map(data.accounts.filter(a => a.number).map(a => [String(a.number), a]));
  const accountOf = r => (r.accountId ? byId.get(String(r.accountId)) : byNumber.get(String(r.accountNumber))) ?? null;
  const seen = new Set();
  const all = b.rows.filter(r => !r.lineId || (!seen.has(r.lineId) && seen.add(r.lineId)));
  const lines = all.filter(r => r.to >= data.fy.from && r.from <= data.fy.to);
  return { all, lines, accountOf };
}

const PILOT_DOC = 'docs/financial-configuration-pilot.md';
/**
 * The pilot's configuration status for Administration (the sidebar indicator and the status card), from the
 * approval-log read when there is one, otherwise from /api/meta. state: disabled (the default), misconfigured,
 * checking, active, not-ready (active, but no proposal can be approved: the four-eyes rule needs a second person),
 * blocked (the log does not verify) or unknown (the status could not be read). Null before connecting.
 */
export function pilotIndicator(meta, o) {
  if (!meta) return null;
  const p = o?.pilot ?? null;
  const rules = o?.rules ?? [];
  const approved = rules.filter(r => r.status === 'approved' && r.verified !== false).length;
  const pending = rules.filter(r => r.status === 'draft').length;
  const state = p ? (p.status === 'active' && p.twoPersonReady === false ? 'not-ready' : p.status)
    : o?.error ? 'unknown'
      : meta.financeConfig || meta.financeConfigStatus === 'enabled' ? 'checking'
        : meta.financeConfigStatus === 'misconfigured' ? 'misconfigured' : 'disabled';
  const applied = `${approved} approved mapping${approved === 1 ? '' : 's'} applied · ${pending} awaiting approval (not applied).`;
  const entityNa = 'With an entity filter, budgets show N/A until this is resolved; All subsidiaries is unaffected.';
  const info = {
    disabled: { label: 'Off', tone: 'na', title: 'Disabled (default)', text: 'The optional pilot is disabled on this server, as it is by default. No Finance-confirmed mapping is recorded or applied: budgets follow the NetSuite budget lines as held and the NetSuite-derived attribution.' },
    misconfigured: { label: 'Check', tone: 'warning', title: 'Not active: settings incomplete or not valid', text: `${p?.reason ?? 'The pilot settings on this server are incomplete or not valid.'} Budgets follow the NetSuite budget lines as held until the server operator corrects the settings.` },
    checking: { label: '…', tone: 'na', title: 'Checking the approval log', text: 'Reading and verifying the approval log. Entity budgets show Loading until it is verified.' },
    unknown: { label: 'Check', tone: 'warning', title: 'Status could not be read', text: `The Financial Configuration status could not be read (${o?.error}). ${entityNa}` },
    active: { label: 'Pilot', tone: 'info', title: 'Pilot active', text: `${applied} Only mappings approved by a second person are applied.` },
    'not-ready': { label: 'Pilot', tone: 'warning', title: 'Pilot active: approvals need a second person', text: `${applied} No proposal can be approved yet: the four-eyes rule needs two Finance users, one of them an approver, and the settings list only one person who can approve someone else’s proposal.` },
    blocked: { label: 'Blocked', tone: 'critical', title: 'Blocked: the approval log does not verify', text: `No Finance-confirmed mapping is applied and no change is accepted until the server operator restores the approval log. ${entityNa}` }
  }[state];
  return { state, ...info, approved, pending };
}

/** Administration status of the pilot: what is in force, whether approvals can happen, and what replaces the pilot. */
function statusCard(o, ind) {
  const p = o.pilot ?? null;
  const users = p?.users;
  const approval = users
    ? `${p.twoPersonReady ? 'Ready' : 'Not ready'}: ${users.total} Finance user${users.total === 1 ? '' : 's'} (${users.editors} editor${users.editors === 1 ? '' : 's'}, ${users.approvers} approver${users.approvers === 1 ? '' : 's'}). A Finance editor or approver proposes; a different approver approves, with a Finance reference.`
    : 'Two-person approval whenever the pilot is enabled: a Finance editor or approver proposes; a different approver approves, with a Finance reference.';
  const log = ind.state === 'checking' ? 'Being read and verified…' : !o.configured ? 'Not in use.'
    : o.integrity?.ok ? `Verified (${o.integrity.entries} entr${o.integrity.entries === 1 ? 'y' : 'ies'}${p?.lastChangeAt ? `; last change ${dateTime(p.lastChangeAt)}` : ''}). Every proposal, approval, rejection, withdrawal and revocation is kept, signed, in order.`
      : o.integrity ? 'Does not verify: no mapping applied and no change accepted.' : '—';
  const settings = p?.settings ? Object.entries(p.settings).map(([k, v]) => `${k}: ${v ? 'set' : 'not set'}`).join(' · ') : '—';
  const rows = [
    ['Status', el('span', {}, chip(ind.tone, ind.label), el('span', { text: ` ${ind.title}` }))],
    ['Budget figures', ind.text],
    ['Approval', approval],
    ['Approval log', log],
    ['Pilot settings', `${settings} (values are never shown). Removing a setting disables the pilot again.`],
    ['Sign-in', 'Pilot: personal Finance tokens checked by this server; viewing needs only the dashboard passphrase. Planned: Microsoft Entra ID single sign-on, with Finance editor and approver app roles.'],
    ['Storage', 'Pilot: a signed, append-only approval log on this dashboard server, outside the repository, holding mapping rules and approvals only. Planned: secure Azure storage, with the signing key in Azure Key Vault.'],
    ['NetSuite data', 'Read-only: GET requests through the NI middleware. Transactions and budget lines are processed in memory (this browser tab and the dashboard server’s memory cache) and are never written to disk or to the approval log.'],
    ['Migration plan', `${PILOT_DOC} in the repository.`]
  ];
  return el('section', { class: 'card', id: 'fc-status', 'data-state': ind.state, 'aria-label': 'Financial Configuration status' },
    el('h3', { class: 'card-title' }, el('span', { text: 'Configuration status ' }), chip('info', 'Optional pilot')),
    el('dl', { class: 'facts' }, ...rows.flatMap(([k, v]) => [el('dt', { text: k }), typeof v === 'string' ? el('dd', { text: v }) : el('dd', {}, v)])));
}

export function renderFinConfig(root, ctx) {
  const o = ctx.ownership() ?? { loading: true };
  const ind = ctx.financeStatus();
  const user = ctx.financeUser();
  const data = ctx.financeData();
  const active = document.activeElement && root.contains(document.activeElement) ? document.activeElement.id : null;
  const rules = o.rules ?? [];
  const sl = scopeLines(data);
  const can = role => Boolean(user?.roles?.includes(role));
  const canPropose = can('editor') || can('approver');

  const nodes = [ind ? statusCard(o, ind) : null, intro(o, rules)].filter(Boolean);
  if (o.loading && !o.rules) nodes.push(el('p', { class: 'card empty', text: 'Reading the Finance-confirmed budget ownership mappings…' }));
  else if (o.error) nodes.push(el('section', { class: 'card', role: 'alert' }, el('h3', { class: 'card-title', text: 'Mappings could not be read' }), el('p', { text: o.error })));
  else if (!o.configured) nodes.push(setupCard(o));
  else {
    if (o.integrity && !o.integrity.ok) nodes.push(el('section', { class: 'card', id: 'fc-integrity', role: 'alert' }, chip('critical', '▲ Approval log does not verify'), el('p', { text: o.integrity.error })));
    nodes.push(signInCard(ctx, user));
    if (page.action) nodes.push(actionCard(ctx, rules.find(r => r.id === page.action.id), page.action.kind));
    if (canPropose && o.integrity?.ok !== false) nodes.push(formCard(ctx, data, sl, rules));
  }
  if (page.message) nodes.push(el('p', { class: 'card', role: 'status', id: 'fc-message' }, chip('ok', '✓'), el('span', { text: ' ' + page.message })));
  if (page.error) nodes.push(el('p', { class: 'card', role: 'alert', id: 'fc-error' }, chip('critical', '▲ Not saved'), el('span', { text: ' ' + page.error })));
  nodes.push(mappingsCard(ctx, rules, user));
  if (o.configured) nodes.push(reconciliationCard(data, sl, rules));
  nodes.push(netsuiteCard(data));
  if (o.configured) nodes.push(historyCard(ctx, o.history ?? []));
  root.replaceChildren(el('div', { class: 'stack', id: 'finconfig' }, ...nodes));
  if (active) {
    const node = root.querySelector('#' + CSS.escape(active));
    if (node) { node.focus(); try { node.setSelectionRange?.(node.value.length, node.value.length); } catch { /* not a text field */ } }
  }
}

function intro(o, rules) {
  const approved = rules.filter(r => r.status === 'approved').length, drafts = rules.filter(r => r.status === 'draft').length;
  return el('section', { class: 'card', id: 'fc-intro' },
    el('h3', { class: 'card-title' }, icon('info', 16), el('span', { text: ' Budget ownership mapping' })),
    el('p', { text: 'NetSuite can hold an approved budget at one entity (for example headquarters) while the spending it covers posts at another. A Finance-confirmed mapping states, for one fiscal year, which share or amount of the budget held at one entity, on one natural account or on every natural account in scope, belongs to another entity. Budget, Budget Available and Budget Available % of that entity are then calculated from it, and the holder keeps the rest.' }),
    el('ul', { class: 'bullets' },
      el('li', { text: 'Finance-confirmed: an approved mapping recorded here (approver, approval date, reference). It takes precedence over the NetSuite-derived mapping for the budget lines it covers; no line is counted twice.' }),
      el('li', { text: 'NetSuite-derived: what the budget lines and their dimensions show without a mapping (the entity’s own budget lines, or lines attributed by department, cost centre, location or project).' }),
      el('li', { text: 'Only approved mappings are applied. A proposal stays inactive until a Finance approver other than its author approves it. Allocations are reconciled with the consolidated NetSuite budget: if they exceed it, or match no budget line, they are not applied (N/A, never zero).' }),
      el('li', { text: 'Nothing here changes NetSuite or the middleware (read-only). The mappings and their history are kept by the dashboard server in a signed, append-only approval log outside the repository.' })),
    o.configured ? el('p', { class: 'caption', text: `${approved} approved mapping(s) applied · ${drafts} awaiting approval · approval log ${o.integrity?.ok === false ? 'does NOT verify' : `verified (${o.integrity?.entries ?? 0} entries)`}` }) : null);
}

function setupCard(o) {
  return el('section', { class: 'card', id: 'fc-setup' },
    el('h3', { class: 'card-title', text: o.pilot?.status === 'misconfigured' ? 'Pilot settings to correct' : 'How to enable the pilot' }),
    el('p', { text: o.reason ?? 'Financial Configuration is not set up.' }),
    el('p', { class: 'muted', text: 'Until it is enabled, no Finance-confirmed mapping can be recorded or applied, and budgets follow the NetSuite budget lines as held. To run the pilot, the server operator sets three private settings (Codespace secrets), then restarts the dashboard:' }),
    el('ol', { class: 'bullets' },
      el('li', { text: 'BUDGET_OWNERSHIP_LOG: an absolute path outside the repository for the approval log (the server refuses a path inside it).' }),
      el('li', { text: 'BUDGET_OWNERSHIP_LOG_KEY: a random key of at least 32 characters (npm run finance-user -- --log-key).' }),
      el('li', { text: 'FINANCE_CONFIG_USERS: one entry per authorised Finance user, made with npm run finance-user -- --name "Full Name" --role editor|approver|editor+approver. Each person keeps their own token; the secret holds its hash only. At least one approver is needed; two are needed to approve each other’s proposals.' })));
}

function signInCard(ctx, user) {
  if (user) {
    return el('section', { class: 'card', id: 'fc-user' },
      el('p', {}, chip('info', 'Signed in'), el('span', { text: ` ${user.name} · ${user.roles.map(r => (r === 'approver' ? 'Finance approver' : 'Finance editor')).join(' and ')}` }), el('span', { text: ' ' }),
        el('button', { type: 'button', class: 'btn ghost small', id: 'fc-signout', text: 'Sign out', onclick: () => { page.action = null; page.message = null; ctx.financeSignOut(); } })),
      el('p', { class: 'caption', text: 'Your personal Finance token is kept in this tab’s memory only and sent with each change; closing the tab signs you out.' }));
  }
  const input = el('input', { type: 'password', class: 'input', id: 'fc-token', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Personal Finance token', placeholder: 'Personal Finance token' });
  const submit = async event => {
    event.preventDefault();
    const token = input.value.trim();
    if (!token) { page.tokenError = 'Enter your personal Finance token.'; ctx.rerender(); return; }
    try { const u = await ctx.financeSignIn(token); page.tokenError = null; page.message = `Signed in as ${u.name}.`; page.error = null; ctx.rerender(); } catch (error) { page.tokenError = error.message; ctx.rerender(); }
  };
  return el('section', { class: 'card', id: 'fc-signin' },
    el('h3', { class: 'card-title', text: 'Finance users: sign in to propose or approve' }),
    el('form', { class: 'row', onsubmit: submit, style: 'grid-template-columns:minmax(0,420px) auto;align-items:center' }, input, el('button', { type: 'submit', class: 'btn', id: 'fc-signin-submit', text: 'Sign in' })),
    page.tokenError ? el('p', { class: 'caption', role: 'alert', id: 'fc-token-error', text: page.tokenError }) : null,
    el('p', { class: 'caption', text: 'Viewing needs no Finance token. Editors propose mappings; approvers approve, reject and revoke them. The server checks every action against your role.' }));
}

/** The preview of a proposal against the NetSuite budget of the fiscal year (the server checks shares; amounts are reconciled here and wherever applied). */
function preview(data, sl, rules, f) {
  if (!f.holder) return 'Choose the entity that holds the budget.';
  const lines = sl.lines.filter(l => l.subsidiary === f.holder && sl.accountOf(l) && l.from >= data.fy.from && l.to <= data.fy.to && (f.account === '*' || String(sl.accountOf(l).id) === f.account));
  if (!lines.length) return `“${f.holder}” holds no budget line ${f.account === '*' ? 'in scope' : 'on this natural account'} for ${data.fy.label} in NetSuite: the mapping could not be reconciled and would not be applied.`;
  const budget = round2(lines.reduce((t, l) => t + l.cad, 0));
  const value = Number(f.value);
  const amount = Number.isFinite(value) && value > 0 ? (f.basis === 'share' ? round2(budget * value / 100) : value) : null;
  const sameKey = r => r.status === 'approved' && r.holder === f.holder && r.fiscalYear.from === data.fy.from && r.id !== f.supersedes && (r.account.id === '*' || f.account === '*' || r.account.id === f.account);
  const others = rules.filter(sameKey);
  const already = f.account === '*' ? null : round2(others.reduce((t, r) => t + (r.basis === 'share' ? budget * r.value / 100 : r.value), 0));
  const parts = [`NetSuite budget held at “${f.holder}” for ${data.fy.label} ${f.account === '*' ? 'on the natural accounts in scope' : 'on this natural account'}: ${cad(budget)} (${lines.length} line${lines.length === 1 ? '' : 's'}).`];
  if (amount !== null) parts.push(`This mapping: ${cad(amount)} to “${f.target || '…'}”.`);
  if (already !== null) parts.push(`Already approved on it: ${cad(already)}${others.length ? ` (${others.map(r => r.id).join(', ')})` : ''}.`);
  if (amount !== null && already !== null) {
    const after = round2(budget - already - amount);
    parts.push(after < -0.005 ? `▲ The allocations would exceed the budget by ${cad(-after)}: not applied until corrected.` : `Retained at “${f.holder}” after it: ${cad(after)}.`);
  }
  const own = f.target && sl.all.some(l => l.subsidiary === f.target && sl.accountOf(l) && l.from >= data.fy.from && l.to <= data.fy.to && (f.account === '*' || String(sl.accountOf(l).id) === f.account));
  if (own) parts.push(`▲ “${f.target}” holds budget lines of its own here: the two would not be added (possible duplicate).`);
  return parts.join(' ');
}

function formCard(ctx, data, sl, rules) {
  const f = page.form;
  const holders = [...new Set(sl.lines.filter(l => sl.accountOf(l)).map(l => l.subsidiary).filter(Boolean))].sort();
  const heldAccounts = data.accounts.filter(a => !f.holder || sl.lines.some(l => l.subsidiary === f.holder && sl.accountOf(l) === a));
  const targets = data.entities.filter(e => e !== f.holder);
  const out = el('p', { class: 'caption', id: 'fc-preview', role: 'status', 'aria-live': 'polite', text: preview(data, sl, rules, f) });
  const update = (key, redraw = false) => e => { f[key] = e.target.value; if (redraw) ctx.rerender(); else out.textContent = preview(data, sl, rules, f); };
  const select = (id, label, key, options, redraw) => el('label', { class: 'scope-field' }, el('span', { text: label }),
    el('select', { class: 'input', id, onchange: update(key, redraw) }, ...options.map(([v, t]) => el('option', { value: v, text: t, selected: v === f[key] }))));
  const submit = async event => {
    event.preventDefault();
    if (page.busy) return;
    const account = f.account === '*' ? { id: '*' } : (() => { const a = data.accounts.find(x => String(x.id) === f.account); return { id: String(a.id), number: a.number ?? null, name: (a.label ?? '').replace(/^\d+\s·\s/, '') || null }; })();
    page.busy = true;
    try {
      const rule = await ctx.financeChange('/api/finance-config/budget-ownership/proposals', { fiscalYear: { from: data.fy.from }, holder: f.holder, target: f.target, account, basis: f.basis, value: Number(f.value), note: f.note || null, supersedes: f.supersedes });
      page.message = `${rule.id} proposed: it is not applied until another Finance approver approves it.`;
      page.error = null;
      page.form = blankForm();
    } catch (error) { page.error = error.message; page.message = null; } finally { page.busy = false; }
    ctx.rerender();
  };
  const noBudget = data.budget?.state !== 'ok';
  return el('section', { class: 'card', id: 'fc-form' },
    el('h3', { class: 'card-title', text: f.supersedes ? `Revise ${f.supersedes} (the revision replaces it once approved)` : `Propose a mapping for ${data.fy.label}` }),
    el('p', { class: 'caption', text: `Fiscal year: ${data.fy.label} (${formatDate(data.fy.from)} – ${formatDate(data.fy.to)}); choose another year in the filter bar. Entities and natural accounts come from the NetSuite budget lines and GL lines already read.` }),
    noBudget ? el('p', { class: 'caption', role: 'note', text: `The NetSuite budget lines of ${data.fy.label} are not available (${data.budget?.state === 'loading' ? 'still loading' : data.budget?.error ?? 'not read'}), so there is no budget to map yet.` }) : null,
    el('form', { onsubmit: submit, id: 'fc-proposal' },
      el('div', { class: 'row', style: 'grid-template-columns:repeat(auto-fit,minmax(200px,1fr))' },
        select('fc-holder', 'Budget held at', 'holder', [['', 'Choose…'], ...holders.map(h => [h, h])], true),
        select('fc-account', 'Natural account', 'account', [['*', 'Every natural account in scope'], ...heldAccounts.map(a => [String(a.id), a.label ?? accountText(a)])], false),
        select('fc-target', 'Belongs to entity', 'target', [['', 'Choose…'], ...targets.map(t => [t, t])], false),
        select('fc-basis', 'Allocation', 'basis', [['share', 'Share of the held budget (%)'], ['amount', 'Amount (CAD)']], false),
        el('label', { class: 'scope-field' }, el('span', { text: f.basis === 'share' ? 'Share (%)' : 'Amount (CAD)' }),
          el('input', { class: 'input', id: 'fc-value', type: 'number', min: '0', step: 'any', inputmode: 'decimal', value: f.value, required: true, oninput: update('value') }))),
      el('label', { class: 'scope-field', style: 'display:block;margin-top:10px' }, el('span', { text: 'Justification (optional, shown in the history)' }),
        el('textarea', { class: 'input', id: 'fc-note', rows: '2', maxlength: '500', style: 'width:100%', oninput: update('note') }, f.note)),
      out,
      el('div', { class: 'filter-actions', style: 'margin-top:10px' },
        el('button', { type: 'submit', class: 'btn', id: 'fc-submit', disabled: noBudget || page.busy, text: 'Submit for approval' }),
        f.supersedes ? el('button', { type: 'button', class: 'btn ghost', text: 'Cancel revision', onclick: () => { page.form = blankForm(); ctx.rerender(); } }) : null)));
}

function actionCard(ctx, rule, kind) {
  if (!rule) { page.action = null; return null; }
  const needsRef = kind === 'approve' || kind === 'revoke';
  const ref = el('input', { class: 'input', id: 'fc-action-reference', maxlength: '120', placeholder: 'Finance decision memo, ticket or minute reference', required: needsRef });
  const note = el('input', { class: 'input', id: 'fc-action-note', maxlength: '500', placeholder: kind === 'reject' ? 'Reason (required)' : 'Note (optional)', required: kind === 'reject' });
  const submit = async event => {
    event.preventDefault();
    if (page.busy) return;
    page.busy = true;
    try {
      const r = await ctx.financeChange(`/api/finance-config/budget-ownership/${rule.id}/${kind}`, { reference: ref.value || null, note: note.value || null });
      page.message = `${r.id} ${r.status}${r.status === 'approved' ? ': applied to the budget figures from now on' : ''}.`;
      page.error = null;
      page.action = null;
    } catch (error) { page.error = error.message; page.message = null; } finally { page.busy = false; }
    ctx.rerender();
  };
  return el('section', { class: 'card', id: 'fc-action' },
    el('h3', { class: 'card-title', text: `${ACTION_LABEL[kind]} ${rule.id}` }),
    el('p', { class: 'caption', text: mappingLine(rule) }),
    el('form', { onsubmit: submit, class: 'row', style: 'grid-template-columns:repeat(auto-fit,minmax(220px,1fr));align-items:end' },
      kind === 'withdraw' ? null : el('label', { class: 'scope-field' }, el('span', { text: needsRef ? 'Approval reference (required)' : 'Reference (optional)' }), ref),
      el('label', { class: 'scope-field' }, el('span', { text: kind === 'reject' ? 'Reason' : 'Note' }), note),
      el('div', { class: 'filter-actions' },
        el('button', { type: 'submit', class: 'btn', id: 'fc-action-confirm', text: `Confirm: ${ACTION_LABEL[kind].toLowerCase()}` }),
        el('button', { type: 'button', class: 'btn ghost', text: 'Cancel', onclick: () => { page.action = null; ctx.rerender(); } }))));
}

const mappingLine = r => `${r.fiscalYear.label} · held at “${r.holder}” · ${accountText(r.account)} → “${r.target}” · ${allocationText(r)}`;

function mappingsCard(ctx, rules, user) {
  const can = role => Boolean(user?.roles?.includes(role));
  const buttons = r => {
    const list = [];
    const open = kind => () => { page.action = { id: r.id, kind }; page.message = null; page.error = null; ctx.rerender(); };
    if (r.status === 'draft' && can('approver') && r.proposedBy !== user.name) list.push(['approve', open('approve')], ['reject', open('reject')]);
    if (r.status === 'draft' && r.proposedBy === user?.name) list.push(['withdraw', open('withdraw')]);
    if (r.status === 'approved' && can('approver')) list.push(['revoke', open('revoke')]);
    if (r.status === 'approved' && (can('editor') || can('approver'))) list.push(['revise', () => {
      page.form = { holder: r.holder, account: r.account.id === '*' ? '*' : String(r.account.id), target: r.target, basis: r.basis, value: String(r.value), note: '', supersedes: r.id };
      page.message = null; page.error = null; ctx.rerender();
    }]);
    return list.length ? { node: el('span', { class: 'filter-actions' }, ...list.map(([k, fn]) => el('button', { type: 'button', class: 'btn ghost small', 'data-action': k, 'data-mapping': r.id, text: k === 'revise' ? 'Revise' : ACTION_LABEL[k], onclick: fn }))), text: '' } : '';
  };
  const headers = ['Mapping', 'Fiscal year', 'Held at', 'Natural account', 'Belongs to', 'Allocation', 'Status', 'Proposed', 'Approved / closed', 'Reference', 'Source', ''];
  const rows = [...rules].reverse().map(r => [
    r.id, r.fiscalYear.label, r.holder, accountText(r.account), r.target, allocationText(r),
    { node: chip(r.verified === false ? 'critical' : STATUS_TONE[r.status] ?? 'na', r.verified === false ? 'Unverified (not applied)' : MAPPING_STATUS[r.status] ?? r.status), text: MAPPING_STATUS[r.status] ?? r.status },
    `${r.proposedBy} · ${day(r.proposedAt)}`,
    r.approvedBy ? `${r.approvedBy} · ${day(r.approvedAt)}${r.closedBy ? ` · ${r.status} by ${r.closedBy} · ${day(r.closedAt)}` : ''}` : r.closedBy ? `${r.status} by ${r.closedBy} · ${day(r.closedAt)}` : '—',
    [r.reference, r.closeReference].filter(Boolean).join(' · ') || '—',
    'Finance-confirmed',
    buttons(r)
  ]);
  const csv = () => downloadCsv(`ni-mit-budget-ownership-mappings-${new Date().toISOString().slice(0, 10)}.csv`, headers.slice(0, -1), rows.map(r => r.slice(0, -1)));
  return el('section', { class: 'card', id: 'fc-mappings' },
    el('div', { class: 'panel-head' }, el('h3', { class: 'card-title', text: 'Budget ownership mappings' }),
      rows.length ? el('button', { type: 'button', class: 'tool', onclick: csv, 'aria-label': 'Export the mappings as CSV' }, icon('download', 14), el('span', { class: 'tool-label', text: 'Export' })) : null),
    rows.length ? dataTable({ headers, rows, caption: 'Budget ownership mappings' }) : el('p', { class: 'empty', text: 'No Finance-confirmed mapping has been recorded. Budgets follow the NetSuite budget lines (NetSuite-derived).' }),
    el('p', { class: 'caption', text: `${appliedMappings(rules).length} applied. Awaiting approval, rejected, withdrawn, revoked and superseded mappings are never applied.` }));
}

function reconciliationCard(data, sl, rules) {
  const title = el('h3', { class: 'card-title', text: `Reconciliation with the consolidated NetSuite budget · ${data.fy.label}` });
  if (data.budget?.state !== 'ok') return el('section', { class: 'card', id: 'fc-reconciliation' }, title, el('p', { class: 'empty', text: `N/A — the NetSuite budget lines of ${data.fy.label} are ${data.budget?.state === 'loading' ? 'still loading' : `not available${data.budget?.error ? ` (${data.budget.error})` : ''}`}.` }));
  const fo = financeOwnership({ all: sl.all, lines: sl.lines, accountOf: sl.accountOf, accounts: data.accounts, rules, source: data.budget });
  const rows = reconciliationRows(fo);
  if (!rows.length && !fo?.unmatched?.length) return el('section', { class: 'card', id: 'fc-reconciliation' }, title, el('p', { class: 'empty', text: `No approved mapping applies to the budget lines of ${data.fy.label}.` }));
  const statusChip = r => (r.status === 'ok' ? chip('ok', '✓ Reconciled') : r.status === 'over' ? chip('critical', '▲ Over-allocated (not applied)') : chip('warning', '◆ Not reconcilable (not applied)'));
  const table = dataTable({
    headers: ['Held at', 'Natural account', 'Version', 'Consolidated budget (NetSuite)', 'Approved allocations', 'Allocated', 'Retained at holder', 'Status'],
    numeric: [3, 5, 6],
    caption: 'Reconciliation of approved allocations with the consolidated budget',
    rows: [
      ...rows.map(r => [r.holder, r.account, r.version ?? '—', { text: cad(r.budget), value: r.budget }, r.allocations.map(a => `${a.id}: ${cad(a.amount)} → “${a.target}”${a.basis === 'share' ? ` (${a.value} %)` : ''}`).join('; '),
        { text: cad(r.allocated), value: r.allocated }, { text: cad(r.retained), value: r.retained, cls: r.retained < 0 ? 'negative' : '' }, { node: statusChip(r), text: r.status, title: r.problem ?? '' }]),
      ...(rows.length ? [[{ text: 'Total', cls: 'strong' }, '', '', { text: cad(round2(rows.reduce((t, r) => t + r.budget, 0))), cls: 'strong' }, '', { text: cad(round2(rows.reduce((t, r) => t + r.allocated, 0))), cls: 'strong' }, { text: cad(round2(rows.reduce((t, r) => t + r.retained, 0))), cls: 'strong' }, '']] : [])
    ]
  });
  return el('section', { class: 'card', id: 'fc-reconciliation' }, title,
    el('p', { class: 'caption', text: 'Per natural account: allocated + retained = the consolidated budget held in NetSuite, to the cent. All subsidiaries always shows the consolidated budget once.' }),
    rows.length ? table : null,
    ...(fo?.unmatched ?? []).map(r => el('p', { class: 'caption', role: 'note' }, chip('warning', '◆ Not reconcilable'), el('span', { text: ` ${r.id} (${mappingLine(r)}) matches no budget line of “${r.holder}” in NetSuite for ${r.fiscalYear.label}; it is not applied.` }))),
    ...(fo?.outOfScope ?? []).map(r => el('p', { class: 'caption', text: `${r.id} maps a natural account outside the current scope; it applies when that account is in scope.` })));
}

function netsuiteCard(data) {
  const m = data.netsuite?.entity;
  const text = m?.attribution?.text ?? m?.label ?? (data.budget?.state === 'ok' ? 'No NetSuite-derived mapping is available for the consolidated budget.' : 'N/A — the NetSuite budget lines are not available.');
  return el('section', { class: 'card', id: 'fc-netsuite' },
    el('h3', { class: 'card-title', text: `NetSuite-derived mapping (for comparison) · ${data.fy.label}` }),
    el('p', { text }),
    el('p', { class: 'caption', text: 'Derived from the budget lines and the in-scope IT postings only, without any Finance-confirmed mapping. Where an approved mapping covers a budget line, the Finance-confirmed mapping is used instead.' }));
}

function historyCard(ctx, history) {
  const headers = ['#', 'When', 'Who', 'Role', 'Action', 'Mapping', 'Reference', 'Note'];
  const rows = history.map(h => [h.seq, dateTime(h.at), h.by, (h.roles ?? []).join(' + '), `${h.action} ${h.id}${h.supersedes ? ` (revises ${h.supersedes})` : ''}`, h.mapping ?? '—', h.reference ?? '—', h.note ?? '—']);
  const csv = () => downloadCsv(`ni-mit-budget-ownership-history-${new Date().toISOString().slice(0, 10)}.csv`, headers, rows);
  return el('section', { class: 'card', id: 'fc-history' },
    el('div', { class: 'panel-head' }, el('h3', { class: 'card-title', text: 'Change history' }),
      rows.length ? el('button', { type: 'button', class: 'tool', onclick: csv, 'aria-label': 'Export the change history as CSV' }, icon('download', 14), el('span', { class: 'tool-label', text: 'Export' })) : null),
    rows.length ? dataTable({ headers, rows, numeric: [0], caption: 'Change history of the budget ownership mappings' }) : el('p', { class: 'empty', text: 'No change recorded yet.' }),
    el('p', { class: 'caption', text: 'Append-only and signed: every proposal, approval, rejection, withdrawal and revocation, newest first. Export it to file with the Finance approval records.' }));
}
