// Finance-confirmed budget ownership mappings (Administration → Financial Configuration), applied to budget lines.
//
// A mapping states, for one fiscal year, which share (%) or amount (CAD) of the approved budget held at one NetSuite
// entity (the holder) on one natural account, or on every natural account in scope, belongs to another entity (the
// target). Only mappings approved by a Finance approver, from an approval log that verifies, are applied.
//
// Rules of application (applyFinanceOwnership):
// - A budget line is governed by Finance when an approved mapping names its holder and its fiscal year contains the
//   line. Governed lines are not attributed by NetSuite dimensions as well (no line is ever counted twice), and what
//   Finance did not allocate stays with the holder.
// - Per fiscal year, holder, natural account and budget version, the consolidated NetSuite budget (every line of the
//   holder in that fiscal year) is split into the approved allocations and the remainder retained at the holder;
//   allocations + retained = the consolidated budget, to the cent. Each line is carried to an entity by the same
//   factor, so the NetSuite phasing of the lines is kept and never invented.
// - Allocations that exceed the consolidated budget, mappings that match no budget line, and an entity that would
//   receive an allocation on a natural account it also budgets itself are not applied: the affected entity's budget is
//   N/A with the reason (never a zero, never a partial figure).
// - All subsidiaries: the consolidated budget is unchanged (counted once); the allocations only explain it.
import { formatCad, formatDate, isNA, loadingValue, na } from './model.mjs';

