// Small, dependency-free UI components. All text goes through textContent (never innerHTML).
import { NA_LABEL, formatCad, isNA, toCsv } from './model.mjs';

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key.startsWith('aria-') || key.startsWith('data-') || ['role', 'tabindex', 'scope', 'for', 'title', 'colspan', 'hidden'].includes(key)) node.setAttribute(key, value === true ? '' : value);
    else node[key] = value;
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}
export function svg(tag, attrs = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------- formatting ----------
// An amount that rounds to zero at the displayed precision (including −0) shows as 0, never “−CAD 0”.
const zeroed = (value, digits) => (typeof value === 'number' && Math.abs(value) < 0.5 * 10 ** -digits ? 0 : value);
export const cad = (value, compact = false) => formatCad(zeroed(value, 0), { compact });
export const pct = (share, digits = 0) => (typeof share === 'number' && Number.isFinite(share) ? (share * 100).toFixed(digits) + '%' : '—');
export const num = n => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-CA') : '—');
export const signedPct = share => (typeof share === 'number' && Number.isFinite(share) ? `${share >= 0 ? '▲' : '▼'} ${Math.abs(share * 100).toFixed(1)}%` : '—');
export function money(amount, currency, digits = 2) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  amount = zeroed(amount, digits);
  try {
    return new Intl.NumberFormat('en-CA', { style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: Number.isInteger(amount) ? 0 : digits, maximumFractionDigits: digits }).format(amount).replace(/\u00a0/g, ' ');
  } catch {
    return amount.toLocaleString('en-CA', { maximumFractionDigits: digits }) + ' ' + (currency ?? '');
  }
}
export const dateTime = iso => (iso ? new Date(iso).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

/** "N/A — Data Required" with its reason always visible, so unavailable never reads as zero. */
export function naBlock(value, compact = false) {
  return el('div', { class: 'na' + (compact ? ' compact' : ''), title: [value.reason, value.needs].filter(Boolean).join(' ') },
    el('span', { class: 'na-label', text: NA_LABEL }),
    compact ? null : el('span', { class: 'na-reason', text: value.reason }));
}
export const valueOrNa = (value, format = v => cad(v, true)) => (isNA(value) ? naBlock(value, true) : el('span', { text: format(value) }));

// ---------- tooltip ----------
const tip = () => document.getElementById('tooltip');
export function showTip(lines, x, y) {
  const node = tip();
  node.replaceChildren(el('strong', { text: lines[0] }), ...lines.slice(1).filter(Boolean).map(text => el('span', { text })));
  node.hidden = false;
  const { width, height } = node.getBoundingClientRect();
  node.style.left = Math.max(8, Math.min(x + 14, innerWidth - width - 8)) + 'px';
  node.style.top = Math.max(8, y + height + 28 > innerHeight ? y - height - 12 : y + 16) + 'px';
}
export const hideTip = () => { const node = tip(); if (node) node.hidden = true; };
export function bindTip(node, linesFn) {
  node.addEventListener('pointermove', e => showTip(linesFn(), e.clientX, e.clientY));
  node.addEventListener('pointerleave', hideTip);
  node.addEventListener('focus', () => { const r = node.getBoundingClientRect(); showTip(linesFn(), r.left + r.width / 2, r.top); });
  node.addEventListener('blur', hideTip);
  return node;
}

// ---------- icons (inline SVG, decorative) ----------
const ICONS = {
  budget: 'M3 5h18v4H3zM5 9v10h14V9M9 13h6', actual: 'M4 20V10M10 20V4M16 20v-7M22 20H2', commit: 'M4 12l5 5L20 6',
  remaining: 'M4 6h16M4 12h10M4 18h6', gauge: 'M4 16a8 8 0 0 1 16 0M12 16l4-5', forecast: 'M3 17l6-6 4 4 7-8M15 7h5v5',
  variance: 'M12 3v18M5 8l7-5 7 5M5 16h14', alert: 'M12 3l10 18H2zM12 10v5M12 18h.01', health: 'M3 12h4l3-7 4 14 3-7h4',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01', chart: 'M4 20V10M10 20V4M16 20v-7', table: 'M3 5h18v14H3zM3 10h18M9 5v14',
  trend: 'M3 17l6-6 4 4 7-8', map: 'M9 4l6 2 6-2v16l-6 2-6-2-6 2V6zM9 4v16M15 6v16', download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', info: 'M12 8h.01M11 12h1v5h1M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7', bookmark: 'M6 3h12v18l-6-4-6 4z', user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  paid: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12l3 3 5-6', clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2', process: 'M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4',
  close: 'M6 6l12 12M18 6L6 18', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5', filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  // KPI cards: wallet (budget), receipt (actuals), clipboard (commitments), piggy bank (available), percent.
  wallet: 'M3 7h15a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H3zM3 7l12-4v4M17 13h.01', receipt: 'M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2zM9 8h6M9 12h6M9 16h4',
  clipboard: 'M9 4h6v3H9zM7 5H5v16h14V5h-2M9 12l2 2 4-4', piggy: 'M5 11a7 6 0 0 1 13-2h2v4h-2a7 6 0 0 1-3 4v3h-3v-2H9v2H6v-4a6 6 0 0 1-1-5zM15 10h.01',
  percent: 'M19 5L5 19M7 6a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM17 15a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z', file: 'M14 3H6v18h12V7zM14 3v4h4M9 13h6M9 17h6',
  print: 'M6 9V3h12v6M6 18H4v-7h16v7h-2M8 14h8v7H8z', chevron: 'M9 6l6 6-6 6'
};
export function icon(name, size = 16) {
  const s = svg('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', class: 'icon', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  s.append(svg('path', { d: ICONS[name] ?? ICONS.info }));
  return s;
}

// ---------- severity chips (always icon + label) ----------
export const SEVERITY_LABEL = { critical: '▲ Critical', warning: '◆ Warning', info: 'ⓘ Info', ok: '✓ OK', na: '○ N/A' };
export const chip = (severity, text = SEVERITY_LABEL[severity]) => el('span', { class: 'chip ' + severity, text });

// ---------- tables ----------
/** cells: string | number | { text, value, cls, title, node } */
export function dataTable({ headers, rows, numeric = [], caption, onRow }) {
  const numericSet = new Set(numeric);
  const table = el('table', {},
    caption ? el('caption', { class: 'sr', text: caption }) : null,
    el('thead', {}, el('tr', {}, ...headers.map((h, i) => el('th', { scope: 'col', class: numericSet.has(i) ? 'num' : '', text: h })))),
    el('tbody', {}, ...rows.map(cells => {
      const tr = el('tr', {}, ...cells.map((c, i) => {
        const cls = (numericSet.has(i) ? 'num ' : '') + (c?.cls ?? '');
        if (c && typeof c === 'object' && c.node) return el('td', { class: cls }, c.node);
        const text = c && typeof c === 'object' ? c.text : typeof c === 'number' ? c.toLocaleString('en-CA') : (c ?? '');
        return el('td', { class: cls, text, title: c?.title });
      }));
      if (onRow) { tr.tabIndex = 0; tr.classList.add('clickable'); tr.addEventListener('click', () => onRow(cells)); tr.addEventListener('keydown', e => { if (e.key === 'Enter') onRow(cells); }); }
      return tr;
    })));
  return el('div', { class: 'table-scroll' }, table);
}
export const cellValue = c => (c && typeof c === 'object' ? (c.value ?? c.text ?? '') : c);

export function downloadCsv(filename, headers, rows) {
  const blob = new Blob(['\ufeff' + toCsv(headers, rows.map(r => r.map(cellValue)))], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename.replace(/[^\w.-]+/g, '-') });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- panel with functional view controls ----------
const VIEW_META = { chart: ['chart', 'Chart'], table: ['table', 'Table'], trend: ['trend', 'Trend'], map: ['map', 'Map'] };
/**
 * spec: { id, title, subtitle, icon, chart(ctx)->Node, table(ctx)->{headers,rows,numeric}, tableView(ctx)->Node (drawn in table mode instead of
 *         the plain table; table still feeds the CSV export), trend(ctx)->Node | string(reason),
 *         map(ctx)->Node | string(reason), details(ctx)->detailsSpec, footer(ctx)->Node, compact }
 * A view given as a string is shown disabled, with that string as the explanation.
 */
/**
 * The scope of a chart or table, beside its heading: the selected entity, or All subsidiaries. Every panel shows it, so
 * a reader always knows whose figures they are. Null where the panel is not about the filtered records (spec.scope false).
 */
export function scopeChip(ctx) {
  const entity = ctx?.state?.filters?.subsidiary || '';
  return el('span', { class: 'scope-chip' + (entity ? ' is-entity' : ''), 'data-entity': entity || 'all', title: entity ? `Selected entity: ${entity}` : 'All subsidiaries (consolidated)', text: entity || 'All subsidiaries' });
}
export function panel(ctx, spec) {
  const modes = ctx.panelModes;
  const available = mode => typeof spec[mode] === 'function';
  let mode = modes.get(spec.id) ?? (available('chart') ? 'chart' : 'table');
  if (!available(mode)) mode = available('chart') ? 'chart' : 'table';
  const body = el('div', { class: 'panel-body' });
  const note = el('p', { class: 'panel-note', role: 'status', hidden: true });
  const section = el('section', { class: 'card panel' + (spec.wide ? ' wide' : ''), id: 'panel-' + spec.id, 'aria-labelledby': 'title-' + spec.id });
  const buttons = {};
  const draw = () => {
    body.replaceChildren();
    try {
      if (mode === 'table' && spec.tableView) body.append(spec.tableView(ctx, body)); // e.g. an expandable report; spec.table still exports
      else if (mode === 'table') {
        const t = spec.table(ctx);
        body.append(t.rows.length ? dataTable(t) : el('p', { class: 'empty', text: t.empty ?? 'No rows in the current scope.' }));
      } else body.append(spec[mode](ctx, body));
    } catch (error) {
      body.append(el('p', { class: 'empty', text: 'This view could not be drawn: ' + error.message }));
    }
    for (const [m, b] of Object.entries(buttons)) b.setAttribute('aria-pressed', String(m === mode));
  };
  const toolbar = el('div', { class: 'panel-tools', role: 'toolbar', 'aria-label': spec.title + ' controls' });
  const seg = el('div', { class: 'seg' });
  for (const [m, [ic, label]] of Object.entries(VIEW_META)) {
    if (spec[m] === undefined) continue;
    const reason = typeof spec[m] === 'string' ? spec[m] : null;
    const button = el('button', { type: 'button', class: 'seg-btn', 'aria-pressed': String(m === mode), 'aria-disabled': reason ? 'true' : null, title: reason ? `${label} view unavailable: ${reason}` : `View ${label.toLowerCase()}` }, icon(ic, 14), el('span', { text: label }));
    button.addEventListener('click', () => {
      if (reason) { note.textContent = `${label} view unavailable: ${reason}`; note.hidden = false; return; }
      note.hidden = true;
      mode = m;
      modes.set(spec.id, m);
      draw();
    });
    buttons[m] = button;
    seg.append(button);
  }
  toolbar.append(seg);
  if (spec.table) {
    toolbar.append(el('button', { type: 'button', class: 'tool', title: 'Export this analysis as CSV', 'aria-label': 'Export ' + spec.title + ' as CSV', onclick: () => {
      const t = spec.table(ctx);
      downloadCsv(`ni-mit-it-${spec.id}-${ctx.view.today}.csv`, t.headers, t.rows);
    } }, icon('download', 14), el('span', { class: 'tool-label', text: 'Export' })));
  }
  toolbar.append(el('button', { type: 'button', class: 'tool', title: 'Fullscreen', 'aria-label': 'Show ' + spec.title + ' fullscreen', onclick: () => {
    if (document.fullscreenElement) document.exitFullscreen(); else section.requestFullscreen?.().then(draw).catch(() => {});
  } }, icon('expand', 14), el('span', { class: 'tool-label', text: 'Fullscreen' })));
  if (spec.details) {
    toolbar.append(el('button', { type: 'button', class: 'tool details-btn', title: 'View details', onclick: () => ctx.openDetails(spec.details(ctx)) }, icon('info', 14), el('span', { text: 'View details' })));
  }
  section.addEventListener('fullscreenchange', () => requestAnimationFrame(draw));
  section.append(
    el('div', { class: 'panel-head' },
      el('div', { class: 'panel-titles' }, el('h3', { id: 'title-' + spec.id, class: 'panel-title' }, spec.icon ? icon(spec.icon, 16) : null, el('span', { text: spec.title }), spec.scope === false ? null : scopeChip(ctx)),
        spec.subtitle ? el('p', { class: 'panel-sub', text: spec.subtitle }) : null),
      toolbar),
    // lead: an optional line between the heading and the body (e.g. a budget panel's scope switch and reconciliation).
    note, ...(spec.lead ? [spec.lead(ctx)].filter(Boolean) : []), body, ...(spec.footer ? [spec.footer(ctx)] : []));
  section.redraw = draw;
  ctx.onLayout(() => draw());
  draw();
  return section;
}

// ---------- KPI card ----------
/**
 * One executive KPI: icon, label and data state on top, the value (compact, with the exact amount beneath), the
 * comparison where real comparison data exists, the note, and How calculated / View details. While loading, the
 * value area is a skeleton with the text “Loading…”; unavailable shows N/A with its reason. Never a zero stand-in.
 */
/** The Over Budget indicator: an icon and a label beside the red figure, never colour alone. */
export const overBudgetChip = (text = '▲ Over budget') => el('span', { class: 'chip critical over-chip', text });
export function kpiCard(kpi, { spark, onDetails, detailsLabel = 'View details →' } = {}) {
  const st = kpi.status ?? null;
  const loading = Boolean(kpi.value?.loading);
  // over: a negative Budget Available (or %) — the total forecast exceeds the approved budget. Shown in red with the
  // Over Budget indicator and what it is measured against.
  const over = kpi.over === true && typeof kpi.value === 'number' && kpi.value < 0;
  const vcls = 'kpi-value' + (over ? ' negative' : '');
  const value = loading ? el('div', { class: 'kpi-value kpi-loading', title: kpi.value.reason }, el('span', { class: 'skeleton-text', text: 'Loading…' }))
    : isNA(kpi.value) ? naBlock(kpi.value, true)
      : kpi.format === 'pct' ? el('div', { class: vcls, text: pct(kpi.value, 1) })
        : el('div', { class: vcls, text: cad(kpi.value, true), title: cad(kpi.value) });
  const overLine = over ? el('div', { class: 'kpi-over', role: 'note' }, overBudgetChip(), kpi.overText ? el('span', { text: ' ' + kpi.overText }) : null) : null;
  // The exact value is always visible beneath the compact one, so a reader can reconcile it to the report.
  const exact = typeof kpi.value === 'number' && kpi.format !== 'pct' ? el('div', { class: 'kpi-exact', text: cad(kpi.value) }) : null;
  // A trend only where there is real comparison data (e.g. the same period one year earlier); spend up is shown in
  // red, down in green, always with the arrow and the label (never colour alone).
  const change = typeof kpi.change === 'number'
    ? el('div', { class: 'kpi-change ' + (kpi.change >= 0 ? 'up' : 'down') }, el('strong', { class: 'trend-pill', text: signedPct(kpi.change) }), el('span', { text: ' ' + kpi.changeLabel }))
    : kpi.changeLabel ? el('div', { class: 'kpi-change muted', text: kpi.changeLabel }) : null;
  const secondary = kpi.secondary ? el('div', { class: 'kpi-secondary', title: kpi.secondary.title ?? null }, el('span', { text: kpi.secondary.label + ': ' }),
    el('strong', { class: kpi.secondary.negative ? 'negative' : null, text: typeof kpi.secondary.value === 'number' ? cad(kpi.secondary.value, true) : kpi.secondary.text ?? NA_LABEL, title: typeof kpi.secondary.value === 'number' ? cad(kpi.secondary.value) : '' }),
    kpi.secondary.negative ? el('span', { text: ' ' }) : null, kpi.secondary.negative ? overBudgetChip() : null) : null;
  const status = st ? el('div', { class: 'kpi-status', title: st.text }, chip(st.tone, st.label), el('span', { class: 'kpi-status-text', text: st.text })) : null;
  const formula = el('p', { class: 'kpi-formula-text', hidden: true, text: kpi.formula ?? '' });
  const how = el('button', { type: 'button', class: 'kpi-formula', 'aria-expanded': 'false', title: kpi.formula ?? '', text: 'How calculated' });
  how.addEventListener('click', () => { const open = formula.hidden; formula.hidden = !open; how.setAttribute('aria-expanded', String(open)); });
  return el('article', { class: 'card kpi' + (kpi.entity?.scope === 'independent' ? ' is-independent' : '') + (isNA(kpi.value) && !loading ? ' is-na' : '') + (loading ? ' is-loading' : '') + (kpi.partial ? ' is-partial' : '') + (over ? ' is-over' : '') + (kpi.consolidated ? ' is-consolidated' : '') + (st ? ' state-' + st.state : ''), 'data-kpi': kpi.id ?? null, 'data-over': over ? 'true' : null,
    // HQ / Consolidated: the figure is the consolidated one (all subsidiaries), never the filtered entity's own.
    'data-scope': kpi.consolidated ? 'consolidated' : null, 'aria-busy': loading ? 'true' : null },
    el('div', { class: 'kpi-head' }, el('span', { class: 'kpi-icon' }, icon(kpi.icon, 18)), el('span', { class: 'kpi-label', text: kpi.label })),
    // The card's scope (its subtitle): the selected entity, All subsidiaries, or a figure the entity filter does not change.
    kpi.entity ? el('div', { class: 'kpi-entity', 'data-entity-scope': kpi.entity.scope, title: kpi.entity.title ?? kpi.entity.text, text: kpi.entity.text }) : null,
    // The reporting basis of the figure (e.g. full-year budget vs year-to-date actuals), so different bases are never read as one.
    kpi.basis ? el('div', { class: 'kpi-basis', title: kpi.basis.title ?? kpi.basis.text }, el('b', { text: kpi.basis.tag + ' · ' }), el('span', { text: kpi.basis.text })) : null,
    // Where the budget's ownership comes from: Finance-confirmed (an approved mapping) or NetSuite-derived (budget lines
    // and their dimensions), always named, so the two are never confused.
    kpi.source ? el('div', { class: 'kpi-source', 'data-source': kpi.source.kind, title: kpi.source.title ?? kpi.source.text }, chip(kpi.source.tone, kpi.source.label), el('span', { text: ' ' + kpi.source.text })) : null,
    value, exact, overLine, secondary, change, status,
    kpi.note ? el('div', { class: 'kpi-note', text: kpi.note }) : isNA(kpi.value) && !loading ? el('div', { class: 'kpi-note', text: kpi.value.reason }) : null,
    spark ?? null,
    formula,
    el('div', { class: 'kpi-foot' }, how,
      el('button', { type: 'button', class: 'link-btn', text: detailsLabel, 'aria-label': detailsLabel.replace(/\s*→$/, '') + ': ' + kpi.label, onclick: onDetails })));
}

export function meter(fraction, label) {
  const bar = el('div', { class: 'meter-fill' });
  bar.style.width = (typeof fraction === 'number' ? Math.max(0, Math.min(1, fraction)) * 100 : 0) + '%';
  return el('div', { class: 'meter', role: 'img', 'aria-label': `${label}: ${pct(fraction)}` }, bar);
}
