// Approved budget per natural account, from the read-only middleware budget lines (/api/budget on this server,
// which reads GET /api/v1/budget and /api/v1/budget/lines with scope budget:read). Lines are matched to the scope by
// natural account internal id (or number when the line carries no id), and to the reporting period, entity, ledger
// currency and budget version by the lines' own fields. Nothing is guessed: a budget that cannot be matched exactly is
// N/A with the reason, an annual budget is never phased, and no exchange rate is applied. Each line counts once (by
// its line id), for exactly one natural account; the scope total is checked against the lines it is made of. This
// file holds no account or amount.
import { accountPath } from './accounts.mjs';
import { formatDate, isItActual, isNA, itAccount, itCad, loadingValue, na } from './model.mjs';
import { budgetPosition, commitmentStatus, poCommitments } from './payments.mjs';

/** Labels of the NetSuite segments a budget line may carry (lib/budget-source.mjs BUDGET_SEGMENTS), for the line report. */
export const SEGMENT_LABELS = Object.freeze({ project: 'Project', restriction: 'Restriction', region: 'Region', costCentre: 'Cost centre', expenseCategory: 'Expense category',
  fundCode: 'Fund code', areaOfWork: 'Area of work', activityCode: 'Activity code', budgetLine: 'Budget line' });
export const BUDGET_CONFIGURATION = 'Configuration needed (middleware owner): add the read-only budget:read scope to the dashboard’s existing middleware API key, or issue a read-only key with transaction:read and budget:read and store it as the private MIDDLEWARE_API_KEY secret. No write scope is needed. Then confirm the budget-line fields (natural account internal id, period dates or month, subsidiary, currency or CAD amount, budget version) and press Refresh.';

const round2 = x => Math.round(x * 100) / 100;
const count = n => Number(n ?? 0).toLocaleString('en-CA');
const within = (path, root) => root.length > 0 && path.length >= root.length && root.every((s, i) => path[i] === s);

/** How far the budget read has got (from /api/budget/progress), as text: lines read of the lines the records state. */
export function budgetProgressText(source) {
  const p = source?.progress;
  if (!p || p.state !== 'reading') return null;
  if (p.phase !== 'lines') return 'reading the budget records';
  const of = p.expected ? ` of ${count(p.expected)}` : '';
  return `${count(p.received)}${of} budget lines read (${count(p.pages)} page${p.pages === 1 ? '' : 's'}${p.budgets ? `, ${p.budgets} budget${p.budgets === 1 ? '' : 's'}` : ''})`;
}
const monthEndOf = month => { const [y, m] = month.split('-').map(Number); return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };

/** Why the budget is not available from the source state (loading, refused, failed or incomplete). Null when readable. */
export function budgetSourceProblem(source) {
  if (!source || source.state === 'idle' || source.state === 'loading') {
    const progress = budgetProgressText(source);
    return loadingValue(progress ? `Approved budget lines are loading: ${progress}.` : 'Approved budget lines are loading.');
  }
  if (source.state === 'error') {
    if (source.httpStatus === 403 || source.httpStatus === 401) {
      return na(`Source-access limitation: GET ${source.path ?? '/api/v1/budget/lines'} answers HTTP ${source.httpStatus} for the dashboard key (missing scope ${source.missingScope ?? source.requiredScope ?? 'budget:read'}). This is not a zero budget.`, BUDGET_CONFIGURATION);
    }
    return na(`The budget lines could not be read: ${source.error ?? 'request failed'}. This is not a zero budget.`, 'Retry with Refresh; if it persists, the middleware owner checks /api/v1/budget/lines.');
  }
  if (!source.complete) {
    const why = source.problems?.length ? ` ${source.problems[0]}` : '';
    return na(`The budget lines were read incompletely (${count(source.received)} of ${source.total === null || source.total === undefined ? 'an unknown number of' : count(source.total)} lines).${why} A partial budget is not shown.`, 'Retry with Refresh; the incomplete read was not kept.');
  }
  return null;
}