const round2 = x => Math.round(x * 100) / 100;
const cad = x => formatCad(x);
const pct = x => `${Number(x).toLocaleString('en-CA', { maximumFractionDigits: 4 })} %`;
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-CA')} ${n === 1 ? one : many}`;
const quoteList = (list, max = 3) => `${list.slice(0, max).map(x => `“${x}”`).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;

/** Mappings that are applied: approved, from an approval log that verifies. */
export const appliedMappings = rules => (Array.isArray(rules) ? rules.filter(r => r?.status === 'approved' && r.verified !== false) : []);
export const MAPPING_STATUS = Object.freeze({
  draft: 'Awaiting approval (not applied)', approved: 'Approved (applied)', rejected: 'Rejected', withdrawn: 'Withdrawn', revoked: 'Revoked', superseded: 'Superseded'
});
const leaf = path => (typeof path === 'string' && path ? path.split(' : ').at(-1) : null);
export const accountText = a => (!a || a.id === '*' ? 'every natural account in scope'
  : a.label ?? ([a.number, a.name ?? leaf(a.discoveredName)].filter(Boolean).join(' · ') || `account ${a.id}`));
export const allocationText = r => (r.basis === 'share' ? pct(r.value) : cad(r.value));
/** "BOM-0001, approved by … on … (ref …)" */
export const approvalText = r => `${r.id}, approved by ${r.approvedBy ?? '—'} on ${r.approvedAt ? formatDate(r.approvedAt.slice(0, 10)) : '—'}${r.reference ? ` (ref. ${r.reference})` : ''}`;

const covers = (rule, line) => rule.holder === line.subsidiary && line.from >= rule.fiscalYear.from && line.to <= rule.fiscalYear.to;
const onAccount = (rule, account) => rule.account.id === '*' || String(rule.account.id) === String(account.id);

/**
 * The Finance-confirmed ownership of the budget lines.
 * all: every budget line read for the loaded window (each once); lines: those in the view's period window;
 * accountOf(line) → the scope account or null; accounts: the scope's natural accounts; source: { fromDate, toDate }.
 * Returns null when no approved mapping governs a line in scope. Otherwise { governed: Set(line), groups, rules,
 * unmatched, outOfScope, overlaps, forEntity(entity) → { lines, problem, label, summary } }.
 */
export function financeOwnership({ all, lines, accountOf, accounts = [], rules, source = {} }) {
  const applied = appliedMappings(rules);
  if (!applied.length) return null;
  const inScope = lines.filter(accountOf);
  const governing = new Map(); // line → the fiscal-year window of the mappings governing it
  const overlaps = new Set();
  for (const line of inScope) {
    const windows = [...new Set(applied.filter(r => covers(r, line)).map(r => r.fiscalYear.from + '|' + r.fiscalYear.to))];
    if (windows.length > 1) overlaps.add(line);
    if (windows.length) governing.set(line, windows[0]);
  }
  if (!governing.size) return null;

  // Groups: fiscal year × holder × natural account × budget version. The consolidated budget is every line of the
  // holder in that fiscal year (not only the view's period), so an annual allocation reconciles with the annual budget.
  const groups = new Map();
  const keyOf = (fyKey, line, account) => [fyKey, line.subsidiary, account.id, line.version ?? ''].join('|');
  for (const [line, fyKey] of governing) {
    const account = accountOf(line);
    const k = keyOf(fyKey, line, account);
    if (!groups.has(k)) {
      const [from, to] = fyKey.split('|');
      groups.set(k, { key: k, fiscalYear: { from, to }, holder: line.subsidiary, account, version: line.version ?? null, view: [], year: [], budget: 0, allocations: [], allocated: 0, retained: 0, status: 'ok', problem: null });
    }
    groups.get(k).view.push(line);
  }
  for (const line of all) {
    const account = accountOf(line);
    if (!account) continue;
    for (const g of groups.values()) {
      if (g.holder === line.subsidiary && String(g.account.id) === String(account.id) && (g.version ?? '') === (line.version ?? '') && line.from >= g.fiscalYear.from && line.to <= g.fiscalYear.to) g.year.push(line);
    }
  }
  const fullYearRead = g => (!source.fromDate || source.fromDate <= g.fiscalYear.from) && (!source.toDate || source.toDate >= g.fiscalYear.to);
  for (const g of groups.values()) {
    g.budget = round2(g.year.reduce((t, l) => t + l.cad, 0));
    const fy = applied.find(r => r.fiscalYear.from === g.fiscalYear.from && r.fiscalYear.to === g.fiscalYear.to)?.fiscalYear ?? g.fiscalYear;
    g.fiscalYear = fy;
    g.rules = applied.filter(r => r.holder === g.holder && r.fiscalYear.from === fy.from && r.fiscalYear.to === fy.to && onAccount(r, g.account));
    g.allocations = g.rules.map(r => ({ rule: r, target: r.target, amount: r.basis === 'share' ? round2(g.budget * r.value / 100) : r.value }));
    g.allocated = round2(g.allocations.reduce((t, a) => t + a.amount, 0));
    g.retained = round2(g.budget - g.allocated);
    const label = `${accountText(g.account)} (${fy.label ?? `${formatDate(fy.from)} – ${formatDate(fy.to)}`}${g.version ? `, version ${g.version}` : ''})`;
    if (!fullYearRead(g)) {
      g.status = 'incomplete';
      g.problem = `Finance-confirmed mappings of ${label} are reconciled with the whole fiscal year’s budget held at “${g.holder}”, but the budget lines read cover ${formatDate(source.fromDate)} – ${formatDate(source.toDate)} only.`;
    } else if (g.allocations.length && (g.allocated > g.budget + 0.005 || (g.budget <= 0 && g.allocated > 0))) {
      g.status = 'over';
      g.problem = `Finance-confirmed allocations of ${label} add to ${cad(g.allocated)}, more than the consolidated budget of ${cad(g.budget)} held at “${g.holder}” in NetSuite (${g.allocations.map(a => `${a.rule.id} ${allocationText(a.rule)} to “${a.target}”`).join('; ')}).`;
    }
  }

  // Mappings that apply to no budget line: of an account outside the scope (not relevant to this report), or of an
  // account in scope (or every account) where the holder has no budget line in that fiscal year (not reconcilable).
  const scopeIds = new Set(accounts.map(a => String(a.id)));
  const viewFrom = lines.length ? lines.reduce((m, l) => (l.from < m ? l.from : m), lines[0].from) : null;
  const viewTo = lines.length ? lines.reduce((m, l) => (l.to > m ? l.to : m), lines[0].to) : null;
  const used = new Set([...groups.values()].flatMap(g => g.rules.map(r => r.id)));
  const outOfScope = [], unmatched = [];
  for (const r of applied) {
    if (used.has(r.id)) continue;
    if (viewFrom && (r.fiscalYear.to < viewFrom || r.fiscalYear.from > viewTo)) continue; // another year
    if (r.account.id !== '*' && !scopeIds.has(String(r.account.id))) outOfScope.push(r);
    else unmatched.push(r);
  }

  const groupList = [...groups.values()];
  const holders = [...new Set(groupList.map(g => g.holder))].sort();
  const targets = [...new Set(applied.filter(r => used.has(r.id)).map(r => r.target))].sort();
  const consolidated = round2(groupList.reduce((t, g) => t + g.budget, 0));
  const allocatedTotal = round2(groupList.reduce((t, g) => t + g.allocated, 0));

  /** One entity's governed budget lines: its allocations and, for a holder, what it retains. */
  function forEntity(entity) {
    const problems = [];
    for (const g of groupList) {
      const involved = g.holder === entity || g.allocations.some(a => a.target === entity);
      if (involved && g.problem) problems.push(g.problem);
    }
    for (const r of unmatched.filter(x => x.target === entity || x.holder === entity)) {
      problems.push(`Mapping ${r.id} (${allocationText(r)} of ${accountText(r.account)} held at “${r.holder}”, ${r.fiscalYear.label}) matches no budget line of “${r.holder}” in NetSuite for that fiscal year, so it cannot be reconciled.`);
    }
    if ([...overlaps].some(l => l.subsidiary === entity || applied.some(r => covers(r, l) && r.target === entity))) {
      problems.push('Finance-confirmed mappings of different fiscal-year windows cover the same budget lines.');
    }
    // An entity receiving an allocation on a natural account it budgets itself in the same fiscal year: if one budget
    // consolidates the other, adding them would count it twice.
    for (const g of groupList.filter(x => x.allocations.some(a => a.target === entity))) {
      const own = all.filter(l => l.subsidiary === entity && accountOf(l) && String(accountOf(l).id) === String(g.account.id) && l.from >= g.fiscalYear.from && l.to <= g.fiscalYear.to);
      if (own.length) problems.push(`“${entity}” holds ${plural(own.length, 'budget line')} of its own on ${accountText(g.account)} in ${g.fiscalYear.label}, and ${g.allocations.filter(a => a.target === entity).map(a => a.rule.id).join(', ')} also allocates the budget held at “${g.holder}” on that account to it; the two are not added, so no budget is counted twice.`);
    }
    if (problems.length) {
      return { problem: na(`${problems.join(' ')} The Finance-confirmed mapping is not applied to “${entity}” until it reconciles; this is not a zero budget.`, 'A Finance editor revises the mapping (Administration → Financial Configuration) and another Finance approver approves it, or Finance corrects the budget in NetSuite.'), lines: [] };
    }
    const out = [];
    const mine = [];
    for (const g of groupList) {
      const isHolder = g.holder === entity;
      const parts = g.allocations.filter(a => a.target === entity);
      if (!isHolder && !parts.length) continue;
      const amount = isHolder ? g.retained : round2(parts.reduce((t, a) => t + a.amount, 0));
      const factor = g.budget ? amount / g.budget : 0;
      const exact = g.view.length === g.year.length; // the view holds the whole fiscal year: carry the amount to the cent
      let carried = 0;
      g.view.forEach((line, i) => {
        const last = exact && i === g.view.length - 1;
        const value = last ? round2(amount - carried) : round2(line.cad * factor);
        carried = round2(carried + value);
        out.push({
          ...line, cad: value, amount: typeof line.amount === 'number' ? round2(line.amount * factor) : line.amount, subsidiary: entity,
          lineId: `${line.lineId ?? ''}#${isHolder ? 'retained' : parts.map(a => a.rule.id).join('+')}`,
          ownership: { source: 'finance', heldAt: g.holder, retained: isHolder, rules: isHolder ? g.allocations.map(a => a.rule) : parts.map(a => a.rule), factor, lineCad: line.cad }
        });
      });
      mine.push({ group: g, amount, isHolder, parts });
    }
    const allocations = mine.filter(m => !m.isHolder);
    const retained = mine.filter(m => m.isHolder);
    const ruleIds = [...new Map(allocations.flatMap(m => m.parts.map(a => [a.rule.id, a.rule]))).values()];
    const yearLabels = [...new Set(mine.map(m => m.group.fiscalYear.label))].join(', ');
    const label = !mine.length ? null
      : `Finance-confirmed budget ownership (${yearLabels}): ${allocations.length ? `${cad(round2(allocations.reduce((t, m) => t + m.amount, 0)))} of the approved budget held at ${quoteList([...new Set(allocations.map(m => m.group.holder))])} allocated to “${entity}” by ${plural(ruleIds.length, 'approved mapping')} (${ruleIds.map(approvalText).join('; ')})` : ''}${allocations.length && retained.length ? '; ' : ''}${retained.length ? `“${entity}” retains ${cad(round2(retained.reduce((t, m) => t + m.amount, 0)))} of its ${cad(round2(retained.reduce((t, m) => t + m.group.budget, 0)))} budget after the approved allocations to ${quoteList([...new Set(retained.flatMap(m => m.group.allocations.map(a => a.target)))]) || 'no other entity'}` : ''}. Reconciled with the consolidated NetSuite budget: allocations + retained = ${cad(consolidated)} held at ${quoteList(holders)}; each line is carried to one entity by its approved factor, never counted twice. Supersedes the NetSuite-derived attribution for these lines.`;
    return { lines: out, label, summary: { allocations, retained, rules: ruleIds, amount: round2(mine.reduce((t, m) => t + m.amount, 0)) } };
  }

  /** The consolidated view: every governed line once, with the approved allocations as the explanation. */
  const consolidatedLabel = `Finance-confirmed budget ownership: ${cad(allocatedTotal)} of the ${cad(consolidated)} budget held at ${quoteList(holders)} is allocated to ${quoteList(targets)} by ${plural(used.size, 'approved mapping')}; ${cad(round2(consolidated - allocatedTotal))} is retained at ${quoteList(holders)}. All subsidiaries counts the consolidated budget once.${groupList.some(g => g.problem) || unmatched.length ? ` ${plural(groupList.filter(g => g.problem).length + unmatched.length, 'mapping group')} do not reconcile and are not applied to the entities concerned.` : ''}`;

  return { governed: new Set(governing.keys()), groups: groupList, rules: applied, unmatched, outOfScope, overlaps, holders, targets, consolidated, allocated: allocatedTotal, consolidatedLabel, forEntity };
}

/**
 * The reconciliation table of Administration → Financial Configuration: per fiscal year, holder and natural account,
 * the consolidated NetSuite budget, each approved allocation, the retained remainder and the status.
 */
export function reconciliationRows(fo) {
  if (!fo) return [];
  return fo.groups.filter(g => g.allocations.length).map(g => ({
    fiscalYear: g.fiscalYear.label ?? `${g.fiscalYear.from} – ${g.fiscalYear.to}`, holder: g.holder, account: accountText(g.account), version: g.version,
    budget: g.budget, allocations: g.allocations.map(a => ({ id: a.rule.id, target: a.target, basis: a.rule.basis, value: a.rule.value, amount: a.amount })),
    allocated: g.allocated, retained: g.retained, status: g.status, problem: g.problem
  }));
}

export { isNA, loadingValue };
