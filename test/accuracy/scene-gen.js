// scene-gen.js: deterministic, seed-based generator of benchmark scenes in
// the scene-kit model. Scene i depends only on (seed, i), so filtering by
// family or sharding never changes a scene.

import { P, n, e, edgePoints } from './scene-kit.js';

export const FAMILIES = ['flow', 'layers', 'c4', 'org', 'swim', 'dense', 'dark', 'slide', 'uml'];
export const FAMILY_NAMES = {
  flow: 'Flowchart', layers: 'Layered architecture', c4: 'C4', org: 'Organization chart', swim: 'Swimlanes',
  dense: 'Dense network', dark: 'Dark mode', slide: 'Slide style', uml: 'UML style',
};
const FONTS = ['Arial', 'Helvetica', '"Segoe UI"', '"Times New Roman"', 'system-ui'];
const MAX_W = 1300, MAX_H = 1000;

// ---------------------------------------------------------------------------
// PRNG (mulberry32) seeded from (seed, index)
// ---------------------------------------------------------------------------
function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashSeed(...parts) {
  let h = 2166136261;
  for (const p of parts) { h = Math.imul(h ^ (p >>> 0), 16777619); h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15; }
  return h >>> 0;
}
class Rng {
  constructor(seed) { this.next = mulberry32(seed); }
  f() { return this.next(); }
  int(a, b) { return a + Math.floor(this.next() * (b - a + 1)); }
  range(a, b) { return a + this.next() * (b - a); }
  pick(list) { return list[Math.floor(this.next() * list.length)]; }
  chance(p) { return this.next() < p; }
  shuffle(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(this.next() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  // Weighted pick: [[value, weight], ...]
  w(pairs) { let r = this.next() * pairs.reduce((s, p) => s + p[1], 0); for (const [v, wt] of pairs) { r -= wt; if (r < 0) return v; } return pairs[0][0]; }
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------
// Labels in German and English: text recognition has to cope with umlauts and long words.
const NOUNS = ['Kunde', 'Portal', 'Konto', 'Depot', 'Order', 'Börse', 'Risiko', 'Limit', 'Report', 'Archiv', 'Steuer', 'Meldung',
  'Gateway', 'Katalog', 'Warenkorb', 'Bestellung', 'Versand', 'Rechnung', 'Suche', 'Profil', 'Login', 'Cache', 'Queue',
  'Worker', 'Scheduler', 'Analytics', 'Monitoring', 'Logging', 'Backup', 'Import', 'Export', 'Planung', 'Vertrag',
  'Zahlung', 'Mandant', 'Benutzer', 'Produkt', 'Lager', 'Einkauf', 'Support', 'Ticket', 'Wiki', 'Postfach', 'Kalender',
  'Dokument', 'Upload', 'Scanner', 'Frontend', 'Backend', 'Adapter', 'Broker', 'Registry', 'Identity', 'Billing',
  'Payment', 'Inventory', 'Shipping', 'Customer', 'Search', 'Notification', 'Audit', 'Pricing', 'Tarif', 'Schaden',
  'Partner', 'Stammdaten', 'Freigabe', 'Kasse', 'Filiale', 'Reporting'];
const QUAL = ['Service', 'API', 'App', 'Modul', 'Server', 'Store', 'Hub', 'Engine', 'Manager', 'System', 'Dienst'];
const DBS = ['Datenbank', 'Kundendaten', 'Archiv', 'Data Lake', 'Stammdaten', 'Journal', 'Ledger', 'Warehouse', 'Blob Store', 'Index'];
const TECH = ['Java', 'React', 'Node.js', 'Python', 'Go', 'Kotlin', 'Spring', '.NET', 'Angular', 'Vue', 'Rust', 'PHP'];
const DBTECH = ['PostgreSQL', 'Oracle', 'MongoDB', 'Redis', 'MySQL', 'Cassandra'];
const VERBS = ['prüfen', 'erfassen', 'senden', 'freigeben', 'buchen', 'archivieren', 'anlegen', 'bewerten', 'melden',
  'planen', 'bestellen', 'liefern', 'abrechnen', 'testen', 'validieren', 'klären', 'erstellen', 'versenden'];
const OBJECTS = ['Antrag', 'Auftrag', 'Rechnung', 'Vertrag', 'Daten', 'Bestellung', 'Ticket', 'Dokument', 'Zahlung',
  'Lieferung', 'Bericht', 'Angebot', 'Schaden', 'Konto', 'Termin'];
const QUESTIONS = ['OK?', 'Vollständig?', 'Gültig?', 'Genehmigt?', 'Bezahlt?', 'Vorhanden?', 'Fehler?', 'Neu?', 'Korrekt?', 'Freigabe?'];
const YESNO = [['Ja', 'Nein'], ['ja', 'nein'], ['Yes', 'No'], ['OK', 'Fehler']];
const PROTO = ['HTTPS', 'REST', 'gRPC', 'JDBC', 'AMQP', 'SQL', 'JSON', 'SOAP', 'MQTT', 'GraphQL', 'liest', 'schreibt',
  'sendet', 'ruft auf', 'Events', 'SFTP', 'Kafka', 'WebSocket'];
const C4REL = ['nutzt', 'liest', 'schreibt', 'sendet Daten', 'ruft auf', 'nutzt [HTTPS]', 'JSON/HTTPS', 'SQL', 'Events', 'REST'];
const ORG_TOP = ['Vorstand', 'Geschäftsführung', 'Direktion', 'Leitung', 'CEO'];
const ORG_MID = ['Vertrieb', 'Produkt', 'Finanzen', 'Personal', 'Technik', 'Marketing', 'Einkauf', 'Recht', 'Betrieb', 'Forschung'];
const ORG_LEAF = ['Nord', 'Süd', 'West', 'Ost', 'Plattform', 'Apps', 'Controlling', 'Buchhaltung', 'Recruiting', 'Payroll',
  'Online', 'Filialen', 'Qualität', 'Logistik', 'Service', 'Innovation', 'Daten', 'Sicherheit', 'Infrastruktur', 'Design'];
const LANES = ['Kunde', 'Fachbereich', 'IT', 'Vertrieb', 'Backoffice', 'Lieferant', 'Buchhaltung', 'Betrieb', 'Management'];
const ATTRS = ['id: int', 'name: String', 'datum: Date', 'betrag: Decimal', 'status: Enum', '+ speichern()', '+ laden()',
  '+ pruefen()', 'aktiv: bool', 'email: String'];
const UMLREL = ['enthält', 'nutzt', 'erbt', 'kennt', 'erzeugt', 'besitzt'];

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------
const hex2 = v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0');
function hsl(h, s, l) {
  s /= 100; l /= 100;
  const k = m => (m + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = m => l - a * Math.max(-1, Math.min(k(m) - 3, Math.min(9 - k(m), 1)));
  return '#' + hex2(f(0) * 255) + hex2(f(8) * 255) + hex2(f(4) * 255);
}
const DRAWIO = Object.keys(P);
function paletteFor(rng, mode) {
  if (mode === 'drawio') {
    const keys = rng.shuffle(DRAWIO);
    return i => ({ fill: P[keys[i % keys.length]][0], stroke: P[keys[i % keys.length]][1] });
  }
  const hues = Array.from({ length: 6 }, () => rng.int(0, 359));
  const lf = rng.int(84, 94), ls = rng.int(30, 48), sat = rng.int(35, 75);
  return i => ({ fill: hsl(hues[i % 6], sat, lf), stroke: hsl(hues[i % 6], sat, ls) });
}

// ---------------------------------------------------------------------------
// Text metrics (conservative estimate, independent of installed fonts)
// ---------------------------------------------------------------------------
function textBox(label, fs, bold) {
  const lines = label.split('\n');
  const w = Math.max(...lines.map((l, i) => l.length * (i === 0 || lines.length === 1 ? fs : fs - 2) * (bold && i === 0 ? 0.66 : 0.6)));
  return { w, h: lines.length * fs * 1.25 };
}
function sizeNode(nd) {
  const { w: tw, h: th } = textBox(nd.label, nd.fs, nd.bold);
  let w, h;
  if (nd.shape === 'ellipse') { w = tw * 1.45 + 26; h = th * 1.6 + 22; }
  else if (nd.shape === 'rhombus') { w = tw * 2 + 30; h = Math.max(th * 2 + 30, 70); }
  else if (nd.shape === 'cylinder') { w = tw + 32; h = th + 50; }
  else { w = tw + 30; h = th + 24; }
  nd.w = Math.round(Math.max(w, 60)); nd.h = Math.round(Math.max(h, 36));
  return nd;
}
const edgeLabelW = (label, lfs) => label.length * 7.4 * (lfs / 13) + 10;

// ---------------------------------------------------------------------------
// Label factory (unique labels per scene)
// ---------------------------------------------------------------------------
class Labels {
  constructor(rng, lines) { this.rng = rng; this.used = new Set(); this.lines = lines; }
  uniq(fn) {
    for (let i = 0; i < 40; i++) { const v = fn(); if (!this.used.has(v.split('\n')[0])) { this.used.add(v.split('\n')[0]); return v; } }
    const v = fn() + ' ' + this.used.size; this.used.add(v.split('\n')[0]); return v;
  }
  noun() { const r = this.rng; return this.uniq(() => r.chance(0.35) ? `${r.pick(NOUNS)} ${r.pick(QUAL)}` : r.pick(NOUNS)); }
  // Extra lines for a 1-3 line label.
  extra(first, kind = 'generic') {
    const r = this.rng, count = this.lines === 1 ? 0 : r.chance(0.7) ? this.lines - 1 : r.int(0, this.lines - 1);
    const out = [first];
    for (let i = 0; i < count; i++) {
      if (kind === 'tech') out.push(i === 0 ? `[${r.pick(TECH)}]` : r.pick(['Team ' + r.pick(ORG_LEAF), 'Version ' + r.int(1, 9)]));
      else out.push(r.pick([() => 'Team ' + r.pick(ORG_LEAF), () => 'Version ' + r.int(2, 9), () => r.pick(NOUNS),
        () => r.pick(OBJECTS) + ' ' + r.pick(VERBS)])());
    }
    return out.join('\n');
  }
}

// ---------------------------------------------------------------------------
// Geometry checks
// ---------------------------------------------------------------------------
function segHitsRect([x1, y1], [x2, y2], r, pad) {
  const xmin = r.x - pad, xmax = r.x + r.w + pad, ymin = r.y - pad, ymax = r.y + r.h + pad;
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  for (const [p, q] of [[-dx, x1 - xmin], [dx, xmax - x1], [-dy, y1 - ymin], [dy, ymax - y1]]) {
    if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t1 - t0 > 1e-6;
}
const rectsOverlap = (a, b, pad = 0) => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
function collinearOverlap(s, t) {
  const [[ax1, ay1], [ax2, ay2]] = s, [[bx1, by1], [bx2, by2]] = t;
  const horiz = (y1, y2) => Math.abs(y1 - y2) < 0.5, vert = (x1, x2) => Math.abs(x1 - x2) < 0.5;
  const ov = (a1, a2, b1, b2) => Math.min(Math.max(a1, a2), Math.max(b1, b2)) - Math.max(Math.min(a1, a2), Math.min(b1, b2));
  if (horiz(ay1, ay2) && horiz(by1, by2) && Math.abs(ay1 - by1) < 8) return ov(ax1, ax2, bx1, bx2) > 2;
  if (vert(ax1, ax2) && vert(bx1, bx2) && Math.abs(ax1 - bx1) < 8) return ov(ay1, ay2, by1, by2) > 2;
  return false;
}

// Grid layout: items {node, col, row}; nodes centered in their slot.
function gridLayout(items, { gapX, gapY, marginX = 40, marginY = 40, top = 0, jitter = 0, rng = null, colMin = 0, rowMin = 0 }) {
  const cols = Math.max(...items.map(i => i.col)) + 1, rows = Math.max(...items.map(i => i.row)) + 1;
  const colW = Array.from({ length: cols }, (_, c) => Math.max(colMin, ...items.filter(i => i.col === c).map(i => i.node.w), 60) + gapX);
  const rowH = Array.from({ length: rows }, (_, r) => Math.max(rowMin, ...items.filter(i => i.row === r).map(i => i.node.h), 40) + gapY);
  const colX = [], rowY = [];
  colW.reduce((x, w, c) => { colX[c] = x; return x + w; }, marginX);
  rowH.reduce((y, h, r) => { rowY[r] = y; return y + h; }, marginY + top);
  for (const it of items) {
    const nd = it.node;
    let jx = 0, jy = 0;
    if (jitter && rng) {
      const sx = Math.max(0, (colW[it.col] - nd.w) / 2 - gapX / 2 + Math.min(jitter, gapX / 4));
      const sy = Math.max(0, (rowH[it.row] - nd.h) / 2 - gapY / 2 + Math.min(jitter, gapY / 4));
      jx = rng.range(-sx, sx); jy = rng.range(-sy, sy);
    }
    nd.x = Math.round(colX[it.col] + (colW[it.col] - nd.w) / 2 + jx);
    nd.y = Math.round(rowY[it.row] + (rowH[it.row] - nd.h) / 2 + jy);
    nd._col = it.col; nd._row = it.row;
  }
  return { colX, colW, rowY, rowH, width: Math.round(marginX * 2 + colW.reduce((a, b) => a + b, 0)),
    height: Math.round(marginY * 2 + top + rowH.reduce((a, b) => a + b, 0)) };
}
const cxOf = nd => nd.x + nd.w / 2, cyOf = nd => nd.y + nd.h / 2;

// Candidate via points for an orthogonal route between grid nodes, or null.
function orthoVia(A, B, G) {
  const dr = B._row - A._row, dc = B._col - A._col;
  if ((dr === 0 && Math.abs(dc) === 1) || (dc === 0 && Math.abs(dr) === 1)) return [];
  if (Math.abs(dr) === 1) {
    const yC = G.rowY[Math.max(A._row, B._row)];
    return [[Math.round(cxOf(A)), yC], [Math.round(cxOf(B)), yC]];
  }
  if (dr === 0) { const yC = G.rowY[A._row]; return [[Math.round(cxOf(A)), yC], [Math.round(cxOf(B)), yC]]; }
  if (dc === 0) { const xC = G.colX[A._col] + G.colW[A._col]; return [[xC, Math.round(cyOf(A))], [xC, Math.round(cyOf(B))]]; }
  if (Math.abs(dc) === 1) { const xC = G.colX[Math.max(A._col, B._col)]; return [[xC, Math.round(cyOf(A))], [xC, Math.round(cyOf(B))]]; }
  return null;
}

// Adds edges that pass the geometry checks; drops colliding labels.
class EdgeBuilder {
  constructor(scene, { allowShared = false } = {}) {
    this.scene = scene; this.segs = []; this.labels = []; this.pairs = new Set(); this.allowShared = allowShared;
    this.byId = new Map(scene.nodes.map(x => [x.id, x]));
  }
  add(ed) {
    const key = [ed.from, ed.to].sort().join('|');
    if (ed.from === ed.to || this.pairs.has(key)) return false;
    const pts = edgePoints(this.scene, ed);
    const segs = pts.slice(1).map((p, i) => [pts[i], p]);
    if (segs.some(([p, q]) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1)) return false;
    // arrowheads need a visible line: first/last segment >= 24 px
    const len = s => Math.hypot(s[1][0] - s[0][0], s[1][1] - s[0][1]);
    if (len(segs[0]) < 24 || len(segs[segs.length - 1]) < 24) return false;
    for (const s of segs) {
      for (const nd of this.scene.nodes) {
        if (nd.id === ed.from || nd.id === ed.to) continue;
        if (segHitsRect(s[0], s[1], nd, 6)) return false;
      }
      if (!this.allowShared && this.segs.some(t => collinearOverlap(s, t))) return false;
    }
    // Segments may not re-enter their own end shapes (inner segments only).
    for (const s of segs.slice(1, -1)) {
      if ([this.byId.get(ed.from), this.byId.get(ed.to)].some(nd => segHitsRect(s[0], s[1], nd, 2))) return false;
    }
    if (ed.label) {
      const mid = Math.floor((pts.length - 1) / 2);
      const [x0, y0] = pts[mid], [x1, y1] = pts[mid + 1];
      const lfs = this.scene.edgeLabelSize || 13;
      const w = edgeLabelW(ed.label, lfs), h = 22 * (lfs / 13);
      const box = { x: (x0 + x1) / 2 - w / 2, y: (y0 + y1) / 2 - h / 2, w, h };
      const segLen = Math.hypot(x1 - x0, y1 - y0);
      const tooShort = segLen < (Math.abs(y1 - y0) > Math.abs(x1 - x0) ? h + 30 : w + 24);
      if (tooShort || this.scene.nodes.some(nd => rectsOverlap(box, nd, 4)) || this.labels.some(b => rectsOverlap(box, b, 4))) ed.label = '';
      else this.labels.push(box);
    }
    this.segs.push(...segs); this.pairs.add(key);
    this.scene.edges.push(ed);
    return true;
  }
  // Straight or orthogonal edge between grid nodes; falls back to the other style.
  connect(a, b, opts, G, style) {
    const A = this.byId.get(a), B = this.byId.get(b);
    const ortho = orthoVia(A, B, G);
    const tries = style === 'ortho' ? [ortho, []] : [[], ortho];
    for (const via of tries) {
      if (via === null) continue;
      if (this.add(e(a, b, { ...opts, ...(via.length ? { via } : {}) }))) return true;
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Scene-wide style draws
// ---------------------------------------------------------------------------
function baseStyle(rng, family) {
  const fs = family === 'dense' ? rng.int(10, 14) : rng.int(10, 18);
  return {
    font: rng.pick(FONTS), fs,
    lines: rng.w([[1, 55], [2, 30], [3, 15]]),
    colorMode: rng.chance(0.5) ? 'drawio' : 'free',
    edgeStyle: rng.chance(0.5) ? 'straight' : 'ortho',
    head: rng.w([['filled', 65], ['open', 35]]),
    ratio: rng.chance(0.5) ? 1 : 2,
    artifacts: { jpeg: rng.chance(0.25) ? 0.7 : 0, blur: rng.chance(0.2) ? 0.6 : 0 },
    shadow: rng.chance(0.2),
    edgeColor: rng.pick(['#333333', '#333333', '#000000', '#555555', '#6c8ebf']),
    edgeWidth: rng.pick([1, 1.5, 1.8, 2, 2.5]),
    edgeLabelSize: Math.max(10, Math.min(14, fs - 1)),
    rounded: rng.chance(0.6),
  };
}
// Per-edge arrow variation: mostly the scene head, some none/both.
function edgeOpts(rng, st, extra = {}) {
  const o = { head: st.head };
  const r = rng.f();
  if (r < 0.07) o.noArrow = true; else if (r < 0.15) o.both = true;
  if (rng.chance(0.15)) o.dashed = true;
  return { ...o, ...extra };
}
function newScene(st, family, bg = '#ffffff') {
  return { family, bg, nodes: [], edges: [], containers: [], texts: [], font: st.font, edgeColor: st.edgeColor,
    edgeWidth: st.edgeWidth, edgeLabelSize: st.edgeLabelSize, shadow: st.shadow, ratio: st.ratio, artifacts: st.artifacts };
}
const mk = (st, id, label, o = {}) => sizeNode(n(id, label, 0, 0, 0, 0, { fs: st.fs, fc: '#1a1a1a', sw: 1.5, ...o }));
function finish(scene, G) { scene.w = G.width; scene.h = G.height; return scene; }

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------
function genFlow(rng, st) {
  const s = newScene(st, 'flow'), L = new Labels(rng, st.lines), col = paletteFor(rng, st.colorMode);
  const steps = rng.int(4, 7);
  const [yes, no] = rng.pick(YESNO);
  const items = [];
  const task = (id, row) => {
    const nd = mk(st, id, L.extra(L.uniq(() => `${rng.pick(OBJECTS)} ${rng.pick(VERBS)}`)), { rounded: st.rounded, ...col(0) });
    items.push({ node: nd, col: 1, row }); return nd;
  };
  items.push({ node: mk(st, 'start', L.uniq(() => rng.pick(['Start', 'Beginn', 'Eingang'])), { shape: 'ellipse', ...col(1) }), col: 1, row: 0 });
  const decRows = new Set();
  for (let r = 2; r <= steps; r++) if (!decRows.has(r - 1) && decRows.size < 2 && rng.chance(0.45)) decRows.add(r);
  if (!decRows.size) decRows.add(rng.int(2, steps));
  const sides = [];
  for (let r = 1; r <= steps; r++) {
    if (decRows.has(r)) {
      items.push({ node: mk(st, 'd' + r, L.uniq(() => rng.pick(QUESTIONS)), { shape: 'rhombus', ...col(2) }), col: 1, row: r });
      const side = rng.pick([0, 2]);
      items.push({ node: mk(st, 'x' + r, L.extra(L.uniq(() => `${rng.pick(OBJECTS)} ${rng.pick(VERBS)}`)), { rounded: st.rounded, ...col(3) }), col: side, row: r });
      sides.push({ r, side });
    } else task('t' + r, r);
  }
  items.push({ node: mk(st, 'end', L.uniq(() => rng.pick(['Ende', 'Fertig', 'Abschluss'])), { shape: 'ellipse', ...col(4) }), col: 1, row: steps + 1 });
  const labW = Math.max(edgeLabelW(yes, st.edgeLabelSize), edgeLabelW(no, st.edgeLabelSize));
  const G = gridLayout(items, { gapX: Math.max(90, labW + 50), gapY: 84 });
  s.nodes = items.map(i => i.node);
  const B = new EdgeBuilder(s), idAt = r => items.find(i => i.row === r && i.col === 1).node.id;
  const swap = rng.chance(0.25);
  for (let r = 0; r <= steps; r++) {
    const a = idAt(r), b = idAt(r + 1);
    B.add(e(a, b, { head: st.head, ...(decRows.has(r) ? { label: swap ? no : yes } : {}) }));
  }
  for (const { r, side } of sides) {
    B.add(e('d' + r, 'x' + r, { head: st.head, label: swap ? yes : no }));
    const sideNode = s.nodes.find(x => x.id === 'x' + r);
    // Loop back to the step above or rejoin below (L-route in the side column).
    const back = rng.chance(0.5);
    const target = back ? idAt(r - 1) : idAt(r + 1);
    const t = s.nodes.find(x => x.id === target);
    if (!B.add(e('x' + r, target, { head: st.head, via: [[Math.round(cxOf(sideNode)), Math.round(cyOf(t))]] }))) {
      const other = back ? idAt(r + 1) : idAt(r - 1);
      const o = s.nodes.find(x => x.id === other);
      B.add(e('x' + r, other, { head: st.head, via: [[Math.round(cxOf(sideNode)), Math.round(cyOf(o))]] }));
    }
  }
  return finish(s, G);
}

function genLayers(rng, st, family = 'layers') {
  const s = newScene(st, family), L = new Labels(rng, st.lines), col = paletteFor(rng, st.colorMode);
  const layers = rng.int(3, 4), items = [];
  const counts = Array.from({ length: layers }, () => rng.int(2, 4)), maxK = Math.max(...counts);
  for (let l = 0; l < layers; l++) {
    const off = Math.floor((maxK - counts[l]) / 2);
    for (let k = 0; k < counts[l]; k++) {
      const data = l === layers - 1 && rng.chance(0.7);
      const nd = data ? mk(st, `n${l}_${k}`, L.extra(L.uniq(() => rng.pick(DBS)), 'tech'), { shape: 'cylinder', ...col(l) })
        : mk(st, `n${l}_${k}`, L.extra(L.noun(), 'tech'), { rounded: st.rounded, ...col(l) });
      items.push({ node: nd, col: off + k, row: l });
    }
  }
  const labeled = rng.range(0.5, 0.9);
  const plan = [];
  for (let l = 1; l < layers; l++) {
    for (const it of items.filter(i => i.row === l)) {
      const parents = items.filter(i => i.row === l - 1).sort((a, b) => Math.abs(a.col - it.col) - Math.abs(b.col - it.col));
      const m = rng.chance(0.3) ? 2 : 1;
      parents.slice(0, m).forEach(p => plan.push([p.node.id, it.node.id]));
    }
    const row = items.filter(i => i.row === l - 1).sort((a, b) => a.col - b.col);
    for (let k = 1; k < row.length; k++) if (rng.chance(0.3)) plan.push([row[k - 1].node.id, row[k].node.id]);
  }
  const labels = plan.map(() => (rng.chance(labeled) ? rng.pick(PROTO) : ''));
  const maxLab = Math.max(0, ...labels.map(l => (l ? edgeLabelW(l, st.edgeLabelSize) : 0)));
  const G = gridLayout(items, { gapX: Math.max(80, maxLab + 60), gapY: rng.int(80, 110) });
  s.nodes = items.map(i => i.node);
  const B = new EdgeBuilder(s);
  plan.forEach(([a, b], i) => B.connect(a, b, edgeOpts(rng, st, { label: labels[i] }), G, st.edgeStyle));
  return finish(s, G);
}

function genC4(rng, st) {
  const s = newScene(st, 'c4'), L = new Labels(rng, Math.max(2, st.lines));
  const person = { fill: '#08427b', stroke: '#073b6f' }, cont = rng.pick([{ fill: '#438dd5', stroke: '#3c7fc0' }, { fill: '#1168bd', stroke: '#0b4884' }]);
  const ext = { fill: '#999999', stroke: '#8a8a8a' };
  const white = { fc: '#ffffff' };
  const items = [];
  items.push({ node: mk(st, 'p', `${L.uniq(() => rng.pick(['Kunde', 'Mitarbeiter', 'Admin', 'Berater', 'Nutzer', 'Partner']))}\n[Person]`,
    { rounded: true, ...person, ...white, bold: true }), col: 1, row: 0 });
  const slots = rng.shuffle([[0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2]]);
  const inner = rng.int(2, 5);
  const chosen = slots.slice(0, inner);
  if (!chosen.some(([, r]) => r === 1)) chosen[0] = [1, 1];
  chosen.forEach(([c, r], i) => {
    const db = r === 2 && rng.chance(0.4);
    const label = db ? `${L.uniq(() => rng.pick(DBS))}\n[Container: ${rng.pick(DBTECH)}]` : `${L.noun()}\n[Container: ${rng.pick(TECH)}]`;
    items.push({ node: mk(st, 'c' + i, label, { shape: db ? 'cylinder' : 'rect', rounded: !db, ...cont, ...white }), col: c, row: r });
  });
  const exts = rng.int(0, 2);
  for (let i = 0; i < exts; i++) {
    items.push({ node: mk(st, 'x' + i, `${L.noun()}\n[Extern]`, { rounded: true, ...ext, ...white }), col: 3, row: 1 + i });
  }
  const G = gridLayout(items, { gapX: 120, gapY: 130 });
  s.nodes = items.map(i => i.node);
  const innerNodes = s.nodes.filter(x => x.id.startsWith('c'));
  const bx0 = Math.min(...innerNodes.map(x => x.x)) - 30, by0 = Math.min(...innerNodes.map(x => x.y)) - 48;
  const bx1 = Math.max(...innerNodes.map(x => x.x + x.w)) + 30, by1 = Math.max(...innerNodes.map(x => x.y + x.h)) + 30;
  s.containers.push(n('bd', `${L.noun()} [System]`, bx0, by0, bx1 - bx0, by1 - by0,
    { fill: 'none', stroke: '#444444', dashed: true, sw: 1.5, fs: Math.max(12, st.fs), fc: '#1a1a1a', labelTop: true }));
  const B = new EdgeBuilder(s);
  const opts = () => ({ dashed: true, head: st.head, label: rng.chance(0.85) ? rng.pick(C4REL) : '' });
  const row1 = innerNodes.filter(x => x._row === 1).sort((a, b) => Math.abs(a._col - 1) - Math.abs(b._col - 1));
  B.connect('p', row1[0].id, opts(), G, st.edgeStyle);
  for (const a of innerNodes) for (const b of innerNodes) {
    if (a.id < b.id && Math.abs(a._col - b._col) + Math.abs(a._row - b._row) === 1 && rng.chance(0.75)) {
      const [f, t] = rng.chance(0.5) ? [a, b] : [b, a];
      B.connect(f.id, t.id, opts(), G, st.edgeStyle);
    }
  }
  for (const x of s.nodes.filter(v => v.id.startsWith('x'))) {
    const src = innerNodes.filter(v => v._row === x._row).sort((a, b) => b._col - a._col)[0] || innerNodes[0];
    B.connect(src.id, x.id, opts(), G, st.edgeStyle);
  }
  return finish(s, G);
}

function genOrg(rng, st) {
  const s = newScene(st, 'org'), L = new Labels(rng, Math.min(2, st.lines)), col = paletteFor(rng, st.colorMode);
  const kids = rng.int(2, 4);
  const tree = Array.from({ length: kids }, () => rng.int(0, 3));
  if (tree.every(k => k === 0)) tree[0] = 2;
  const mkN = (id, label, level) => mk(st, id, L.extra(label), { rounded: st.rounded, ...(level === 2 && rng.chance(0.5) ? { fill: '#ffffff', stroke: '#000000' } : col(level)) });
  const root = mkN('r', L.uniq(() => rng.pick(ORG_TOP)), 0);
  const mids = tree.map((_, i) => mkN('m' + i, L.uniq(() => rng.pick(ORG_MID)), 1));
  const leaves = tree.map((k, i) => Array.from({ length: k }, (_, j) => mkN(`l${i}_${j}`, L.uniq(() => rng.pick(ORG_LEAF)), 2)));
  const all = [root, ...mids, ...leaves.flat()];
  const slotW = Math.max(...all.map(x => x.w)) + rng.int(30, 60);
  const levelH = Math.max(...all.map(x => x.h)) + rng.int(70, 100);
  const margin = 40;
  let slot = 0;
  mids.forEach((m, i) => {
    const k = Math.max(1, tree[i]);
    leaves[i].forEach((lf, j) => { lf.x = Math.round(margin + (slot + j) * slotW + (slotW - lf.w) / 2); lf.y = margin + 2 * levelH; });
    const cx = margin + (slot + k / 2) * slotW;
    m.x = Math.round(cx - m.w / 2); m.y = margin + levelH;
    slot += k;
  });
  const rcx = (Math.min(...mids.map(cxOf)) + Math.max(...mids.map(cxOf))) / 2;
  root.x = Math.round(rcx - root.w / 2); root.y = margin;
  // Align vertical centers per level (heights may differ).
  for (const level of [[root], mids, leaves.flat()]) {
    const h = Math.max(...level.map(x => x.h));
    level.forEach(x => { x.y += Math.round((h - x.h) / 2); });
  }
  s.nodes = all;
  const B = new EdgeBuilder(s, { allowShared: true });
  const bus = (p, c) => {
    const yb = Math.round((p.y + p.h + Math.min(...(c.length ? c : [p]).map(x => x.y))) / 2);
    for (const ch of c) {
      const via = Math.abs(cxOf(ch) - cxOf(p)) < 2 ? [] : [[Math.round(cxOf(p)), yb], [Math.round(cxOf(ch)), yb]];
      B.add(e(p.id, ch.id, { noArrow: true, ...(via.length ? { via } : {}) }));
    }
  };
  bus(root, mids);
  mids.forEach((m, i) => bus(m, leaves[i]));
  s.w = Math.round(margin * 2 + slot * slotW); s.h = Math.round(margin * 2 + 2 * levelH + Math.max(...all.map(x => x.h)));
  return s;
}

function genSwim(rng, st) {
  const s = newScene(st, 'swim'), L = new Labels(rng, Math.min(2, st.lines)), col = paletteFor(rng, st.colorMode);
  const lanes = rng.int(2, 4), steps = rng.int(3, 6);
  const laneNames = rng.shuffle(LANES).slice(0, lanes);
  const items = [];
  items.push({ node: mk(st, 'st', L.uniq(() => 'Start'), { shape: 'ellipse', ...col(5) }), col: 0, row: 0 });
  let lane = 0, c = 0;
  for (let i = 1; i <= steps; i++) {
    const prevLane = lane;
    if (i > 1 && rng.chance(0.55)) lane = (lane + rng.int(1, lanes - 1)) % lanes;
    // A lane change may stay in the same column (vertical hand-over).
    const sameCol = lane !== prevLane && Math.abs(lane - prevLane) === 1 && rng.chance(0.5)
      && !items.some(it => it.col === c && it.row === lane);
    if (!sameCol) c++;
    const shape = rng.chance(0.15) ? 'rhombus' : 'rect';
    const label = shape === 'rhombus' ? L.uniq(() => rng.pick(QUESTIONS)) : L.extra(L.uniq(() => `${rng.pick(OBJECTS)} ${rng.pick(VERBS)}`));
    items.push({ node: mk(st, 's' + i, label, { shape, rounded: st.rounded, ...col(lane) }), col: c, row: lane });
  }
  items.push({ node: mk(st, 'en', L.uniq(() => 'Ende'), { shape: 'ellipse', ...col(4) }), col: c + 1, row: lane });
  // Drop unused lanes: renumber in order of first use.
  const used = [...new Set(items.map(i => i.row))];
  items.forEach(i => { i.row = used.indexOf(i.row); });
  const laneCount = used.length;
  const labels = items.slice(1).map(() => (rng.chance(0.3) ? rng.pick(PROTO.concat(VERBS)) : ''));
  const maxLab = Math.max(0, ...labels.map(l => (l ? edgeLabelW(l, st.edgeLabelSize) : 0)));
  const G = gridLayout(items, { gapX: Math.max(60, maxLab + 44), gapY: 80, marginX: 30, marginY: 24 });
  s.nodes = items.map(i => i.node);
  for (let r = 0; r < laneCount; r++) {
    s.containers.push(n('lane' + r, laneNames[r], 16, G.rowY[r] + 3, G.width - 32, G.rowH[r] - 6,
      { fill: rng.chance(0.3) ? '#fafafa' : 'none', stroke: '#666666', sw: 1.5, fs: Math.max(12, st.fs), fc: '#1a1a1a', labelTop: true }));
  }
  const B = new EdgeBuilder(s);
  for (let i = 0; i + 1 < items.length; i++) {
    B.connect(items[i].node.id, items[i + 1].node.id, edgeOpts(rng, st, { label: labels[i], noArrow: false, both: false }), G, st.edgeStyle);
  }
  return finish(s, G);
}

function genDense(rng, st, family = 'dense') {
  const s = newScene(st, family), L = new Labels(rng, Math.min(2, st.lines)), col = paletteFor(rng, st.colorMode);
  const N = rng.int(8, 16), cols = rng.int(3, 5);
  const shapes = [['rect', 5], ['rounded', 4], ['ellipse', 2], ['rhombus', 1], ['cylinder', 1]];
  const items = Array.from({ length: N }, (_, i) => {
    const sh = rng.w(shapes);
    const label = sh === 'rhombus' ? L.uniq(() => rng.pick(QUESTIONS)) : L.extra(L.noun());
    return { node: mk(st, 'v' + i, label, { shape: sh === 'rounded' ? 'rect' : sh, rounded: sh === 'rounded', ...col(rng.int(0, 5)) }),
      col: i % cols, row: Math.floor(i / cols) };
  });
  const G = gridLayout(items, { gapX: rng.int(80, 130), gapY: rng.int(80, 120), jitter: 14, rng });
  s.nodes = items.map(i => i.node);
  const B = new EdgeBuilder(s);
  const target = rng.int(10, 24);
  const cand = [];
  for (const a of items) for (const b of items) {
    if (a.node.id < b.node.id && Math.max(Math.abs(a.col - b.col), Math.abs(a.row - b.row)) <= 2) cand.push([a.node.id, b.node.id]);
  }
  let labels = rng.int(0, 4);
  for (const [a, b] of rng.shuffle(cand)) {
    if (s.edges.length >= target) break;
    const [f, t] = rng.chance(0.5) ? [a, b] : [b, a];
    const label = labels > 0 && rng.chance(0.3) ? rng.pick(PROTO) : '';
    const style = rng.chance(0.7) ? 'straight' : st.edgeStyle;
    if (B.connect(f, t, edgeOpts(rng, st, { label }), G, style) && label) labels--;
  }
  return finish(s, G);
}

function genDark(rng, st) {
  const bg = rng.pick(['#1e1e1e', '#0d1117', '#202124', '#1b1f23', '#282c34']);
  const fills = ['#2d2d30', '#161b22', '#303134', '#252526', '#2c313a'];
  const strokes = ['#569cd6', '#4ec9b0', '#c586c0', '#dcdcaa', '#ce9178', '#58a6ff', '#7ee787', '#d2a8ff'];
  const s = rng.chance(0.6) ? genLayers(rng, st, 'dark') : genDense(rng, { ...st, fs: Math.max(st.fs, 12) }, 'dark');
  const fill = rng.pick(fills), fc = rng.pick(['#e6e6e6', '#d4d4d4', '#f0f6fc']);
  s.bg = bg; s.edgeColor = rng.pick(['#bbbbbb', '#8b949e', '#cccccc', '#9da5b4']);
  s.edgeLabelColor = '#dddddd';
  s.shadow = false;
  for (const nd of s.nodes) Object.assign(nd, { fill: rng.chance(0.8) ? fill : rng.pick(fills), stroke: rng.pick(strokes), fc });
  return s;
}

function genSlide(rng, st) {
  const s = newScene(st, 'slide'), L = new Labels(rng, Math.min(2, st.lines));
  const fs = rng.int(14, 20);
  const strong = ['#245846', '#2e7d5b', '#1f77b4', '#6b4f10', '#8e2c48', '#3f4c9c', '#b3501b', '#00628b', '#5b3a8c', '#2f2f2f'];
  const rows = rng.chance(0.35) ? 2 : 1, per = rng.int(3, rows === 2 ? 4 : 5);
  const shape = rng.w([['rounded', 5], ['rect', 3], ['ellipse', 1]]);
  const items = [];
  const hasTitle = rng.chance(0.7);
  const title = { label: `${rng.pick(['Einführungsplan', 'Roadmap', 'Zielbild', 'Vorgehen', 'Migration', 'Prozess'])} ${rng.int(2025, 2030)}`,
    x: 40, y: 50, fs: rng.int(22, 30), bold: true, fc: rng.pick(['#245846', '#1a1a1a', '#00628b']) };
  let k = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < per; c++) {
    const colIdx = r % 2 === 0 ? c : per - 1 - c;
    const fillC = rng.chance(0.3) ? hslStrong(rng) : strong[(k + rng.int(0, 1)) % strong.length];
    items.push({ node: mk({ ...st, fs }, 'p' + k, L.extra(L.uniq(() => rng.pick([...OBJECTS, ...NOUNS.slice(0, 20), 'Analyse', 'Konzept', 'Umsetzung', 'Betrieb', 'Pilot', 'Rollout']))),
      { shape: shape === 'ellipse' ? 'ellipse' : 'rect', rounded: shape === 'rounded', fill: fillC, stroke: 'none', fc: '#ffffff', bold: true }), col: colIdx, row: r });
    k++;
  }
  const G = gridLayout(items, { gapX: rng.int(60, 90), gapY: 90, top: hasTitle ? 60 : 0 });
  if (hasTitle) s.texts.push(title);
  s.nodes = items.map(i => i.node);
  s.edgeColor = rng.pick(['#555555', '#333333', '#7f7f7f']); s.edgeWidth = rng.int(3, 5); s.shadow = st.shadow && rng.chance(0.5);
  const B = new EdgeBuilder(s);
  for (let i = 0; i + 1 < items.length; i++) B.connect(items[i].node.id, items[i + 1].node.id, { head: 'filled' }, G, 'ortho');
  return finish(s, G);
}
function hslStrong(rng) { return hsl(rng.int(0, 359), rng.int(45, 75), rng.int(25, 38)); }

function genUml(rng, st) {
  const s = newScene(st, 'uml'), L = new Labels(rng, 1);
  const cols = rng.int(2, 4), rows = rng.int(2, 3), N = Math.min(cols * rows, rng.int(4, 9));
  const fill = rng.pick(['#ffffff', '#fff2cc', '#dae8fc', '#f5f5f5']);
  const slots = rng.shuffle(Array.from({ length: cols * rows }, (_, i) => [i % cols, Math.floor(i / cols)])).slice(0, N);
  const items = slots.map(([c, r], i) => {
    const name = L.uniq(() => rng.pick(['Kunde', 'Konto', 'Auftrag', 'Position', 'Artikel', 'Rechnung', 'Adresse', 'Person',
      'Mitarbeiter', 'Abteilung', 'Vertrag', 'Zahlung', 'Lager', 'Produkt', 'Kategorie', 'Termin']));
    const attrs = rng.shuffle(ATTRS).slice(0, rng.int(0, st.lines - 1));
    return { node: mk(st, 'k' + i, [name, ...attrs].join('\n'), { fill, stroke: '#000000', bold: true }), col: c, row: r };
  });
  const G = gridLayout(items, { gapX: rng.int(90, 130), gapY: rng.int(90, 120) });
  s.nodes = items.map(i => i.node);
  s.edgeColor = '#000000';
  const B = new EdgeBuilder(s);
  for (const a of items) for (const b of items) {
    if (a.node.id >= b.node.id || Math.abs(a.col - b.col) + Math.abs(a.row - b.row) > 2 || !rng.chance(0.55)) continue;
    const kind = rng.w([['assoc', 4], ['dep', 2], ['aggr', 2], ['filled', 1]]);
    const opts = kind === 'assoc' ? { head: 'open' } : kind === 'dep' ? { head: 'open', dashed: true }
      : kind === 'aggr' ? { noArrow: true, startHead: 'diamond' } : { head: 'filled' };
    if (rng.chance(0.35)) opts.label = rng.pick(UMLREL);
    const [f, t] = rng.chance(0.5) ? [a, b] : [b, a];
    B.connect(f.node.id, t.node.id, opts, G, st.edgeStyle);
  }
  return finish(s, G);
}

const GEN = { flow: genFlow, layers: genLayers, c4: genC4, org: genOrg, swim: genSwim, dense: genDense, dark: genDark, slide: genSlide, uml: genUml };

/** Scene i (0-based) for a seed; family is FAMILIES[i % 9] unless forced. */
export function generateScene(seed, i, family = FAMILIES[i % FAMILIES.length]) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const rng = new Rng(hashSeed(seed, i, attempt, FAMILIES.indexOf(family)));
    const st = baseStyle(rng, family);
    const scene = GEN[family](rng, st);
    if (scene.w > MAX_W || scene.h > MAX_H || scene.edges.length < 2) continue;
    scene.w = Math.round(scene.w); scene.h = Math.round(scene.h);
    scene.index = i + 1;
    scene.name = `${String(i + 1).padStart(3, '0')} ${FAMILY_NAMES[family]}`;
    scene.variant = { font: scene.font, fs: st.fs, ratio: scene.ratio, colors: st.colorMode, edgeStyle: st.edgeStyle,
      head: st.head, lines: st.lines, jpeg: !!scene.artifacts.jpeg, blur: !!scene.artifacts.blur, shadow: !!scene.shadow };
    return scene;
  }
  throw new Error(`scene ${i + 1} (${family}) could not be created`);
}

export function generateScenes(count, seed) {
  return Array.from({ length: count }, (_, i) => generateScene(seed, i));
}