// ---------- budget-to-entity mapping ----------
// NetSuite can hold the approved budget at one entity (for example a consolidation or head-office entity) while the
// expenditure it covers posts at other entities. The budget lines name the entity that holds them; the GL and PO lines
// name the entity they post at. The mapping is verified from those fields only, every time, never configured or typed:
//  - All entities: the budget counts once, at the entity that holds it (each line once, by line id); budgets held at
//    two entities for the same natural account are not added when one of them has no IT postings of its own (it may
//    consolidate the other), because that could count one budget twice.
//  - One entity filtered: its own budget lines, if it holds any. A budget held at another single entity applies to it
//    only when it carries every in-scope IT posting and open PO line of the fiscal year (and the holding entity none):
//    then the whole budget covers that entity alone and nothing is allocated. Otherwise the budget is N/A for it, with
//    the entities and shares the data shows; no share of a budget is ever estimated.
const ENTITY_NONE = '(no entity on the line)';
const share = (part, whole) => (whole ? `${(100 * part / whole).toFixed(1)}%` : '—');
const quoteList = (list, max = 3) => `${list.slice(0, max).map(x => `“${x}”`).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-CA')} ${n === 1 ? one : many}`;

/**
 * Where the scope's IT spend posts, by entity, in a window (the selected fiscal year): the evidence the budget-to-entity
 * mapping is verified against. rows: GL lines of all entities, no filters; poRows: purchase-order lines; complete: every
 * GL month and the PO lines of the window have loaded (an entity list read so far can only grow).
 * Returns { window, complete, posting: Map(entity → { lines, cad }), commitments: Map(entity → lines), lines, cad,
 * entities }: cad is the absolute CAD equivalent, so a credit never hides an entity's share.
 */
export function budgetEntityEvidence({ rows = [], poRows = [], mapping, window, complete = false } = {}) {
  const posting = new Map(), commitments = new Map();
  let lines = 0, cad = 0;
  const inWindow = r => Boolean(r.tranDate) && r.tranDate >= window.from && r.tranDate <= window.to;
  for (const r of rows) {
    if (!inWindow(r) || !isItActual(r, mapping)) continue;
    const k = r.subsidiary || ENTITY_NONE, c = Math.abs(itCad(r) ?? 0);
    const e = posting.get(k) ?? { lines: 0, cad: 0 };
    e.lines += 1; e.cad += c; posting.set(k, e);
    lines += 1; cad += c;
  }
  for (const r of poRows) {
    if (r.recordType !== 'purchaseorder' || r.isClosed === true || !inWindow(r) || !itAccount(r, mapping)) continue;
    const k = r.subsidiary || ENTITY_NONE;
    commitments.set(k, (commitments.get(k) ?? 0) + 1);
  }
  const entities = [...new Set([...posting.keys(), ...commitments.keys()])].sort((a, b) => (posting.get(b)?.cad ?? 0) - (posting.get(a)?.cad ?? 0) || a.localeCompare(b));
  return { window, complete, posting, commitments, lines, cad: Math.round(cad * 100) / 100, poLines: [...commitments.values()].reduce((t, n) => t + n, 0), entities };
}

/**
 * The budget-to-entity mapping of the matched budget lines (scope accounts, period window) for an entity filter.
 * Returns { lines, mapping } (lines: the budget lines that apply) or { problem: N/A or Loading, mapping }.
 * mapping: { state: own | held | applied | separate | duplicate | not-applicable | verifying | unverified, holders,
 * holder, entity, entities, label, ... } — label is the source line shown wherever the budget is.
 */
