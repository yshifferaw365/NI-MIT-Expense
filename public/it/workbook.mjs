// Session-only budget workbook import (e.g. an IM/IT budget review .xlsx) and Excel export.
// The workbook is read in the browser from a file the user picks: it is never uploaded, stored or committed.
// It is a dated planning reference: never the approved budget and never an authoritative transaction mapping.
// Dependency-free: ZIP via DecompressionStream('deflate-raw'), XML via small regular expressions.

// ---------- ZIP ----------
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
/** Map of entry name → bytes for the entries `want` accepts. */
export async function unzip(buffer, want = () => true) {
  const b = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (u32(b, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not an .xlsx file (no ZIP directory found).');
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  const out = new Map();
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (u32(b, p) !== 0x02014b50) throw new Error('Damaged .xlsx file (bad ZIP directory).');
    const method = u16(b, p + 10), size = u32(b, p + 20), nameLen = u16(b, p + 28), extraLen = u16(b, p + 30), commentLen = u16(b, p + 32), local = u32(b, p + 42);
    const name = decoder.decode(b.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!want(name)) continue;
    const start = local + 30 + u16(b, local + 26) + u16(b, local + 28);
    const data = b.subarray(start, start + size);
    if (method === 0) out.set(name, data.slice());
    else if (method === 8) out.set(name, await inflateRaw(data));
    else throw new Error('Unsupported compression in .xlsx file.');
  }
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes) { let c = 0xffffffff; for (const x of bytes) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
/** ZIP archive from [{ name, data: Uint8Array|string }]; stored, or deflated when `deflate` is set. */
export async function zip(files, { deflate = false } = {}) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const raw = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const data = deflate ? await deflateRaw(raw) : raw;
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(8, deflate ? 8 : 0, true);
    head.setUint32(14, crc32(raw), true); head.setUint32(18, data.length, true); head.setUint32(22, raw.length, true); head.setUint16(26, name.length, true);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true); dir.setUint16(4, 20, true); dir.setUint16(6, 20, true); dir.setUint16(10, deflate ? 8 : 0, true);
    dir.setUint32(16, crc32(raw), true); dir.setUint32(20, data.length, true); dir.setUint32(24, raw.length, true); dir.setUint16(28, name.length, true); dir.setUint32(42, offset, true);
    parts.push(new Uint8Array(head.buffer), name, data);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((s, x) => s + x.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, x) => s + x.length, 0));
  let at = 0;
  for (const x of all) { out.set(x, at); at += x.length; }
  return out;
}

// ---------- XML ----------
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export const unescapeXml = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? m));
const escapeXml = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
const attr = (attrs, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? null;
const texts = xml => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m => unescapeXml(m[1])).join('');
export const colIndex = ref => [...ref.replace(/\d+/g, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const colName = i => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

export function parseSharedStrings(xml) {
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]));
}
/** Rows of cell values (string | number | boolean | null). Merged ranges repeat their top-left value. */
export function parseSheet(xml, shared = []) {
  const rows = [];
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(attr(rm[1], 'r')) - 1;
    const cells = [];
    let next = 0;
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(cm[1], 'r');
      const i = ref ? colIndex(ref) : next;
      next = i + 1;
      const type = attr(cm[1], 't');
      const body = cm[2] ?? '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = null;
      if (type === 's') value = v === undefined ? null : shared[Number(v)] ?? null;
      else if (type === 'inlineStr') value = texts(/<is>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '');
      else if (type === 'str') value = v === undefined ? null : unescapeXml(v);
      else if (type === 'b') value = v === '1';
      else if (type === 'e') value = null;
      else if (v !== undefined && v !== '') value = Number(v);
      if (typeof value === 'string') value = value.trim() || null;
      cells[i] = value;
    }
    rows[Number.isFinite(r) && r >= 0 ? r : rows.length] = cells;
  }
  for (const mm of xml.matchAll(/<mergeCell\b[^>]*ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g)) {
    const c0 = colIndex(mm[1]), r0 = Number(mm[2]) - 1, c1 = colIndex(mm[3]), r1 = Number(mm[4]) - 1;
    const value = rows[r0]?.[c0] ?? null;
    if (value === null) continue;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) { rows[r] ??= []; if (rows[r][c] === undefined || rows[r][c] === null) rows[r][c] = value; }
  }
  return Array.from(rows, r => Array.from(r ?? [], c => (c === undefined ? null : c)));
}

