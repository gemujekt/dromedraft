// text2diagram.js: turn plain text into draw.io cells.
// Supported inputs, detected in this order:
//   1. Unsupported Mermaid/PlantUML types (sequenceDiagram, gantt, …) → German error
//   2. C4 subset      (C4-PlantUML / Mermaid C4: Person, System, Container, Rel, *_Boundary)
//   3. Mermaid        (graph/flowchart header, or unambiguous flowchart syntax without it;
//                      subgraphs become draw.io containers)
//   4. Mindmap        (Mermaid mindmap / PlantUML mindmap) → tree
//   5. Edge list      (TSV, CSV with ; or ,, Markdown table: source, target, label, technology)
//   6. Arrow notation (Frontend -> Backend: REST, A → B, A <- B, bullets allowed)
//   7. Outline        (indentation, Markdown headings, bullets) → tree
//   8. Step list      (short or numbered lines) → process chain
//   9. Anything else  → single sticky note
// Labels are plain text internally and HTML-escaped on output (styles use
// html=1); the only markup reaching draw.io is <b>, <i> and <br> built here.

import { uid, vertexXml, edgeXml, esc } from './mxutil.js';
import { count, msg, tr } from './i18n.js';

const MODE_LABELS = {
  mermaid: msg('Mermaid-Flowchart'),
  mindmap: msg('Mindmap'),
  c4: msg('C4-Modell'),
  tabelle: msg('Kantenliste (Tabelle)'),
  pfeile: msg('Pfeilnotation'),
  gliederung: msg('Gliederung'),
  prozess: msg('Schrittliste'),
  notiz: msg('Notiz'),
  leer: msg('Kein Text'),
  'nicht-unterstuetzt': msg('Nicht unterstützt'),
};

const SUPPORTED_HINT = msg('Unterstützt sind: Mermaid-Flowchart (graph/flowchart), Mindmap, C4-Modell, Pfeilnotation, Kantenliste (Tabelle), Gliederung und Schrittliste.');

// Private-use markers for bold/italic runs inside plain-text labels. Input is
// stripped of them, so only this module can produce markup.
const B0 = '\uE000', B1 = '\uE001', I0 = '\uE002', I1 = '\uE003';
const MARK_RE = /[\uE000-\uE003]/g;
const CP = '\u0001';       // cluster key prefix (control chars are stripped from input)
const ROOT = '\u0001root';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Convert text into a draw.io cell list.
 * Throws an Error with a German message for empty input or unsupported
 * diagram types.
 * @returns {{cells: string, stats: {nodes: number, edges: number, containers: number,
 *   mode: string, modeLabel: string, warnings: string[]}}}
 */
export function textToCells(text, origin = { x: 40, y: 40 }) {
  const model = analyze(text);
  const g = model.g;
  requireContent(g);
  const at = { x: finite(origin && origin.x, 40), y: finite(origin && origin.y, 40) };
  const lay = layoutModel(model);
  const { cells, edges } = emit(g, lay, at);
  return {
    cells,
    stats: {
      mode: model.mode, modeLabel: tr(MODE_LABELS[model.mode]),
      nodes: g.nodes.size, edges, containers: g.clusters.size,
      warnings: model.warnings,
    },
  };
}

/**
 * Cheap parse-only summary for live feedback (no layout, no XML). Never
 * throws: empty or unsupported input is reported via mode/warnings/error.
 * @returns {{mode: string, modeLabel: string, nodes: number, edges: number,
 *   containers: number, warnings: string[], error?: string}}
 */