export function budgetEntityMapping(scoped, entity, evidence = null) {
  const holders = [...new Set(scoped.map(r => r.subsidiary).filter(Boolean))].sort();
  const ev = evidence;
  const fy = ev?.window?.label ?? 'the fiscal year';
  const posts = e => Boolean(ev && (ev.posting.has(e) || ev.commitments.has(e)));
  const base = { holders, holder: holders.length === 1 ? holders[0] : null, entity: entity || null, entities: ev?.entities ?? null, evidence: ev ? { lines: ev.lines, poLines: ev.poLines, complete: ev.complete, window: ev.window } : null };
  const spread = () => (ev?.entities?.length ? ` IT actuals and open POs in ${fy}${ev.complete ? '' : ' (read so far)'} are at ${plural(ev.entities.length, 'entity', 'entities')}.` : '');
  if (!holders.length) return { lines: scoped, mapping: { ...base, state: 'none', label: null } };
  if (!entity) {
    if (holders.length === 1) {
      const h = holders[0];
      const own = ev && ev.complete && !posts(h) ? ' (no IT postings of its own: a budget-holding entity)' : '';
      return { lines: scoped, mapping: { ...base, state: 'held', label: `Approved budget held at “${h}”${own}, counted once.${spread()}` } };
    }
    // Several holders: the same natural account budgeted at an entity without IT postings and at another entity could
    // be one budget held twice (consolidated and local). Verified from the postings; never added while unverified.
    const byAccount = new Map();
    for (const r of scoped) { const k = r.accountId ?? r.accountNumber; const set = byAccount.get(k) ?? new Set(); set.add(r.subsidiary); byAccount.set(k, set); }
    const shared = [...byAccount.values()].filter(set => set.size > 1);
    if (!shared.length) return { lines: scoped, mapping: { ...base, state: 'separate', label: `Approved budget held at ${quoteList(holders)}, each natural account at one entity, each line counted once.${spread()}` } };
    const silent = holders.filter(h => !posts(h));
    if (!ev || (!ev.complete && silent.length)) {
      return { problem: loadingValue(`Verifying the budget-to-entity mapping: the budget lines of ${plural(shared.length, 'natural account')} are held at more than one entity (${quoteList(holders)}), and the IT postings that show whether one of them consolidates another are still loading.`), mapping: { ...base, state: 'verifying', label: null } };
    }
    if (silent.length) {
      return { problem: na(`The budget lines of ${plural(shared.length, 'natural account')} are held both at ${quoteList(silent)}, which has no IT postings in ${fy}, and at ${quoteList(holders.filter(h => !silent.includes(h)))}. If one consolidates the other, adding them would count one budget twice, so they are not added; this is not a zero budget.`,
        'Filter one entity to see its own budget, or Finance confirms in NetSuite that these budgets are separate.'), mapping: { ...base, state: 'duplicate', label: null } };
    }
    return { lines: scoped, mapping: { ...base, state: 'separate', label: `Approved budget held at ${quoteList(holders)}, each with IT postings of its own; each line counted once.${spread()}` } };
  }
  if (holders.includes(entity)) return { lines: scoped.filter(r => r.subsidiary === entity), mapping: { ...base, state: 'own', holder: entity, label: `Approved budget held at “${entity}” (its own budget lines).` } };
  const needs = `Choose All subsidiaries to compare the whole budget with every entity it covers (counted once), or Finance records the budget of “${entity}” in NetSuite.`;
  if (holders.length > 1) {
    return { problem: na(`The approved budget lines of this period are held at ${quoteList(holders)}, not at “${entity}”. The dashboard does not allocate a budget to another entity; this is not a zero budget.`, needs), mapping: { ...base, state: 'not-applicable', label: null } };
  }
  const h = holders[0];
  if (!ev) return { problem: na(`The approved budget lines of this period are held at “${h}”, not at “${entity}”, and the IT postings needed to verify whether that budget covers “${entity}” alone are not available. This is not a zero budget.`, needs), mapping: { ...base, state: 'unverified', label: null } };
  const others = ev.entities.filter(e => e !== entity);
  const mine = ev.posting.get(entity) ?? { lines: 0, cad: 0 };
  if (others.length) {
    const hPosts = posts(h) ? '' : `, which has no IT postings of its own in ${fy}`;
    const rest = others.filter(e => e !== h);
    return {
      problem: na(`No budget for “${entity}” alone: “${entity}” carries ${share(mine.cad, ev.cad)} of the posted IT actuals (absolute CAD, ${plural(mine.lines, 'GL line')}) and ${plural(ev.commitments.get(entity) ?? 0, 'open PO line')} of ${plural(ev.poLines, 'open PO line')} in ${fy}${ev.complete ? '' : ' (read so far)'}; IT actuals and open POs are at ${plural(ev.entities.length, 'entity', 'entities')}, the rest at ${quoteList(rest)}. The approved IT budget is held at “${h}”${hPosts} and covers them all. NetSuite states no allocation of this budget to entities, so none is made and Budget Available is not computed for “${entity}”. This is not a zero budget.`, needs),
      mapping: { ...base, state: 'not-applicable', label: null, share: ev.cad ? mine.cad / ev.cad : null, others }
    };
  }
  if (!posts(entity)) {
    if (!ev.complete) return { problem: loadingValue(`Verifying whether the approved budget held at “${h}” covers “${entity}”: IT postings of ${fy} are still loading.`), mapping: { ...base, state: 'verifying', label: null } };
    return { problem: na(`The approved budget lines of this period are held at “${h}”; “${entity}” has no IT postings or open POs in ${fy}, so nothing shows that this budget is for “${entity}”. This is not a zero budget.`, needs), mapping: { ...base, state: 'not-applicable', label: null } };
  }
  if (!ev.complete) return { problem: loadingValue(`Verifying whether the approved budget held at “${h}” covers “${entity}” alone: IT postings of ${fy} are still loading (so far all at “${entity}”).`), mapping: { ...base, state: 'verifying', label: null } };
  return {
    lines: scoped,
    mapping: { ...base, state: 'applied', holder: h, label: `Approved budget held at “${h}”, applied to “${entity}” in full: every in-scope IT posting (${plural(mine.lines, 'GL line')}) and open PO line (${plural(ev.commitments.get(entity) ?? 0, 'line')}) of ${fy} is at “${entity}”, and “${h}” has none, so the whole budget covers “${entity}” alone. Nothing is allocated or split.` }
  };
}