/** [{ name, rows }] for every worksheet, in workbook order. */
export async function readXlsx(buffer) {
  const files = await unzip(buffer, name => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(name));
  const dec = new TextDecoder();
  const text = name => (files.has(name) ? dec.decode(files.get(name)) : '');
  const workbook = text('xl/workbook.xml');
  if (!workbook) throw new Error('Not an Excel workbook (xl/workbook.xml missing).');
  const shared = parseSharedStrings(text('xl/sharedStrings.xml'));
  const rels = new Map([...text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)\/?>/g)].map(m => [attr(m[1], 'Id'), attr(m[1], 'Target')]));
  return [...workbook.matchAll(/<sheet\b([^>]*)\/?>/g)].map(m => {
    const target = rels.get(attr(m[1], 'r:id')) ?? '';
    const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    return { name: unescapeXml(attr(m[1], 'name') ?? ''), rows: files.has(path) ? parseSheet(text(path), shared) : [] };
  });
}

/** .xlsx bytes from [{ name, rows: (string|number|null)[][] }]. Text is written as inline strings (never formulas). */
export async function writeXlsx(sheets) {
  const sheetXml = rows => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${
    rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => {
      if (v === null || v === undefined || v === '') return '';
      const ref = colName(c) + (r + 1);
      return typeof v === 'number' && Number.isFinite(v) ? `<c r="${ref}"${r === 0 ? ' s="1"' : ''}><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"${r === 0 ? ' s="1"' : ''}><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`;
    }).join('')}</row>`).join('')}</sheetData></worksheet>`;
  const names = sheets.map((s, i) => escapeXml(String(s.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)));
  return zip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>' },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) }))
  ]);
}

