// SVG charts for the IT dashboard. One value axis per chart (no dual axes); hover and keyboard
// focus show exact values; every chart is paired with a table view by its panel.
import { bindTip, el, pct, svg } from './ui.mjs';

const INK = '#1d2a35', MUTED = '#5d6b78', GRID = '#e6eaee', CARMINE = '#9D2130', CONTEXT = '#8a9bab';
// Approved budget in Charcoal (#17374b) beside actual expenditure in Carmine, in every budget chart.
const BUDGET = '#17374b';
const compact = v => new Intl.NumberFormat('en-CA', { notation: 'compact', maximumFractionDigits: 1 }).format(v);

export function niceTicks(min, max, count = 4) {
  if (min === max) { max = min + 1; }
  const rough = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= rough);
  const ticks = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 1e-6; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  if (ticks.at(-1) < max) ticks.push(ticks.at(-1) + step);
  return ticks;
}

export function legend(items) {
  return el('div', { class: 'legend' }, ...items.map(i => el('span', { class: 'legend-item' + (i.na ? ' is-na' : '') },
    el('i', { class: 'swatch' + (i.dashed ? ' dashed' : '') + (i.line ? ' line' : ''), style: `--c:${i.color}` }), el('span', { text: i.label }))));
}

const empty = text => el('p', { class: 'empty', text });
export const DRILL_HINT = 'Select for the detailed breakdown';
/** Makes a chart mark open a drill-down (click, Enter or Space). No callback: the mark stays informational. */
function selectable(node, fn) {
  if (!fn) return node;
  node.classList.add('drill');
  node.setAttribute('role', 'button');
  node.addEventListener('click', event => { event.stopPropagation(); fn(); });
  node.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); fn(); } });
  return node;
}
const hinted = (lines, on) => (on ? [...lines, DRILL_HINT] : lines);
const fit = (text, px, charPx = 6.4) => { const max = Math.max(4, Math.floor(px / charPx)); return text.length > max ? text.slice(0, max - 1) + '…' : text; };

function yAxis(root, { ticks, y, left, right, format = compact }) {
  const g = svg('g', { class: 'grid' });
  for (const t of ticks) {
    g.append(svg('line', { x1: left, x2: right, y1: y(t), y2: y(t), stroke: t === 0 ? '#c9d1d8' : GRID }));
    g.append(svg('text', { x: left - 6, y: y(t) + 4, 'text-anchor': 'end', class: 'tick' }, format(t)));
  }
  root.append(g);
}

// Rounded at the data end, square at the baseline.
function columnPath(x0, x1, base, top, radius = 3) {
  const r = Math.min(radius, (x1 - x0) / 2, Math.abs(base - top));
  const s = top <= base ? 1 : -1;
  return `M${x0},${base} V${top + s * r} Q${x0},${top} ${x0 + r},${top} H${x1 - r} Q${x1},${top} ${x1},${top + s * r} V${base} Z`;
}

/**
 * Grouped columns with optional line overlays on the same axis.
 * series: [{ name, color, values: (number|null)[], partial?: bool[] }], overlays: [{ name, color, values, dashed }]
 * dim: bool[] (categories outside the selected period), marks: bool[] (anomaly markers)
 */
export function columnChart({ width, height = 250, labels, series, overlays = [], format, tickFormat = compact, dim = [], marks = [], naSeries = [], onSelect = null }) {
  const all = [...series, ...overlays].flatMap(s => s.values).filter(v => typeof v === 'number');
  if (!all.length) return empty('No values in the current scope.');
  const W = Math.max(280, width), H = height, L = 50, R = 8, T = 16, B = 28;
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all));
  const lo = ticks[0], hi = ticks.at(-1);
  const y = v => T + (hi - v) / (hi - lo || 1) * (H - T - B);
  const band = (W - L - R) / labels.length;
  const barW = Math.max(3, Math.min(22, (band * 0.72 - (series.length - 1) * 2) / series.length));
  const groupW = barW * series.length + (series.length - 1) * 2;
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': series.map(s => s.name).join(' and ') + ' by month. Use the table view for exact values.' });
  yAxis(root, { ticks, y, left: L, right: W - R, format: tickFormat });
  const every = Math.max(1, Math.ceil(labels.length * 44 / (W - L - R)));
  // Tick labels are cut to the space they have (about 6.5px a character); the tooltip keeps the full label.
  const fit = Math.max(3, Math.floor((band * every - 6) / 6.5));
  const short = label => (String(label).length > fit ? String(label).slice(0, fit - 1) + '…' : label);
  labels.forEach((label, i) => {
    const cx = L + band * i + band / 2;
    const g = svg('g', { opacity: dim[i] ? 0.35 : 1 });
    series.forEach((s, k) => {
      const v = s.values[i];
      if (typeof v !== 'number') return;
      const x0 = cx - groupW / 2 + k * (barW + 2);
      g.append(svg('path', { d: columnPath(x0, x0 + barW, y(0), y(v)), fill: s.color, 'fill-opacity': s.partial?.[i] ? 0.45 : 1 }));
    });
    if (marks[i]) g.append(svg('text', { x: cx, y: T + 2, 'text-anchor': 'middle', class: 'mark' }, '▲'));
    root.append(g);
    if (i % every === 0) root.append(svg('text', { x: cx, y: H - 8, 'text-anchor': 'middle', class: 'tick' }, short(label)));
    const hit = svg('rect', { x: L + band * i, y: T, width: band, height: H - T - B, class: 'hit', tabindex: 0, 'aria-label': label });
    bindTip(hit, () => hinted([label, ...series.map(s => `${s.name}: ${typeof s.values[i] === 'number' ? format(s.values[i]) : 'N/A'}${s.partial?.[i] ? ' (partial)' : ''}`),
      ...overlays.map(o => (typeof o.values[i] === 'number' ? `${o.name}: ${format(o.values[i])}` : null)), marks[i] ? 'Anomaly against trailing 3-month average' : null], onSelect));
    root.append(selectable(hit, onSelect && (() => onSelect(i))));
  });
  for (const o of overlays) {
    const pts = o.values.map((v, i) => (typeof v === 'number' ? [L + band * i + band / 2, y(v)] : null));
    let d = '';
    pts.forEach((p, i) => { if (p) d += (d && pts[i - 1] ? 'L' : 'M') + p[0] + ',' + p[1] + ' '; });
    root.append(svg('path', { d, fill: 'none', stroke: o.color, 'stroke-width': 2, 'stroke-dasharray': o.dashed ? '5 4' : null, 'pointer-events': 'none' }));
    for (const p of pts) if (p) root.append(svg('circle', { cx: p[0], cy: p[1], r: 4, fill: '#fff', stroke: o.color, 'stroke-width': 2, 'pointer-events': 'none' }));
  }
  const keys = [...series.map(s => ({ label: s.name, color: s.color })), ...overlays.map(o => ({ label: o.name, color: o.color, dashed: o.dashed, line: true })), ...naSeries.map(n => ({ label: n, color: '#c9d1d8', na: true }))];
  return el('div', { class: 'chart' }, keys.length > 1 ? legend(keys) : null, root);
}