/**
 * The approved budget of the period for the scope's natural accounts.
 * source: { state, rows, complete, fromDate, toDate, budgets, excludedAccounts, ... } from /api/budget.
 * root: the scope parent's NetSuite path, so budget lines of accounts under it but outside the scope are noticed.
 * Returns { state, total, byAccount: Map(accountId → number | N/A), noLine: Set(accountId), versions, matched, notes,
 * reconciliation: { lines, lineTotal, accountTotal, ok }, outside: [accounts under the root not in the scope] }.
 * state: loading | unavailable | needs-version | partial | ok. total is a number only when every account matched exactly.
 */
export function budgetFor(source, { accounts = [], range, filters = {}, version = null, root = null, entities = null } = {}) {
  const empty = (state, value, extra = {}) => ({ state, total: value, byAccount: new Map(accounts.map(a => [a.id, value])), noLine: new Set(), versions: [], matched: [], notes: [], ...extra });
  const problem = budgetSourceProblem(source);
  if (problem) return empty(problem.loading ? 'loading' : 'unavailable', problem);
  if (!range?.months?.length) return empty('unavailable', na('The period has not started.'));
  // The budget of the period as NetSuite states it: the whole quarter, month or year (its nominal end); year to date
  // runs to the end of the current month.
  const from = range.months[0] + '-01', to = range.period !== 'ytd' && range.nominalTo ? range.nominalTo : monthEndOf(range.months.at(-1));
  if (source.fromDate > from || source.toDate < to) return empty('loading', loadingValue('Budget lines for this period are loading.'));

  const byId = new Map(accounts.map(a => [String(a.id), a]));
  const byNumber = new Map(accounts.filter(a => a.number).map(a => [String(a.number), a]));
  const accountOf = r => (r.accountId ? byId.get(r.accountId) : byNumber.get(String(r.accountNumber))) ?? null;
  const rootPath = accountPath(root ?? '');
  const notes = [];

  // Each budget line once, by its line id (the server already reads each line once; this keeps the guarantee here).
  const seen = new Set();
  const unique = source.rows.filter(r => !r.lineId || (!seen.has(r.lineId) && seen.add(r.lineId)));
  let lines = unique.filter(r => r.to >= from && r.from <= to);
  // No approved budget line of any account covers the period: there is no budget to compare with, not a zero budget.
  if (!lines.length) {
    const held = [...new Set((source.available ?? source.budgets ?? []).filter(b => b.from && b.to).map(b => `${formatDate(b.from)} – ${formatDate(b.to)}`))];
    return empty('unavailable', na(`No approved budget is recorded in NetSuite for ${formatDate(from)} – ${formatDate(to)}${held.length ? ` (budgets are held for ${held.join(', ')})` : ''}. This is not a zero budget.`, 'Choose a year that has an approved budget, or Finance records one in NetSuite.'));
  }

  // Entity: the budget-to-entity mapping, verified from the budget lines' own entity and where the IT spend posts
  // (budgetEntityMapping). A line without an entity cannot be matched to an entity filter.
  const inScope = lines.filter(accountOf);
  if (filters.subsidiary && inScope.some(r => !r.subsidiary)) return empty('unavailable', na(`Budget lines carry no entity, so a budget for the entity “${filters.subsidiary}” cannot be matched.`, 'Clear the entity filter, or the budget source provides the entity on each line.'));
  const mapped = budgetEntityMapping(inScope, filters.subsidiary, entities);
  if (mapped.problem) return empty(mapped.problem.loading ? 'loading' : 'unavailable', mapped.problem, { entity: mapped.mapping });
  // An entity's own budget: its lines only (scope accounts and the accounts under the scope parent alike).
  if (mapped.mapping.state === 'own') lines = lines.filter(r => r.subsidiary === filters.subsidiary);
  // Ledger currency: matched on the lines' own field; a budget held in another currency is not converted.
  for (const [key, field, label] of [['currency', 'currency', 'currency']]) {
    if (!filters[key]) continue;
    const scoped = lines.filter(accountOf);
    if (scoped.some(r => !r[field])) return empty('unavailable', na(`Budget lines carry no ${label}, so a budget for the ${label} “${filters[key]}” cannot be matched.`, `Clear the ${label} filter, or the budget source provides the ${label} on each line.`));
    const held = [...new Set(scoped.map(r => r[field]))].sort();
    lines = lines.filter(r => r[field] === filters[key]);
    if (held.length && !lines.some(accountOf)) {
      return empty('unavailable', na(`The approved budget lines of this period are held for the ${label} ${held.slice(0, 3).map(h => `“${h}”`).join(', ')}${held.length > 3 ? ` and ${held.length - 3} more` : ''}, not for “${filters[key]}”. The dashboard does not allocate a budget to another ${label}; this is not a zero budget.`, `Clear the ${label} filter to compare with the approved budget.`));
    }
  }
  // Budget version: one, or the one chosen. Several versions are never added together or picked automatically.
  const versions = [...new Set(lines.filter(accountOf).map(r => r.version).filter(Boolean))].sort();
  if (versions.length > 1 && !versions.includes(version)) {
    return empty('needs-version', na(`The budget source holds ${versions.length} budget versions for this period (${versions.join(', ')}). Choose the approved version; versions are never combined or picked automatically.`), { versions });
  }
  if (versions.length > 1) lines = lines.filter(r => r.version === version);
  const rows = lines.filter(accountOf);

  // Completeness of the scope: budget lines on accounts under the scope parent that are not in the scope (no GL line
  // read for them yet), and lines of scope accounts the source could not read exactly. Either would understate the
  // budget, so the figure is N/A with the accounts named, never a silent partial total.
  const outside = new Map();
  for (const r of lines) {
    if (accountOf(r) || !r.accountName || !within(accountPath(r.accountName), rootPath)) continue;
    outside.set(r.accountId ?? r.accountNumber, r.accountNumber ? `${r.accountNumber} · ${accountPath(r.accountName).at(-1)}` : accountPath(r.accountName).at(-1));
  }
  const excludedHere = (source.excludedAccounts ?? []).filter(e => (e.accountId ? byId.has(e.accountId) : e.accountNumber ? byNumber.has(String(e.accountNumber)) : true)
    || (e.accountName && within(accountPath(e.accountName), rootPath)));

  // Period: lines inside the period count; a line spanning beyond the period (e.g. an annual budget against a
  // quarter or the year to date) is not phased, so that account's budget is N/A for the period.
  const byAccount = new Map(accounts.map(a => [a.id, 0]));
  const noLine = new Set(accounts.map(a => a.id));
  let lineTotal = 0, counted = 0;
  const beyond = new Map(); // account → the span of its line that runs beyond the period
  for (const r of rows) {
    const a = accountOf(r);
    noLine.delete(a.id);
    if (r.from < from || r.to > to) {
      beyond.set(a.id, { from: r.from, to: r.to });
      byAccount.set(a.id, na(`The approved budget of ${a.label ?? a.number} is held as one line for ${formatDate(r.from)} – ${formatDate(r.to)}, beyond the period; the dashboard never phases a budget.`, 'Choose a period that contains the whole budget line (the full fiscal year for an annual budget), or the budget source provides monthly lines.'));
      continue;
    }
    const cur = byAccount.get(a.id);
    if (typeof cur === 'number') { byAccount.set(a.id, round2(cur + r.cad)); lineTotal += r.cad; counted += 1; }
  }
  for (const e of excludedHere) {
    const a = e.accountId ? byId.get(e.accountId) : byNumber.get(String(e.accountNumber));
    if (a) byAccount.set(a.id, na(`${e.count} approved budget line(s) of ${a.label ?? a.number} could not be read exactly (${e.reason}); a partial budget is not shown.`, 'The middleware owner checks those budget lines.'));
  }
  const unmatched = [...byAccount].filter(([, v]) => typeof v !== 'number');
  if (unmatched.length) notes.push(`${unmatched.length} natural account(s) have a budget that cannot be stated for this period.`);
  if (noLine.size) notes.push(`${noLine.size} natural account(s) in scope have no approved budget line for the period (budget 0).`);
  const accountTotal = round2([...byAccount.values()].filter(v => typeof v === 'number').reduce((t, v) => t + v, 0));
  // Each line was added to exactly one account: the accounts' sum is the sum of the distinct lines counted.
  const reconciliation = { matched: rows.length, lines: counted, lineTotal: round2(lineTotal), accountTotal, ok: Math.abs(accountTotal - round2(lineTotal)) < 0.005 };
  // The spans the budget is held for when it runs beyond the period (e.g. one annual line), so the page can offer the
  // period that contains them.
  const spans = [...new Set([...beyond.values()].map(x => x.from + '|' + x.to))].map(k => { const [f, t] = k.split('|'); return { from: f, to: t }; });
  const extra = { versions, version: versions.length > 1 ? version : versions[0] ?? null, matched: rows, notes, reconciliation, outside: [...outside.values()], beyond: beyond.size, spans, entity: mapped.mapping };
  const otherExcluded = excludedHere.filter(e => !(e.accountId ? byId.get(e.accountId) : byNumber.get(String(e.accountNumber))));
  let total;
  if (outside.size) {
    total = na(`${outside.size} natural account(s) under “${root}” hold approved budget lines for this period but are not in the scope, because no general-ledger line was read for them (${[...outside.values()].slice(0, 4).join(', ')}${outside.size > 4 ? ', …' : ''}). The scope budget would be understated, so it is not shown.`, 'Refresh the natural-account discovery; if these accounts have no postings, Finance confirms whether their budget belongs to this report.');
  } else if (otherExcluded.length) {
    total = na(`${otherExcluded.reduce((t, e) => t + e.count, 0)} approved budget line(s) could not be read exactly and may belong to the scope (${otherExcluded[0].reason}); a partial budget is not shown.`, 'The middleware owner checks those budget lines.');
  } else if (!reconciliation.ok) {
    total = na('The natural-account budgets do not add up to the budget lines they were made from; the figure is withheld.', 'Report this to the dashboard maintainers.');
  } else if (unmatched.length) {
    total = na(`The budget of ${unmatched.length} natural account(s) cannot be stated for this period: ${unmatched[0][1].reason}`, unmatched[0][1].needs);
  } else total = accountTotal;
  return { state: typeof total === 'number' ? 'ok' : unmatched.length && !outside.size && !otherExcluded.length ? 'partial' : 'unavailable', total, byAccount, noLine, ...extra };
}

