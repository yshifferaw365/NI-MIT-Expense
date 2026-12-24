// Approved budget per natural account, from the read-only middleware budget lines (/api/budget on this server,
// which reads GET /api/v1/budget and /api/v1/budget/lines with scope budget:read). Lines are matched to the scope by
// natural account internal id (or number when the line carries no id), and to the reporting period, entity, ledger
// currency and budget version by the lines' own fields. Nothing is guessed: a budget that cannot be matched exactly is
// N/A with the reason, an annual budget is never phased, and no exchange rate is applied. Each line counts once (by
// its line id), for exactly one natural account; the scope total is checked against the lines it is made of. This
// file holds no account or amount.
import { accountPath } from './accounts.mjs';
import { dataStatus, formatDate, isItActual, isNA, itAccount, itCad, loadingValue, na } from './model.mjs';
import { budgetPosition, commitmentStatus, poCommitments } from './payments.mjs';
import { financeOwnership } from './ownership.mjs';

/** Labels of the NetSuite segments a budget line may carry (lib/budget-source.mjs BUDGET_SEGMENTS), for the line report. */
export const SEGMENT_LABELS = Object.freeze({ department: 'Department', location: 'Location', project: 'Project', restriction: 'Restriction', region: 'Region', costCentre: 'Cost centre', expenseCategory: 'Expense category',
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
//  - One entity filtered: its own budget lines, if it holds any. Budget lines held at another entity apply to it line
//    by line where their NetSuite dimensions (department, cost centre, location, project) are verified as its own
//    (budgetAttribution): each such value's IT postings and open PO lines of the fiscal year are all at that entity, and
//    no other budget line could be its. The entity need not carry all IT spend; lines attributed to other entities are
//    theirs. A budget held at one other entity also applies in full when the entity carries every in-scope IT posting
//    and open PO line of the year and the holding entity none. Otherwise the budget is N/A for it, with the attribution
//    and the shares the data shows; no share of a line is ever split or estimated.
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
  // Where each value of an ownership dimension (department, cost centre, location, project) posts IT spend: value →
  // Map(entity → lines). Only lines naming an entity count; a value is never inferred from another field.
  const dims = Object.fromEntries(OWNER_DIMENSIONS.map(d => [d, new Map()]));
  const noteDims = r => {
    if (!r.subsidiary) return;
    for (const d of OWNER_DIMENSIONS) {
      const v = r[d];
      if (noValue(v)) continue;
      const m = dims[d].get(v) ?? new Map();
      m.set(r.subsidiary, (m.get(r.subsidiary) ?? 0) + 1);
      dims[d].set(v, m);
    }
  };
  let lines = 0, cad = 0;
  const inWindow = r => Boolean(r.tranDate) && r.tranDate >= window.from && r.tranDate <= window.to;
  for (const r of rows) {
    if (!inWindow(r) || !isItActual(r, mapping)) continue;
    noteDims(r);
    const k = r.subsidiary || ENTITY_NONE, c = Math.abs(itCad(r) ?? 0);
    const e = posting.get(k) ?? { lines: 0, cad: 0 };
    e.lines += 1; e.cad += c; posting.set(k, e);
    lines += 1; cad += c;
  }
  for (const r of poRows) {
    if (r.recordType !== 'purchaseorder' || r.isClosed === true || !inWindow(r) || !itAccount(r, mapping)) continue;
    noteDims(r);
    const k = r.subsidiary || ENTITY_NONE;
    commitments.set(k, (commitments.get(k) ?? 0) + 1);
  }
  const entities = [...new Set([...posting.keys(), ...commitments.keys()])].sort((a, b) => (posting.get(b)?.cad ?? 0) - (posting.get(a)?.cad ?? 0) || a.localeCompare(b));
  return { window, complete, posting, commitments, dims, lines, cad: Math.round(cad * 100) / 100, poLines: [...commitments.values()].reduce((t, n) => t + n, 0), entities };
}

// ---------- budget-line attribution by NetSuite dimensions ----------
// A budget line held at a consolidating entity can still belong to one entity: NetSuite budget lines carry dimensions
// (department, cost centre, location, project) that the GL and PO lines carry too, with the entity they post at. A line
// is attributed to an entity when at least one of its dimension values has IT postings in the window at that entity
// only, and every other dimension value of the line that has postings includes that entity. Restriction and region are
// not entity dimensions and are not used. Nothing is split, shared out or estimated: a line whose values post at several
// entities, carries no such dimension, or whose values have no IT postings stays unattributed, and is named.
/** The dimensions that can attribute a budget line to an entity, in order: organisational units first, the project last. */
export const OWNER_DIMENSIONS = Object.freeze(['department', 'costCentre', 'location', 'project']);
const DIM_LABEL = { department: 'department', costCentre: 'cost centre', location: 'location', project: 'project' };
/** NetSuite's empty segment values (“----”, “- None -”, “- No Location -”) are no value. */
function noValue(v) { return v === null || v === undefined || !String(v).trim() || /^-+$|^-\s*(none|no\s+[a-z ]+)\s*-$/i.test(String(v).trim()); }

/**
 * Which entity one budget line belongs to, from its dimensions verified against the evidence (budgetEntityEvidence).
 * Returns { status: owner | shared | unposted | none, owner, entities: Set | null, via: [{ dim, value, lines }] }.
 * owner: one entity; shared: the line's values post at several entities (entities: those it could belong to);
 * unposted: its values have no IT postings in the window; none: it carries none of the ownership dimensions.
 */
export function budgetLineOwner(line, evidence) {
  const present = OWNER_DIMENSIONS.map(d => ({ dim: d, value: line?.segments?.[d] ?? null })).filter(x => !noValue(x.value));
  if (!present.length) return { status: 'none', owner: null, entities: null, via: [] };
  const posted = present.map(x => ({ ...x, at: evidence?.dims?.[x.dim]?.get(x.value) ?? null })).filter(x => x.at?.size);
  if (!posted.length) return { status: 'unposted', owner: null, entities: null, via: present.map(({ dim, value }) => ({ dim, value, lines: 0 })) };
  let possible = null;
  for (const x of posted) { const at = new Set(x.at.keys()); possible = possible ? new Set([...possible].filter(e => at.has(e))) : at; }
  const alone = posted.filter(x => x.at.size === 1);
  if (possible.size === 1 && alone.length) {
    const owner = [...possible][0];
    return { status: 'owner', owner, entities: possible, via: alone.map(({ dim, value, at }) => ({ dim, value, lines: at.get(owner) })) };
  }
  const any = possible.size ? possible : new Set(posted.flatMap(x => [...x.at.keys()]));
  return { status: 'shared', owner: null, entities: any, conflict: !possible.size, via: posted.map(({ dim, value, at }) => ({ dim, value, lines: [...at.values()].reduce((t, n) => t + n, 0) })) };
}

/**
 * The attribution of a set of budget lines (scope accounts, period) for one entity (or none: All subsidiaries).
 * Returns { owners: Map(line → verdict), mine, others, blocking, final, sharedOthers, amount: { … }, dimsOnLines, text }.
 * blocking: lines that could be the entity's but cannot be attributed (no dimension, unposted, or shared with it);
 * final: the blocking lines that no further posting can resolve (no dimension, or already shared with the entity).
 */
export function budgetAttribution(lines, entity, evidence) {
  const owners = new Map(lines.map(r => [r, budgetLineOwner(r, evidence)]));
  const pick = f => lines.filter(r => f(owners.get(r)));
  const mine = entity ? pick(o => o.status === 'owner' && o.owner === entity) : [];
  const others = pick(o => o.status === 'owner' && o.owner !== entity);
  const none = pick(o => o.status === 'none'), unposted = pick(o => o.status === 'unposted');
  const sharedMine = entity ? pick(o => o.status === 'shared' && o.entities.has(entity)) : pick(o => o.status === 'shared');
  const sharedOthers = entity ? pick(o => o.status === 'shared' && !o.entities.has(entity)) : [];
  const amt = list => round2(list.reduce((t, r) => t + (Number(r.cad) || 0), 0));
  const total = amt(lines);
  const part = list => ({ lines: list.length, cad: amt(list), share: total ? amt(list) / total : null });
  const dimsOnLines = OWNER_DIMENSIONS.filter(d => lines.some(r => !noValue(r.segments?.[d])));
  const via = new Map();
  for (const r of mine) for (const v of owners.get(r).via) via.set(v.dim, (via.get(v.dim) ?? new Set()).add(v.value));
  return {
    owners, mine, others, none, unposted, sharedMine, sharedOthers, blocking: [...none, ...unposted, ...sharedMine], final: [...none, ...sharedMine],
    total, parts: { mine: part(mine), others: part(others), none: part(none), unposted: part(unposted), sharedMine: part(sharedMine), sharedOthers: part(sharedOthers) },
    dimsOnLines, via: [...via].map(([d, set]) => `${DIM_LABEL[d]} (${plural(set.size, 'value')})`)
  };
}
/** One line stating how the budget lines are attributed by dimension, with shares of the budget. */
export function attributionText(att, entity, fy) {
  const pc = p => (p.share === null ? '—' : `${(100 * p.share).toFixed(1)}%`);
  const seg = (p, what) => (p.lines ? `${plural(p.lines, 'line')} (${pc(p)} of the budget) ${what}` : null);
  const missing = OWNER_DIMENSIONS.filter(d => !att.dimsOnLines.includes(d)).map(d => DIM_LABEL[d]);
  const parts = [
    entity ? seg(att.parts.mine, `attributed to “${entity}”`) : null,
    seg(att.parts.others, entity ? 'attributed to other entities' : 'attributable to one entity each'),
    seg(att.parts.sharedMine, entity ? `on a dimension value whose IT postings are shared by “${entity}” and other entities` : 'on a dimension value whose IT postings are at several entities'),
    seg(att.parts.sharedOthers, 'shared by other entities only'),
    seg(att.parts.unposted, `on dimension values with no IT postings in ${fy}`),
    seg(att.parts.none, `carrying none of the ownership dimensions (${OWNER_DIMENSIONS.map(d => DIM_LABEL[d]).join(', ')})`)
  ].filter(Boolean);
  return `Budget-line attribution by NetSuite dimensions, each value verified against the in-scope IT postings of ${fy}: ${parts.join('; ')}.${missing.length ? ` No budget line carries a ${missing.join(', ').replace(/, ([^,]*)$/, ' or $1')} value (empty or not returned on the budget lines).` : ''}`;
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
    // How the whole budget's lines attribute to entities by dimension, for the budget-line report (never changes the figure).
    if (ev) { const all = budgetAttribution(scoped, '', ev); base.attribution = { parts: all.parts, total: all.total, dims: all.dimsOnLines, via: all.via, owners: all.owners, text: attributionText(all, '', fy) }; }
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
  // holderOnly: the only holder, with no IT postings or open POs of its own (verified from complete postings): its
  // budget is the whole budget, covering the IT spend of other entities (the HQ / Consolidated figures, views.mjs).
  if (holders.includes(entity)) return { lines: scoped.filter(r => r.subsidiary === entity), mapping: { ...base, state: 'own', holder: entity, holderOnly: holders.length === 1 && Boolean(ev?.complete) && !posts(entity), label: `Approved budget held at “${entity}” (its own budget lines).` } };
  const needs = `Finance or the NetSuite administrator records the department (or location) of each IT budget line, returned read-only by the middleware on /api/v1/budget/lines, or records the IT budget of “${entity}” at “${entity}”. Meanwhile choose All subsidiaries to compare the whole budget with every entity it covers (counted once).`;
  if (!ev) {
    return { problem: na(`The approved budget lines of this period are held at ${quoteList(holders)}, not at “${entity}”, and the IT postings needed to verify which of them belong to “${entity}” are not available. This is not a zero budget.`, needs), mapping: { ...base, state: 'unverified', label: null } };
  }
  // Line by line: budget lines whose NetSuite dimensions are verified as the entity's own (budgetAttribution).
  const att = budgetAttribution(scoped, entity, ev);
  const attText = attributionText(att, entity, fy);
  const summary = { parts: att.parts, total: att.total, dims: att.dimsOnLines, via: att.via, owners: att.owners, text: attText };
  const pc = p => (p.share === null ? '—' : `${(100 * p.share).toFixed(1)}%`);
  if (!att.blocking.length) {
    if (!ev.complete) return { problem: loadingValue(`Verifying the dimension attribution of the budget lines for “${entity}”: IT postings of ${fy} are still loading.`), mapping: { ...base, state: 'verifying', label: null } };
    if (att.mine.length) {
      return {
        lines: att.mine,
        mapping: { ...base, state: 'attributed', holder: holders.length === 1 ? holders[0] : null, attribution: summary,
          label: `Approved budget held at ${quoteList(holders)}: ${plural(att.mine.length, 'budget line')} of ${plural(scoped.length, 'line')} (${pc(att.parts.mine)} of the budget) attributed to “${entity}” by NetSuite ${att.via.join(', ')}. Every IT posting and open PO line of ${fy} with those values is at “${entity}”, and no other budget line could be “${entity}”’s. Each line belongs to one entity: nothing is split, estimated or counted twice.` }
      };
    }
    return { problem: na(`Every approved budget line of this period is attributed by NetSuite dimensions to other entities; none to “${entity}”. ${attText} This is not a zero budget.`, needs), mapping: { ...base, state: 'not-applicable', label: null, attribution: summary } };
  }
  if (holders.length > 1) {
    if (!ev.complete && !att.final.length) return { problem: loadingValue(`Verifying the dimension attribution of the budget lines for “${entity}”: IT postings of ${fy} are still loading.`), mapping: { ...base, state: 'verifying', label: null } };
    return { problem: na(`The approved budget lines of this period are held at ${quoteList(holders)}, not at “${entity}”. ${attText} The dashboard does not allocate the unattributed lines; this is not a zero budget.`, needs), mapping: { ...base, state: 'not-applicable', label: null, attribution: summary } };
  }
  const h = holders[0];
  const others = ev.entities.filter(e => e !== entity);
  const mine = ev.posting.get(entity) ?? { lines: 0, cad: 0 };
  if (others.length) {
    // Final now only when no further posting can attribute the blocking lines (no dimension, or already shared).
    if (!ev.complete && !att.final.length) return { problem: loadingValue(`Verifying the dimension attribution of the budget lines for “${entity}”: IT postings of ${fy} are still loading.`), mapping: { ...base, state: 'verifying', label: null } };
    const hPosts = posts(h) ? '' : `, which has no IT postings of its own in ${fy},`;
    const rest = others.filter(e => e !== h);
    return {
      problem: na(`No budget for “${entity}” alone. The approved IT budget is held at “${h}”${hPosts} and covers IT spend at ${plural(ev.entities.length, 'entity', 'entities')}: “${entity}” carries ${share(mine.cad, ev.cad)} of the posted IT actuals (absolute CAD, ${plural(mine.lines, 'GL line')}) and ${plural(ev.commitments.get(entity) ?? 0, 'open PO line')} of ${plural(ev.poLines, 'open PO line')} in ${fy}${ev.complete ? '' : ' (read so far)'}, the rest at ${quoteList(rest)}. ${attText} NetSuite states no allocation of the unattributed lines, so none is made and Budget Available is not computed for “${entity}”. This is not a zero budget.`, needs),
      mapping: { ...base, state: 'not-applicable', label: null, share: ev.cad ? mine.cad / ev.cad : null, others, attribution: summary }
    };
  }
  if (!posts(entity)) {
    if (!ev.complete) return { problem: loadingValue(`Verifying whether the approved budget held at “${h}” covers “${entity}”: IT postings of ${fy} are still loading.`), mapping: { ...base, state: 'verifying', label: null } };
    return { problem: na(`The approved budget lines of this period are held at “${h}”; “${entity}” has no IT postings or open POs in ${fy}, so nothing shows that this budget is for “${entity}”. This is not a zero budget.`, needs), mapping: { ...base, state: 'not-applicable', label: null, attribution: summary } };
  }
  if (!ev.complete) return { problem: loadingValue(`Verifying whether the approved budget held at “${h}” covers “${entity}” alone: IT postings of ${fy} are still loading (so far all at “${entity}”).`), mapping: { ...base, state: 'verifying', label: null } };
  // Every in-scope IT posting and open PO line of the year is at the entity and the holder has none: the whole budget
  // covers that entity (one of two sufficient conditions; the line-by-line attribution above is the other).
  return {
    lines: scoped,
    mapping: { ...base, state: 'applied', holder: h, attribution: summary, label: `Approved budget held at “${h}”, applied to “${entity}” in full: every in-scope IT posting (${plural(mine.lines, 'GL line')}) and open PO line (${plural(ev.commitments.get(entity) ?? 0, 'line')}) of ${fy} is at “${entity}”, and “${h}” has none, so the whole budget covers “${entity}” alone. Nothing is allocated or split.` }
  };
}

/**
 * The budget-to-entity mapping when approved Finance-confirmed mappings govern some of the budget lines
 * (ownership.mjs financeOwnership). Lines no mapping governs keep the NetSuite-derived mapping (budgetEntityMapping);
 * a partial figure is never shown: if either part is N/A or loading, so is the entity's budget.
 */
function financeMapped(fo, inScope, entity, evidence) {
  const finance = { holders: fo.holders, targets: fo.targets, consolidated: fo.consolidated, allocated: fo.allocated, rules: fo.rules.filter(r => fo.groups.some(g => g.rules.includes(r))), groups: fo.groups };
  const base = { source: 'finance', holders: fo.holders, holder: fo.holders.length === 1 ? fo.holders[0] : null, entity: entity || null, finance };
  if (!entity) {
    // All subsidiaries: every line once. The NetSuite duplicate guard still checks budgets held at several entities.
    const ns = budgetEntityMapping(inScope, '', evidence);
    if (ns.problem) return ns;
    return { lines: inScope, mapping: { ...ns.mapping, ...base, state: 'finance', netsuite: ns.mapping.state, label: `${fo.consolidatedLabel}${ns.mapping.label ? ` ${ns.mapping.label}` : ''}` } };
  }
  const mine = fo.forEntity(entity);
  if (mine.problem) return { problem: mine.problem, mapping: { ...base, state: 'finance-blocked', label: null } };
  const rest = inScope.filter(r => !fo.governed.has(r));
  const ns = rest.length ? budgetEntityMapping(rest, entity, evidence) : null;
  if (ns?.problem) {
    if (!mine.lines.length) return ns; // the Finance mappings do not concern this entity: the NetSuite mapping stands
    const p = ns.problem;
    const reason = `${mine.label} The other budget lines of the period (not covered by a Finance-confirmed mapping) ${p.loading ? 'are still being verified' : 'cannot be matched'}: ${p.reason}`;
    return { problem: p.loading ? loadingValue(reason) : na(reason, p.needs), mapping: { ...base, state: p.loading ? 'verifying' : 'finance-blocked', label: null } };
  }
  if (!mine.lines.length && !ns?.lines?.length) {
    const to = fo.targets.length ? ` to ${quoteList(fo.targets)}` : '';
    return { problem: na(`No approved budget for “${entity}”: the Finance-confirmed mappings allocate the budget held at ${quoteList(fo.holders)}${to}, none to “${entity}”, and “${entity}” holds no budget lines of its own for the period. This is not a zero budget.`, 'A Finance editor proposes a mapping for this entity (Administration → Financial Configuration) and another Finance approver approves it, or Finance records its budget in NetSuite.'), mapping: { ...base, state: 'not-applicable', label: null } };
  }
  if (!mine.lines.length) return ns; // only NetSuite-mapped lines (for example its own budget lines)
  const label = `${mine.label}${ns?.mapping?.label ? ` Other budget lines: ${ns.mapping.label}` : ''}`;
  return { lines: [...mine.lines, ...(ns?.lines ?? [])], mapping: { ...base, state: 'finance', holder: fo.holders.includes(entity) ? entity : base.holder, netsuite: ns?.mapping?.state ?? null, summary: mine.summary, label } };
}

/**
 * The approved budget of the period for the scope's natural accounts.
 * source: { state, rows, complete, fromDate, toDate, budgets, excludedAccounts, ... } from /api/budget.
 * root: the scope parent's NetSuite path, so budget lines of accounts under it but outside the scope are noticed.
 * Returns { state, total, byAccount: Map(accountId → number | N/A), noLine: Set(accountId), versions, matched, notes,
 * reconciliation: { lines, lineTotal, accountTotal, ok }, outside: [accounts under the root not in the scope] }.
 * state: loading | unavailable | needs-version | partial | ok. total is a number only when every account matched exactly.
 */
export function budgetFor(source, { accounts = [], range, filters = {}, version = null, root = null, entities = null, ownership = null } = {}) {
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
  // Finance-confirmed ownership (Administration → Financial Configuration) governs the lines its approved mappings
  // cover; the other lines keep the NetSuite-derived mapping. No line goes through both.
  // Mappings being read, unreadable, or from a log that does not verify: an entity's budget waits (never shown without
  // the allocations Finance approved); the consolidated budget does not depend on them.
  if (ownership && !Array.isArray(ownership) && filters.subsidiary) {
    const loading = ownership.state === 'loading';
    return empty(loading ? 'loading' : 'unavailable', loading ? loadingValue('Reading the Finance-confirmed budget ownership mappings…')
      : na(`${ownership.reason ?? 'The Finance-confirmed budget ownership mappings cannot be verified.'} This is not a zero budget.`, 'The server operator restores the approval log (Administration → Financial Configuration), then Refresh.'),
    { entity: { state: loading ? 'verifying' : 'finance-blocked', source: 'finance', entity: filters.subsidiary, holders: [], label: null } });
  }
  const fo = financeOwnership({ all: unique, lines, accountOf, accounts, rules: Array.isArray(ownership) ? ownership : null, source });
  const mapped = fo ? financeMapped(fo, inScope, filters.subsidiary, entities) : budgetEntityMapping(inScope, filters.subsidiary, entities);
  if (mapped.problem) return empty(mapped.problem.loading ? 'loading' : 'unavailable', mapped.problem, { entity: mapped.mapping });
  // An entity's own budget: its lines only (scope accounts and the accounts under the scope parent alike).
  if (mapped.mapping.state === 'own') lines = lines.filter(r => r.subsidiary === filters.subsidiary);
  // Lines attributed to the entity by their NetSuite dimensions: those lines only (other scope lines belong elsewhere).
  if (mapped.mapping.state === 'attributed') { const keep = new Set(mapped.lines); lines = lines.filter(r => !accountOf(r) || keep.has(r)); }
  // Finance-confirmed: the entity's allocated (and, for a holder, retained) lines, plus any NetSuite-mapped lines.
  if (mapped.mapping.state === 'finance' && filters.subsidiary) lines = [...lines.filter(r => !accountOf(r)), ...mapped.lines];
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

/** The card labels of the HQ / Consolidated figures (consolidatedBudgetKpi). */
export const CONSOLIDATED_LABEL = Object.freeze({ budget: 'Budget (HQ / Consolidated)', available: 'Budget Available (HQ / Consolidated)', availablePct: 'Budget Available % (HQ / Consolidated)' });
const CONSOLIDATED_BASIS = Object.freeze({
  budget: 'full-year approved budget · all subsidiaries, counted once',
  available: 'full-year budget − Total Forecast of all subsidiaries',
  availablePct: 'Budget Available ÷ full-year budget · all subsidiaries'
});
const quoted = list => list.map(x => `“${x}”`).join(', ');
/**
 * Why the HQ / Consolidated figures stand in for the selected entity's own, in the words every view uses. Two cases:
 * no allocation (the budget is held at another entity and NetSuite states no allocation to this one), and the holding
 * entity itself when it has no IT postings or open POs of its own (holderOnly: its budget is the whole budget, covering
 * the IT spend of the other entities, so its own Total Forecast and Budget Available are N/A).
 */
export function consolidatedWording({ entity = '', holderOnly = false } = {}) {
  return holderOnly
    ? { why: `“${entity}” holds the approved IT budget but has no IT postings or open purchase orders of its own`,
      ownNa: 'its own Total Forecast, Budget Available and Budget Available %',
      notOwn: `the budget held at “${entity}” against the spend of every entity it covers`,
      tile: `all subsidiaries, budget held at “${entity}”` }
    : { why: `“${entity}” has no separately approved IT budget allocation`,
      ownNa: 'its own Budget, Budget Available and Budget Available %',
      notOwn: `not “${entity}”’s allocation`,
      tile: `all subsidiaries, not “${entity}”’s` };
}
/**
 * The HQ / Consolidated figure as a card's main value, where the selected entity's own budget allocation is unavailable
 * (the approved budget is held centrally, and NetSuite states no allocation of it to the entity) and the consolidated
 * figure is calculated: the whole approved budget against the Total Forecast of every entity it covers, the budget and
 * the expenditure on the same scope (All subsidiaries, the budget counted once).
 *
 * kpi: the card, whose value is the entity's N/A. id: budget | available | availablePct.
 * consolidated: { budget, available, availablePct, totalForecast, holders, label } of All subsidiaries for the same
 * fiscal year, natural accounts and filters (app.mjs consolidatedOf). entity: the selected entity. status: the data state
 * of the consolidated figure (its paymentKpis status), when known.
 *
 * The card is labelled HQ / Consolidated (label, basis tag, source chip, note and formula), the entity's own allocation
 * stays N/A beside it with its reason, and nothing is allocated, estimated or attributed to the entity. A negative
 * consolidated Budget Available (or %) keeps the red value and the Over Budget indicator, stated against the
 * consolidated forecast. The card is returned unchanged when its own value is a number or loading, or when the
 * consolidated figure is not available (an N/A stays the reason, never a zero).
 */
export function consolidatedBudgetKpi(kpi, { id, consolidated: cons, entity, status = null } = {}) {
  if (!kpi || !cons || !entity || !CONSOLIDATED_LABEL[id]) return kpi;
  if (typeof kpi.value === 'number' || !isNA(kpi.value) || kpi.value.loading) return kpi;
  const value = cons[id];
  if (typeof value !== 'number' && !value?.loading) return kpi;
  if (typeof cons.budget !== 'number') return kpi;
  const holders = Array.isArray(cons.holders) ? cons.holders.filter(Boolean) : [];
  const held = holders.length === 1 ? `held at “${holders[0]}”` : holders.length ? `held at ${quoted(holders)}` : 'held centrally';
  const forecast = typeof cons.totalForecast === 'number' ? 'Total Forecast of all subsidiaries' : 'Total Forecast of all subsidiaries (still loading)';
  const local = kpi.value;
  const holder = Boolean(cons.holderOnly);
  const over = id !== 'budget' && typeof value === 'number' && value < 0;
  const note = holder
    ? `The budget held at “${entity}” against the ${forecast}: “${entity}” has no IT postings or open purchase orders of its own, so its own balance is N/A.`
    : id === 'budget'
      ? `The whole budget, for every entity it covers (counted once). Not an allocation to “${entity}”: NetSuite states none.`
      : `HQ budget against the ${forecast}. Not “${entity}”’s available budget: “${entity}” has no separately approved IT allocation.`;
  const formula = id === 'budget'
    ? `HQ / Consolidated Budget = Σ verified NetSuite budget lines on the natural accounts in scope, ${held}, for All subsidiaries (each line once). It is not allocated to “${entity}”.`
    : id === 'available'
      ? `HQ / Consolidated Budget Available = full-year approved budget (${held}) − Total Forecast of all subsidiaries (posted actuals + open purchase orders of every entity). The budget and the forecast cover the same scope. “${entity}”’s own Actuals, Hard Commitments and Total Forecast cards are its own; ${holder ? `its own Budget Available is N/A, because it has no IT postings or open purchase orders of its own.` : 'its own Budget Available is N/A until an approved allocation exists.'}`
      : `HQ / Consolidated Budget Available % = HQ / Consolidated Budget Available ÷ full-year approved budget (${held}) × 100, all subsidiaries. ${holder ? `Not “${entity}”’s own percentage: it has no IT postings of its own.` : `Not a “${entity}” percentage.`}`;
  const st = status && status.state && status.state !== 'unavailable'
    ? { ...status, text: `HQ / Consolidated (all subsidiaries): ${status.text ?? ''}`.trim() }
    : typeof value === 'number' ? dataStatus('complete', 'HQ / Consolidated (all subsidiaries): NetSuite budget lines read completely and reconciled.')
      : dataStatus('loading', value?.reason ?? 'Loading the consolidated figures.');
  return {
    ...kpi,
    value,
    label: CONSOLIDATED_LABEL[id],
    basis: { tag: 'HQ / Consolidated', text: CONSOLIDATED_BASIS[id], title: `All subsidiaries, the budget counted once${cons.label ? `. ${cons.label}` : ''}` },
    source: { kind: 'consolidated', tone: 'info', label: 'HQ / Consolidated', text: holder ? `${held} · covers all subsidiaries` : `${held} · not a “${entity}” allocation`, title: cons.label ?? '' },
    secondary: holder
      ? { label: `Own postings only (${entity})`, text: 'N/A — none of its own', title: [local.reason, local.needs].filter(Boolean).join(' ') }
      : { label: `Local allocation (${entity})`, text: 'N/A — Data Required', title: [local.reason, local.needs].filter(Boolean).join(' ') },
    status: st,
    note,
    formula,
    over,
    overText: over ? 'Consolidated Total Forecast exceeds the full-year HQ budget' : undefined,
    consolidated: true,
    reference: false,
    hqBalanceLink: true,
    detailsLabel: 'View consolidated balances →',
    localValue: local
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