// ---------- budget structure detection ----------
export const TEXT_ROLES = Object.freeze({
  group: 'Group', item: 'License / activity', description: 'Planning description', vendor: 'Vendor', account: 'GL account', currency: 'Currency'
});
export const MEASURES = Object.freeze({ budget: 'Budget', outlook: 'Outlook', variance: 'Variance', actual: 'Actual (as stated)' });
const TEXT_PATTERNS = [
  ['vendor', /vendor|supplier|provider|contractor/],
  ['account', /\bgl\b|g\/l|account|acct|ledger/],
  ['currency', /currenc|\bccy\b/],
  ['description', /descr|planning|purpose|justif|comment|note|rationale|detail|scope|assumption/],
  ['group', /group|category|section|pillar|area|budget line type|type$/],
  ['item', /licen[cs]e|activity|product|service|application|software|system|subscription|line item|item|name|tool/]
];
/** Fiscal year a header refers to, as its two-digit end year ("FY27", "FY 2026-27", "2026/27" → 27). */
export function fiscalTag(label) {
  const s = String(label ?? '').toLowerCase();
  const range = /(?:fy\s*'?\s*)?(20\d{2}|\d{2})\s*[-–/]\s*(20\d{2}|\d{2})\b/.exec(s);
  if (range && (/fy/.test(s) || range[1].length === 4)) return Number(range[2].slice(-2));
  const single = /fy\s*'?\s*(20\d{2}|\d{2})\b/.exec(s);
  return single ? Number(single[1].slice(-2)) : null;
}
export function measureOf(label) {
  const s = String(label ?? '').toLowerCase();
  if (/varian|\bvar\b|over\s*\/?\s*\(?under|difference|\bdiff\b|\bvs\.?\b/.test(s)) return 'variance';
  if (/outlook|forecast|projected|projection|estimate|\bfcst\b|\beac\b/.test(s)) return 'outlook';
  if (/actual|\bytd\b|spent|to date/.test(s)) return 'actual';
  if (/budget|approved|proposed|\bplan|request|amount|cost|\bcad\b|\busd\b/.test(s)) return 'budget';
  return null;
}
const isNum = v => typeof v === 'number' && Number.isFinite(v);

/** Header row and column roles of a budget sheet. The user can correct every role before it is applied. */
export function detectColumns(rows, { headerRow = null } = {}) {
  let best = { score: 0, index: -1 };
  for (let r = 0; r < Math.min(rows.length, 25); r++) {
    const cells = rows[r] ?? [];
    const score = cells.filter(c => typeof c === 'string' && (measureOf(c) || TEXT_PATTERNS.some(([, re]) => re.test(c.toLowerCase())))).length;
    if (score > best.score) best = { score, index: r };
  }
  if (Number.isInteger(headerRow) && headerRow >= 0 && headerRow < rows.length) best = { score: 2, index: headerRow };
  if (best.index < 0 || best.score < 2) return null;
  const header = rows[best.index], above = rows[best.index - 1] ?? [];
  const width = Math.max(...rows.slice(best.index, best.index + 200).map(r => r?.length ?? 0));
  const columns = [];
  const taken = new Set();
  for (let c = 0; c < width; c++) {
    const own = header[c] === null || header[c] === undefined ? '' : String(header[c]);
    const up = typeof above[c] === 'string' && fiscalTag(above[c]) !== null && !own.includes(above[c]) ? above[c] + ' ' : '';
    const label = (up + own).trim();
    if (!label) continue;
    const below = rows.slice(best.index + 1, best.index + 60).map(r => r?.[c]).filter(v => v !== null && v !== undefined);
    const numeric = below.length > 0 && below.filter(isNum).length / below.length >= 0.6;
    const fy = fiscalTag(label);
    let role = null, measure = null;
    if (numeric) measure = measureOf(label) ?? (fy !== null ? 'budget' : null);
    if (!measure) {
      const found = TEXT_PATTERNS.find(([key, re]) => !taken.has(key) && re.test(label.toLowerCase()));
      if (found && !numeric) { role = found[0]; taken.add(role); }
    }
    columns.push({ index: c, label, role, measure, fy: measure ? fy : null, numeric });
  }
  return { headerRow: best.index, columns };
}

const SUBTOTAL = /\b(sub-?total|grand total|total)\b/i;
const normal = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Budget lines from one sheet with a confirmed column mapping. Subtotal rows are kept apart, never summed. */
export function extractLines(rows, mapping, sheetName) {
  const byRole = Object.fromEntries(mapping.columns.filter(c => c.role).map(c => [c.role, c.index]));
  const measures = mapping.columns.filter(c => c.measure);
  const lines = [], subtotals = [];
  let group = null, section = null;
  for (let r = mapping.headerRow + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const textCells = row.filter(c => typeof c === 'string');
    const values = Object.fromEntries(measures.filter(m => isNum(row[m.index])).map(m => [`${m.measure}:${m.fy ?? 'na'}`, row[m.index]]));
    const hasValues = Object.keys(values).length > 0;
    if (!textCells.length && !hasValues) continue;
    const cell = role => (byRole[role] === undefined ? null : row[byRole[role]] === null || row[byRole[role]] === undefined ? null : String(row[byRole[role]]));
    if (!hasValues && textCells.length === 1) { section = textCells[0]; continue; } // a section heading row
    if (cell('group')) group = cell('group');
    const record = {
      sheet: sheetName, rowNumber: r + 1, group: cell('group') ?? group ?? section ?? 'Ungrouped', item: cell('item') ?? cell('description') ?? '(Unnamed line)',
      description: cell('description'), vendor: cell('vendor'), account: /\b(\d{4,6})\b/.exec(cell('account') ?? '')?.[1] ?? null, accountLabel: cell('account'), currency: cell('currency'), values
    };
    if (textCells.some(t => SUBTOTAL.test(t))) subtotals.push(record); else if (hasValues) lines.push(record);
  }
  return { lines, subtotals };
}

/** Budget planning reference: lines (Line Analysis), stated group totals (Summary) and consistency checks. */
export function budgetReference({ fileName, sheets, mappings, lineSheetName = null, summarySheetName = null }) {
  const pick = (name, re) => (name ? sheets.find(s => s.name === name) : sheets.find(s => re.test(s.name)));
  const lineSheet = pick(lineSheetName, /line\s*analysis/i) ?? null, summarySheet = pick(summarySheetName, /summary/i) ?? null;
  const lineData = lineSheet && mappings[lineSheet.name] ? extractLines(lineSheet.rows, mappings[lineSheet.name], lineSheet.name) : { lines: [], subtotals: [] };
  const summaryData = summarySheet && mappings[summarySheet.name] ? extractLines(summarySheet.rows, mappings[summarySheet.name], summarySheet.name) : { lines: [], subtotals: [] };
  const keys = [...new Set(lineData.lines.flatMap(l => Object.keys(l.values)))].sort();
  const groups = new Map();
  for (const line of lineData.lines) {
    const g = groups.get(line.group) ?? { group: line.group, items: new Map(), totals: {} };
    const item = g.items.get(line.item) ?? { item: line.item, lines: [], totals: {} };
    item.lines.push(line);
    for (const [k, v] of Object.entries(line.values)) { item.totals[k] = (item.totals[k] ?? 0) + v; g.totals[k] = (g.totals[k] ?? 0) + v; }
    g.items.set(line.item, item);
    groups.set(line.group, g);
  }
  // Summary rows whose label matches a group: compare the stated figure with the sum of its lines.
  const checks = [];
  for (const row of [...summaryData.lines, ...summaryData.subtotals]) {
    const label = normal(row.group === 'Ungrouped' ? row.item : row.item ?? row.group);
    const g = [...groups.values()].find(x => normal(x.group) === label || normal(x.group) === normal(row.group));
    if (!g) continue;
    for (const [k, stated] of Object.entries(row.values)) {
      if (g.totals[k] === undefined) continue;
      checks.push({ group: g.group, measure: k, stated, fromLines: g.totals[k], difference: g.totals[k] - stated, sheet: row.sheet, rowNumber: row.rowNumber });
    }
  }
  return {
    fileName, importedAt: new Date().toISOString(), lineSheet: lineSheet?.name ?? null, summarySheet: summarySheet?.name ?? null,
    lines: lineData.lines, subtotals: lineData.subtotals, summary: summaryData, measureKeys: keys,
    groups: [...groups.values()].map(g => ({ ...g, items: [...g.items.values()] })), checks
  };
}
export const measureLabel = key => { const [m, fy] = key.split(':'); return `${MEASURES[m] ?? m}${fy !== 'na' ? ` FY${fy}` : ''}`; };

// ---------- planning-line evidence for actual transactions ----------
const STOP = new Set(['inc', 'ltd', 'llc', 'ulc', 'limited', 'corp', 'corporation', 'company', 'pvt', 'private', 'plc', 'gmbh', 'the', 'and', 'for', 'of', 'services', 'service', 'solutions', 'technologies', 'technology', 'group', 'international', 'canada', 'licence', 'license', 'licenses', 'licences', 'subscription', 'software', 'annual', 'support']);
export const tokens = s => new Set(normal(s).split(' ').filter(t => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t)));
const tokenCache = new WeakMap();
const lineTokens = l => { let t = tokenCache.get(l); if (!t) { t = tokens(l.vendor ?? l.item); tokenCache.set(l, t); } return t; };
/**
 * Suggests the planning line behind an actual line: the vendor (from the transaction header) shares a significant word
 * with the planning line's vendor (or, without a vendor column, its licence/activity name), and the GL account agrees
 * when the planning line names one. Only a unique match is suggested; it is never treated as confirmed.
 */
export function suggestLine(reference, row, vendorName) {
  if (!reference || !vendorName) return null;
  const vt = tokens(vendorName);
  if (!vt.size) return null;
  const hits = reference.lines.filter(l => {
    if (l.account && row.accountNumber && l.account !== String(row.accountNumber)) return false;
    for (const t of lineTokens(l)) if (vt.has(t)) return true;
    return false;
  });
  if (!hits.length) return null;
  const items = new Set(hits.map(h => `${h.group}|${h.item}`));
  if (items.size > 1) return { ambiguous: true, count: items.size };
  const line = hits[0];
  return { line, ambiguous: false, evidence: `${line.vendor ? 'vendor name' : 'licence/activity name'}${line.account ? ' + GL account' : ''} (suggested, unconfirmed)` };
}