/**
 * Display-only reference to an approved budget held by one other NetSuite entity.
 * Never treat this as the selected entity's allocated budget or derive availability from it.
 * All amounts are sourced from fully reconciled, full-year budget lines via budgetFor().
 */
export function otherEntityBudgetReference(source, { accounts = [], range, filters = {}, version = null, root = null } = {}) {
  if (!filters.subsidiary || !range || ['project', 'region', 'source', 'search'].some(k => filters[k])) return null;
  const selected = budgetFor(source, { accounts, range, filters, version, root });
  if (typeof selected.total === 'number') return null; // Local budget exists; show it normally.
  const central = budgetFor(source, { accounts, range, filters: { ...filters, subsidiary: '', currency: '' }, version, root });
  if (typeof central.total !== 'number') return null; // Incomplete, ambiguous or unverified source.
  const shown = accounts.filter(a => (!filters.category || a.category === filters.category) && (!filters.account || a.number === filters.account));
  if (!shown.length) return null;
  const amount = budgetOfAccounts(central, shown.map(a => a.id));
  if (typeof amount !== 'number') return null;
  const ids = new Set(shown.map(a => String(a.id)));
  const numbers = new Set(shown.filter(a => a.number).map(a => String(a.number)));
  const rows = central.matched.filter(r => r.accountId ? ids.has(String(r.accountId)) : numbers.has(String(r.accountNumber)));
  if (!rows.length || rows.some(r => !r.subsidiary)) return null;
  const holders = [...new Set(rows.map(r => r.subsidiary))];
  if (holders.length !== 1 || holders[0] === filters.subsidiary) return null;
  return {
    holder: holders[0], selectedEntity: filters.subsidiary, amount, lineCount: rows.length,
    version: central.version ?? null
  };
}