/** Lines on one axis. series: [{ name, color, values, dashed }] */
export function lineChart({ width, height = 230, labels, series, format, tickFormat = compact, naSeries = [], onSelect = null }) {
  const all = series.flatMap(s => s.values).filter(v => typeof v === 'number');
  if (!all.length) return empty('No values in the current scope.');
  const W = Math.max(280, width), H = height, L = 50, R = 12, T = 14, B = 26;
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all));
  const lo = ticks[0], hi = ticks.at(-1);
  const y = v => T + (hi - v) / (hi - lo || 1) * (H - T - B);
  const x = i => L + (labels.length === 1 ? (W - L - R) / 2 : i * (W - L - R) / (labels.length - 1));
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': series.map(s => s.name).join(' and ') + '. Use the table view for exact values.' });
  yAxis(root, { ticks, y, left: L, right: W - R, format: tickFormat });
  const every = Math.max(1, Math.ceil(labels.length * 44 / (W - L - R)));
  labels.forEach((label, i) => { if (i % every === 0) root.append(svg('text', { x: x(i), y: H - 7, 'text-anchor': 'middle', class: 'tick' }, label)); });
  for (const s of series) {
    let d = '';
    s.values.forEach((v, i) => { if (typeof v === 'number') d += (d && typeof s.values[i - 1] === 'number' ? 'L' : 'M') + x(i) + ',' + y(v) + ' '; });
    root.append(svg('path', { d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-dasharray': s.dashed ? '5 4' : null, 'stroke-linejoin': 'round' }));
    s.values.forEach((v, i) => { if (typeof v === 'number') root.append(svg('circle', { cx: x(i), cy: y(v), r: 4, fill: s.dashed ? '#fff' : s.color, stroke: s.dashed ? s.color : '#fff', 'stroke-width': 2 })); });
  }
  const cross = svg('line', { y1: T, y2: H - B, stroke: '#9aa6b2', 'stroke-width': 1, visibility: 'hidden', 'pointer-events': 'none' });
  root.append(cross);
  const step = labels.length > 1 ? (W - L - R) / (labels.length - 1) : W - L - R;
  labels.forEach((label, i) => {
    const hit = svg('rect', { x: x(i) - step / 2, y: T, width: step, height: H - T - B, class: 'hit', tabindex: 0, 'aria-label': label });
    bindTip(hit, () => { cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible'); return hinted([label, ...series.map(s => `${s.name}: ${typeof s.values[i] === 'number' ? format(s.values[i]) : 'N/A'}`)], onSelect); });
    hit.addEventListener('pointerleave', () => cross.setAttribute('visibility', 'hidden'));
    root.append(selectable(hit, onSelect && (() => onSelect(i))));
  });
  return el('div', { class: 'chart' }, legend([...series.map(s => ({ label: s.name, color: s.color, dashed: s.dashed, line: true })), ...naSeries.map(n => ({ label: n, color: '#c9d1d8', na: true }))]), root);
}

/** Donut for part-to-whole with fixed category order (colour follows the category). */
export function donut({ items, format, centerTop, centerBottom, size = 168, onSelect = null }) {
  const positive = items.filter(i => i.value > 0);
  const total = positive.reduce((s, i) => s + i.value, 0);
  if (!total) return empty('No positive spend to show as shares.');
  const r = size / 2, inner = r * 0.62;
  const root = svg('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'Share of IT spend by category. Values are listed beside the chart.' });
  let angle = -Math.PI / 2;
  for (const item of positive) {
    const sweep = item.value / total * Math.PI * 2;
    const a0 = angle, a1 = angle + sweep;
    angle = a1;
    const large = sweep > Math.PI ? 1 : 0;
    const p = (a, rr) => [r + rr * Math.cos(a), r + rr * Math.sin(a)];
    const [x0, y0] = p(a0, r - 1), [x1, y1] = p(a1, r - 1), [x2, y2] = p(a1, inner), [x3, y3] = p(a0, inner);
    const d = sweep >= Math.PI * 2 - 1e-6
      ? `M${r},1 A${r - 1},${r - 1} 0 1 1 ${r - 0.01},1 Z M${r},${r - inner} A${inner},${inner} 0 1 0 ${r + 0.01},${r - inner} Z`
      : `M${x0},${y0} A${r - 1},${r - 1} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${inner},${inner} 0 ${large} 0 ${x3},${y3} Z`;
    const slice = svg('path', { d, fill: item.color, stroke: '#fff', 'stroke-width': 2, tabindex: 0, class: 'slice', 'aria-label': `${item.label}: ${format(item.value)}, ${pct(item.value / total)}` });
    bindTip(slice, () => hinted([item.label, format(item.value), `${pct(item.value / total, 1)} of IT spend`], onSelect));
    root.append(selectable(slice, onSelect && (() => onSelect(item))));
  }
  root.append(svg('text', { x: r, y: r - 2, 'text-anchor': 'middle', class: 'donut-value' }, centerTop));
  root.append(svg('text', { x: r, y: r + 15, 'text-anchor': 'middle', class: 'donut-label' }, centerBottom));
  const list = el('ul', { class: 'donut-legend' }, ...items.map(i => selectable(el('li', onSelect ? { tabindex: 0, title: DRILL_HINT } : {},
    el('i', { class: 'swatch', style: `--c:${i.color}` }), el('span', { class: 'dl-label', text: i.label }),
    el('span', { class: 'dl-value', text: format(i.value) }), el('span', { class: 'dl-share', text: total ? pct(i.value / total, 1) : '—' })), onSelect && (() => onSelect(i)))));
  return el('div', { class: 'donut' }, root, list);
}

/** Pareto on one percentage axis: bars are each vendor's share, the line is the running share. */
export function paretoChart({ width, items, format, onSelect = null }) {
  if (!items.length) return empty('No vendor-attributed spend in the current scope.');
  const W = Math.max(300, width), rowH = 24, T = 8, B = 26;
  const labelW = Math.min(190, Math.max(110, W * 0.34)), L = labelW + 8, R = 78;
  const H = T + items.length * rowH + B;
  const x = share => L + Math.max(0, share) * (W - L - R);
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Top vendors by share of vendor-attributed IT spend with cumulative share. Use the table view for exact values.' });
  for (const t of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
    root.append(svg('line', { x1: x(t), x2: x(t), y1: T, y2: H - B, stroke: t === 0.8 ? '#9aa6b2' : GRID, 'stroke-dasharray': t === 0.8 ? '4 3' : null }));
    root.append(svg('text', { x: x(t), y: H - 8, 'text-anchor': 'middle', class: 'tick' }, pct(t)));
  }
  const pts = [];
  items.forEach((item, i) => {
    const cy = T + i * rowH + rowH / 2;
    const name = fit(item.label, labelW - 4);
    root.append(svg('text', { x: labelW, y: cy + 4, 'text-anchor': 'end', class: 'row-label' }, name));
    const w = Math.max(1, x(item.share) - L);
    root.append(svg('path', { d: `M${L},${cy - 6} H${L + w - 3} Q${L + w},${cy - 6} ${L + w},${cy - 3} V${cy + 3} Q${L + w},${cy + 6} ${L + w - 3},${cy + 6} H${L} Z`, fill: CARMINE }));
    root.append(svg('text', { x: W - 2, y: cy + 4, 'text-anchor': 'end', class: 'bar-value' }, format(item.cad)));
    pts.push([x(item.cumulative), cy]);
    const hit = svg('rect', { x: 0, y: cy - rowH / 2, width: W, height: rowH, class: 'hit', tabindex: 0, 'aria-label': `${item.label}: ${format(item.cad)}, ${pct(item.share, 1)}, cumulative ${pct(item.cumulative, 1)}` });
    bindTip(hit, () => hinted([item.label, format(item.cad), `${pct(item.share, 1)} of vendor-attributed spend`, `Cumulative: ${pct(item.cumulative, 1)}`], onSelect));
    root.append(selectable(hit, onSelect && (() => onSelect(item))));
  });
  root.append(svg('polyline', { points: pts.map(p => p.join(',')).join(' '), fill: 'none', stroke: '#c47f00', 'stroke-width': 2, 'pointer-events': 'none' }));
  for (const p of pts) root.append(svg('circle', { cx: p[0], cy: p[1], r: 4, fill: '#fff', stroke: '#c47f00', 'stroke-width': 2, 'pointer-events': 'none' }));
  return el('div', { class: 'chart' }, legend([{ label: 'Vendor share', color: CARMINE }, { label: 'Cumulative share', color: '#c47f00', line: true }, { label: '80% line', color: '#9aa6b2', dashed: true, line: true }]), root);
}

// Sequential single-hue ramp (carmine), light to dark. Zero is the lightest tint; "not loaded" is hatched.
// Spending-intensity scale: green (lower) → yellow → orange → red (higher). Six bands whose limits are the sextiles
// of the cells' own posted CAD (no fixed amounts), rounded to two significant figures. Each band has a text label in
// the legend and every cell its value in the tooltip and table view, so colour is never the only cue.
export const HEAT_COLORS = ['#d3eddb', '#eaf1b1', '#fbe08a', '#f7b45e', '#ea7d47', '#c93a36'];
const nice = x => { if (!(x > 0)) return 0; const p = 10 ** (Math.floor(Math.log10(x)) - 1); return Math.round(x / p) * p; };
/** Band limits from the data: up to five ascending thresholds (fewer when the cells hold few distinct values). */
export function heatThresholds(values) {
  const v = values.filter(x => typeof x === 'number' && Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (v.length < 2) return [];
  const q = f => v[Math.min(v.length - 1, Math.floor(f * v.length))];
  return [...new Set([1, 2, 3, 4, 5].map(i => nice(q(i / 6))))].filter(t => t > 0 && t < v.at(-1)).sort((a, b) => a - b);
}
/** Band index (0 = lowest) of a value: zero and credits fall in the lowest band. */
export const heatBand = (value, thresholds) => (value > 0 ? thresholds.filter(t => value > t).length : 0);
/** Colour of a band, spread over the six colours when there are fewer bands. */
export const heatColor = (band, bands) => HEAT_COLORS[bands <= 1 ? 0 : Math.round(band * (HEAT_COLORS.length - 1) / (bands - 1))];
// Kept for callers that shade a 0..1 share (not spending intensity).
export const rampColor = f => HEAT_COLORS[Math.min(HEAT_COLORS.length - 1, Math.max(0, Math.round(f * (HEAT_COLORS.length - 1))))];
export function heatLegend(thresholds, format) {
  const bands = thresholds.length + 1;
  const label = i => (bands === 1 ? 'All cells' : i === 0 ? `≤ ${format(thresholds[0])}` : i === bands - 1 ? `> ${format(thresholds[i - 1])}` : `${format(thresholds[i - 1])} – ${format(thresholds[i])}`);
  return el('div', { class: 'heat-legend', role: 'list', 'aria-label': 'Spending intensity bands, posted CAD per cell' },
    el('span', { class: 'heat-legend-title', text: 'Lower spend' }),
    ...Array.from({ length: bands }, (_, i) => el('span', { class: 'heat-band', role: 'listitem' }, el('i', { style: `--c:${heatColor(i, bands)}` }), el('span', { text: label(i) }))),
    el('span', { class: 'heat-legend-title', text: 'Higher spend' }),
    el('span', { class: 'heat-band' }, el('i', { class: 'hatch' }), el('span', { text: 'Not loaded' })));
}
export function heatmapChart({ width, rows, columns, max, format, rowLabel = r => r.key, onSelect = null, cellFormat = compact }) {
  if (!rows.length) return empty('No spend in the current scope.');
  const W = Math.max(300, width), labelW = Math.min(170, W * 0.3), cellH = 26, T = 20, B = 4;
  const cellW = (W - labelW - 4) / columns.length;
  const H = T + rows.length * cellH + B;
  const thresholds = heatThresholds(rows.flatMap(r => r.values));
  const bands = thresholds.length + 1;
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Heatmap of IT spending intensity. Use the table view for exact values.' });
  const defs = svg('defs');
  const pattern = svg('pattern', { id: 'hatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  pattern.append(svg('rect', { width: 6, height: 6, fill: '#f1f3f5' }), svg('line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: '#c3cbd3', 'stroke-width': 2 }));
  defs.append(pattern);
  root.append(defs);
  const every = Math.max(1, Math.ceil(columns.length * 34 / (W - labelW)));
  const showValues = cellW >= 44;
  columns.forEach((c, j) => { if (j % every === 0) root.append(svg('text', { x: labelW + j * cellW + cellW / 2, y: 13, 'text-anchor': 'middle', class: 'tick' }, c)); });
  rows.forEach((row, i) => {
    const yy = T + i * cellH;
    const label = rowLabel(row);
    root.append(svg('text', { x: labelW - 6, y: yy + cellH / 2 + 4, 'text-anchor': 'end', class: 'row-label' }, fit(label, labelW - 8)));
    row.values.forEach((v, j) => {
      const band = v === null ? null : heatBand(v, thresholds);
      const fill = v === null ? 'url(#hatch)' : heatColor(band, bands);
      const x = labelW + j * cellW + 1;
      const cell = svg('rect', { x, y: yy + 1, width: Math.max(1, cellW - 2), height: cellH - 2, rx: 3, fill, tabindex: 0, class: 'cell', 'aria-label': `${label}, ${columns[j]}: ${v === null ? 'not loaded' : format(v)}` });
      bindTip(cell, () => hinted([label, columns[j], v === null ? 'Not loaded (N/A)' : format(v), v === null ? null : `Band ${band + 1} of ${bands} (spending intensity, not budget use)`], onSelect && v !== null));
      root.append(selectable(cell, onSelect && v !== null ? () => onSelect(row, j) : null));
      if (showValues && v !== null && v !== 0) root.append(svg('text', { x: x + (cellW - 2) / 2, y: yy + cellH / 2 + 4, 'text-anchor': 'middle', class: 'cell-value' + (band >= bands - 1 && bands > 2 ? ' on-dark' : ''), 'pointer-events': 'none' }, cellFormat(v)));
    });
  });
  return el('div', { class: 'chart' }, root, heatLegend(thresholds, format));
}

/** Ranked horizontal bars (HTML). items: [{ label, cad, share, color? }] */
export function hbarList({ items, format, limit = 10, caption, onSelect = null }) {
  if (!items.length) return empty('No spend in the current scope.');
  const shown = items.slice(0, limit);
  const max = Math.max(...shown.map(i => Math.abs(i.cad))) || 1;
  const list = el('div', { class: 'hbars', role: 'list' }, ...shown.map(item => {
    const bar = el('i', { style: `width:calc((100% - 86px) * ${(Math.abs(item.cad) / max).toFixed(4)});--c:${item.color ?? CARMINE}`, class: item.cad < 0 ? 'neg' : '' });
    const row = el('div', { class: 'hbar', role: 'listitem', tabindex: 0, 'aria-label': `${item.label}: ${format(item.cad)}, ${pct(item.share)}` },
      el('div', { class: 'hbar-label', text: item.label }), el('div', { class: 'hbar-track' }, bar, el('span', { text: format(item.cad) })));
    bindTip(row, () => hinted([item.label, format(item.cad), item.share !== undefined && item.share !== null ? `${pct(item.share, 1)} of spend` : null, item.lines ? `${item.lines.toLocaleString('en-CA')} lines` : null], onSelect && !item.noSelect));
    return selectable(row, onSelect && !item.noSelect ? () => onSelect(item) : null);
  }));
  const rest = items.slice(limit);
  return el('div', {}, list, el('p', { class: 'caption', text: caption ?? (rest.length ? `Top ${limit} of ${items.length}; the other ${rest.length} total ${format(rest.reduce((s, i) => s + i.cad, 0))}.` : `All ${items.length} shown.`) }));
}

/**
 * Budget allocation bar (HTML). Components are laid end to end with widths proportional to their value, so none
 * overlaps another. segments: [{ key, label, value, color, sub?: { label, value }, onSelect? }]; a sub-amount (e.g.
 * payments in process within unpaid) is drawn as texture inside its parent, never as an extra segment. Negative
 * components are listed with their value but not drawn. naSegments: [{ label, reason }] are dashed placeholders.
 */
export function allocationBar({ segments, naSegments = [], format, caption }) {
  const drawn = segments.filter(s => typeof s.value === 'number' && s.value > 0);
  const total = drawn.reduce((t, s) => t + s.value, 0);
  if (!drawn.length && !naSegments.length) return empty('No amounts in the current scope.');
  const bar = el('div', { class: 'alloc-bar', role: 'list', 'aria-label': 'Budget allocation components' }, ...drawn.map(s => {
    const share = total ? s.value / total : 0;
    const node = el('div', { class: 'alloc-seg', role: 'listitem', tabindex: 0, style: `flex:${share.toFixed(6)} 1 0;--c:${s.color}`, 'aria-label': `${s.label}: ${format(s.value)}` });
    if (s.sub?.value > 0) node.append(el('i', { class: 'alloc-sub', style: `width:${Math.min(100, s.sub.value / s.value * 100).toFixed(2)}%` }));
    bindTip(node, () => hinted([s.label, format(s.value), `${pct(share, 1)} of the components drawn`, s.sub?.value > 0 ? `of which ${s.sub.label}: ${format(s.sub.value)}` : null], Boolean(s.onSelect)));
    return selectable(node, s.onSelect);
  }), ...naSegments.map(n => el('div', { class: 'alloc-na', role: 'listitem', title: n.reason, text: n.label })));
  const keyItems = segments.flatMap(s => {
    const value = typeof s.value === 'number' ? format(s.value) : 'N/A';
    const li = el('li', {}, el('i', { class: 'swatch' + (s.value < 0 ? ' neg' : ''), style: `--c:${s.color}` }), el('span', { class: 'al-label', text: s.label }), el('strong', { text: value }),
      s.value < 0 ? el('span', { class: 'al-note', text: 'net credit, not drawn' }) : null);
    const out = [selectable(li, s.onSelect)];
    if (s.sub) out.push(el('li', { class: 'al-sub' }, el('i', { class: 'swatch sub', style: `--c:${s.color}` }), el('span', { class: 'al-label', text: 'of which ' + s.sub.label }), el('strong', { text: format(s.sub.value) })));
    return out;
  });
  const naItems = naSegments.map(n => el('li', { class: 'is-na', title: n.reason }, el('i', { class: 'swatch' }), el('span', { class: 'al-label', text: n.label }), el('strong', { text: 'N/A — Data Required' })));
  return el('div', { class: 'chart alloc' }, bar, el('ul', { class: 'alloc-legend' }, ...keyItems, ...naItems), caption ? el('p', { class: 'caption', text: caption }) : null);
}

export function sparkline(values, { width = 120, height = 30, color = CARMINE } = {}) {
  const pts = values.map((v, i) => [i, v]).filter(p => typeof p[1] === 'number');
  if (pts.length < 2) return el('span', { class: 'spark-empty' });
  const max = Math.max(...pts.map(p => p[1])), min = Math.min(0, ...pts.map(p => p[1]));
  const x = i => 3 + i * (width - 6) / (values.length - 1);
  const y = v => height - 4 - (v - min) / (max - min || 1) * (height - 8);
  const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'spark', 'aria-hidden': 'true' });
  root.append(svg('polyline', { points: pts.map(([i, v]) => `${x(i)},${y(v)}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  const last = pts.at(-1);
  root.append(svg('circle', { cx: x(last[0]), cy: y(last[1]), r: 3, fill: color }));
  return root;
}

/** Small multiples (Trend view): one mini line per item on a shared scale. */
export function smallMultiples({ width, items, labels, format, onSelect = null }) {
  if (!items.length) return empty('No spend in the current scope.');
  const cols = width > 700 ? 3 : width > 440 ? 2 : 1;
  const w = Math.floor((width - (cols - 1) * 12) / cols), h = 70;
  const max = Math.max(1, ...items.flatMap(i => i.values.filter(v => typeof v === 'number')));
  const min = Math.min(0, ...items.flatMap(i => i.values.filter(v => typeof v === 'number')));
  return el('div', { class: 'multiples', style: `grid-template-columns:repeat(${cols},1fr)` }, ...items.map(item => {
    const x = i => 4 + i * (w - 8) / Math.max(1, labels.length - 1);
    const y = v => h - 6 - (v - min) / (max - min || 1) * (h - 14);
    const s = svg('svg', { width: w, height: h, viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': `${item.label}: monthly trend` });
    s.append(svg('line', { x1: 0, x2: w, y1: y(0), y2: y(0), stroke: GRID }));
    let d = '';
    item.values.forEach((v, i) => { if (typeof v === 'number') d += (d && typeof item.values[i - 1] === 'number' ? 'L' : 'M') + x(i) + ',' + y(v) + ' '; });
    s.append(svg('path', { d, fill: 'none', stroke: item.color ?? CARMINE, 'stroke-width': 2 }));
    item.values.forEach((v, i) => {
      if (typeof v !== 'number') return;
      const dot = svg('circle', { cx: x(i), cy: y(v), r: 4, fill: item.color ?? CARMINE, stroke: '#fff', 'stroke-width': 1.5, tabindex: 0 });
      bindTip(dot, () => hinted([item.label, labels[i], format(v)], onSelect));
      s.append(selectable(dot, onSelect && (() => onSelect(item, i))));
    });
    return el('div', { class: 'multiple' }, el('div', { class: 'multiple-head' }, el('span', { text: item.label }), el('strong', { text: format(item.total) })), s);
  }), el('p', { class: 'caption', style: 'grid-column:1/-1', text: `Shared scale · ${labels[0]} – ${labels.at(-1)}` }));
}

// Approximate country centroids [lat, lon] for region codes (ISO 3166 alpha-3). Geography, not financial data.
const CENTROIDS = {
  AFG: [33.9, 67.7], BGD: [23.7, 90.4], BEN: [9.3, 2.3], BFA: [12.2, -1.6], BOL: [-16.3, -63.6], CAN: [56.1, -106.3], CIV: [7.5, -5.5],
  CMR: [7.4, 12.4], COD: [-4.0, 21.8], ETH: [9.1, 40.5], GHA: [7.9, -1.0], GIN: [9.9, -9.7], GTM: [15.8, -90.2], HTI: [19.0, -72.3],
  IDN: [-0.8, 113.9], IND: [20.6, 79.0], KEN: [0.0, 37.9], KHM: [12.6, 104.9], LAO: [19.9, 102.5], LBR: [6.4, -9.4], MDG: [-18.8, 46.9],
  MLI: [17.6, -4.0], MOZ: [-18.7, 35.5], MWI: [-13.3, 34.3], NER: [17.6, 8.1], NGA: [9.1, 8.7], NPL: [28.4, 84.1], PAK: [30.4, 69.3],
  PHL: [12.9, 121.8], RWA: [-1.9, 29.9], SDN: [12.9, 30.2], SEN: [14.5, -14.5], SLE: [8.5, -11.8], SOM: [5.2, 46.2], SSD: [6.9, 31.3],
  TCD: [15.5, 18.7], TGO: [8.6, 0.8], TZA: [-6.4, 34.9], UGA: [1.4, 32.3], USA: [37.1, -95.7], GBR: [55.4, -3.4], CHE: [46.8, 8.2],
  VNM: [14.1, 108.3], YEM: [15.6, 48.5], ZMB: [-13.1, 27.8], ZWE: [-19.0, 29.2], ZAF: [-30.6, 22.9], MMR: [21.9, 95.9], LKA: [7.9, 80.8],
  BDI: [-3.4, 29.9], NIC: [12.9, -85.2], HND: [15.2, -86.2], PER: [-9.2, -75.0], EGY: [26.8, 30.8], MAR: [31.8, -7.1], JOR: [30.6, 36.2]
};
/** Dot map on an equirectangular grid (no basemap): bubble area is proportional to spend. */
export function dotMap({ width, items, format, onSelect = null }) {
  const placed = items.filter(i => i.code && CENTROIDS[i.code] && i.cad > 0);
  const unplaced = items.filter(i => !(i.code && CENTROIDS[i.code] && i.cad > 0));
  if (!placed.length) return empty('No spend with a mappable country region in the current scope.');
  const W = Math.max(300, width), H = Math.round(W * 0.42);
  const lon0 = -120, lon1 = 160, lat0 = -40, lat1 = 62;
  const x = lon => (lon - lon0) / (lon1 - lon0) * W, y = lat => (lat1 - lat) / (lat1 - lat0) * H;
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Map of IT spend by country region. Use the table view for exact values.', class: 'dotmap' });
  for (let lon = -120; lon <= 160; lon += 30) root.append(svg('line', { x1: x(lon), x2: x(lon), y1: 0, y2: H, stroke: GRID }));
  for (let lat = -30; lat <= 60; lat += 30) root.append(svg('line', { x1: 0, x2: W, y1: y(lat), y2: y(lat), stroke: lat === 0 ? '#cfd6dd' : GRID }));
  root.append(svg('text', { x: 4, y: y(0) - 4, class: 'tick' }, 'Equator'));
  const max = Math.max(...placed.map(p => p.cad));
  const rMax = Math.max(14, Math.min(30, W / 28));
  for (const item of [...placed].sort((a, b) => b.cad - a.cad)) {
    const [lat, lon] = CENTROIDS[item.code];
    const r = Math.max(4, Math.sqrt(item.cad / max) * rMax);
    const dot = svg('circle', { cx: x(lon), cy: y(lat), r, fill: CARMINE, 'fill-opacity': 0.72, stroke: '#fff', 'stroke-width': 2, tabindex: 0, 'aria-label': `${item.label}: ${format(item.cad)}` });
    bindTip(dot, () => hinted([item.label, format(item.cad), item.share !== undefined ? `${pct(item.share, 1)} of IT spend` : null], onSelect));
    root.append(selectable(dot, onSelect && (() => onSelect(item))));
  }
  for (const item of [...placed].sort((a, b) => b.cad - a.cad).slice(0, 6)) {
    const [lat, lon] = CENTROIDS[item.code];
    root.append(svg('text', { x: x(lon), y: y(lat) - Math.max(4, Math.sqrt(item.cad / max) * rMax) - 4, 'text-anchor': 'middle', class: 'map-label' }, item.code));
  }
  return el('div', { class: 'chart' }, root, el('p', { class: 'caption', text: `Dots at approximate country centres; area ∝ spend.${unplaced.length ? ` Not mapped: ${unplaced.map(u => u.label).slice(0, 4).join(', ')}${unplaced.length > 4 ? '…' : ''} (no country code or no positive spend).` : ''}` }));
}

// Squarified treemap. items: [{ label, value, color }]
export function treemap({ width, height = 240, items, format, onSelect = null }) {
  const data = items.filter(i => i.value > 0).sort((a, b) => b.value - a.value);
  if (!data.length) return empty('No positive spend in the current scope.');
  const W = Math.max(280, width), H = height;
  const total = data.reduce((s, i) => s + i.value, 0);
  const rects = [];
  const layout = (list, x, y, w, h) => {
    if (!list.length) return;
    const sum = list.reduce((s, i) => s + i.value, 0);
    if (list.length === 1) { rects.push({ ...list[0], x, y, w, h }); return; }
    const horizontal = w >= h;
    let row = [], best = Infinity;
    for (const item of list) {
      const test = [...row, item];
      const rowSum = test.reduce((s, i) => s + i.value, 0);
      const side = horizontal ? h : w;
      const thick = rowSum / sum * (horizontal ? w : h);
      const worst = Math.max(...test.map(i => { const len = i.value / rowSum * side; return Math.max(len / thick, thick / len); }));
      if (worst > best) break;
      best = worst;
      row = test;
    }
    const rowSum = row.reduce((s, i) => s + i.value, 0);
    const thick = rowSum / sum * (horizontal ? w : h);
    let offset = 0;
    for (const item of row) {
      const len = item.value / rowSum * (horizontal ? h : w);
      rects.push(horizontal ? { ...item, x, y: y + offset, w: thick, h: len } : { ...item, x: x + offset, y, w: len, h: thick });
      offset += len;
    }
    layout(list.slice(row.length), horizontal ? x + thick : x, horizontal ? y : y + thick, horizontal ? w - thick : w, horizontal ? h : h - thick);
  };
  layout(data, 0, 0, W, H);
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Treemap of IT spend by category. Use the table view for exact values.' });
  for (const r of rects) {
    const dark = ['#f2a600', '#00b894', '#ee7fac'].includes(r.color);
    const g = svg('g', { tabindex: 0, class: 'tile', 'aria-label': `${r.label}: ${format(r.value)}` });
    g.append(svg('rect', { x: r.x + 1, y: r.y + 1, width: Math.max(0, r.w - 2), height: Math.max(0, r.h - 2), fill: r.color, rx: 3 }));
    if (r.w > 70 && r.h > 34) {
      g.append(svg('text', { x: r.x + 8, y: r.y + 18, class: 'tile-label', fill: dark ? '#0b0b0b' : '#fff' }, r.label.length > r.w / 7 ? r.label.slice(0, Math.floor(r.w / 7) - 1) + '…' : r.label));
      g.append(svg('text', { x: r.x + 8, y: r.y + 34, class: 'tile-value', fill: dark ? '#0b0b0b' : '#fff' }, `${format(r.value)} · ${pct(r.value / total)}`));
    }
    bindTip(g, () => hinted([r.label, format(r.value), `${pct(r.value / total, 1)} of IT spend`], onSelect));
    root.append(selectable(g, onSelect && (() => onSelect(r))));
  }
  return el('div', { class: 'chart' }, root);
}

/** Semicircle gauge. value: fraction or an N/A object. */
export function gauge({ value, label, naText }) {
  const W = 200, H = 116, r = 80, cx = 100, cy = 100;
  const arc = (f0, f1) => {
    const a0 = Math.PI * (1 + f0), a1 = Math.PI * (1 + f1);
    return `M${cx + r * Math.cos(a0)},${cy + r * Math.sin(a0)} A${r},${r} 0 ${f1 - f0 > 0.5 ? 1 : 0} 1 ${cx + r * Math.cos(a1)},${cy + r * Math.sin(a1)}`;
  };
  const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label + ': ' + (typeof value === 'number' ? pct(value) : 'not available') });
  root.append(svg('path', { d: arc(0, 1), fill: 'none', stroke: '#e6eaee', 'stroke-width': 16, 'stroke-linecap': 'round' }));
  if (typeof value === 'number') {
    root.append(svg('path', { d: arc(0, Math.min(1, Math.max(0.001, value))), fill: 'none', stroke: CARMINE, 'stroke-width': 16, 'stroke-linecap': 'round' }));
    root.append(svg('text', { x: cx, y: cy - 8, 'text-anchor': 'middle', class: 'gauge-value' }, pct(value, 1)));
  } else {
    root.append(svg('text', { x: cx, y: cy - 14, 'text-anchor': 'middle', class: 'gauge-na' }, 'N/A'));
    root.append(svg('text', { x: cx, y: cy + 2, 'text-anchor': 'middle', class: 'gauge-sub' }, naText ?? 'Data required'));
  }
  return root;
}

/**
 * Budget vs Actual by group (HTML horizontal grouped bars). One shared value scale; each row shows the approved budget
 * (charcoal) above the actual (carmine). A budget that is unavailable is a dashed N/A placeholder, never a zero bar.
 * items: [{ key, label, sub, budget: number|NA, actual: number|null, utilization, variance, period }]
 * Rows arrive sorted; `limit` rows are shown unless `expanded`. onToggle(expanded) flips Show all.
 */
/**
 * Budget vs actual per group: approved budget (Charcoal) and actual expenditure (Carmine) bars, with Budget Available,
 * utilization and variance beside them; negative values in red. Labels name the scope of each series (e.g. the HQ /
 * Consolidated budget beside an entity's own expenditure), so two scopes are never shown under one name.
 */
export function groupedBars({ items, format, limit = 8, expanded = false, onToggle = null, onSelect = null, naText = 'N/A — Data Required',
  budgetLabel = 'Approved budget', actualLabel = 'Actual expenditure', budgetNaTitle = 'Approved budget by natural account is not available from the middleware.' }) {
  if (!items.length) return empty('No posted IT expenditure in the current scope.');
  const shown = expanded ? items : items.slice(0, limit);
  const values = shown.flatMap(i => [i.actual, typeof i.budget === 'number' ? i.budget : null]).filter(v => typeof v === 'number' && Number.isFinite(v));
  const max = Math.max(...values.map(Math.abs), 0) || 1;
  const anyBudget = items.some(i => typeof i.budget === 'number');
  const width = v => `calc((100% - 96px) * ${(Math.abs(v) / max).toFixed(4)})`;
  const measure = (value, kind) => {
    if (typeof value !== 'number') {
      return el('div', { class: 'gb-track' }, el('span', { class: 'gb-na', title: kind === 'budget' ? (value?.reason ?? budgetNaTitle) : 'No CAD equivalent.', text: value?.loading ? 'Loading…' : naText }));
    }
    return el('div', { class: 'gb-track' }, el('i', { class: 'gb-bar ' + kind + (value < 0 ? ' neg' : ''), style: `width:${width(value)}` }), el('span', { class: 'gb-value', text: format(value) }));
  };
  const rows = shown.map(item => {
    const ratio = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const util = ratio(item.utilization), variance = ratio(item.variance), available = ratio(item.available);
    const neg = x => (x !== null && x < 0 ? 'negative' : null);
    const row = el('div', { class: 'gb-row', role: 'listitem', tabindex: 0,
      'aria-label': `${item.label}: ${actualLabel} ${typeof item.actual === 'number' ? format(item.actual) : 'N/A'}, ${budgetLabel} ${typeof item.budget === 'number' ? format(item.budget) : naText}` },
      el('div', { class: 'gb-label' }, el('strong', { text: item.label }), item.sub ? el('span', { class: 'muted', text: item.sub }) : null),
      el('div', { class: 'gb-bars' }, measure(item.budget, 'budget'), measure(item.actual, 'actual')),
      el('dl', { class: 'gb-meta' },
        el('dt', { text: 'Available' }), el('dd', { class: neg(available), text: available === null ? 'N/A' : format(available), title: available === null ? item.availableNa ?? null : 'Budget Available = budget − Total Forecast' }),
        el('dt', { text: 'Utilization' }), el('dd', { text: util === null ? 'N/A' : pct(util, 1), title: util === null ? item.utilizationNa ?? null : 'Actuals ÷ budget' }),
        el('dt', { text: 'Variance' }), el('dd', { class: neg(variance), text: variance === null ? 'N/A' : format(variance), title: variance === null ? null : 'Remaining = budget − actuals' })));
    bindTip(row, () => hinted([item.label, `${actualLabel}: ${typeof item.actual === 'number' ? format(item.actual) : 'N/A'}`, `${budgetLabel}: ${typeof item.budget === 'number' ? format(item.budget) : naText}`,
      `Budget Available: ${available === null ? 'N/A' : format(available)} · Utilization: ${util === null ? 'N/A' : pct(util, 1)} · Variance: ${variance === null ? 'N/A' : format(variance)}`, item.share !== undefined && item.share !== null ? `${pct(item.share, 1)} of IT actual` : null, item.period ?? null], Boolean(onSelect)));
    return selectable(row, onSelect ? () => onSelect(item) : null);
  });
  const rest = items.length - shown.length;
  const foot = el('div', { class: 'gb-foot' },
    el('p', { class: 'caption', text: rest > 0 ? `Top ${shown.length} of ${items.length} by actual expenditure.` : `All ${items.length} shown, sorted by actual expenditure.` }),
    onToggle && items.length > limit ? el('button', { type: 'button', class: 'link-btn', 'aria-expanded': String(expanded), text: expanded ? `Show top ${limit}` : `Show all ${items.length}`, onclick: () => onToggle(!expanded) }) : null);
  return el('div', { class: 'chart gbars' },
    legend([{ label: anyBudget ? budgetLabel : `${budgetLabel} — N/A, data required`, color: BUDGET, na: !anyBudget }, { label: actualLabel, color: CARMINE }]),
    el('div', { class: 'gb-list', role: 'list' }, ...rows), foot);
}

export const COLORS = { CARMINE, CONTEXT, INK, MUTED, BUDGET };