export function describeText(text) {
  const empty = { mode: 'leer', modeLabel: tr(MODE_LABELS.leer), nodes: 0, edges: 0, containers: 0, warnings: [] };
  if (!String(text ?? '').trim()) return empty;
  try {
    const model = analyze(text);
    const g = model.g;
    // Same verdict as textToCells: a header without nodes ("flowchart TD",
    // "mindmap") must not be announced as a convertible diagram.
    requireContent(g);
    return {
      mode: model.mode, modeLabel: tr(MODE_LABELS[model.mode]),
      nodes: g.nodes.size, edges: visibleEdges(g).length, containers: g.clusters.size,
      warnings: model.warnings,
    };
  } catch (err) {
    const mode = err.code === 'leer' ? 'leer' : 'nicht-unterstuetzt';
    return { ...empty, mode, modeLabel: tr(MODE_LABELS[mode]), warnings: [err.message], error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function requireContent(g) {
  if (!g.nodes.size && !g.clusters.size) {
    throw codeError(tr('Keine Formen gefunden. Bitte mindestens eine Form oder eine Verbindung angeben.'), 'leer');
  }
}

function analyze(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) throw codeError(tr('Kein Text übergeben.'), 'leer');
  const warnings = createWarnings();
  const meta = { title: '' };
  const rows = preprocess(raw, warnings, meta);
  if (!rows.length) throw codeError(tr('Kein Diagramminhalt gefunden (nur Kommentare oder Kopfzeilen).'), 'leer');
  rejectUnsupported(rows[0].text.trim());
  const model = detect(rows, warnings, meta);
  if (meta.title && !model.g.title) model.g.title = meta.title;
  model.warnings = warnings.list();
  return model;
}

const MERMAID_HEAD_RE = /^(?:graph|flowchart(?:-elk)?)(?:\s+(TB|TD|BT|RL|LR))?\s*(?:;\s*(.*))?$/i;

function detect(rows, warnings, meta) {
  const head = rows[0].text.trim();
  if (isC4(rows)) return { mode: 'c4', layout: 'graph', g: parseC4(rows, warnings, meta) };

  const mh = head.match(MERMAID_HEAD_RE);
  if (mh) {
    const body = rows.slice(1);
    if (mh[2] && mh[2].trim()) body.unshift({ text: mh[2], no: rows[0].no });
    return { mode: 'mermaid', layout: 'graph', g: parseFlow(body, 'mermaid', warnings, normDir(mh[1]) || 'TB') };
  }
  if (/^mindmap\s*$/i.test(head)) {
    return treeModel(parseOutline(rows.slice(1), { mindmap: true }), 'mindmap', 'LR');
  }
  if (/^@startmindmap\b/i.test(head)) {
    const body = rows.filter(r => !/^\s*@(start|end)mindmap\b/i.test(r.text) && !/^\s*'/.test(r.text));
    return treeModel(parseOutline(body, { mindmap: true }), 'mindmap', 'LR');
  }

  const plant = /^@start\w*/i.test(head) ? stripPlantUml(rows, meta) : { rows, dir: null };
  const directive = extractDirective(plant.rows);
  const body = directive.rows;
  const dir = directive.dir || plant.dir;
  if (!body.length) throw codeError(tr('Kein Diagramminhalt gefunden (nur Kommentare oder Kopfzeilen).'), 'leer');

  const table = parseTable(body, warnings, dir || 'TB');
  if (table) return { mode: 'tabelle', layout: 'graph', g: table };

  if (looksLikeMermaid(body)) return { mode: 'mermaid', layout: 'graph', g: parseFlow(body, 'mermaid', warnings, dir || 'TB') };

  const linkRows = body.filter(r => hasLink(r.text)).length;
  const contentRows = body.filter(r => !/^#{1,6}\s/.test(r.text.trim())).length;
  const outline = linkRows < contentRows ? parseOutline(body) : null;
  if (linkRows && (linkRows * 2 >= contentRows || !outline)) {
    return { mode: 'pfeile', layout: 'graph', g: parseFlow(body, 'arrow', warnings, dir || 'TB') };
  }
  if (outline) return treeModel(outline, 'gliederung', dir || 'TB');

  const steps = parseSteps(body, dir || 'TB');
  if (steps) return { mode: 'prozess', layout: 'sequence', g: steps };

  const g = newGraph('TB');
  const note = tidyText(body.map(r => r.text.trim()).join('\n'));
  g.nodes.set('note', { key: 'note', label: note, shape: 'note', cluster: null, order: 0 });
  return { mode: 'notiz', layout: 'note', g };
}

const UNSUPPORTED = {
  sequenceDiagram: msg('Sequenzdiagramm'), classDiagram: msg('Klassendiagramm'), 'classDiagram-v2': msg('Klassendiagramm'),
  stateDiagram: msg('Zustandsdiagramm'), 'stateDiagram-v2': msg('Zustandsdiagramm'), erDiagram: msg('ER-Diagramm'),
  gantt: msg('Gantt-Diagramm'), pie: msg('Kreisdiagramm'), journey: msg('User Journey'), gitGraph: msg('Git-Graph'),
  'gitGraph:': msg('Git-Graph'), timeline: msg('Zeitstrahl'), quadrantChart: msg('Quadrantendiagramm'),
  requirementDiagram: msg('Anforderungsdiagramm'), 'sankey-beta': msg('Sankey-Diagramm'),
  'xychart-beta': msg('XY-Diagramm'), 'block-beta': msg('Blockdiagramm'), 'packet-beta': msg('Paketdiagramm'),
  kanban: msg('Kanban-Board'), 'architecture-beta': msg('Architekturdiagramm'), zenuml: msg('ZenUML-Sequenzdiagramm'),
  'radar-beta': msg('Radardiagramm'), 'treemap-beta': msg('Treemap'),
};

function rejectUnsupported(head) {
  const word = head.split(/\s+/)[0];
  // The keyword must stand alone (pie/gitGraph/xychart take options) so a
  // step list that happens to start with "timeline" is not rejected.
  const alone = head === word || /^(pie|gitGraph:?|xychart-beta)$/.test(word);
  if (alone && Object.prototype.hasOwnProperty.call(UNSUPPORTED, word) && !hasLink(head)) {
    throw codeError(tr`Mermaid-Diagrammtyp „${word.replace(/:$/, '')}“ (${tr(UNSUPPORTED[word])}) wird nicht unterstützt. ${tr(SUPPORTED_HINT)}`, 'unsupported');
  }
  const plant = head.match(/^@start(gantt|json|yaml|salt|wbs|ditaa|math|latex|chen|regex|ebnf|chronology|files|creole|board)\b/i);
  if (plant) {
    throw codeError(tr`PlantUML-Diagrammtyp „@start${plant[1]}“ wird nicht unterstützt. ${tr(SUPPORTED_HINT)}`, 'unsupported');
  }
}

// ---------------------------------------------------------------------------
// Preprocessing: fences, frontmatter, Mermaid directives/comments
// ---------------------------------------------------------------------------

function preprocess(raw, warnings, meta) {
  const src = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\uFEFF\u200B\u2060\uE000-\uE003]/g, '')
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  // trimEnd, not /\s+$/: the regex retries every position of an inner
  // whitespace run (quadratic, seconds for long padded lines).
  let rows = src.split('\n').map((text, i) => ({ text: text.trimEnd(), no: i + 1 }));
  rows = extractFence(rows, warnings);
  rows = stripFrontmatter(rows, meta);
  rows = stripMermaidComments(rows);
  // Markdown horizontal rules carry no content.
  return rows.filter(r => r.text.trim() && !/^\s*([-*_=])(\s*\1){2,}\s*$/.test(r.text));
}

function extractFence(rows, warnings) {
  const blocks = [];
  const outside = [];
  let cur = null;
  for (const r of rows) {
    const m = r.text.match(/^\s*(`{3,}|~{3,})\s*([\w+.-]*)\s*$/);
    if (cur) {
      if (m && m[1][0] === cur.fence[0] && m[1].length >= cur.fence.length && !m[2]) { blocks.push(cur); cur = null; }
      else cur.rows.push(r);
    } else if (m) {
      cur = { fence: m[1], lang: m[2].toLowerCase(), rows: [] };
    } else {
      outside.push(r);
    }
  }
  if (cur) blocks.push(cur); // an unclosed fence runs to the end
  if (!blocks.length) return rows;
  const filled = blocks.filter(b => b.rows.some(r => r.text.trim()));
  const prose = outside.filter(r => r.text.trim()).length;
  // A diagram block wins over surrounding prose; other code (bash, json …)
  // inside a Markdown note is dropped instead of replacing the note.
  const pick = filled.find(b => DIAGRAM_LANGS.has(b.lang)) || (prose ? null : filled[0] || blocks[0]);
  if (!pick) {
    warnings.add(tr`${count(filled.length, 'Codeblock', 'Codeblöcke')} ohne Diagrammsprache ignoriert.`);
    return outside;
  }
  if (prose) warnings.add(tr`Text außerhalb des Codeblocks ignoriert (${count(prose, 'Zeile', 'Zeilen')}).`);
  if (filled.length > 1) warnings.add(tr`${count(filled.length - 1, 'weiterer Codeblock', 'weitere Codeblöcke')} ignoriert, nur der erste wird umgewandelt.`);
  return pick.rows;
}

const DIAGRAM_LANGS = new Set(['', 'mermaid', 'mmd', 'plantuml', 'puml', 'c4', 'c4plantuml', 'text', 'txt', 'plain', 'plaintext', 'markdown', 'md', 'csv', 'tsv']);

function stripFrontmatter(rows, meta) {
  const first = rows.findIndex(r => r.text.trim());
  if (first < 0 || rows[first].text.trim() !== '---') return rows;
  for (let i = first + 1; i < Math.min(rows.length, first + 80); i++) {
    if (rows[i].text.trim() !== '---') continue;
    const body = rows.slice(first + 1, i);
    const yamlish = body.every(r => !r.text.trim() || /^\s*[\w-]+\s*:/.test(r.text) || /^\s+\S/.test(r.text) || /^\s*-\s/.test(r.text));
    if (!yamlish) return rows;
    for (const r of body) {
      const m = r.text.match(/^title\s*:\s*(.+)$/);
      if (m) meta.title = unquote(m[1].trim());
    }
    return rows.slice(i + 1);
  }
  return rows;
}

function stripMermaidComments(rows) {
  const out = [];
  let inDirective = false;
  for (const r of rows) {
    const t = r.text.trim();
    if (inDirective) { if (t.includes('}%%')) inDirective = false; continue; }
    if (t.startsWith('%%{')) { if (!t.includes('}%%')) inDirective = true; continue; }
    if (t.startsWith('%%')) continue;
    out.push(r);
  }
  return out;
}

function stripPlantUml(rows, meta) {
  let dir = null;
  const out = [];
  let inComment = false;
  for (const r of rows) {
    const t = r.text.trim();
    if (inComment) { if (t.includes("'/")) inComment = false; continue; }
    if (t.startsWith("/'")) { if (!t.includes("'/")) inComment = true; continue; }
    if (/^(@(start|end)\w*|!\w+|skinparam\b|hide\b|autonumber\b|'|caption\b|header\b|footer\b)/i.test(t)) continue;
    if (/^left to right direction$/i.test(t)) { dir = 'LR'; continue; }
    if (/^top to bottom direction$/i.test(t)) { dir = 'TB'; continue; }
    const m = t.match(/^title\s+(.+)$/i);
    if (m) { meta.title = meta.title || m[1].trim(); continue; }
    out.push(r);
  }
  return { rows: out, dir };
}

const DIR_WORDS = {
  tb: 'TB', td: 'TB', bt: 'BT', lr: 'LR', rl: 'RL', horizontal: 'LR', vertikal: 'TB', vertical: 'TB',
  'links-rechts': 'LR', 'rechts-links': 'RL', 'oben-unten': 'TB', 'unten-oben': 'BT',
};

function extractDirective(rows) {
  let dir = null;
  const out = [];
  for (const r of rows) {
    const m = r.text.trim().match(/^(?:richtung|direction|layout)\s*[:=]?\s*([a-zA-Z-]+)\s*$/i);
    if (m && DIR_WORDS[m[1].toLowerCase()]) { dir = DIR_WORDS[m[1].toLowerCase()]; continue; }
    out.push(r);
  }
  return { dir, rows: out };
}

function normDir(d) {
  return d ? DIR_WORDS[d.toLowerCase()] || null : null;
}

// ---------------------------------------------------------------------------
// Line scanner: splits a statement at link operators (outside brackets/quotes)
// ---------------------------------------------------------------------------

const FWD = { start: 'none', end: 'arrow', arrowOnly: true };
const REV = { start: 'arrow', end: 'none', arrowOnly: true };
const BI = { start: 'arrow', end: 'arrow', arrowOnly: true };
const UNICODE_ARROWS = {
  '→': FWD, '⟶': FWD, '➔': FWD, '➜': FWD, '➝': FWD, '➞': FWD, '⇨': FWD, '⭢': FWD, '⇾': FWD, '⇒': FWD, '⟹': FWD,
  '←': REV, '⟵': REV, '⇐': REV, '⟸': REV, '⇦': REV,
  '↔': BI, '⟷': BI, '⇔': BI, '⟺': BI, '⇄': BI,
};
const CORE_RE = /-\.+-|-+|=+|\.{2,}/y;
const TILDE_RE = /~{3,}/y;
const PIPE_RE = /\s*\|([^|]*)\|/y;
const TEXT_CLOSERS = {
  solid: /\s(-{2,}>|-{2,}[ox](?=[\s|]|$)|-{3,})/g,
  thick: /\s(={2,}>|={2,}[ox](?=[\s|]|$)|={3,})/g,
  dotted: /\s(\.+-+>|\.+-+[ox](?=[\s|]|$)|\.+-+)/g,
};
const MARKER = { '>': 'arrow', o: 'circle', x: 'cross' };

/** Try to read one link operator at s[i]; returns a link descriptor or null. */
function matchLink(s, i) {
  const c = s[i];
  const uni = UNICODE_ARROWS[c];
  if (uni) return normalizeLink({ len: 1, ...uni });
  if (c === '~') {
    TILDE_RE.lastIndex = i;
    const m = TILDE_RE.exec(s);
    return m ? { len: m[0].length, start: 'none', end: 'none', invisible: true, mermaidOnly: true } : null;
  }
  if (c !== '<' && c !== '-' && c !== '=' && c !== '.' && c !== 'o' && c !== 'x') return null;
  let j = i;
  let start = 'none';
  if (c === '<') { start = 'arrow'; j++; }
  else if (c === 'o' || c === 'x') {
    if (i > 0 && !/\s/.test(s[i - 1])) return null;
    if (!/[-=.]/.test(s[i + 1] || '')) return null;
    start = MARKER[c]; j++;
  }
  // Text links: A -- text --> B, A == text ==> B, A -. text .-> B
  if (start === 'none' || start === 'arrow') {
    const two = s.slice(j, j + 2);
    const kind = two === '--' ? 'solid' : two === '==' ? 'thick' : two === '-.' ? 'dotted' : null;
    if (kind && /\s/.test(s[j + 2] || '')) {
      const re = TEXT_CLOSERS[kind];
      re.lastIndex = j + 2;
      const m = re.exec(s);
      if (m && s.slice(j + 2, m.index).trim()) {
        const tok = m[1];
        const end = MARKER[tok[tok.length - 1]] || 'none';
        return normalizeLink({
          len: m.index + m[0].length - i, start, end, label: s.slice(j + 2, m.index).trim(),
          dashed: kind === 'dotted', thick: kind === 'thick', mermaidOnly: true,
        });
      }
      if (kind !== 'dotted' && start === 'none') return null;
    }
  }
  CORE_RE.lastIndex = j;
  const m = CORE_RE.exec(s);
  if (!m) return null;
  const core = m[0];
  let k = j + core.length;
  let end = 'none';
  const nx = s[k];
  if (nx === '>') { end = 'arrow'; k++; }
  else if ((nx === 'o' || nx === 'x') && (k + 1 >= s.length || /[\s|]/.test(s[k + 1]))) { end = MARKER[nx]; k++; }
  const n = core.length;
  const link = { len: k - i, start, end };
  if (core[0] === '.') {
    // PlantUML-style dashed arrows: ..>, <.., <..>
    if (end !== 'arrow' && start !== 'arrow') return null;
    if ((end !== 'none' && end !== 'arrow') || (start !== 'none' && start !== 'arrow')) return null;
    return normalizeLink({ ...link, dashed: true, arrowOnly: true });
  }
  if (core[1] === '.') return normalizeLink({ ...link, dashed: true, mermaidOnly: true }); // -.- / -.->
  const thick = core[0] === '=';
  if (start === 'circle' || start === 'cross') {
    if (end === 'none' || n < 2) return null;
    return normalizeLink({ ...link, thick, mermaidOnly: true });
  }
  if (end !== 'none') {
    if (n >= 2) return normalizeLink({ ...link, thick, mermaidOnly: thick || end !== 'arrow' });
    return end === 'arrow' ? normalizeLink({ ...link, arrowOnly: true }) : null; // -> => <-> <=>
  }
  if (start === 'arrow') {
    if (thick && n < 2) return null;                   // "<=" stays text
    return normalizeLink({ ...link, arrowOnly: true });  // <- <-- <==
  }
  if (n >= 3) return normalizeLink({ ...link, thick, mermaidOnly: thick }); // --- / ===
  return null;
}

function normalizeLink(l) {
  const out = { dashed: false, thick: false, invisible: false, mermaidOnly: false, arrowOnly: false, reverse: false, label: null, ...l };
  if (out.start !== 'none' && out.end === 'none') { out.reverse = true; out.end = out.start; out.start = 'none'; }
  return out;
}

/**
 * Split a statement into node segments and links.
 * Returns {parts, links, colon}; colon is a trailing "A -> B: label" text.
 */
function scanLine(s, loose = false) {
  const parts = [];
  const links = [];
  let depth = 0, quote = false, seg = 0, colon = null, colonAt = -1;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (!loose) {
      if (c === '"') { quote = !quote; i++; continue; }
      if (quote) { i++; continue; }
      if (c === '[' || c === '(' || c === '{') { depth++; i++; continue; }
      if (c === ']' || c === ')' || c === '}') { if (depth) depth--; i++; continue; }
      if (depth) { i++; continue; }
    }
    if (c === ':' && links.length && s[i + 1] !== ':' && s[i - 1] !== ':' && (i + 1 === s.length || /\s/.test(s[i + 1]))) {
      colon = s.slice(i + 1).trim();
      colonAt = i;
      break;
    }
    const link = matchLink(s, i);
    if (link) {
      parts.push(s.slice(seg, i));
      let j = i + link.len;
      PIPE_RE.lastIndex = j;
      const pm = PIPE_RE.exec(s);
      if (pm) { link.label = pm[1]; link.pipe = true; j = PIPE_RE.lastIndex; }
      links.push(link);
      seg = i = j;
      continue;
    }
    i++;
  }
  parts.push(colonAt >= 0 ? s.slice(seg, colonAt) : s.slice(seg));
  // Unbalanced brackets or quotes ("Smiley :( -> B") would hide every
  // operator; retry without bracket tracking.
  if (!loose && !links.length && (depth || quote)) return scanLine(s, true);
  return { parts, links, colon };
}

function splitTopLevel(s, sep) {
  const out = [];
  let depth = 0, quote = false, cur = '';
  for (const c of s) {
    if (c === '"') quote = !quote;
    else if (!quote && (c === '[' || c === '(' || c === '{')) depth++;
    else if (!quote && (c === ']' || c === ')' || c === '}') && depth) depth--;
    if (c === sep && !quote && !depth) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

const LIST_MARKER_RE = /^(?:[-*+•‣◦▪·]|\d+[.)]|\d+(?:\.\d+)+\.?|#{1,6})\s+(?:\[[ xX]\]\s+)?/;

function hasLink(text) {
  return scanLine(text.trim().replace(LIST_MARKER_RE, '')).links.length > 0;
}

// ---------------------------------------------------------------------------
// Node tokens and labels
// ---------------------------------------------------------------------------

const ID_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_\-.]*$/u;
const CLASS_SUFFIX_RE = /:::[\w-]+\s*$/;
const SHAPES = [
  ['(((', ')))', 'doublecircle'],
  ['((', '))', 'circle'],
  ['([', '])', 'stadium'],
  ['[[', ']]', 'subroutine'],
  ['[(', ')]', 'cylinder'],
  ['[/', '/]', 'parallelogram'],
  ['[\\', '\\]', 'parallelogramAlt'],
  ['[/', '\\]', 'trapezoid'],
  ['[\\', '/]', 'trapezoidAlt'],
  ['{{', '}}', 'hexagon'],
  ['{', '}', 'rhombus'],
  ['(', ')', 'rounded'],
  ['[', ']', 'rect'],
  ['>', ']', 'flag'],
];
const AT_SHAPES = {
  rect: 'rect', rectangle: 'rect', proc: 'rect', process: 'rect', rounded: 'rounded', event: 'rounded',
  stadium: 'stadium', pill: 'stadium', terminal: 'stadium', subproc: 'subroutine', subprocess: 'subroutine',
  'fr-rect': 'subroutine', 'framed-rectangle': 'subroutine', cyl: 'cylinder', cylinder: 'cylinder',
  database: 'cylinder', db: 'cylinder', circle: 'circle', circ: 'circle', 'sm-circ': 'circle',
  'small-circle': 'circle', start: 'circle', 'dbl-circ': 'doublecircle', 'double-circle': 'doublecircle',
  'fr-circ': 'doublecircle', stop: 'doublecircle', diam: 'rhombus', diamond: 'rhombus', decision: 'rhombus',
  question: 'rhombus', hex: 'hexagon', hexagon: 'hexagon', prepare: 'hexagon', 'lean-r': 'parallelogram',
  'lean-right': 'parallelogram', 'in-out': 'parallelogram', 'lean-l': 'parallelogramAlt',
  'lean-left': 'parallelogramAlt', 'out-in': 'parallelogramAlt', 'trap-b': 'trapezoid',
  trapezoid: 'trapezoid', priority: 'trapezoid', 'trap-t': 'trapezoidAlt', 'inv-trapezoid': 'trapezoidAlt',
  manual: 'trapezoidAlt', doc: 'document', document: 'document', flag: 'flag', 'paper-tape': 'flag',
  text: 'text', notch: 'note', 'notch-rect': 'note', card: 'note',
};

/** Parse "id<open>label<close>" (Mermaid shape syntax); null when not a shape token. */
function parseShapeToken(t, arrowDialect) {
  const k = t.search(/[[({>]|@\{/);
  if (k <= 0) return null;
  const id = t.slice(0, k);
  if (!ID_RE.test(id)) return null;
  const rest = t.slice(k);
  if (rest.startsWith('@{')) {
    if (!rest.endsWith('}')) return null;
    const props = {};
    // \b: a key starts at a word start (without it, a long word run is
    // rescanned from every inner position, quadratic).
    for (const m of rest.slice(2, -1).matchAll(/\b(\w+)\s*:\s*("(?:[^"\\]|\\.)*"|[^,]*)/g)) props[m[1].toLowerCase()] = m[2].trim();
    const name = unquote(props.shape || '').toLowerCase();
    return { id, label: props.label != null ? props.label : null, shape: AT_SHAPES[name] || 'rect', unknownShape: name && !AT_SHAPES[name] ? name : null };
  }
  for (const [open, close, shape] of SHAPES) {
    if (rest.length >= open.length + close.length && rest.startsWith(open) && rest.endsWith(close)) {
      if (arrowDialect && (shape === 'rounded' || shape === 'flag')) return null;
      return { id, label: rest.slice(open.length, rest.length - close.length), shape };
    }
  }
  return null;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '' };

function safeChar(code, fallback) {
  if (!Number.isFinite(code) || code < 0x20 || code > 0x10ffff || (code >= 0xe000 && code <= 0xe003) || (code >= 0xd800 && code <= 0xdfff)) return fallback;
  return String.fromCodePoint(code);
}

function decodeEntities(t, mermaid = false) {
  let s = String(t).replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,6});/gi, (all, e) => {
    if (e[0] === '#') return safeChar(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10), all);
    return NAMED_ENTITIES[e.toLowerCase()] ?? all;
  });
  if (mermaid) {
    s = s.replace(/#(\d{1,7}|[a-z]{2,6});/gi, (all, e) => /^\d/.test(e) ? safeChar(parseInt(e, 10), all) : NAMED_ENTITIES[e.toLowerCase()] ?? all);
  }
  return s;
}

/** Convert user markup (<br>, <b>, **bold**) into the internal marker form. */
function richText(t, md = false) {
  let s = String(t).replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, (_, _tag, x) => B0 + x + B1)
    .replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, (_, _tag, x) => I0 + x + I1)
    .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, (_, x) => B0 + x + B1);
  if (md) s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/g, (_, pre, x) => pre + I0 + x + I1);
  return tidyText(s);
}

function tidyText(t) {
  const lines = String(t).split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim());
  while (lines.length && !plain(lines[0])) lines.shift();
  while (lines.length && !plain(lines[lines.length - 1])) lines.pop();
  return lines.join('\n');
}

function plain(label) {
  return String(label ?? '').replace(MARK_RE, '');
}

function unquote(t) {
  const s = String(t).trim();
  return s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"' ? s.slice(1, -1) : s;
}

function mermaidLabel(raw) {
  let t = String(raw ?? '').trim();
  let md = false;
  if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') t = t.slice(1, -1);
  if (t.length >= 2 && t[0] === '`' && t[t.length - 1] === '`') { t = t.slice(1, -1); md = true; }
  return richText(decodeEntities(t, true), md);
}

function arrowLabel(raw) {
  return richText(decodeEntities(unquote(raw)), false);
}

const normKey = s => plain(s).toLowerCase().replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// Graph model
// ---------------------------------------------------------------------------

function newGraph(dir = 'TB') {
  return { dir, nodes: new Map(), edges: [], clusters: new Map(), edgeIndex: new Map(), seq: 0, title: '' };
}

function upsertNode(g, key, label, shape, bare, ctx, ref) {
  let n = g.nodes.get(key);
  if (!n) {
    n = { key, ref: ref ?? key, label, shape: shape || 'rect', bare, cluster: undefined, order: g.seq++ };
    g.nodes.set(key, n);
  } else if (!bare) {
    n.label = label;
    if (shape) n.shape = shape;
    n.bare = false;
  }
  if (ctx && ctx.stack.length && n.cluster === undefined) n.cluster = ctx.stack[ctx.stack.length - 1];
  return key;
}

const PLAIN_LINK = { start: 'none', end: 'arrow', dashed: false, thick: false, invisible: false, reverse: false };

function addEdge(g, from, to, link, label, warnings) {
  if (link.reverse) [from, to] = [to, from];
  const bidir = link.start !== 'none' && link.end !== 'none';
  const key = bidir && from > to ? to + '\u0000' + from : from + '\u0000' + to;
  const text = plain(label || '');
  const same = g.edgeIndex.get(key);
  if (same) {
    const hit = same.find(e => plain(e.label) === text) || (!text ? same[0] : same.find(e => !plain(e.label)));
    if (hit) {
      if (text && !plain(hit.label)) hit.label = label;
      if (warnings && !link.invisible) warnings.count('doppelt');
      return hit;
    }
  }
  const e = {
    from, to, label: label || '', dashed: !!link.dashed, thick: !!link.thick, invisible: !!link.invisible,
    start: link.start || 'none', end: link.end || 'arrow', c4: !!link.c4,
  };
  g.edges.push(e);
  if (same) same.push(e); else g.edgeIndex.set(key, [e]);
  return e;
}

function visibleEdges(g) {
  return g.edges.filter(e => !e.invisible && (g.nodes.has(e.from) || g.clusters.has(e.from)) && (g.nodes.has(e.to) || g.clusters.has(e.to)));
}

// ---------------------------------------------------------------------------
// Flow parser: Mermaid flowchart and arrow notation share one statement loop
// ---------------------------------------------------------------------------

/** True when all statements are valid Mermaid and at least one is Mermaid-specific. */
function looksLikeMermaid(rows) {
  let signals = 0, strong = 0, links = 0, openSubgraphs = 0;
  for (const row of rows) {
    const t = row.text.trim();
    if (/^subgraph\b/.test(t)) { openSubgraphs++; signals++; strong++; continue; }
    if (t === 'end' && openSubgraphs) { openSubgraphs--; signals++; continue; }
    if (/^(classDef\s|linkStyle\s|class\s+\S+\s+\S+$|style\s+\S+\s+\S+:|click\s+\S+|direction\s+(TB|TD|BT|LR|RL)$)/.test(t) || EDGE_PROPS_RE.test(t)) { signals++; strong++; continue; }
    for (const stmt of splitTopLevel(t, ';')) {
      const s = stmt.trim();
      if (!s) continue;
      const scan = scanLine(s);
      if (scan.colon !== null) return false;
      for (const l of scan.links) {
        if (l.arrowOnly) return false;
        if (l.mermaidOnly || l.pipe) signals++;
        links++;
      }
      for (let k = 0; k < scan.parts.length; k++) {
        const p = (k < scan.links.length ? stripEdgeId(scan.parts[k]) : scan.parts[k]).trim();
        if (!p) { if (scan.links.length) return false; continue; }
        const toks = splitTopLevel(p, '&');
        if (toks.length > 1) signals++;
        for (let tok of toks) {
          tok = tok.trim();
          if (!tok) return false;
          const cls = tok.match(CLASS_SUFFIX_RE);
          if (cls) { tok = tok.slice(0, cls.index).trim(); signals++; strong++; }
          const sh = parseShapeToken(tok, false);
          if (sh) { signals++; if (sh.shape !== 'rounded') strong++; }
          else if (!ID_RE.test(tok)) return false;
        }
      }
    }
  }
  return links ? signals > 0 : strong > 0;
}

function parseFlow(rows, dialect, warnings, dir) {
  const g = newGraph(dir);
  const mermaid = dialect === 'mermaid';
  const ctx = { g, warnings, stack: [], mermaid };
  let tail = null;        // arrow notation: target group of the previous line
  let dangling = null;    // "A ->" at a line end continues on the next line
  let skipBlock = false;  // accDescr { … } blocks
  let first = true;
  const bareLine = new Map(); // node key -> line number (arrow notation, lines without links)

  for (const row of rows) {
    const trimmed = row.text.trim();
    if (skipBlock) { if (trimmed.includes('}')) skipBlock = false; continue; }
    if (/^\/\//.test(trimmed) || /^([-=*_])\1{2,}$/.test(trimmed)) continue;
    const statements = mermaid ? splitTopLevel(trimmed, ';') : [trimmed];
    for (const stmt of statements) {
      const t = stmt.trim();
      if (!t) continue;
      let m;
      if ((m = t.match(/^subgraph(?:\s+(.*))?$/))) { ctx.stack.push(openCluster(g, m[1] || '', ctx)); tail = null; continue; }
      if (t === 'end' || (!mermaid && ctx.stack.length && /^end$/i.test(t))) {
        if (ctx.stack.length) ctx.stack.pop();
        else warnings.count('endOhne', row.no);
        tail = null;
        continue;
      }
      if ((m = t.match(/^direction\s+(TB|TD|BT|LR|RL)$/i))) {
        if (ctx.stack.length) g.clusters.get(ctx.stack[ctx.stack.length - 1]).dir = normDir(m[1]);
        else g.dir = normDir(m[1]);
        continue;
      }
      if (/^(classDef|linkStyle)\s/.test(t) || (mermaid && /^(class|style|click|callback)\s/.test(t))) { warnings.count('style'); continue; }
      if (mermaid && /^acc(Title|Descr)\b/.test(t)) { if (/\{\s*$/.test(t)) skipBlock = true; continue; }
      if (EDGE_PROPS_RE.test(t)) { warnings.count('style'); continue; }

      const heading = !mermaid && /^#{1,6}\s/.test(t);
      const body = mermaid ? t : t.replace(LIST_MARKER_RE, '').replace(/;\s*$/, '');
      const { parts, links, colon } = scanLine(body);
      for (let k = 0; k < links.length; k++) parts[k] = stripEdgeId(parts[k]);

      if (!links.length) {
        if (mermaid) {
          for (const tok of splitTopLevel(parts[0], '&')) mermaidNode(g, tok, ctx);
        } else if (heading) {
          // First heading titles the diagram; later ones are section markers.
          if (first && !g.title) g.title = arrowLabel(body);
          else warnings.count('ueberschrift', plain(arrowLabel(body)));
        } else {
          const cont = dangling && body.match(/^(.*?\S)\s*:\s+(\S.*)$/);
          const key = arrowNode(g, cont ? cont[1] : body, ctx);
          if (key && dangling) {
            addEdge(g, dangling.from[0], key, dangling.link, dangling.label || (cont ? arrowLabel(cont[2]) : ''), warnings);
            dangling = null;
          } else if (key && !bareLine.has(key)) bareLine.set(key, row.no);
          tail = key ? [key] : null;
        }
        first = false;
        continue;
      }
      first = false;

      const groups = parts.map(p => (p.trim() ? nodeGroup(g, p, ctx) : null));
      const open = dangling;
      dangling = null;
      if (open && !(groups[0] && groups[0].length)) groups[0] = open.from; // "A ->" + "-> B"
      else if (open) addEdge(g, open.from[0], groups[0][0], open.link, open.label, warnings);
      if ((!groups[0] || !groups[0].length) && !mermaid && tail) groups[0] = tail;
      for (let k = 0; k < links.length; k++) {
        const a = groups[k], b = groups[k + 1];
        const rawLabel = links[k].label ?? (k === links.length - 1 ? colon : null);
        const label = rawLabel ? (mermaid ? mermaidLabel(rawLabel) : arrowLabel(rawLabel)) : '';
        if (!mermaid && k === links.length - 1 && a && a.length && !(b && b.length) && colon === null) {
          dangling = { from: [a[0]], link: links[k], label, no: row.no };
          continue;
        }
        if (!a || !b || !a.length || !b.length) { warnings.count('offen', row.no); continue; }
        for (const x of a) for (const y of b) addEdge(g, x, y, links[k], label, warnings);
      }
      const last = groups[groups.length - 1];
      tail = last && last.length ? last : null;
    }
  }

  if (dangling) warnings.count('offen', dangling.no);
  if (ctx.stack.length) warnings.add(tr`${count(ctx.stack.length, 'subgraph', 'subgraphs')} ohne „end“, am Textende geschlossen.`);
  resolveClusterRefs(g, mermaid ? (s => s) : normKey);
  for (const n of g.nodes.values()) if (n.cluster === undefined) n.cluster = null;
  if (bareLine.size) {
    const linked = new Set();
    for (const e of g.edges) { linked.add(e.from); linked.add(e.to); }
    for (const [key, no] of bareLine) if (!linked.has(key)) warnings.count('isoliert', no);
  }
  delete g.edgeIndex;
  return g;
}

// Mermaid v11 edge ids: "A e1@--> B" and "e1@{ animate: true }". The
// lookbehind keeps the scan linear (a leading \s+ is retried at every
// position of a whitespace run); stripEdgeId drops that whitespace.
const EDGE_ID_RE = /(?<=\s)[\w-]+@\s*$/;
const EDGE_PROPS_RE = /^[\w-]+@\{[^}]*\b(animate|animation|curve)\s*:/;

function stripEdgeId(part) {
  const m = EDGE_ID_RE.exec(part);
  return m ? part.slice(0, m.index).trimEnd() : part;
}

function nodeGroup(g, part, ctx) {
  if (ctx.mermaid) return splitTopLevel(part, '&').map(tok => mermaidNode(g, tok, ctx)).filter(Boolean);
  const key = arrowNode(g, part, ctx);
  return key ? [key] : [];
}

function stripClass(t, ctx) {
  const m = t.match(CLASS_SUFFIX_RE);
  if (!m) return t;
  ctx.warnings.count('klasse');
  return t.slice(0, m.index).trim();
}

function mermaidNode(g, token, ctx) {
  const t = stripClass(token.trim(), ctx);
  if (!t) return null;
  const sh = parseShapeToken(t, false);
  if (sh) {
    if (sh.unknownShape) ctx.warnings.count('form', sh.unknownShape);
    return upsertNode(g, sh.id, mermaidLabel(sh.label ?? sh.id), sh.shape, false, ctx, sh.id);
  }
  if (ID_RE.test(t)) return upsertNode(g, t, t, null, true, ctx, t);
  // Not a Mermaid id: keep the text as a label instead of dropping it.
  const label = mermaidLabel(t);
  if (!plain(label)) return null;
  ctx.warnings.count('freitext', t);
  return upsertNode(g, '\u0002' + normKey(label), label, null, true, ctx, t);
}

function arrowNode(g, token, ctx) {
  const t = stripClass(token.trim(), ctx);
  if (!t) return null;
  const sh = parseShapeToken(t, true);
  if (sh) return upsertNode(g, normKey(sh.id), mermaidLabel(sh.label ?? sh.id), sh.shape, false, ctx, sh.id);
  const label = arrowLabel(t);
  if (!plain(label)) return null;
  return upsertNode(g, normKey(label), label, null, true, ctx, plain(label));
}

function openCluster(g, spec, ctx) {
  const s = spec.trim();
  let id, label, m;
  if ((m = s.match(/^([^\s[\]"]+)\s*\[([\s\S]*)\]$/))) { id = m[1]; label = mermaidLabel(m[2]); }
  else if (/^"[\s\S]*"$/.test(s)) { label = mermaidLabel(s); id = plain(label); }
  else if (s) { id = s; label = ctx.mermaid ? mermaidLabel(s) : arrowLabel(s); }
  else { id = `subgraph-${g.clusters.size + 1}`; label = ''; }
  let key = CP + id;
  for (let i = 2; g.clusters.has(key); i++) key = `${CP}${id}#${i}`;
  g.clusters.set(key, { key, id, label, parent: ctx.stack.length ? ctx.stack[ctx.stack.length - 1] : null, dir: null, kind: 'subgraph', order: g.seq++ });
  return key;
}

/** Edges may point at a subgraph id: connect them to the container instead of a stray node. */
function resolveClusterRefs(g, fold) {
  if (!g.clusters.size) return;
  const byId = new Map();
  for (const c of g.clusters.values()) if (!byId.has(fold(c.id))) byId.set(fold(c.id), c.key);
  const redirect = new Map();
  for (const n of g.nodes.values()) {
    const target = n.bare ? byId.get(fold(n.ref)) : null;
    if (target) redirect.set(n.key, target);
  }
  if (!redirect.size) return;
  for (const e of g.edges) {
    if (redirect.has(e.from)) e.from = redirect.get(e.from);
    if (redirect.has(e.to)) e.to = redirect.get(e.to);
  }
  for (const key of redirect.keys()) g.nodes.delete(key);
}

// ---------------------------------------------------------------------------
// C4 subset (C4-PlantUML and Mermaid C4)
// ---------------------------------------------------------------------------

const C4_HEAD_RE = /^C4(Context|Container|Component|Dynamic|Deployment)\s*$/;
const C4_ELEMENT_RE = /^(Person|System|SystemDb|SystemQueue|Container|ContainerDb|ContainerQueue|Component|ComponentDb|ComponentQueue)(_Ext)?$/;
const C4_BOUNDARY_RE = /^(System_Boundary|Container_Boundary|Enterprise_Boundary|Boundary|Deployment_Node(?:_[LR])?|Node(?:_[LR])?)$/;
const C4_REL_RE = /^(Rel|BiRel|Rel_Back|Rel_Neighbor|Rel_Back_Neighbor|RelIndex|(?:Bi)?Rel_(?:U|D|L|R|Up|Down|Left|Right))$/;
const C4_LAYOUT_RE = /^(Update\w*Style|UpdateLayoutConfig|Add\w*Tag|SetPropertyHeader|WithoutPropertyHeader|AddProperty|Lay_\w+|LAYOUT_\w+|SHOW_\w+|HIDE_\w+)$/;
const C4_SKIP_RE = /^(@\w+|!\w+|skinparam\b|title\b|caption\b|'|\/'|\{$|\}$|left to right direction$|top to bottom direction$)/i;
// Statements are trimmed. Adjacent optional \s* runs (")\s*\{?\s*\}?\s*$")
// backtrack cubically on a long space run after ")" and froze the live
// preview; each run is bound to its brace instead.
const C4_CALL_RE = /^([A-Za-z_]\w*)\s*\(([\s\S]*)\)(?:\s*(\{))?(?:\s*(\}))?$/;
const C4_CALL_END_RE = /\)(?:\s*\{)?(?:\s*\})?$/;

function isC4Macro(name) {
  return C4_ELEMENT_RE.test(name) || C4_BOUNDARY_RE.test(name) || C4_REL_RE.test(name) || C4_LAYOUT_RE.test(name);
}

function isC4(rows) {
  if (C4_HEAD_RE.test(rows[0].text.trim())) return true;
  let element = 0, c4 = 0, other = 0;
  for (const r of rows) {
    const t = r.text.trim();
    if (C4_SKIP_RE.test(t)) continue;
    const m = t.match(/^([A-Za-z_]\w*)\s*\(/);
    if (m && isC4Macro(m[1]) && (C4_CALL_END_RE.test(t) || !t.includes(')'))) {
      c4++;
      if (C4_ELEMENT_RE.test(m[1])) element++;
    } else other++;
  }
  return element > 0 && c4 >= other;
}

function parenDepth(s) {
  let depth = 0, quote = false;
  for (const c of s) {
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth++;
    else if (!quote && c === ')') depth--;
  }
  return depth;
}

/** Join multi-line macro calls and drop PlantUML comments. */
function c4Statements(rows) {
  const out = [];
  let buf = '', no = 0, inComment = false;
  for (const r of rows) {
    const t = r.text.trim();
    if (inComment) { if (t.includes("'/")) inComment = false; continue; }
    if (!buf) {
      if (t.startsWith("/'")) { if (!t.includes("'/")) inComment = true; continue; }
      if (t.startsWith("'")) continue;
      no = r.no;
    }
    buf = buf ? `${buf} ${t}` : t;
    if (parenDepth(buf) > 0) continue;
    out.push({ text: buf, no });
    buf = '';
  }
  if (buf) out.push({ text: buf, no });
  return out;
}

function c4Args(text) {
  const pos = [];
  const named = {};
  for (const rawArg of splitTopLevel(text, ',')) {
    const a = rawArg.trim();
    const m = a.match(/^[$?](\w+)\s*=\s*([\s\S]*)$/);
    if (m) named[m[1].toLowerCase()] = c4Text(m[2]);
    else pos.push(c4Text(a));
  }
  return { pos, named };
}

function c4Text(raw) {
  return richText(decodeEntities(unquote(raw)).replace(/\\n/g, '\n'), false);
}

function parseC4(rows, warnings, meta) {
  const g = newGraph('TB');
  const ctx = { g, warnings, stack: [], placeholders: new Map() };
  let pending = null;
  for (const { text: t, no } of c4Statements(rows)) {
    if (C4_HEAD_RE.test(t)) continue;
    if (t === '{') { if (pending) ctx.stack.push(pending); pending = null; continue; }
    if (t === '}') { ctx.stack.pop(); pending = null; continue; }
    if (/^(@\w+|!\w+|skinparam\b|hide\b|show\b|caption\b)/i.test(t)) continue;
    let m;
    if ((m = t.match(/^title\s+(.+)$/i))) { meta.title = meta.title || plain(c4Text(m[1])); continue; }
    if (/^left to right direction$/i.test(t)) { g.dir = 'LR'; continue; }
    if (/^top to bottom direction$/i.test(t)) { g.dir = 'TB'; continue; }
    m = t.match(C4_CALL_RE);
    if (!m) { warnings.count('c4Unbekannt', no); continue; }
    pending = null;
    const [, name, argText, open, close] = m;
    const args = c4Args(argText);
    if (C4_ELEMENT_RE.test(name)) c4Element(ctx, name, args);
    else if (C4_BOUNDARY_RE.test(name)) {
      const key = c4Boundary(ctx, name, args);
      if (open && !close) ctx.stack.push(key);
      else if (!open) pending = key;
    } else if (C4_REL_RE.test(name)) c4Rel(ctx, name, args, no);
    else if (/^LAYOUT_(LEFT_RIGHT|LANDSCAPE)$/.test(name)) g.dir = 'LR';
    else if (name === 'LAYOUT_TOP_DOWN') g.dir = 'TB';
    else if (C4_LAYOUT_RE.test(name)) warnings.count('c4Stil');
    else warnings.count('c4Unbekannt', no);
  }
  for (const n of g.nodes.values()) if (n.cluster === undefined) n.cluster = null;
  for (const alias of ctx.placeholders.keys()) warnings.count('c4Alias', alias);
  delete g.edgeIndex;
  return g;
}

const C4_TYPE_NAMES = { Person: 'Person', System: 'Software System', Container: 'Container', Component: 'Component' };

function c4Element(ctx, name, { pos, named }) {
  const [, base, ext] = name.match(C4_ELEMENT_RE);
  const alias = plain(pos[0] || '') || `element-${ctx.g.nodes.size + 1}`;
  const title = pos[1] || alias;
  const containerLike = /^(Container|Component)/.test(base);
  const techn = named.techn ?? (containerLike ? pos[2] : '') ?? '';
  const descr = named.descr ?? (containerLike ? pos[3] : pos[2]) ?? '';
  const kind = base === 'Person' ? 'Person' : base.replace(/(Db|Queue)$/, '');
  const store = /Db$/.test(base) ? 'db' : /Queue$/.test(base) ? 'queue' : '';
  const typeLine = techn ? `${C4_TYPE_NAMES[kind]}: ${plain(techn)}` : C4_TYPE_NAMES[kind];
  const label = B0 + plain(title) + B1 + '\n[' + typeLine + ']' + (descr ? '\n\n' + descr : '');
  const key = 'c4:' + alias;
  const existing = ctx.g.nodes.get(key);
  const node = existing || { key, ref: alias, order: ctx.g.seq++ };
  Object.assign(node, { label, shape: 'c4', c4: { kind, ext: !!ext, store }, bare: false });
  node.cluster = ctx.stack.length ? ctx.stack[ctx.stack.length - 1] : null;
  ctx.g.nodes.set(key, node);
  ctx.placeholders.delete(alias);
}

function c4Boundary(ctx, name, { pos, named }) {
  const alias = plain(pos[0] || '') || `boundary-${ctx.g.clusters.size + 1}`;
  const title = pos[1] || alias;
  const fixed = { System_Boundary: 'System', Container_Boundary: 'Container', Enterprise_Boundary: 'Enterprise' }[name];
  const deployment = /Node/.test(name);
  const type = named.type ?? fixed ?? (pos[2] || (deployment ? 'Node' : ''));
  const descr = named.descr ?? (deployment ? pos[3] : '') ?? '';
  const label = B0 + plain(title) + B1 + (type ? '\n[' + plain(type) + ']' : '') + (descr ? '\n' + descr : '');
  let key = CP + alias;
  for (let i = 2; ctx.g.clusters.has(key); i++) key = `${CP}${alias}#${i}`;
  ctx.g.clusters.set(key, {
    key, id: alias, label, parent: ctx.stack.length ? ctx.stack[ctx.stack.length - 1] : null,
    dir: null, kind: 'c4', deployment, order: ctx.g.seq++,
  });
  return key;
}

function c4Ref(ctx, alias) {
  const key = 'c4:' + alias;
  if (ctx.g.nodes.has(key)) return key;
  for (const c of ctx.g.clusters.values()) if (c.id === alias) return c.key;
  ctx.g.nodes.set(key, { key, ref: alias, label: alias, shape: 'rect', bare: true, cluster: null, order: ctx.g.seq++ });
  ctx.placeholders.set(alias, true);
  return key;
}

function c4Rel(ctx, name, { pos, named }, no) {
  const args = name === 'RelIndex' ? pos.slice(1) : pos;
  let [from, to] = args.map(a => plain(a || ''));
  const label = args[2] || '';
  const techn = named.techn ?? args[3] ?? '';
  if (!from || !to) { ctx.warnings.count('c4Unbekannt', no); return; }
  if (/Back/.test(name)) [from, to] = [to, from];
  const a = c4Ref(ctx, from), b = c4Ref(ctx, to);
  const text = tidyText(label + (techn ? `\n[${plain(techn)}]` : ''));
  addEdge(ctx.g, a, b, { ...PLAIN_LINK, start: /^BiRel/.test(name) ? 'arrow' : 'none', dashed: true, c4: true }, text, ctx.warnings);
}

// ---------------------------------------------------------------------------
// Edge list tables (TSV / CSV / Markdown)
// ---------------------------------------------------------------------------

const HEAD_SOURCE = new Set(['quelle', 'von', 'source', 'from', 'start', 'sender', 'ausgang', 'startknoten', 'aufrufer']);
const HEAD_TARGET = new Set(['ziel', 'nach', 'target', 'to', 'ende', 'empfänger', 'endknoten', 'destination']);
const HEAD_LABEL = new Set(['label', 'beschriftung', 'bezeichnung', 'kante', 'beziehung', 'relation', 'aktion', 'beschreibung', 'description', 'text']);
const HEAD_TECH = new Set(['technologie', 'technology', 'techn', 'protokoll', 'protocol', 'typ', 'type', 'art', 'kanal']);

function splitCells(line, d) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && (q || !cur.trim())) {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
      continue;
    }
    if (c === d && !q) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  while (out.length > 2 && out[out.length - 1] === '') out.pop();
  return out;
}

function validTable(body, d) {
  if (!body.length || (d !== '\t' && body.length < 2)) return false;
  let min = Infinity, max = 0;
  for (const r of body) {
    min = Math.min(min, r.length); max = Math.max(max, r.length);
    if (!r[0] || !r[1]) return false;
    if (r.some(c => c.length > 80 || hasLink(c))) return false;
    if (d === ',' && r.some(c => c.split(/\s+/).length > 4)) return false;
    // Short prose splits into comma cells too ("Hallo Team, anbei die
    // Zahlen." / "Viele Grüße, Max"); sentence punctuation never ends a
    // node name or an edge label of a delimited edge list.
    if ((d === ',' || d === ';') && r.some(c => /[.!?]$/.test(c))) return false;
  }
  return min >= 2 && max <= 4 && (d !== ',' || min === max);
}

function parseTable(rows, warnings, dir) {
  const lines = rows.map(r => r.text.trim());
  let cells = null, title = '';
  const sep = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;
  if (lines.length >= 3 && lines[0].includes('|') && lines[1].includes('|') && sep.test(lines[1])) {
    const body = lines.filter((_, i) => i !== 1).map(l => splitCells(l.replace(/^\|/, '').replace(/\|$/, ''), '|'));
    if (validTable(body, '|')) cells = body;
  }
  for (const d of ['\t', ';', ',']) {
    if (cells) break;
    if (!lines.some(l => l.includes(d))) continue;
    let body = lines.map(l => splitCells(l, d));
    let head = '';
    if (body.length > 2 && body[0].length === 1) { head = body[0][0]; body = body.slice(1); }
    if (validTable(body, d)) { cells = body; title = head; }
  }
  if (!cells) return null;

  const g = newGraph(dir);
  const ctx = { g, warnings, stack: [] };
  const first = cells[0].map(c => c.toLowerCase().replace(/[:*_]/g, '').trim());
  let col = { src: 0, tgt: 1, label: 2, tech: 3 };
  if (HEAD_SOURCE.has(first[0]) || HEAD_TARGET.has(first[1])) {
    const find = (set, fallback) => { const i = first.findIndex(c => set.has(c)); return i >= 0 ? i : fallback; };
    const src = find(HEAD_SOURCE, 0), tgt = find(HEAD_TARGET, 1);
    const rest = [0, 1, 2, 3].filter(i => i !== src && i !== tgt);
    col = { src, tgt, label: find(HEAD_LABEL, rest[0]), tech: find(HEAD_TECH, rest[1]) };
    if (col.label === col.tech) col.tech = -1;
    cells = cells.slice(1);
  }
  for (const r of cells) {
    const a = arrowNode(g, r[col.src] || '', ctx), b = arrowNode(g, r[col.tgt] || '', ctx);
    if (!a || !b) continue;
    const label = arrowLabel(r[col.label] || '');
    const tech = col.tech >= 0 ? plain(arrowLabel(r[col.tech] || '')) : '';
    addEdge(g, a, b, PLAIN_LINK, tidyText(label + (tech ? `\n[${tech}]` : '')), warnings);
  }
  for (const n of g.nodes.values()) n.cluster = null;
  if (title) g.title = arrowLabel(title);
  delete g.edgeIndex;
  return g.nodes.size ? g : null;
}

// ---------------------------------------------------------------------------
// Outline, mindmap and step lists
// ---------------------------------------------------------------------------

function indentWidth(raw) {
  let w = 0;
  for (const c of raw) {
    if (c === ' ') w++;
    else if (c === '\t') w += 4;
    else break;
  }
  return w;
}

function mindmapLabel(t) {
  const s = t.replace(CLASS_SUFFIX_RE, '').trim();
  const sh = parseShapeToken(s, false) || (/^[[({]/.test(s) ? parseShapeToken('x' + s, false) : null);
  if (sh) return { label: mermaidLabel(sh.label ?? sh.id), shape: sh.shape === 'rect' ? null : sh.shape };
  return { label: mermaidLabel(s), shape: null };
}

/** Build a forest from indentation, Markdown headings, list markers and 1.2.3 numbering. */
function parseOutline(rows, { mindmap = false } = {}) {
  const items = [];
  let heading = 0;
  for (const row of rows) {
    let t = row.text.trim();
    if (mindmap && /^::icon\(/.test(t)) continue;
    const indent = indentWidth(row.text);
    let depth, m, shape = null, label;
    if (!mindmap && (m = t.match(/^(#{1,6})\s+(.*?)(?:\s+#+)?$/))) {
      heading = m[1].length;
      depth = heading * 1000;
      t = m[2];
    } else {
      let extra = 0;
      if ((m = t.match(/^(\*{2,}|\+{2,})_?\s+(.*)$/))) { extra = (m[1].length - 1) * 2; t = m[2]; }
      else if ((m = t.match(/^[-*+•‣◦▪·]\s+(.*)$/))) t = m[1];
      else if ((m = t.match(/^(\d+(?:\.\d+)+)\.?\s+(.*)$/))) { extra = (m[1].split('.').length - 1) * 2; t = m[2]; }
      else if ((m = t.match(/^\d+[.)]\s+(.*)$/))) t = m[1];
      t = t.replace(/^\[[ xX]\]\s+/, '');
      depth = (heading ? heading * 1000 + 500 : 0) + indent + extra;
    }
    if (mindmap) ({ label, shape } = mindmapLabel(t));
    else label = richText(decodeEntities(t), false);
    if (!plain(label)) continue;
    items.push({ depth, label, shape });
  }
  if (!items.length || (!mindmap && items.length < 2)) return null;
  const roots = [];
  const stack = [];
  for (const it of items) {
    const node = { label: it.label, shape: it.shape, children: [] };
    while (stack.length && stack[stack.length - 1].depth >= it.depth) stack.pop();
    (stack.length ? stack[stack.length - 1].node.children : roots).push(node);
    stack.push({ depth: it.depth, node });
  }
  if (!mindmap && roots.length === items.length) return null; // flat list → not a tree
  return roots;
}

function treeModel(roots, mode, dir) {
  const g = newGraph(dir);
  if (!roots) return { mode, layout: 'tree', g, roots: [] };
  let i = 0;
  const todo = roots.map(r => ({ node: r, parent: null }));
  while (todo.length) {
    const { node, parent } = todo.shift();
    node.key = 'o' + (++i);
    g.nodes.set(node.key, {
      key: node.key, label: node.label, cluster: null, order: i,
      shape: node.shape || (node.children.length ? 'rounded' : 'rect'),
    });
    if (parent) g.edges.push({ from: parent, to: node.key, label: '', start: 'none', end: 'arrow' });
    for (const c of node.children) todo.push({ node: c, parent: node.key });
  }
  return { mode, layout: 'tree', g, roots };
}

function parseSteps(rows, dir) {
  const lines = rows.map(r => r.text.trim());
  if (lines.length < 2) return null;
  const marker = /^(?:\d+[.)]|[-*+•‣◦▪·]|\[[ xX]\])\s+/;
  const marked = lines.filter(l => marker.test(l)).length;
  if (marked < lines.length * 0.8 && !lines.every(l => l.length <= 100)) return null;
  const g = newGraph(dir);
  let prev = null;
  lines.forEach((line, i) => {
    const text = line.replace(/^\d+[.)]\s+/, '').replace(/^[-*+•‣◦▪·]\s+/, '').replace(/^\[[ xX]\]\s+/, '');
    const label = richText(decodeEntities(text), false) || line;
    const shape = /\?\s*$/.test(text) ? 'rhombus' : (i === 0 || i === lines.length - 1) ? 'rounded' : 'rect';
    const key = 's' + i;
    g.nodes.set(key, { key, label, shape, cluster: null, order: i });
    if (prev) g.edges.push({ from: prev, to: key, label: '', start: 'none', end: 'arrow' });
    prev = key;
  });
  return g;
}

// ---------------------------------------------------------------------------
// Text measurement and node sizes
// ---------------------------------------------------------------------------

function charWidth(ch) {
  const c = ch.codePointAt(0);
  if (c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
    || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || c >= 0x1f000)) return 12.5;
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0xc0 && c <= 0xde) || ch === 'm' || ch === 'w') return 8.4;
  if ("iljft.,;:|!'I ".includes(ch)) return 3.6;
  return 6.8;
}

function strWidth(s) {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

/** Greedy word wrap estimate: widest line and line count at 12px. */
function textMetrics(text, maxWidth, px = 12) {
  const scale = px / 12;
  let widest = 0, lines = 0;
  for (const para of plain(text).split('\n')) {
    const space = 3.6 * scale;
    let cur = 0;
    lines++;
    for (const word of para.split(' ')) {
      const ww = strWidth(word) * scale;
      if (cur && cur + space + ww > maxWidth) { widest = Math.max(widest, cur); lines++; cur = 0; }
      if (ww > maxWidth) {
        const extra = Math.ceil(ww / maxWidth) - 1;
        lines += extra;
        widest = maxWidth;
        cur = ww - extra * maxWidth;
      } else cur = cur ? cur + space + ww : ww;
    }
    widest = Math.max(widest, cur);
  }
  return { width: Math.min(widest, maxWidth), lines: Math.max(1, lines) };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function nodeSize(node) {
  if (node.c4) {
    const m = textMetrics(node.label, 216, 11);
    const h = Math.max(node.c4.kind === 'Person' ? 120 : 110, m.lines * 15 + 34 + (node.c4.store ? 20 : 0));
    return { w: 240, h: Math.min(h, 700) };
  }
  if (node.shape === 'note') {
    const m = textMetrics(node.label, 380);
    return { w: clamp(m.width + 40, 200, 420), h: clamp(m.lines * 17 + 40, 80, 1200) };
  }
  const m = textMetrics(node.label, 232);
  let w = clamp(m.width + 28, 120, 260);
  let h = clamp(m.lines * 16 + 22, 50, 800);
  switch (node.shape) {
    case 'rhombus': w = Math.min(w * 1.4, 340); h = Math.max(70, h * 1.5); break;
    case 'circle': case 'doublecircle': w = h = clamp(Math.hypot(m.width + 20, m.lines * 16 + 12), 80, 260); break;
    case 'hexagon': case 'parallelogram': case 'parallelogramAlt': case 'trapezoid': case 'trapezoidAlt': case 'flag': w += 30; break;
    case 'cylinder': h += 22; break;
    case 'document': h += 14; break;
    default: break;
  }
  return { w: Math.round(w), h: Math.round(h) };
}

// ---------------------------------------------------------------------------
// Layouts: every layout returns {kids, rel, size, w, h}; rel is relative to
// the parent (cluster top-left or the layout origin).
// ---------------------------------------------------------------------------

function layoutModel(model) {
  const g = model.g;
  if (model.layout === 'tree') return treeLayout(g, model.roots);
  if (model.layout === 'sequence') return sequenceLayout(g);
  if (model.layout === 'note') {
    const size = new Map([['note', nodeSize(g.nodes.get('note'))]]);
    const s = size.get('note');
    return { kids: new Map([[ROOT, ['note']]]), rel: new Map([['note', { x: 0, y: 0 }]]), size, w: s.w, h: s.h };
  }
  return compoundLayout(g);
}

const CLUSTER_PAD = 20;

function clusterHeader(c) {
  const m = textMetrics(c.label || ' ', 400, 12);
  return { h: Math.max(34, m.lines * 16 + 18), w: m.width + 40 };
}

/** Layered layout per nesting level; clusters are laid out bottom-up and placed as blocks. */
function compoundLayout(g) {
  const size = new Map();
  for (const [k, n] of g.nodes) size.set(k, nodeSize(n));
  const parentOf = new Map();
  const kids = new Map([[ROOT, []]]);
  const items = [...g.clusters.values(), ...g.nodes.values()].sort((a, b) => a.order - b.order);
  for (const it of items) {
    const isCluster = g.clusters.has(it.key);
    const up = (isCluster ? it.parent : it.cluster) || ROOT;
    const parent = up === ROOT || g.clusters.has(up) ? up : ROOT;
    parentOf.set(it.key, parent);
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(it.key);
  }
  const chain = key => {
    const out = [key];
    for (let p = parentOf.get(key); p; p = parentOf.get(p)) { out.push(p); if (p === ROOT) break; }
    return out;
  };
  // Lift each edge to the level of the lowest common ancestor.
  const linksAt = new Map();
  for (const e of g.edges) {
    if (e.from === e.to || !parentOf.has(e.from) || !parentOf.has(e.to)) continue;
    const pa = chain(e.from), pb = chain(e.to);
    const idxB = new Map(pb.map((x, i) => [x, i]));
    for (let i = 1; i < pa.length; i++) {
      const j = idxB.get(pa[i]);
      if (j === undefined || j < 1) continue;
      const from = pa[i - 1], to = pb[j - 1];
      if (from !== to) {
        if (!linksAt.has(pa[i])) linksAt.set(pa[i], []);
        const lw = e.label ? Math.min(200, textMetrics(e.label, 200, 11).width) : 0;
        linksAt.get(pa[i]).push({ from, to, labelWidth: lw });
      }
      break;
    }
  }
  const rel = new Map();
  const level = (key, dir) => {
    const list = kids.get(key) || [];
    for (const it of list) if (g.clusters.has(it)) size.set(it, level(it, g.clusters.get(it).dir || dir));
    const res = layered(list, size, linksAt.get(key) || [], dir);
    if (key === ROOT) {
      for (const it of list) rel.set(it, res.pos.get(it));
      return { w: res.w, h: res.h };
    }
    const head = clusterHeader(g.clusters.get(key));
    const w = Math.max(res.w + 2 * CLUSTER_PAD, head.w, 160);
    const h = Math.max(res.h + head.h + CLUSTER_PAD + 10, head.h + 50);
    const offX = (w - res.w) / 2;
    for (const it of list) { const p = res.pos.get(it); rel.set(it, { x: p.x + offX, y: p.y + head.h + 10 }); }
    return { w, h };
  };
  const top = level(ROOT, g.dir);
  return { kids, rel, size, w: top.w, h: top.h };
}

function mean(values) {
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

/**
 * Sugiyama-style layered layout: cycle breaking (DFS), longest-path layering,
 * barycenter crossing reduction (3 sweeps, best kept), then coordinates
 * aligned to neighbours. Returns top-left positions with min x/y at 0.
 */
function layered(items, size, links, dir) {
  const n = items.length;
  const pos = new Map();
  if (!n) return { pos, w: 0, h: 0 };
  const index = new Map(items.map((k, i) => [k, i]));
  const succ = items.map(() => []), pred = items.map(() => []);
  const seen = new Set();
  let labelWidth = 0;
  for (const l of links) {
    const a = index.get(l.from), b = index.get(l.to);
    if (a === undefined || b === undefined || a === b) continue;
    labelWidth = Math.max(labelWidth, l.labelWidth || 0);
    if (seen.has(a * n + b)) continue;
    seen.add(a * n + b);
    succ[a].push(b); pred[b].push(a);
  }

  // 1. cycle breaking: DFS from sources first, back edges reversed
  const dSucc = items.map(() => []), dPred = items.map(() => []);
  const dSeen = new Set();
  const addD = (a, b) => { if (a === b || dSeen.has(a * n + b)) return; dSeen.add(a * n + b); dSucc[a].push(b); dPred[b].push(a); };
  const state = new Uint8Array(n);
  const starts = [];
  for (let v = 0; v < n; v++) if (!pred[v].length) starts.push(v);
  for (let v = 0; v < n; v++) if (pred[v].length) starts.push(v);
  for (const s of starts) {
    if (state[s]) continue;
    state[s] = 1;
    const stack = [s], edgeAt = [0];
    while (stack.length) {
      const top = stack.length - 1, v = stack[top];
      if (edgeAt[top] < succ[v].length) {
        const w = succ[v][edgeAt[top]++];
        if (state[w] === 1) addD(w, v);
        else { addD(v, w); if (!state[w]) { state[w] = 1; stack.push(w); edgeAt.push(0); } }
      } else { state[v] = 2; stack.pop(); edgeAt.pop(); }
    }
  }

  // 2. longest-path layering, then pull sources next to their successors
  const layerOf = new Int32Array(n);
  const indeg = new Int32Array(n);
  for (let v = 0; v < n; v++) for (const w of dSucc[v]) indeg[w]++;
  const topo = [];
  for (let v = 0; v < n; v++) if (!indeg[v]) topo.push(v);
  for (let h = 0; h < topo.length; h++) {
    const v = topo[h];
    for (const w of dSucc[v]) { layerOf[w] = Math.max(layerOf[w], layerOf[v] + 1); if (--indeg[w] === 0) topo.push(w); }
  }
  for (let h = topo.length - 1; h >= 0; h--) {
    const v = topo[h];
    if (!dPred[v].length && dSucc[v].length) layerOf[v] = Math.max(0, Math.min(...dSucc[v].map(w => layerOf[w])) - 1);
  }
  // Isolated items go into a compact grid after the connected part.
  const isolated = [];
  let maxLayer = -1;
  for (let v = 0; v < n; v++) {
    if (!dSucc[v].length && !dPred[v].length) isolated.push(v);
    else maxLayer = Math.max(maxLayer, layerOf[v]);
  }
  if (isolated.length) {
    const cols = clamp(Math.ceil(Math.sqrt(isolated.length)), 3, 8);
    isolated.forEach((v, i) => { layerOf[v] = maxLayer + 1 + Math.floor(i / cols); });
  }
  let layers = [];
  for (let v = 0; v < n; v++) (layers[layerOf[v]] = layers[layerOf[v]] || []).push(v);
  layers = layers.filter(Boolean);
  layers.forEach((layer, r) => { for (const v of layer) layerOf[v] = r; });
  const L = layers.length;

  // 3. crossing reduction
  const order = new Float64Array(n);
  const norm = new Float64Array(n);
  const refresh = () => {
    for (const layer of layers) layer.forEach((v, i) => { order[v] = i; norm[v] = (i + 0.5) / layer.length; });
  };
  refresh();
  const crossings = () => {
    let total = 0;
    for (let r = 0; r + 1 < L; r++) {
      const es = [];
      for (const v of layers[r]) for (const w of dSucc[v]) if (layerOf[w] === r + 1) es.push(order[v], order[w]);
      if (es.length > 1600) continue;
      for (let i = 0; i < es.length; i += 2) {
        for (let j = i + 2; j < es.length; j += 2) if ((es[i] - es[j]) * (es[i + 1] - es[j + 1]) < 0) total++;
      }
    }
    return total;
  };
  const sweep = down => {
    for (let s = 0; s < L - 1; s++) {
      const r = down ? s + 1 : L - 2 - s;
      const layer = layers[r];
      const bary = new Map();
      for (const v of layer) {
        const nb = down ? dPred[v] : dSucc[v];
        bary.set(v, nb.length ? mean(nb.map(u => norm[u])) : norm[v]);
      }
      layer.sort((a, b) => bary.get(a) - bary.get(b) || order[a] - order[b]);
      layer.forEach((v, i) => { order[v] = i; norm[v] = (i + 0.5) / layer.length; });
    }
  };
  if (L > 1) {
    let best = layers.map(l => l.slice());
    let bestCount = crossings();
    for (let iter = 0; iter < 3 && bestCount > 0; iter++) {
      for (const down of [true, false]) {
        sweep(down);
        const c = crossings();
        if (c < bestCount) { bestCount = c; best = layers.map(l => l.slice()); }
      }
    }
    layers = best;
    refresh();
  }

  // 4. coordinates
  const horizontal = dir === 'LR' || dir === 'RL';
  const along = v => (horizontal ? size.get(items[v]).w : size.get(items[v]).h);
  const across = v => (horizontal ? size.get(items[v]).h : size.get(items[v]).w);
  const gapAcross = horizontal ? 36 : 44;
  const gapAlong = labelWidth ? (horizontal ? clamp(labelWidth + 50, 110, 250) : 100) : (horizontal ? 80 : 70);
  const center = new Float64Array(n);
  for (const layer of layers) {
    const total = layer.reduce((acc, v) => acc + across(v), 0) + gapAcross * (layer.length - 1);
    let c = -total / 2;
    for (const v of layer) { center[v] = c + across(v) / 2; c += across(v) + gapAcross; }
  }
  const place = (layer, want) => {
    const k = layer.length;
    const a = new Float64Array(k), b = new Float64Array(k);
    let edge = -Infinity;
    for (let i = 0; i < k; i++) {
      const v = layer[i], half = across(v) / 2;
      a[i] = Math.max(want(v), edge + half);
      edge = a[i] + half + gapAcross;
    }
    edge = Infinity;
    for (let i = k - 1; i >= 0; i--) {
      const v = layer[i], half = across(v) / 2;
      b[i] = Math.min(want(v), edge - half);
      edge = b[i] - half - gapAcross;
    }
    for (let i = 0; i < k; i++) center[layer[i]] = (a[i] + b[i]) / 2;
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let r = 1; r < L; r++) place(layers[r], v => (dPred[v].length ? mean(dPred[v].map(u => center[u])) : center[v]));
    for (let r = L - 2; r >= 0; r--) place(layers[r], v => (dSucc[v].length ? mean(dSucc[v].map(u => center[u])) : center[v]));
  }
  const depth = layers.map(layer => Math.max(...layer.map(along)));
  const startAt = [];
  let cursor = 0;
  for (let r = 0; r < L; r++) { startAt[r] = cursor; cursor += depth[r] + gapAlong; }
  const totalAlong = cursor - gapAlong;
  let minC = Infinity, maxC = -Infinity;
  for (let v = 0; v < n; v++) { minC = Math.min(minC, center[v] - across(v) / 2); maxC = Math.max(maxC, center[v] + across(v) / 2); }
  const mirrored = dir === 'BT' || dir === 'RL';
  for (let v = 0; v < n; v++) {
    const r = layerOf[v];
    const a0 = startAt[r] + (depth[r] - along(v)) / 2;
    const a = mirrored ? totalAlong - a0 - along(v) : a0;
    const c = center[v] - across(v) / 2 - minC;
    pos.set(items[v], horizontal ? { x: a, y: c } : { x: c, y: a });
  }
  const extent = maxC - minC;
  return { pos, w: horizontal ? totalAlong : extent, h: horizontal ? extent : totalAlong };
}

function treeLayout(g, roots) {
  const dir = g.dir;
  const horizontal = dir === 'LR' || dir === 'RL';
  const size = new Map();
  for (const [k, n] of g.nodes) size.set(k, nodeSize(n));
  const across = k => (horizontal ? size.get(k).h : size.get(k).w);
  const along = k => (horizontal ? size.get(k).w : size.get(k).h);
  const gapAcross = horizontal ? 20 : 30, gapAlong = horizontal ? 70 : 60;
  const band = [];
  // Post-order extents without recursion (deep outlines stay safe).
  const post = [];
  const stack = roots.map(r => ({ node: r, depth: 0 }));
  while (stack.length) {
    const it = stack.pop();
    post.push(it);
    for (const c of it.node.children) stack.push({ node: c, depth: it.depth + 1 });
  }
  for (let i = post.length - 1; i >= 0; i--) {
    const { node, depth } = post[i];
    band[depth] = Math.max(band[depth] || 0, along(node.key));
    const sum = node.children.reduce((acc, c) => acc + c.extent, 0) + gapAcross * Math.max(0, node.children.length - 1);
    node.extent = Math.max(across(node.key), node.children.length ? sum : 0);
  }
  const startAt = [];
  let cursor = 0;
  for (let d = 0; d < band.length; d++) { startAt[d] = cursor; cursor += band[d] + gapAlong; }
  const totalAlong = cursor - gapAlong;
  const rel = new Map();
  const queue = [];
  let left = 0;
  for (const r of roots) { queue.push({ node: r, left, depth: 0 }); left += r.extent + gapAcross * 2; }
  const totalAcross = Math.max(0, left - gapAcross * 2);
  const mirrored = dir === 'BT' || dir === 'RL';
  while (queue.length) {
    const { node, left: l, depth } = queue.pop();
    const c = l + node.extent / 2 - across(node.key) / 2;
    const a0 = startAt[depth] + (band[depth] - along(node.key)) / 2;
    const a = mirrored ? totalAlong - a0 - along(node.key) : a0;
    rel.set(node.key, horizontal ? { x: a, y: c } : { x: c, y: a });
    const sum = node.children.reduce((acc, ch) => acc + ch.extent, 0) + gapAcross * Math.max(0, node.children.length - 1);
    let cl = l + (node.extent - sum) / 2;
    for (const ch of node.children) { queue.push({ node: ch, left: cl, depth: depth + 1 }); cl += ch.extent + gapAcross; }
  }
  const keys = [...g.nodes.keys()];
  return {
    kids: new Map([[ROOT, keys]]), rel, size,
    w: horizontal ? totalAlong : totalAcross, h: horizontal ? totalAcross : totalAlong,
  };
}

/** Process chain; long chains wrap into columns (rows for LR) of at most ~10 steps. */
function sequenceLayout(g) {
  const dir = g.dir;
  const horizontal = dir === 'LR' || dir === 'RL';
  const keys = [...g.nodes.keys()];
  const size = new Map(keys.map(k => [k, nodeSize(g.nodes.get(k))]));
  const n = keys.length;
  const per = n <= 12 ? n : Math.ceil(n / Math.ceil(n / 10));
  const along = k => (horizontal ? size.get(k).w : size.get(k).h);
  const across = k => (horizontal ? size.get(k).h : size.get(k).w);
  const maxAcross = Math.max(...keys.map(across));
  const gapAlong = horizontal ? 60 : 50, gapLane = 80;
  const rel = new Map();
  let totalAlong = 0;
  const lanes = Math.ceil(n / per);
  for (let lane = 0; lane < lanes; lane++) {
    let cursor = 0;
    for (const k of keys.slice(lane * per, lane * per + per)) {
      const c = lane * (maxAcross + gapLane) + (maxAcross - across(k)) / 2;
      rel.set(k, horizontal ? { x: cursor, y: c } : { x: c, y: cursor });
      cursor += along(k) + gapAlong;
    }
    totalAlong = Math.max(totalAlong, cursor - gapAlong);
  }
  const totalAcross = lanes * maxAcross + (lanes - 1) * gapLane;
  if (dir === 'BT' || dir === 'RL') {
    for (const [k, p] of rel) {
      if (horizontal) p.x = totalAlong - p.x - size.get(k).w;
      else p.y = totalAlong - p.y - size.get(k).h;
    }
  }
  return {
    kids: new Map([[ROOT, keys]]), rel, size,
    w: horizontal ? totalAlong : totalAcross, h: horizontal ? totalAcross : totalAlong,
  };
}

// ---------------------------------------------------------------------------
// Emission
// ---------------------------------------------------------------------------

const PALETTE = {
  blue: 'fillColor=#dae8fc;strokeColor=#6c8ebf;',
  green: 'fillColor=#d5e8d4;strokeColor=#82b366;',
  orange: 'fillColor=#ffe6cc;strokeColor=#d79b00;',
  gray: 'fillColor=#f5f5f5;strokeColor=#666666;',
  purple: 'fillColor=#e1d5e7;strokeColor=#9673a6;',
  yellow: 'fillColor=#fff2cc;strokeColor=#d6b656;',
};

const NODE_STYLES = {
  rect: 'rounded=0;whiteSpace=wrap;html=1;' + PALETTE.blue,
  rounded: 'rounded=1;whiteSpace=wrap;html=1;arcSize=12;' + PALETTE.blue,
  stadium: 'rounded=1;whiteSpace=wrap;html=1;arcSize=50;' + PALETTE.blue,
  subroutine: 'shape=process;whiteSpace=wrap;html=1;backgroundOutline=1;size=0.08;' + PALETTE.blue,
  cylinder: 'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=15;' + PALETTE.gray,
  circle: 'ellipse;whiteSpace=wrap;html=1;aspect=fixed;' + PALETTE.green,
  doublecircle: 'ellipse;shape=doubleEllipse;whiteSpace=wrap;html=1;aspect=fixed;' + PALETTE.green,
  rhombus: 'rhombus;whiteSpace=wrap;html=1;' + PALETTE.orange,
  hexagon: 'shape=hexagon;perimeter=hexagonPerimeter2;whiteSpace=wrap;html=1;fixedSize=1;size=16;' + PALETTE.purple,
  parallelogram: 'shape=parallelogram;perimeter=parallelogramPerimeter;whiteSpace=wrap;html=1;fixedSize=1;size=16;' + PALETTE.blue,
  parallelogramAlt: 'shape=parallelogram;perimeter=parallelogramPerimeter;whiteSpace=wrap;html=1;fixedSize=1;size=16;flipH=1;' + PALETTE.blue,
  trapezoid: 'shape=trapezoid;perimeter=trapezoidPerimeter;whiteSpace=wrap;html=1;fixedSize=1;size=16;' + PALETTE.blue,
  trapezoidAlt: 'shape=trapezoid;perimeter=trapezoidPerimeter;whiteSpace=wrap;html=1;fixedSize=1;size=16;flipV=1;' + PALETTE.blue,
  flag: 'shape=step;perimeter=stepPerimeter;whiteSpace=wrap;html=1;fixedSize=1;size=14;' + PALETTE.blue,
  document: 'shape=document;whiteSpace=wrap;html=1;boundedLbl=1;size=0.2;' + PALETTE.blue,
  note: 'shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;darkOpacity=0.05;size=20;align=left;spacingLeft=8;' + PALETTE.yellow,
  text: 'text;whiteSpace=wrap;html=1;align=center;verticalAlign=middle;',
};

const C4_COLORS = {
  Person: ['#08427b', '#073b6f', '#ffffff'],
  System: ['#1168bd', '#0b4884', '#ffffff'],
  Container: ['#438dd5', '#3c7fc0', '#ffffff'],
  Component: ['#85bbf0', '#78a8d8', '#000000'],
  ext: ['#999999', '#8a8a8a', '#ffffff'],
};

function c4Style({ kind, ext, store }) {
  const [fill, stroke, font] = ext ? C4_COLORS.ext : C4_COLORS[kind];
  const common = `whiteSpace=wrap;html=1;fontSize=11;align=center;verticalAlign=middle;spacing=6;fillColor=${fill};strokeColor=${stroke};fontColor=${font};`;
  if (store === 'db') return 'shape=cylinder3;boundedLbl=1;backgroundOutline=1;size=12;' + common;
  if (store === 'queue') return 'shape=cylinder3;direction=south;boundedLbl=1;backgroundOutline=1;size=12;' + common;
  return (kind === 'Person' ? 'rounded=1;arcSize=40;' : 'rounded=1;arcSize=8;') + common;
}

function clusterStyle(c, headerH) {
  if (c.kind === 'c4') {
    return 'rounded=1;arcSize=10;absoluteArcSize=1;' + (c.deployment ? 'dashed=0;' : 'dashed=1;dashPattern=8 4;')
      + 'fillColor=none;strokeColor=#666666;fontColor=#333333;fontSize=12;html=1;whiteSpace=wrap;'
      + 'container=1;collapsible=0;align=left;verticalAlign=top;spacingLeft=10;spacingTop=4;';
  }
  return `swimlane;startSize=${Math.round(headerH)};rounded=1;arcSize=8;html=1;whiteSpace=wrap;container=1;collapsible=0;`
    + 'fontStyle=1;fillColor=#f5f5f5;swimlaneFillColor=#fbfbfb;strokeColor=#9e9e9e;';
}

const END_MARKERS = { arrow: '', none: 'endArrow=none;', circle: 'endArrow=oval;endFill=0;', cross: 'endArrow=cross;' };
const START_MARKERS = { none: '', arrow: 'startArrow=classic;startFill=1;', circle: 'startArrow=oval;startFill=0;', cross: 'startArrow=cross;' };

function edgeStyle(e) {
  let s = 'edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;';
  if (e.c4) {
    s += 'dashed=1;dashPattern=6 4;strokeColor=#707070;fontColor=#404040;fontSize=11;endArrow=blockThin;endFill=1;endSize=10;';
    return s + (e.start === 'arrow' ? 'startArrow=blockThin;startFill=1;startSize=10;' : '');
  }
  if (e.dashed) s += 'dashed=1;';
  if (e.thick) s += 'strokeWidth=2;';
  return s + (END_MARKERS[e.end] ?? '') + (START_MARKERS[e.start] ?? '');
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Plain label → draw.io HTML value; markers become the only tags. */
function labelHtml(label) {
  return escapeHtml(label).replace(/\n/g, '<br>')
    .replace(/\uE000/g, '<b>').replace(/\uE001/g, '</b>')
    .replace(/\uE002/g, '<i>').replace(/\uE003/g, '</i>');
}

const r2 = v => Math.round(v * 100) / 100;

/**
 * Emit cells. Diagrams with containers are wrapped in one group so children
 * keep container-relative coordinates, also when app.js regroups the cells
 * (groupCells shifts every geometry by the minimum x/y, which is 0 here).
 */
function emit(g, lay, origin) {
  const titleH = g.title ? 44 : 0;
  const wrap = g.clusters.size > 0;
  const rootId = wrap ? uid('grp') : '1';
  const base = wrap ? { x: 0, y: titleH } : { x: origin.x, y: origin.y + titleH };
  const titleW = g.title ? Math.min(900, textMetrics(g.title, 880, 16).width + 24) : 0;
  let xml = '';
  if (wrap) {
    xml += `<mxCell id="${esc(rootId)}" value="" style="group" vertex="1" connectable="0" parent="1">`
      + `<mxGeometry x="${r2(origin.x)}" y="${r2(origin.y)}" width="${r2(Math.max(lay.w, titleW))}" height="${r2(lay.h + titleH)}" as="geometry"/></mxCell>`;
  }
  if (g.title) {
    xml += vertexXml({
      id: uid('t'), value: labelHtml(plain(g.title)), parent: rootId,
      style: 'text;html=1;whiteSpace=wrap;align=left;verticalAlign=middle;fontSize=16;fontStyle=1;',
      x: base.x, y: base.y - titleH, w: Math.max(titleW, 120), h: 30,
    });
  }
  const ids = new Map();
  const visit = (key, parentId, offset) => {
    for (const item of lay.kids.get(key) || []) {
      const p = lay.rel.get(item) || { x: 0, y: 0 };
      const s = lay.size.get(item) || { w: 120, h: 50 };
      const cluster = g.clusters.get(item);
      const id = uid(cluster ? 'c' : 'n');
      ids.set(item, id);
      if (cluster) {
        xml += vertexXml({
          id, value: labelHtml(cluster.label), style: clusterStyle(cluster, clusterHeader(cluster).h),
          x: offset.x + p.x, y: offset.y + p.y, w: s.w, h: s.h, parent: parentId,
        });
        visit(item, id, { x: 0, y: 0 });
      } else {
        const node = g.nodes.get(item);
        xml += vertexXml({
          id, value: labelHtml(node.label), style: node.c4 ? c4Style(node.c4) : (NODE_STYLES[node.shape] || NODE_STYLES.rect),
          x: offset.x + p.x, y: offset.y + p.y, w: s.w, h: s.h, parent: parentId,
        });
      }
    }
  };
  visit(ROOT, rootId, base);
  let edges = 0;
  for (const e of visibleEdges(g)) {
    const source = ids.get(e.from), target = ids.get(e.to);
    if (!source || !target) continue;
    xml += edgeXml({ id: uid('e'), value: labelHtml(e.label || ''), style: edgeStyle(e), source, target, parent: rootId });
    edges++;
  }
  return { cells: xml, edges };
}

// ---------------------------------------------------------------------------
// Warnings and small helpers
// ---------------------------------------------------------------------------

function shorten(s, max) {
  const t = plain(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

const quoted = samples => samples.map(s => tr`„${shorten(s, 40)}“`).join(', ');
const lines = samples => (samples.length ? tr` (Zeile ${samples.join(', ')})` : '');

const COUNTED_WARNINGS = {
  style: n => tr`${count(n, 'Stil- oder Klick-Angabe', 'Stil- und Klick-Angaben')} ignoriert (classDef, class, style, linkStyle, click).`,
  klasse: n => tr`${count(n, 'Klassenzuweisung', 'Klassenzuweisungen')} mit ::: ignoriert.`,
  isoliert: (n, s) => (n === 1 ? tr`${n} Zeile ohne Pfeil als einzelne Form übernommen${lines(s)}.`
    : tr`${n} Zeilen ohne Pfeil als einzelne Formen übernommen${lines(s)}.`),
  freitext: (n, s) => tr`${count(n, 'Beschriftung', 'Beschriftungen')} ohne gültige Mermaid-ID als Text übernommen: ${quoted(s)}.`,
  doppelt: n => tr`${count(n, 'doppelte Verbindung', 'doppelte Verbindungen')} zusammengefasst.`,
  ueberschrift: (n, s) => tr`${count(n, 'Überschrift', 'Überschriften')} zwischen den Pfeilen ignoriert: ${quoted(s)}.`,
  offen: (n, s) => tr`${count(n, 'Pfeil', 'Pfeile')} ohne Start oder Ziel ignoriert${lines(s)}.`,
  endOhne: (n, s) => tr`${count(n, '„end“', '„end“-Zeilen')} ohne offenen subgraph ignoriert${lines(s)}.`,
  form: (n, s) => tr`${count(n, 'unbekannte Form', 'unbekannte Formen')} als Rechteck übernommen: ${quoted(s)}.`,
  c4Stil: n => tr`${count(n, 'C4-Layout- oder Stilangabe', 'C4-Layout- und Stilangaben')} ignoriert.`,
  c4Unbekannt: (n, s) => tr`${count(n, 'C4-Anweisung', 'C4-Anweisungen')} nicht verstanden und ignoriert${lines(s)}.`,
  c4Alias: (n, s) => (n === 1 ? tr`${n} Alias ohne Element-Definition als einfache Form angelegt: ${quoted(s)}.`
    : tr`${n} Aliase ohne Element-Definition als einfache Formen angelegt: ${quoted(s)}.`),
};

function createWarnings() {
  const messages = [];
  const counters = new Map();
  return {
    add(message) { if (!messages.includes(message)) messages.push(message); },
    count(key, sample) {
      const entry = counters.get(key) || { n: 0, samples: [] };
      entry.n++;
      if (sample != null && entry.samples.length < 3 && !entry.samples.includes(sample)) entry.samples.push(sample);
      counters.set(key, entry);
    },
    list() {
      const out = [...messages];
      for (const [key, { n, samples }] of counters) out.push(COUNTED_WARNINGS[key](n, samples));
      return out;
    },
  };
}

function codeError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function finite(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