/**
 * Display-only presentation of an authorized HQ-held IT budget. The caller's local
 * budget and available balance are never modified; these fields label the central
 * source and instruct details to open the all-subsidiary NetSuite budget report.
 */
export function hqHeldBudgetKpi(original, reference) {
  if (!reference || typeof reference.amount !== 'number' || !reference.holder || !reference.selectedEntity) return original;
  return {
    ...original,
    value: reference.amount,
    label: 'Budget (HQ-held)',
    basis: { tag: 'Full-year HQ budget', text: reference.holder + ' · reference, not an allocation to ' + reference.selectedEntity },
    note: 'NetSuite records the approved IT budget under ' + reference.holder + '. The dashboard cannot confirm a separate ' + reference.selectedEntity + ' allocation. Budget Available for ' + reference.selectedEntity + ' stays N/A.',
    status: { state: 'complete', tone: 'info', label: 'HQ source', text: 'Approved annual budget fully read and reconciled at ' + reference.holder + '. Reference only: not a verified ' + reference.selectedEntity + ' allocation.' },
    formula: 'HQ budget reference = sum of verified NetSuite annual budget lines on the selected IT Natural Accounts, held by ' + reference.holder + '. Not the selected entity’s allocated budget; it cannot calculate its available balance.',
    reference: true
  };
}

/**
 * Keep a selected subsidiary's Budget Available / % unavailable when its approved
 * allocation cannot be matched, but make the valid HQ consolidated comparison
 * discoverable. This deliberately does NOT change value, calculations or basis.
 */
export function hqHeldAvailabilityPrompt(kpi, reference) {
  if (!kpi || typeof kpi.value === 'number' || !kpi.value?.na || kpi.value.loading
      || !reference || typeof reference.amount !== 'number' || !reference.holder || !reference.selectedEntity) return kpi;
  const local = reference.selectedEntity;
  const holder = reference.holder;
  return {
    ...kpi,
    status: {
      state: 'unavailable', tone: 'warning', label: 'Local allocation N/A',
      text: 'No separately attributable approved IT budget has been established for ' + local
        + '. NetSuite holds the verified annual IT budget under ' + holder + '.'
    },
    note: local + ' budget allocation is not yet matched to NetSuite budget lines. '
      + 'View the consolidated annual balances under ' + holder
      + '; those balances are NOT ' + local + ' available budget.',
    hqBalanceLink: true,
    detailsLabel: 'View consolidated balances →'
  };
}

/** Use a verified HQ annual budget only as a source reference in the Budget Report card. */
export function budgetReportCardKpi(kpi, reference) {
  if (!kpi || typeof kpi.value === 'number' || kpi.value?.loading || !kpi.value?.na) return kpi;
  return hqHeldBudgetKpi(kpi, reference);
}

/** Sum of the budgets of some accounts: a number only when each is a number. */
export function budgetOfAccounts(result, ids) {
  let total = 0;
  for (const id of ids) {
    const v = result.byAccount.get(id);
    if (typeof v !== 'number') return v ?? result.total;
    total += v;
  }
  return round2(total);
}

/** The matched budget lines behind each natural account of a budget result (budgetFor): Map(account id → lines). */
export function budgetLinesByAccount(result, accounts = []) {
  const byId = new Map(accounts.map(a => [String(a.id), a]));
  const byNumber = new Map(accounts.filter(a => a.number).map(a => [String(a.number), a]));
  const out = new Map(accounts.map(a => [a.id, []]));
  for (const r of result?.matched ?? []) {
    const a = r.accountId ? byId.get(String(r.accountId)) : byNumber.get(String(r.accountNumber));
    if (a) out.get(a.id).push(r);
  }
  return out;
}

const OTHER_FILTERS = ['project', 'region', 'source', 'search'];
const sumOrNa = values => {
  let t = 0;
  for (const v of values) { if (typeof v !== 'number') return v ?? na('Not available.'); t += v; }
  return round2(t);
};
/**
 * The NetSuite budget report: natural account groups → natural accounts → budget lines, each with Budget, Actuals,
 * Hard Commitments, Total Forecast, Budget Available and Budget Available % on one basis (basis 'annual': the full-year
 * budget against fiscal-year-to-date actuals; 'period': the reporting period's own budget). Actuals per account come from
 * the view's posted lines; hard commitments are the open purchase orders on each account (bounded where a PO mixes
 * accounts and is partly billed); budget from the matched budget lines (result, from budgetFor). A figure that cannot be
 * stated is N/A with its reason, never zero; groups and the total add their accounts only when every one is a number.
 * total: the view's own budget figure (budgetOfView), so filters the budget lines cannot carry make the report N/A too.
 * Returns { basis, groups, accounts, total, checks }.
 */
export function budgetReport(view, { result, total: totalBudget, basis = 'annual', poRows = [], documents = new Map(), vendors = new Map(), filters = {}, poLoaded = true } = {}) {
  const mapping = view.mapping;
  const f = filters ?? {};
  const lines = budgetLinesByAccount(result, mapping.accounts);
  const readable = result && (result.state === 'ok' || result.state === 'partial');
  // A filter the budget lines do not carry (project, region, source document, search) blocks every budget figure.
  const blocked = OTHER_FILTERS.some(k => f[k]) && isNA(totalBudget) ? totalBudget : null;
  const budgetOf = id => (blocked ?? (readable ? result.byAccount.get(id) : null) ?? totalBudget ?? result?.total ?? na('The approved budget is not available.'));
  const poByAccount = new Map();
  for (const r of poRows) {
    const a = itAccount(r, mapping);
    if (a) { const l = poByAccount.get(a.id) ?? []; l.push(r); poByAccount.set(a.id, l); }
  }
  const measures = (budget, actual, rows) => {
    const cm = poCommitments(rows, { documents, filters: f, vendors, mapping, fy: view.fy ?? null });
    const status = commitmentStatus(cm, { poLoaded });
    const exact = cm.low !== null && status.state !== 'loading';
    const pos = budgetPosition({ budget, actual, commitments: exact ? cm : { low: null, high: null }, basis });
    return { commitments: cm, commitmentStatus: status, commitment: exact ? cm.high : null, commitmentLow: exact ? cm.low : null, ...pos };
  };
  const shown = mapping.accounts.filter(a => (!f.category || a.category === f.category) && (!f.account || String(a.number) === String(f.account)));
  const accounts = shown.map(a => {
    const found = view.actual.accounts.find(x => x.key === a.number);
    const own = lines.get(a.id) ?? [];
    const lineTotal = round2(own.reduce((t, r) => t + r.cad, 0));
    return { ...a, glLines: found?.lines ?? 0, actual: found?.cad ?? 0, budgetLines: own, lineTotal, ...measures(budgetOf(a.id), found?.cad ?? 0, poByAccount.get(a.id) ?? []) };
  });
  const groups = (mapping.groups ?? []).map(g => {
    const list = accounts.filter(a => a.category === g.key);
    if (!list.length) return null;
    const actual = round2(list.reduce((t, a) => t + a.actual, 0));
    return { key: g.key, label: g.label, slot: g.slot, accounts: list, actual, glLines: list.reduce((t, a) => t + a.glLines, 0), budgetLines: list.flatMap(a => a.budgetLines),
      ...measures(sumOrNa(list.map(a => a.budget)), actual, list.flatMap(a => poByAccount.get(a.id) ?? [])) };
  }).filter(Boolean).sort((a, b) => (typeof b.budget === 'number' ? b.budget : -1) - (typeof a.budget === 'number' ? a.budget : -1) || b.actual - a.actual);
  const actual = typeof view.actual.cad === 'number' ? view.actual.cad : null;
  const totalLine = sumOrNa(accounts.map(a => a.budget));
  const total = { label: 'Total', accounts, actual, glLines: accounts.reduce((t, a) => t + a.glLines, 0), budgetLines: accounts.flatMap(a => a.budgetLines),
    ...measures(blocked ?? (typeof totalBudget === 'number' || isNA(totalBudget) ? totalBudget : totalLine), actual, shown.flatMap(a => poByAccount.get(a.id) ?? [])) };
  // Reconciliation: each budget line on exactly one account and each account in one group, so the sums agree to the cent.
  const numbers = list => list.every(x => typeof x === 'number');
  const accountBudgets = accounts.map(a => a.budget), groupBudgets = groups.map(g => g.budget);
  const linesSum = round2(accounts.reduce((t, a) => t + a.lineTotal, 0));
  const checks = {
    lines: total.budgetLines.length, distinctLines: new Set(total.budgetLines.map((r, i) => r.lineId ?? 'row ' + i)).size,
    linesSum, accountSum: numbers(accountBudgets) ? round2(accountBudgets.reduce((t, x) => t + x, 0)) : null,
    groupSum: numbers(groupBudgets) ? round2(groupBudgets.reduce((t, x) => t + x, 0)) : null,
    actualSum: round2(accounts.reduce((t, a) => t + a.actual, 0)), actualTotal: actual
  };
  checks.linesOk = checks.accountSum !== null && Math.abs(checks.accountSum - linesSum) < 0.005 && checks.distinctLines === checks.lines;
  checks.groupsOk = checks.groupSum !== null && checks.accountSum !== null && Math.abs(checks.groupSum - checks.accountSum) < 0.005;
  checks.totalOk = typeof total.budget === 'number' && checks.groupSum !== null && Math.abs(total.budget - checks.groupSum) < 0.005;
  checks.actualOk = actual !== null && Math.abs(checks.actualSum - actual) < 0.005;
  return { basis, groups, accounts, total, checks };
}
