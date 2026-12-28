// app.js: wires capture, converters, preview and the draw.io handover into the UI.

import { edgeXml,
  emptyMxFile, normalizeToMxFile, isEmptyDiagram, contentBounds,
  appendCells, cellsFromMxFile, groupCells, imageXml, uid,
  extractXmlFromPng, extractXmlFromSvg, embedXmlInPng, firstModelXml,
  createSerialQueue, fitImageSize,
} from './mxutil.js';
import {
  createDocumentStore, loadAdminConfig, readSetting, writeSetting,
} from './storage.js';
import { textToCells, describeText } from './text2diagram.js';
import { imageToShapes } from './img2shapes.js';
import { svgToDiagram } from './svg2diagram.js';
import { pptxToDiagram } from './pptx2diagram.js';
import { htmlToDiagram } from './html2diagram.js';
import { pdfToDiagram } from './pdf2diagram.js';
import { UNCERTAIN_BELOW, shownConfidence } from './recognition-model.js';
import {
  reviewedCells, recognitionOverlay, overlayObjectLabel, roleLabel, computeResidualPatch, residualExclusionBoxes,
} from './recognition-review.js';
import { repairConnectorDecision } from './recognition/repair.js';
import { ocrAvailable, recognize, recognizeText } from './ocr.js';
import { captureScreenFrame, cropImage } from './capture.js';
import { DiagramModel } from './diagram-model.js';
import { DEFAULT_DRAWIO_URL, httpOrigin, sendToDrawio } from './drawio.js';
import {
  renderDiagram, createHistory, createViewport, cellsBounds, topLevelIds,
  cellGeometry, hasCells, removeCells, diagramFingerprint,
} from './diagram-view.js';
import { analyseVisualFidelity, rasterizeSvg } from './recognition/fidelity.js';
import {
  LANGUAGES, LANGUAGE_SETTING, count, currentLanguage, msg, onLanguageChange, percent, setLanguage, tr, translatePage,
} from './i18n.js';

// The diagram itself lives in IndexedDB (js/storage.js); localStorage keeps
// only small settings and is always accessed through the guarded wrappers.
const LS_THEME = 'dromedraft.theme';
const $ = (sel) => document.querySelector(sel);
let lastRecognitionResult = null;
window.__dromedraftDiagnostics = { errors: [] };
window.addEventListener('error', event => window.__dromedraftDiagnostics.errors.push({
  type: 'error', message: event.message, file: event.filename, line: event.lineno,
}));
window.addEventListener('unhandledrejection', event => window.__dromedraftDiagnostics.errors.push({
  type: 'rejection', message: event.reason?.message || String(event.reason),
}));
const query = new URLSearchParams(location.search);

// The texts of index.html are German. They change before anything else does.
{
  const showTexts = translatePage(document.body);
  const manualLinks = [...document.querySelectorAll('a[href^="anleitung.html"]')].map(link => [link, link.hash]);
  const show = () => {
    showTexts();
    for (const [link, hash] of manualLinks) link.href = currentLanguage().manual + hash;
  };
  show();
  onLanguageChange(show);
  delete document.documentElement.dataset.translating;
}

// ---------------------------------------------------------------------------
// Bootstrapping
// ---------------------------------------------------------------------------

const diagram = new DiagramModel();
// Where "In draw.io öffnen" leads. Set by the optional admin config; null
// removes the handover from the interface.
let drawioUrl = DEFAULT_DRAWIO_URL;
let storageWarningShown = false;

const documentStore = createDocumentStore({
  memory: query.get('storage') === 'memory',
  onError: reportStorageFailure,
});

function reportStorageFailure({ error, quota }) {
  window.__dromedraftDiagnostics.errors.push({
    type: 'storage', quota, message: error?.message || String(error),
  });
  if (storageWarningShown) return;
  storageWarningShown = true;
  setStatus(tr('Automatische Sicherung nicht möglich. Bitte über Speichern als Datei sichern.'),
    { sticky: true, kind: 'error' });
}

/** Autosave; never throws. Failures surface once via reportStorageFailure. */
function persistDiagram(xml) {
  // An empty payload must never wipe the backup.
  if (!xml) return Promise.resolve(false);
  return documentStore.save(xml).then(ok => {
    if (ok) storageWarningShown = false; // re-arm the warning after recovery
    window.__dromedraftDiagnostics.storage = { backend: documentStore.backend, ok };
    return ok;
  });
}

function applyAdminConfig({ config, source }) {
  for (const [id, url] of [['#link-imprint', config.imprintUrl], ['#link-privacy', config.privacyUrl]]) {
    $(id).hidden = !url;
    if (url) $(id).href = url;
  }
  $('#site-links').hidden = !config.imprintUrl && !config.privacyUrl;
  drawioUrl = config.drawioUrl;
  $('#btn-drawio').hidden = !drawioUrl;
  $('#view-hint-drawio').hidden = !drawioUrl;
  window.__dromedraftDiagnostics.drawio = { origin: httpOrigin(drawioUrl), config: source };
}

let fileHandle = null; // File System Access handle for "Speichern"
// Workflow state (file, view tools, text panel). Declared up front because
// diagram events can fire before the workflow section below is evaluated.
const flowState = {
  fileName: '', // opened or saved file ('' = none yet)
  dirty: false, // changed since that file was opened or saved
  pendingOpen: null, // { handle, name, fingerprint, at } until the file is shown
  insertions: [], // [{ ids, bounds }] newest last
  lastText: null, // { ids } of the latest diagram generated from text
  expectText: null, // top-level id expected from a pending text insertion
  historyMuted: false, // true while undo/redo restores a snapshot
  viewRendering: false, // a render is in flight
  textRestore: null, // text replaced programmatically, offered for restore
};
const viewHistory = createHistory({ limit: 30 });
let viewport = null;
// Declared up front: the start can report status before the status
// section below has run (temporal dead zone otherwise).
let statusStickyUntil = 0;
let saveTimer = null;
let viewRenderToken = 0;
let statusTimer = null;

/** Without content the view explains the way to the first diagram. */
function showEmptyState(empty) {
  $('#view-empty').hidden = !empty;
  $('#view-panel').classList.toggle('is-empty', empty);
  // Undo stays reachable after the last insertion was removed.
  $('.view-toolbar').hidden = empty && !viewHistory.canUndo && !viewHistory.canRedo;
}

async function refreshView() {
  const token = ++viewRenderToken;
  flowState.viewRendering = true;
  try {
    const result = await renderDiagram(
      diagram.currentXml || emptyMxFile(), $('#view-canvas'), $('#view-summary'),
    );
    if (token !== viewRenderToken) return;
    flowState.viewRendering = false;
    // First the layout, then the fit: the view measures its own size.
    showEmptyState(!result.shapes && !result.edges);
    diagramView().attach(result.svg, result.viewBox);
    window.__dromedraftDiagnostics.view = result;
    updateViewTools();
  } catch (error) {
    if (token !== viewRenderToken) return;
    flowState.viewRendering = false;
    $('#view-summary').textContent = tr('Vorschau konnte nicht aufgebaut werden');
    $('#view-canvas').textContent = error.message;
    window.__dromedraftDiagnostics.errors.push({ type: 'view-render', message: error.message });
  }
}

diagram.addEventListener('ready', onDiagramReady);
diagram.addEventListener('change', () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (diagram.currentXml) persistDiagram(diagram.currentXml);
  }, 500);
  refreshView();
});
// A pending debounced autosave must not be lost when the tab goes away.
function flushPendingSave() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  if (diagram.currentXml) persistDiagram(diagram.currentXml);
}
window.addEventListener('pagehide', flushPendingSave);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPendingSave();
});
diagram.addEventListener('loaded', refreshView);
// Startup: stored diagram and the optional admin config. Neither can fail the start: blocked storage yields
// an empty diagram, a missing config the defaults. Diagram mutations queue
// behind this promise.
const startupReady = Promise.all([documentStore.load(), loadAdminConfig()])
  .then(([storedXml, adminConfig]) => {
    applyAdminConfig(adminConfig);
    window.__dromedraftDiagnostics.storage = { backend: documentStore.backend };
    diagram.start(storedXml || emptyMxFile());
  })
  .catch(error => {
    window.__dromedraftDiagnostics.errors.push({ type: 'startup', message: error?.message || String(error) });
    if (!diagram.ready) diagram.start(emptyMxFile());
  });

if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  navigator.serviceWorker.register('./sw.js').catch(error => {
    console.warn('The offline cache could not be registered.', error);
  });
}

if (!ocrAvailable()) {
  document.querySelectorAll('.ocr-only').forEach(el => { el.hidden = true; });
}

// ---------------------------------------------------------------------------
// Status bar & modals
// ---------------------------------------------------------------------------

function statusIcon(kind) {
  const shapes = {
    error: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="7.5" x2="12" y2="13"/><line x1="12" y1="16.5" x2="12" y2="16.6"/>',
    warning: '<path d="M12 3.6 2.9 19.4h18.2Z"/><line x1="12" y1="9.6" x2="12" y2="13.8"/><line x1="12" y1="16.6" x2="12" y2="16.7"/>',
    success: '<circle cx="12" cy="12" r="9"/><polyline points="7.8 12.3 10.8 15.2 16.4 9"/>',
  };
  if (!shapes[kind]) return null;
  const icon = document.createElement('span');
  icon.className = 'status-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" '
    + `stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${shapes[kind]}</svg>`;
  return icon;
}

/** Own errors are translated already; those of the browser are put into words here. */
function plainMessage(error) {
  return {
    NotReadableError: tr('Der Browser kann die Quelle nicht lesen.'),
    NotFoundError: tr('Die Quelle ist nicht vorhanden.'),
    EncodingError: tr('Das Bild lässt sich nicht lesen.'),
    InvalidStateError: tr('Das Bild lässt sich nicht lesen.'),
    InvalidCharacterError: tr('Der Inhalt ist beschädigt.'),
    TypeError: tr('Der Inhalt ist beschädigt.'),
    SecurityError: tr('Der Browser hat den Zugriff verhindert.'),
    QuotaExceededError: tr('Der Speicher des Browsers ist voll.'),
  }[error?.name] || error?.message || String(error);
}

/**
 * Status line. `kind` ('info' | 'success' | 'warning' | 'error') controls
 * colour, icon and urgency: errors are announced as alerts, ignore `timeout`
 * and stay until the next status message or until the user dismisses them.
 */
function setStatus(text, { spin = false, timeout = 0, sticky = false, minor = false, kind = 'info' } = {}) {
  const el = $('#status');
  if (!el) return;
  // Minor messages (autosave chatter) must not replace a sticky success
  // message or an error the user still needs to read.
  if (minor && (Date.now() < statusStickyUntil || el.dataset.kind === 'error')) return;
  if (!['info', 'success', 'warning', 'error'].includes(kind)) kind = 'info';
  const message = String(text ?? '');
  statusStickyUntil = sticky && timeout && kind !== 'error' ? Date.now() + timeout : 0;
  clearTimeout(statusTimer);
  el.replaceChildren();
  el.classList.remove('is-error', 'is-warning', 'is-success');
  const alert = kind === 'error' && !!message;
  el.setAttribute('role', alert ? 'alert' : 'status');
  el.setAttribute('aria-live', alert ? 'assertive' : 'polite');
  el.dataset.kind = message ? kind : '';
  if (!message) { el.removeAttribute('title'); return; }
  if (kind !== 'info') el.classList.add(`is-${kind}`);
  el.title = message;
  if (spin) {
    const s = document.createElement('span');
    s.className = 'spinner';
    el.appendChild(s);
  } else {
    const icon = statusIcon(kind);
    if (icon) el.appendChild(icon);
  }
  const label = document.createElement('span');
  label.className = 'status-text';
  label.textContent = message;
  el.appendChild(label);
  if (kind === 'error' || (kind === 'warning' && !timeout)) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'status-close';
    dismiss.title = tr('Meldung schließen');
    dismiss.setAttribute('aria-label', tr('Meldung schließen'));
    dismiss.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" '
      + 'stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/>'
      + '<line x1="18" y1="6" x2="6" y2="18"/></svg>';
    dismiss.addEventListener('click', () => setStatus(''));
    el.appendChild(dismiss);
  }
  if (timeout && kind !== 'error') statusTimer = setTimeout(() => setStatus(''), timeout);
}

// Dialog stack: only the topmost dialog reacts to keys, lower dialogs and the
// application behind them are inert. `var` (no TDZ): dialogs may be requested
// during start-up, before this line is evaluated.
var modalLayer; // eslint-disable-line no-var

function modalLayerState() {
  if (modalLayer) return modalLayer;
  modalLayer = { stack: [], inertRecord: null, lastCloseAt: -Infinity, revealed: null };
  window.addEventListener('keydown', (ev) => {
    const state = modalLayer;
    const top = state.stack[state.stack.length - 1] || null;
    // Enter right after a dialog closed (double press, key repeat) must not
    // trigger the dialog or control that the close revealed underneath.
    if (ev.key === 'Enter' && top === state.revealed && performance.now() - state.lastCloseAt < 350) {
      ev.preventDefault(); ev.stopPropagation(); return;
    }
    if (!top) return;
    // Another modal layer above the dialog stack (crop overlay) owns the keys.
    const layers = document.querySelectorAll('[aria-modal="true"]');
    if (layers.length && layers[layers.length - 1] !== top.box) return;
    top.onKey(ev);
  }, true);
  return modalLayer;
}

function setModalBackgroundInert(on) {
  const state = modalLayerState();
  if (on && !state.inertRecord) {
    state.inertRecord = [];
    // The status line stays reachable for assistive technology.
    const keep = document.getElementById('status');
    const walk = (parent) => {
      for (const child of parent.children) {
        if (child === keep || child.classList.contains('modal-backdrop')
            || /^(SCRIPT|STYLE|LINK|TEMPLATE|META)$/.test(child.tagName)) continue;
        if (keep && child.contains(keep)) { walk(child); continue; }
        if (!child.inert) { child.inert = true; state.inertRecord.push(child); }
      }
    };
    walk(document.body);
  } else if (!on && state.inertRecord) {
    for (const element of state.inertRecord) element.inert = false;
    state.inertRecord = null;
  }
}

function isTabbable(element, root) {
  if (element.disabled || element.closest('[inert]') || !element.getClientRects().length) return false;
  if (getComputedStyle(element).visibility === 'hidden') return false;
  if (element.type === 'radio' && !element.checked && element.name) {
    const group = root.querySelectorAll(`input[type="radio"][name="${CSS.escape(element.name)}"]`);
    if ([...group].some(radio => radio.checked)) return false;
  }
  return true;
}

function tabbableCandidates(root) {
  return root.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, '
    + '[tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])');
}

function firstTabbable(root) {
  for (const element of tabbableCandidates(root)) if (isTabbable(element, root)) return element;
  return null;
}

function lastTabbable(root) {
  const list = tabbableCandidates(root);
  for (let index = list.length - 1; index >= 0; index--) if (isTabbable(list[index], root)) return list[index];
  return null;
}

function trapTab(ev, box) {
  const first = firstTabbable(box), last = lastTabbable(box);
  if (!first) { ev.preventDefault(); box.focus(); return; }
  const active = document.activeElement;
  if (!box.contains(active)) { ev.preventDefault(); (ev.shiftKey ? last : first).focus(); return; }
  if (ev.shiftKey && (active === first || active === box)) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && active === last) { ev.preventDefault(); first.focus(); }
}

// Enter runs the primary action only from neutral places: never from form
// controls, other buttons, links or the SVG overlay of the review.
function enterMayTriggerPrimary(target, box) {
  if (!target || target === document.body || target === document.documentElement || target === box) return true;
  if (!box.contains(target)) return false;
  return !target.closest('svg, input, select, textarea, button, a[href], summary, [contenteditable]:not([contenteditable="false"]), '
    + '[role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], '
    + '[role="tab"], [role="slider"], [role="textbox"], [role="combobox"], [role="listbox"], [data-no-enter]');
}

// Static icon paths for the choices in dialogs (24 × 24, stroked).
const ACTION_ICONS = {
  shapes: '<rect x="3" y="3" width="8" height="6" rx="1"/><rect x="13" y="15" width="8" height="6" rx="1"/><path d="M7 9v9h6"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5L5 20"/>',
  text: '<path d="M5 7V5h14v2M12 5v14M9 19h6"/>',
  field: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6"/>',
};

/**
 * Modal dialog on the shared stack. Options:
 *   dismissible      Esc (and by default a backdrop click) closes the dialog
 *   closeOnBackdrop  backdrop click closes (default: dismissible)
 *   confirmClose     async (reason) => boolean, asked before any dismissal
 *                    (Esc, backdrop, actions without onClick)
 *   initialFocus     element | 'dialog'; default: [autofocus], primary action
 * Entries of `actions` are buttons ({ label, kind, hint, icon, onClick }),
 * labelled lists of further choices ({ group, actions }) or plain elements.
 * Returns `close` (forced close) with `.dialog`, `.setBusy()` and
 * `.requestClose()` attached.
 */
function showModal({
  title, body, actions = [], onClose = null, className = '',
  dismissible = true, closeOnBackdrop = dismissible, confirmClose = null, initialFocus = null,
}) {
  const layer = modalLayerState();
  const previousFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  const box = document.createElement('div');
  box.className = `modal ${className}`.trim();
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.tabIndex = -1;
  const h = document.createElement('h2');
  h.id = uid('modal-title');
  h.textContent = title;
  box.setAttribute('aria-labelledby', h.id);
  box.appendChild(h);
  if (typeof body === 'string') {
    const p = document.createElement('p');
    p.id = uid('modal-text');
    p.textContent = body;
    box.setAttribute('aria-describedby', p.id);
    box.appendChild(p);
  } else if (body) {
    box.appendChild(body);
  }
  const row = document.createElement('div');
  row.className = 'modal-actions';
  const entry = { wrap, box, busy: false, onKey: null };
  let closed = false;
  let closing = false;
  const close = () => {
    if (closed) return;
    closed = true;
    const index = layer.stack.indexOf(entry);
    const wasTop = index >= 0 && index === layer.stack.length - 1;
    if (index >= 0) layer.stack.splice(index, 1);
    wrap.remove();
    const next = layer.stack[layer.stack.length - 1];
    if (next) next.wrap.inert = false; else setModalBackgroundInert(false);
    if (wasTop) { layer.lastCloseAt = performance.now(); layer.revealed = next || null; }
    try { if (onClose) onClose(); } catch (error) { console.error(error); }
    if (wasTop && !(layer.stack.length && layer.stack[layer.stack.length - 1] !== next)) {
      const target = previousFocus?.isConnected && previousFocus.focus && !previousFocus.closest('[inert]')
        ? previousFocus : next ? (firstTabbable(next.box) || next.box) : null;
      target?.focus({ preventScroll: true });
    }
  };
  const requestClose = async (reason = 'dismiss') => {
    if (closed || closing || entry.busy) return false;
    if (confirmClose) {
      closing = true;
      let allowed = false;
      try { allowed = await confirmClose(reason); } catch (error) { console.error(error); }
      closing = false;
      if (!allowed || closed) return false;
    }
    close();
    return true;
  };
  const setBusy = (on) => {
    entry.busy = !!on;
    box.setAttribute('aria-busy', on ? 'true' : 'false');
    if (on && row.contains(document.activeElement)) box.focus({ preventScroll: true });
    for (const button of row.querySelectorAll('button')) {
      if (on && !button.disabled) { button.disabled = true; button.dataset.busyDisabled = '1'; }
      else if (!on && button.dataset.busyDisabled) { button.disabled = false; delete button.dataset.busyDisabled; }
    }
  };
  entry.onKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault(); ev.stopPropagation();
      if (dismissible && !entry.busy && !ev.repeat) requestClose('escape');
      return;
    }
    if (ev.key === 'Tab') { trapTab(ev, box); return; }
    if (ev.key !== 'Enter' || ev.isComposing || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (entry.busy || ev.repeat) {
      if (entry.busy || enterMayTriggerPrimary(ev.target, box)) { ev.preventDefault(); ev.stopPropagation(); }
      return;
    }
    if (!enterMayTriggerPrimary(ev.target, box)) return;
    const primary = row.querySelector('.btn-primary:not(:disabled)');
    if (primary) { ev.preventDefault(); ev.stopPropagation(); primary.click(); }
  };
  const actionButton = (a) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn' + ({ primary: ' btn-primary', ghost: ' btn-ghost', danger: ' btn-danger' }[a.kind] || '');
    b.textContent = a.label;
    if (a.title) b.title = a.title;
    b.addEventListener('click', () => {
      if (closed || entry.busy) return;
      if (a.onClick) a.onClick(close); else requestClose('action');
    });
    return b;
  };
  const choiceButton = (a) => {
    const b = actionButton(a);
    b.className = 'choice';
    b.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" `
      + `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ACTION_ICONS[a.icon] || ''}</svg>`;
    const label = document.createElement('span');
    label.className = 'choice-label';
    label.textContent = a.label;
    const hint = document.createElement('span');
    hint.className = 'choice-hint';
    hint.textContent = a.hint;
    b.append(label, ' ', hint);
    return b;
  };
  for (const a of actions) {
    if (a instanceof Node) { row.appendChild(a); continue; }
    if (!a.group) { row.appendChild(actionButton(a)); continue; }
    const heading = document.createElement('p');
    heading.className = 'choices-title';
    heading.id = uid('choices');
    heading.textContent = a.group;
    const list = document.createElement('div');
    list.className = 'choices';
    list.setAttribute('role', 'group');
    list.setAttribute('aria-labelledby', heading.id);
    list.append(...a.actions.map(choiceButton));
    row.append(heading, list);
  }
  box.appendChild(row);
  wrap.appendChild(box);
  let pressedBackdrop = false;
  wrap.addEventListener('pointerdown', (ev) => { pressedBackdrop = ev.target === wrap; });
  wrap.addEventListener('click', (ev) => {
    if (ev.target === wrap && pressedBackdrop && closeOnBackdrop && dismissible) requestClose('backdrop');
    pressedBackdrop = false;
  });
  const below = layer.stack[layer.stack.length - 1];
  if (below) below.wrap.inert = true; else setModalBackgroundInert(true);
  layer.stack.push(entry);
  document.body.appendChild(wrap);
  let focused = false;
  const focusInitial = () => {
    if (focused || closed) return;
    focused = true;
    if (box.contains(document.activeElement) && document.activeElement !== box) return;
    const target = initialFocus instanceof Element ? initialFocus
      : initialFocus === 'dialog' ? box
        : box.querySelector('[autofocus]') || row.querySelector('.btn-primary:not(:disabled)')
          || firstTabbable(box) || box;
    target.focus({ preventScroll: target === box });
  };
  requestAnimationFrame(focusInitial);
  setTimeout(focusInitial, 80);
  close.dialog = box;
  close.setBusy = setBusy;
  close.requestClose = requestClose;
  return close;
}

/** Two-button confirmation on top of the stack; resolves true on confirm. */
function confirmDialog({ title, body, confirmLabel, cancelLabel }) {
  return new Promise((resolve) => {
    let confirmed = false;
    showModal({
      title, body, className: 'modal-confirm', closeOnBackdrop: false,
      actions: [
        { label: confirmLabel, kind: 'danger', onClick: (close) => { confirmed = true; close(); } },
        { label: cancelLabel, kind: 'primary', onClick: (close) => { confirmed = false; close(); } },
      ],
      onClose: () => resolve(confirmed),
    });
  });
}

// ---------------------------------------------------------------------------
// Inserting content
// ---------------------------------------------------------------------------

async function nextOrigin() {
  const xml = diagram.currentXml || emptyMxFile();
  try {
    const b = await contentBounds(xml);
    return b ? { x: Math.max(40, b.minX), y: b.maxY + 80 } : { x: 40, y: 40 };
  } catch {
    return { x: 40, y: 40 };
  }
}

/**
 * Insert cells into the current diagram. Multi-cell results are wrapped in a
 * movable group, so draw.io moves them as one object.
 */
// Every diagram mutation (insert, replace, new) runs through one serial
// queue: each step reads the state the previous one wrote, so parallel
// imports (several files, double clicks) cannot overwrite each other. The
// queue starts after the stored diagram is loaded; a failing step rejects
// only its own caller.
const enqueueMutation = createSerialQueue(startupReady);

function insertCellsXml(cellsXml, doneMsg, {
  group = true, timeout = 6000, sticky = false, placeBelow = false,
} = {}) {
  return enqueueMutation(async () => {
    const current = diagram.currentXml || emptyMxFile();
    let payload = group ? groupCells(cellsXml) : cellsXml;
    if (placeBelow) {
      // Placement is computed from the state this step builds on, not from
      // a snapshot taken before other queued inserts ran.
      const bounds = await contentBounds(current);
      payload = groupCells(cellsXml, {
        at: bounds ? { x: Math.max(40, bounds.minX), y: bounds.maxY + 80 } : { x: 40, y: 40 },
      });
    }
    const merged = await appendCells(current, payload);
    diagram.update(merged);
    // Zoom to the new group, undo and removal, text replacement.
    diagram.dispatchEvent(new CustomEvent('inserted', { detail: { cells: payload, bounds: cellsBounds(payload) } }));
    persistDiagram(merged);
    if (doneMsg) setStatus(doneMsg, { timeout, sticky });
  });
}

// Embedded pictures: long edge <= 2400 px keeps Retina captures crisp at
// their placed size without multi-megabyte data URIs.
const INSERT_IMAGE_MAX_EDGE = 2400;

function looksLikePhoto(canvas) {
  // Nearest-neighbour sample: count distinct colours (5 bit per channel).
  // Screenshots and diagrams use few flat colours, photos thousands.
  const size = 96;
  const sample = document.createElement('canvas');
  sample.width = size; sample.height = size;
  const context = sample.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingEnabled = false;
  context.drawImage(canvas, 0, 0, size, size);
  const data = context.getImageData(0, 0, size, size).data;
  const colours = new Set();
  let opaque = true;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] < 255) opaque = false;
    colours.add(((data[index] >> 3) << 10) | ((data[index + 1] >> 3) << 5) | (data[index + 2] >> 3));
  }
  return { photo: colours.size > 1800, opaque };
}

function imageDataUri(canvas) {
  const fit = fitImageSize(canvas.width, canvas.height, { maxEdge: INSERT_IMAGE_MAX_EDGE, maxPixels: Infinity });
  let source = canvas;
  if (fit.scale < 1) {
    source = document.createElement('canvas');
    source.width = fit.width; source.height = fit.height;
    const context = source.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(canvas, 0, 0, fit.width, fit.height);
  }
  const png = source.toDataURL('image/png');
  // PNG stays the default (sharp text and lines). Photo-like opaque content
  // switches to JPEG only when that is clearly smaller.
  const { photo, opaque } = looksLikePhoto(source);
  if (photo && opaque) {
    const jpeg = source.toDataURL('image/jpeg', 0.88);
    if (jpeg.startsWith('data:image/jpeg') && jpeg.length < png.length * 0.6) return jpeg;
  }
  return png;
}

async function insertImageCanvas(canvas, pixelRatio = 1) {
  try {
    await insertImageCell(canvas, pixelRatio);
  } catch (error) {
    console.error(error);
    setStatus(tr`Bild konnte nicht eingefügt werden: ${plainMessage(error)}`, { kind: 'error' });
  }
}

async function insertImageCell(canvas, pixelRatio) {
  const dataUri = imageDataUri(canvas);
  // Display at point size: a Retina capture keeps its full resolution in the
  // data URI but is placed at its on-screen size, so it renders crisp.
  const pointW = canvas.width / Math.max(1, pixelRatio);
  const scale = Math.min(1, 900 / pointW);
  const origin = await nextOrigin();
  const cell = imageXml({
    id: uid('img'), dataUri,
    x: origin.x, y: origin.y,
    w: pointW * scale, h: (canvas.height / Math.max(1, pixelRatio)) * scale,
  });
  await insertCellsXml(cell, tr('Bild eingefügt.'), { group: false });
}

function visualDifferenceCanvas(source, rendered) {
  const width = source.width, height = source.height;
  const normalized = document.createElement('canvas'); normalized.width = width; normalized.height = height;
  const normalizedContext = normalized.getContext('2d', { willReadFrequently: true });
  normalizedContext.drawImage(rendered, 0, 0, width, height);
  const sourceData = source.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height);
  const renderedData = normalizedContext.getImageData(0, 0, width, height);
  const output = document.createElement('canvas'); output.width = width; output.height = height;
  output.setAttribute('role', 'img'); output.setAttribute('aria-label', tr('Differenz-Heatmap zwischen Vorlage und Übernahme'));
  const image = output.getContext('2d').createImageData(width, height);
  for (let index = 0; index < image.data.length; index += 4) {
    const sourceLuma = sourceData.data[index] * 0.299 + sourceData.data[index + 1] * 0.587
      + sourceData.data[index + 2] * 0.114;
    const delta = (Math.abs(sourceData.data[index] - renderedData.data[index])
      + Math.abs(sourceData.data[index + 1] - renderedData.data[index + 1])
      + Math.abs(sourceData.data[index + 2] - renderedData.data[index + 2])) / 3;
    const base = Math.round(238 - sourceLuma * 0.18);
    if (delta < 18) {
      image.data[index] = base; image.data[index + 1] = base; image.data[index + 2] = base;
    } else {
      const strength = Math.min(1, (delta - 18) / 145);
      image.data[index] = Math.round(base * (1 - strength) + 235 * strength);
      image.data[index + 1] = Math.round(base * (1 - strength) + 45 * strength);
      image.data[index + 2] = Math.round(base * (1 - strength) + 55 * strength);
    }
    image.data[index + 3] = 255;
  }
  output.getContext('2d').putImageData(image, 0, 0);
  return output;
}

// Review previews and the fidelity measurement work on a bounded raster; the
// residual layer is rendered at output density only when a review is accepted.
const REVIEW_PREVIEW_MAX_EDGE = 1600;
const RESIDUAL_OUTPUT_DENSITY = 2; // raster pixels per diagram unit (crisp on Retina)
const RESIDUAL_MIN_RATIO = 0.00005;

/** `canvas` itself when it fits, otherwise a smoothed copy with long edge maxEdge. */
function scaledCanvas(canvas, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  if (scale >= 1) return canvas;
  const copy = document.createElement('canvas');
  copy.width = Math.max(1, Math.round(canvas.width * scale));
  copy.height = Math.max(1, Math.round(canvas.height * scale));
  const context = copy.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
  context.drawImage(canvas, 0, 0, copy.width, copy.height);
  return copy;
}

/** Diagram-unit frame of a recognition scene (source image placed in the diagram). */
function reviewFrame(scene) {
  return {
    x: scene.transform?.origin?.x || 0,
    y: scene.transform?.origin?.y || 0,
    w: scene.source.width * (scene.transform?.scale || 1),
    h: scene.source.height * (scene.transform?.scale || 1),
    pad: 0,
  };
}

/** Render review cells exactly as they will be inserted, rasterized to width x height. */
// The residual image is a locked backdrop: it must sit directly above the
// measured background and below every shape. On top it would swallow every
// click in draw.io, and the editable result would look like a single picture.
function placeResidualBehind(cells, residualXml) {
  if (!residualXml) return cells;
  const background = /<mxCell id="background-[^"]*"[\s\S]*?<\/mxCell>/.exec(cells);
  if (!background) return residualXml + cells;
  const at = background.index + background[0].length;
  return cells.slice(0, at) + residualXml + cells.slice(at);
}

function residualImageXml(canvas, frame) {
  return imageXml({
    id: uid('residual'), dataUri: canvas.toDataURL('image/png'),
    x: frame.x, y: frame.y, w: frame.w, h: frame.h,
  }).replace('style="', 'style="locked=1;selectable=0;pointerEvents=0;');
}

async function renderReviewCells(cells, frame, width, height) {
  const detached = document.createElement('div');
  await renderDiagram(await appendCells(emptyMxFile(), cells), detached, null, { viewBox: frame });
  const svg = detached.querySelector('svg');
  return { detached, svg, raster: await rasterizeSvg(svg, width, height) };
}

/** Residual patch of `source` against a rendered review, without text ghosts. */
function reviewResidualPatch(scene, decisions, source, rendered) {
  return computeResidualPatch(source, rendered.raster, {
    exclusions: residualExclusionBoxes(scene, decisions, {
      svg: rendered.svg, width: source.width, height: source.height,
    }),
  });
}

// Last review (canvas, result, decisions) for "Letzte Prüfung wieder öffnen".
let lastReview = null;

function updateReopenReviewButton() {
  const button = $('#btn-reopen-review');
  if (button) button.hidden = !lastReview;
}

/** A white page needs no white rectangle: it would only catch clicks in draw.io. */
function isPlainBackground(object) {
  if (object.role !== 'background') return false;
  const fill = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(object.evidence?.fill || '');
  return !!fill && fill.slice(1).every(channel => parseInt(channel, 16) >= 0xf6);
}

/** Connection the recognition missed, styled like the existing ones. */
function manualConnection(scene, source, target, decisions) {
  const boxOf = shape => decisions.get(shape.id)?.outputBox || shape.outputBox;
  const a = boxOf(source), b = boxOf(target);
  const centre = box => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
  const border = (box, toward) => {
    const c = centre(box), dx = toward.x - c.x, dy = toward.y - c.y;
    const t = Math.min(box.w / 2 / Math.max(1e-6, Math.abs(dx)), box.h / 2 / Math.max(1e-6, Math.abs(dy)), 1);
    return { x: c.x + dx * t, y: c.y + dy * t };
  };
  const model = scene.objects.find(object => object.role === 'edge');
  const pick = key => new RegExp(`${key}=([^;"]+)`).exec(model?.xml || '')?.[1];
  const id = uid('e');
  return {
    id, role: 'edge', confidence: 1, label: '', sourceId: source.id, targetId: target.id,
    outputPath: [border(a, centre(b)), border(b, centre(a))],
    xml: edgeXml({
      id, source: source.id, target: target.id,
      style: `edgeStyle=none;html=1;strokeColor=${pick('strokeColor') || '#444444'};`
        + `strokeWidth=${pick('strokeWidth') || 1};endArrow=classic;endFill=1;`,
    }),
    evidence: { hasArrow: true, dashed: false, inferred: false, manual: true, routeKind: 'straight' },
  };
}

function showRecognitionReview(canvas, result, {
  profile = 'faithful', pixelRatio = 1, onRetry = null, initialState = null,
} = {}) {
  const { scene, quality, stats } = result;
  const hypotheses = scene.hypotheses?.length ? scene.hypotheses : [{
    id: 'complete', name: tr('Vollständige Erkennung'), recommended: true,
    objectIds: scene.objects.map(object => object.id),
  }];
  let activeHypothesis = hypotheses.find(hypothesis => hypothesis.id === initialState?.hypothesisId)
    || hypotheses.find(hypothesis => hypothesis.recommended) || hypotheses[0];
  const initialIds = new Set(activeHypothesis.objectIds);
  const decisions = initialState?.decisions ? structuredClone(initialState.decisions) : new Map();
  if (!initialState?.decisions) {
    for (const object of scene.objects) {
      const confidence = Number.isFinite(object.confidence) ? object.confidence : 0.5;
      decisions.set(object.id, {
        enabled: initialIds.has(object.id) && !isPlainBackground(object) && (profile !== 'clean' || confidence >= 0.62),
      });
    }
    for (const group of scene.reconstruction?.alternatives || []) {
      for (const object of group.objects || []) decisions.set(object.id, { enabled: true });
    }
  }
  for (const object of scene.objects) if (!decisions.has(object.id)) decisions.set(object.id, { enabled: true });
  let reviewClosed = false;
  let discarded = false;
  const frame = reviewFrame(scene);
  const previewSource = scaledCanvas(canvas, REVIEW_PREVIEW_MAX_EDGE);

  const body = document.createElement('div');
  body.className = 'review-body';
  const summary = document.createElement('div');
  summary.className = 'review-summary';

  const hypothesisInputs = [];
  if (hypotheses.length > 1) {
    const chooser = document.createElement('fieldset');
    chooser.className = 'review-hypotheses';
    const chooserLegend = document.createElement('legend');
    chooserLegend.textContent = tr('Umfang');
    chooser.appendChild(chooserLegend);
    for (const hypothesis of hypotheses) {
      const card = document.createElement('label');
      card.className = 'review-hypothesis';
      card.dataset.hypothesisId = hypothesis.id;
      const radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'recognition-hypothesis';
      radio.value = hypothesis.id; radio.checked = hypothesis.id === activeHypothesis.id;
      const copy = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = hypothesis.name + (hypothesis.recommended ? ` (${tr('empfohlen')})` : '');
      const detail = document.createElement('small');
      const counts = hypothesis.counts || {};
      detail.textContent = countText(counts.shape ?? 0, counts.edge ?? 0);
      card.title = hypothesis.description || '';
      copy.append(title, detail); card.append(radio, copy); chooser.appendChild(card);
      hypothesisInputs.push({ hypothesis, radio, card });
      radio.addEventListener('change', () => {
        if (radio.checked) applyHypothesis(hypothesis);
      });
    }
    body.appendChild(chooser);
  }

  // The choice of structures above speaks for itself.
  const notes = (quality.warnings || []).filter(warning => warning.code !== 'structure-alternatives');
  if (notes.length) {
    const warnings = document.createElement('ul');
    warnings.className = 'review-warnings';
    for (const warning of notes) {
      const li = document.createElement('li'); li.textContent = warning.message || String(warning); warnings.appendChild(li);
    }
    body.appendChild(warnings);
  }

  // Colour legend of the outlines; each entry switches its kind on and off.
  const legend = document.createElement('div');
  legend.className = 'review-legend';
  legend.setAttribute('role', 'group');
  legend.setAttribute('aria-label', tr('Erkannte Objekte in der Vorlage zeigen'));
  const presentRoles = new Set(scene.objects.map(object => object.role));
  for (const [role, label] of [['shape', tr('Formen')], ['edge', tr('Verbindungen')], ['line', tr('Linien')], ['text', tr('Texte')]]) {
    if (!presentRoles.has(role)) continue;
    const item = document.createElement('label');
    item.dataset.legend = role;
    item.title = tr`${label} in der Vorlage zeigen oder verbergen`;
    const check = document.createElement('input'); check.type = 'checkbox'; check.checked = true;
    check.addEventListener('change', () => {
      overlay.querySelectorAll(`[data-role="${role}"]`).forEach(el => el.classList.toggle('is-layer-hidden', !check.checked));
      if (!check.checked) overlay.clearSelection(role);
    });
    item.append(check, document.createTextNode(label)); legend.appendChild(item);
  }
  const residualItem = document.createElement('label');
  residualItem.className = 'review-residual-toggle';
  residualItem.title = tr('Legt nicht erkannte Bilddetails als gesperrte Bildebene hinter die Formen. Die erkannten Objekte bleiben bearbeitbar.');
  const residualCheck = document.createElement('input');
  residualCheck.type = 'checkbox';
  // Off by default: the result should be shapes, not a picture. The backdrop is
  // an explicit choice for icons or artwork the recognition cannot rebuild.
  residualCheck.checked = typeof initialState?.residual === 'boolean' ? initialState.residual : false;
  residualItem.append(residualCheck, document.createTextNode(tr('Restdetails als Bildebene sichern')));
  const geometryItem = document.createElement('label');
  geometryItem.className = 'review-geometry-toggle';
  const geometryCheck = document.createElement('input');
  geometryCheck.type = 'checkbox';
  geometryItem.title = tr('Formen, Texte und Pfeilverläufe in der Vorlage verschieben');
  geometryItem.append(geometryCheck, document.createTextNode(tr('Positionen bearbeiten')));
  const resetGeometry = document.createElement('button');
  resetGeometry.type = 'button'; resetGeometry.className = 'btn btn-ghost btn-small review-reset-geometry';
  resetGeometry.textContent = tr('Zurücksetzen'); resetGeometry.disabled = true;
  resetGeometry.title = tr('Alle geänderten Positionen zurücksetzen');
  const connectButton = document.createElement('button');
  connectButton.type = 'button'; connectButton.className = 'btn btn-small review-connect';
  connectButton.textContent = tr('Verbindung ergänzen');
  connectButton.setAttribute('aria-pressed', 'false');

  const geometryHint = document.createElement('div');
  geometryHint.className = 'review-geometry-hint'; geometryHint.hidden = true;
  // The button has its place from the start: nothing moves while dragging.
  const geometryText = document.createElement('span');
  geometryText.textContent = tr('Formen und Texte ziehen. Pfeile an ihren runden Punkten ziehen, ein Doppelklick fügt einen Wegpunkt hinzu.');
  geometryHint.append(geometryText, resetGeometry);
  const connectHint = document.createElement('div');
  connectHint.className = 'review-geometry-hint'; connectHint.hidden = true;
  connectHint.setAttribute('role', 'status');

  const grid = document.createElement('div');
  grid.className = 'review-grid';
  const comparison = document.createElement('section');
  comparison.className = 'review-comparison';
  comparison.setAttribute('aria-label', 'Vorher-Nachher-Vergleich');
  const compareToolbar = document.createElement('div');
  compareToolbar.className = 'review-compare-toolbar';
  const fidelityBadge = document.createElement('output');
  fidelityBadge.className = 'review-fidelity is-pending';
  fidelityBadge.setAttribute('aria-live', 'polite');
  fidelityBadge.textContent = tr('Visuelle Treue …');
  const compareModes = document.createElement('div');
  compareModes.className = 'review-compare-modes';
  compareModes.setAttribute('role', 'group');
  compareModes.setAttribute('aria-label', tr('Vergleichsansicht'));
  const panes = document.createElement('div');
  panes.className = 'review-panes';
  panes.dataset.mode = 'side';
  for (const [mode, text] of [['side', tr('Vergleich')], ['source', tr('Vorlage')], ['result', tr('Ergebnis')], ['overlay', tr('Überlagern')], ['diff', tr('Differenz')]]) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'review-compare-mode';
    button.textContent = text; button.dataset.mode = mode;
    button.setAttribute('aria-pressed', mode === 'side' ? 'true' : 'false');
    button.addEventListener('click', () => {
      panes.dataset.mode = mode;
      for (const other of compareModes.querySelectorAll('button')) {
        other.setAttribute('aria-pressed', other === button ? 'true' : 'false');
      }
    });
    compareModes.appendChild(button);
  }
  const correct = document.createElement('div');
  correct.className = 'review-correct';
  correct.append(geometryItem, connectButton);
  compareToolbar.append(compareModes, fidelityBadge, correct);
  // Arrow keys switch between the comparison modes.
  compareModes.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...compareModes.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus(); buttons[next].click();
  });
  const preview = document.createElement('div');
  preview.className = 'review-preview';
  // Display copy at preview resolution; the overlay uses source coordinates.
  const image = document.createElement('canvas');
  image.width = previewSource.width; image.height = previewSource.height;
  image.getContext('2d').drawImage(previewSource, 0, 0);
  image.setAttribute('role', 'img');
  image.setAttribute('aria-label', tr('Vorlage mit Erkennungskonturen'));
  const sourcePane = document.createElement('figure');
  sourcePane.className = 'review-pane review-pane-source';
  const sourceCaption = document.createElement('figcaption');
  const sourceTitle = document.createElement('strong'); sourceTitle.textContent = tr('Vorlage');
  sourceCaption.append(sourceTitle, legend);
  sourcePane.append(sourceCaption, preview);
  const resultPane = document.createElement('figure');
  resultPane.className = 'review-pane review-pane-result';
  const resultCaption = document.createElement('figcaption');
  const resultStatus = document.createElement('span');
  resultStatus.textContent = tr('Ergebnis wird aufgebaut …');
  const resultTitle = document.createElement('strong'); resultTitle.textContent = tr('Ergebnis');
  resultCaption.append(resultTitle, resultStatus);
  const resultPreview = document.createElement('div');
  resultPreview.className = 'review-preview review-result-preview';
  const resultTarget = document.createElement('div');
  resultTarget.className = 'review-result';
  resultTarget.setAttribute('aria-label', tr('Vorschau des tatsächlich erzeugten Diagramms'));
  resultPreview.appendChild(resultTarget); resultPane.append(resultCaption, resultPreview);
  const diffPane = document.createElement('figure');
  diffPane.className = 'review-pane review-pane-diff';
  const diffCaption = document.createElement('figcaption');
  diffCaption.innerHTML = `<strong>${tr('Differenz')}</strong><span>${tr('Rot: weicht von der Vorlage ab')}</span>`;
  const diffPreview = document.createElement('div');
  diffPreview.className = 'review-preview review-diff-preview';
  const diffTarget = document.createElement('div'); diffTarget.className = 'review-diff';
  diffTarget.textContent = tr('Differenz wird berechnet …');
  diffPreview.appendChild(diffTarget); diffPane.append(diffCaption, diffPreview);
  let list = null;
  let refreshReview = () => {};
  let selectedObject = null;
  // Adding a missing connection: click the source, then the target.
  let connecting = false, connectionSource = null;
  const setConnecting = on => {
    connecting = on; connectionSource = null;
    connectButton.setAttribute('aria-pressed', String(on));
    connectButton.textContent = on ? tr('Ergänzen beenden') : tr('Verbindung ergänzen');
    connectHint.hidden = !on;
    connectHint.textContent = tr('In der Vorlage zuerst die Quelle, dann das Ziel anklicken.');
    preview.classList.toggle('is-connecting', on);
    overlay.querySelectorAll('.is-connection-source').forEach(node => node.classList.remove('is-connection-source'));
  };
  const pickConnectionEnd = shape => {
    const name = String(shape.label || '').replace(/\s+/g, ' ').trim().slice(0, 40) || tr('Form ohne Beschriftung');
    if (!connectionSource || connectionSource === shape) {
      connectionSource = shape;
      overlay.querySelectorAll('.is-connection-source').forEach(node => node.classList.remove('is-connection-source'));
      overlay.querySelectorAll(`[data-object-id="${CSS.escape(shape.id)}"]`).forEach(node => node.classList.add('is-connection-source'));
      connectHint.textContent = tr`Quelle: ${name}. Jetzt das Ziel anklicken.`;
      return;
    }
    const connection = manualConnection(scene, connectionSource, shape, decisions);
    for (const end of [connectionSource, shape]) decisions.get(end.id).enabled = true;
    scene.objects.push(connection);
    for (const hypothesis of scene.hypotheses || []) hypothesis.objectIds.push(connection.id);
    decisions.set(connection.id, { enabled: true });
    // Rebuild the dialog with the new object; all corrections are carried over.
    const state = { ...snapshotState(), dirty: true, connecting: true };
    closeReview();
    showRecognitionReview(canvas, result, { profile, pixelRatio, onRetry, initialState: state });
  };
  connectButton.addEventListener('click', () => {
    if (geometryCheck.checked) { geometryCheck.checked = false; geometryCheck.dispatchEvent(new Event('change')); }
    setConnecting(!connecting);
  });
  const overlay = recognitionOverlay(scene, {
    decisions,
    onSelect: object => {
      if (!list) return;
      selectedObject = object;
      if (connecting && object.role === 'shape') { pickConnectionEnd(object); return; }
      list.querySelectorAll('.review-row.is-selected').forEach(row => row.classList.remove('is-selected'));
      const row = list.querySelector(`[data-object-id="${CSS.escape(object.id)}"]`);
      if (row) {
        row.classList.add('is-selected'); row.scrollIntoView({ block: 'nearest' });
        if (!geometryCheck.checked) row.querySelector('input')?.focus();
      }
    },
    onChange: () => {
      resetGeometry.disabled = overlay.geometryEditCount() === 0;
      refreshReview();
    },
  });
  preview.append(image, overlay);
  panes.append(sourcePane, resultPane, diffPane);
  comparison.append(compareToolbar, geometryHint, connectHint, panes);
  grid.appendChild(comparison);

  const panel = document.createElement('section');
  panel.className = 'review-panel';
  const panelHead = document.createElement('header');
  const panelTitle = document.createElement('strong');
  panelTitle.id = uid('review-objects'); panelTitle.textContent = tr('Erkannte Objekte');
  const panelHint = document.createElement('span'); panelHint.textContent = tr('Sicherheit');
  panelHint.title = tr('Wie sicher Objekt und Text erkannt sind, der schwächere Wert zählt. Unter 62 % gilt ein Objekt als unsicher und steht oben.');
  panelHead.append(panelTitle, panelHint);
  list = document.createElement('div');
  list.className = 'review-list';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-labelledby', panelTitle.id);
  panel.append(panelHead, list);
  grid.appendChild(panel);
  body.appendChild(grid);

  let materialized = { cells: '', ids: new Set(), shapes: 0, texts: 0, edges: 0 };
  let visualFidelity = null;
  let vectorFidelity = null;
  let residualRatio = 0;
  let residualShown = false;
  let renderVersion = 0;
  let renderTimer = 0;
  let reviewReady = false;
  // Preview and comparison show the page; the white page itself is not inserted.
  const page = scene.objects.find(isPlainBackground);
  const renderCells = (cells, width, height) => renderReviewCells(
    (page && decisions.get(page.id)?.enabled === false ? page.xml : '') + cells, frame, width, height);
  const residualFor = (source, rendered) => reviewResidualPatch(scene, decisions, source, rendered);
  // Residual image cell for the diagram, rendered at output density.
  const outputResidualXml = async (baseCells) => {
    const source = scaledCanvas(canvas, Math.round(Math.max(frame.w, frame.h) * RESIDUAL_OUTPUT_DENSITY));
    const rendered = await renderCells(baseCells, source.width, source.height);
    const residual = residualFor(source, rendered);
    if (residual.ratio <= RESIDUAL_MIN_RATIO) return '';
    return residualImageXml(residual.canvas, frame);
  };
  const materializeReview = (cells = reviewedCells(scene, decisions)) => {
    const doc = new DOMParser().parseFromString(`<root>${cells}</root>`, 'application/xml');
    const outputCells = [...doc.querySelectorAll('mxCell')];
    const ids = new Set(outputCells.map(cell => cell.getAttribute('id')));
    const inOutput = role => scene.objects.filter(object => object.role === role && ids.has(object.id)).length;
    const texts = inOutput('text');
    return {
      cells, ids, texts,
      // The page behind the diagram is no shape of its own.
      shapes: outputCells.filter(cell => cell.getAttribute('vertex') === '1').length - texts - inOutput('background'),
      edges: outputCells.filter(cell => cell.getAttribute('edge') === '1').length,
    };
  };
  const updateSummary = () => {
    const selected = scene.objects.filter(object => decisions.get(object.id)?.enabled !== false).length;
    const active = scene.objects.filter(object => materialized.ids.has(object.id)).length;
    const dissolved = scene.objects.filter(object => object.evidence?.reconstruction
      && decisions.get(object.id)?.reconstructionMode === 'lines').length;
    const edited = overlay.geometryEditCount();
    const uncertain = scene.objects.filter(object => shownConfidence(object, decisions.get(object.id)) < UNCERTAIN_BELOW
      && object.role !== 'background' && decisions.get(object.id)?.enabled !== false).length;
    const excluded = selected - active;
    summary.textContent = countText(materialized.shapes, materialized.edges, { texts: materialized.texts, separator: ', ' })
      + (uncertain ? `, ${tr`${uncertain} unsicher`}` : '')
      + (excluded > 0 ? `, ${count(excluded, 'ausgewähltes Objekt nicht im Ergebnis', 'ausgewählte Objekte nicht im Ergebnis')}` : '')
      + (dissolved ? `, ${count(dissolved, 'Rekonstruktion als Linien', 'Rekonstruktionen als Linien')}` : '')
      + (edited ? `, ${count(edited, 'Position angepasst', 'Positionen angepasst')}` : '');
    summary.title = tr`${activeHypothesis.name}. Sicherheit über alle Objekte: ${percent(quality.score)}`;
  };
  const markMaterializedObjects = () => {
    for (const object of scene.objects) {
      const decision = decisions.get(object.id) || {};
      const selected = decision.enabled !== false;
      const included = materialized.ids.has(object.id);
      overlay.querySelectorAll(`[data-object-id="${CSS.escape(object.id)}"]`).forEach(node => {
        node.classList.toggle('is-disabled', !selected);
        node.classList.toggle('is-output-excluded', selected && !included);
      });
      const row = list?.querySelector(`[data-object-id="${CSS.escape(object.id)}"]`);
      if (row) {
        row.classList.toggle('is-disabled', !selected);
        row.classList.toggle('is-output-excluded', selected && !included);
        row.dataset.missing = tr('Fehlt im Ergebnis, weil eine Form abgewählt ist');
        if (selected && !included) row.title = tr('Wird nicht ausgegeben, weil eine benötigte Form deaktiviert ist.');
        else row.removeAttribute('title');
      }
    }
  };
  const renderReviewOutput = async () => {
    if (reviewClosed) return;
    const version = ++renderVersion;
    const stale = () => version !== renderVersion || reviewClosed;
    const baseCells = reviewedCells(scene, decisions);
    residualRatio = 0; residualShown = false; visualFidelity = null; vectorFidelity = null;
    materialized = materializeReview(baseCells);
    markMaterializedObjects(); updateSummary();
    if (!materialized.cells) {
      fidelityBadge.className = 'review-fidelity is-critical';
      fidelityBadge.textContent = tr`Visuelle Treue ${percent(0)}`;
      resultTarget.replaceChildren(); diffTarget.replaceChildren();
      resultStatus.textContent = tr('Keine Objekte zur Übernahme ausgewählt');
      updateSummary(); return;
    }
    resultStatus.textContent = tr('Wird aktualisiert …');
    try {
      const rendered = await renderCells(baseCells, previewSource.width, previewSource.height);
      if (stale()) return;
      vectorFidelity = analyseVisualFidelity(previewSource, rendered.raster);
      visualFidelity = vectorFidelity;
      let shown = rendered.raster;
      let displayed = rendered;
      if (residualCheck.checked) {
        const residual = residualFor(previewSource, rendered);
        residualRatio = residual.ratio;
        if (residualRatio > RESIDUAL_MIN_RATIO) {
          residualShown = true;
          // Same stacking as in the diagram: residual backdrop below the shapes.
          displayed = await renderCells(placeResidualBehind(baseCells, residualImageXml(residual.canvas, frame)),
            previewSource.width, previewSource.height);
          if (stale()) return;
          shown = displayed.raster;
          visualFidelity = analyseVisualFidelity(previewSource, shown);
        }
      }
      const dimensions = visualFidelity.dimensions;
      const displayScore = visualFidelity.score;
      fidelityBadge.className = 'review-fidelity '
        + (displayScore >= 0.82 ? 'is-good' : displayScore >= 0.62 ? 'is-warning' : 'is-critical');
      fidelityBadge.textContent = tr`Visuelle Treue ${percent(displayScore)}`;
      fidelityBadge.title = tr`So nah kommt das sichtbare Ergebnis der Vorlage. Fläche ${percent(dimensions.maskIou)}, Kontur ${percent(dimensions.boundaryF1)}, Verteilung ${percent(dimensions.occupancyGrid)}, Farbe ${percent(dimensions.colorSimilarity)}`
        + (residualShown ? ` (${tr`editierbare Formen allein, ohne Restdetail-Ebene: ${percent(vectorFidelity.score)}`})` : '');
      resultTarget.replaceChildren(...displayed.detached.childNodes);
      diffTarget.replaceChildren(visualDifferenceCanvas(previewSource, shown));
      const residualPercent = (residualRatio * 100).toLocaleString(currentLanguage().locale, { maximumFractionDigits: 1 });
      resultStatus.textContent = residualShown ? tr`mit ${residualPercent} % Restdetails als Bildebene` : tr('So wird es eingefügt');
      markMaterializedObjects();
      updateSummary();
    } catch (error) {
      if (stale()) return;
      resultTarget.textContent = tr('Ergebnisvorschau konnte nicht gerendert werden.');
      resultStatus.textContent = error.message;
      fidelityBadge.className = 'review-fidelity is-critical';
      fidelityBadge.textContent = tr('Visuelle Treue nicht messbar');
    }
  };
  refreshReview = ({ immediate = false } = {}) => {
    if (reviewClosed) return;
    clearTimeout(renderTimer);
    residualRatio = 0; residualShown = false; visualFidelity = null; vectorFidelity = null;
    materialized = materializeReview();
    markMaterializedObjects(); updateSummary();
    fidelityBadge.className = 'review-fidelity is-pending';
    fidelityBadge.textContent = tr('Visuelle Treue …');
    renderTimer = setTimeout(renderReviewOutput, immediate ? 0 : 90);
  };
  residualCheck.addEventListener('change', () => refreshReview({ immediate: true }));
  geometryCheck.addEventListener('change', () => {
    overlay.setEditable(geometryCheck.checked);
    geometryHint.hidden = !geometryCheck.checked;
    preview.classList.toggle('is-editing', geometryCheck.checked);
  });
  resetGeometry.addEventListener('click', () => {
    overlay.resetGeometry(); resetGeometry.disabled = true; refreshReview({ immediate: true });
  });
  const updateObject = (object) => {
    const decision = decisions.get(object.id);
    overlay.querySelectorAll(`[data-object-id="${CSS.escape(object.id)}"]`)
      .forEach(node => node.classList.toggle('is-disabled', decision.enabled === false));
    const row = list.querySelector(`[data-object-id="${CSS.escape(object.id)}"]`);
    if (row) row.classList.toggle('is-disabled', decision.enabled === false);
    overlay.refreshGeometry?.();
    if (reviewReady) refreshReview();
  };
  // Entf removes the selected object from the result, a second press restores it.
  body.addEventListener('keydown', event => {
    if (event.key !== 'Delete' || !selectedObject || event.target.closest('input[type="text"], select, textarea')) return;
    const decision = decisions.get(selectedObject.id);
    if (!decision) return;
    event.preventDefault();
    decision.enabled = decision.enabled === false;
    const box = list.querySelector(`[data-object-id="${CSS.escape(selectedObject.id)}"] input[type="checkbox"]`);
    if (box) box.checked = decision.enabled;
    updateObject(selectedObject);
  });
  const applyHypothesis = (hypothesis) => {
    activeHypothesis = hypothesis;
    const ids = new Set(hypothesis.objectIds);
    for (const object of scene.objects) {
      const decision = decisions.get(object.id);
      const confidence = Number.isFinite(object.confidence) ? object.confidence : 0.5;
      decision.enabled = ids.has(object.id) && !isPlainBackground(object) && (profile !== 'clean' || confidence >= 0.62);
      const row = list.querySelector(`[data-object-id="${CSS.escape(object.id)}"]`);
      if (row) row.querySelector('input[type="checkbox"]').checked = decision.enabled !== false;
      overlay.querySelectorAll(`[data-object-id="${CSS.escape(object.id)}"]`)
        .forEach(node => node.classList.toggle('is-disabled', decision.enabled === false));
      if (row) row.classList.toggle('is-disabled', decision.enabled === false);
    }
    for (const item of hypothesisInputs) item.card.classList.toggle('is-selected', item.hypothesis.id === hypothesis.id);
    if (reviewReady) refreshReview({ immediate: true });
  };

  const repairableShapes = scene.objects.filter(object => object.role === 'shape');
  const terminalLabel = (shape, index) => {
    const label = String(shape.label || '').replace(/\s+/g, ' ').trim();
    return label ? `${label.slice(0, 54)}${label.length > 54 ? '…' : ''}` : `${tr('Form')} ${index + 1}`;
  };

  // What needs a look comes first, then one group per kind of object.
  const uncertain = object => object.role !== 'background' && shownConfidence(object, decisions.get(object.id)) < UNCERTAIN_BELOW;
  const GROUPS = [['check', tr('Bitte prüfen')], ['shape', tr('Formen')], ['edge', tr('Verbindungen')], ['line', tr('Linien')], ['text', tr('Texte')], ['background', tr('Hintergrund')]];
  const groupOf = object => (uncertain(object) ? 'check' : GROUPS.some(([key]) => key === object.role) ? object.role : 'shape');
  // Reading order: top to bottom, left to right; connections follow their source.
  const rowHeight = Math.max(1, scene.source.height * 0.04);
  const position = new Map(scene.objects.filter(object => object.sourceBox).map(object => [object.id,
    Math.round((object.sourceBox.y + Math.min(object.sourceBox.h, rowHeight) / 2) / rowHeight) * 1e5 + object.sourceBox.x]));
  const readingOrder = (a, b) => (position.get(a.sourceId || a.id) ?? 1e12) - (position.get(b.sourceId || b.id) ?? 1e12)
    || (position.get(a.targetId) ?? 0) - (position.get(b.targetId) ?? 0);
  const orderedObjects = [];
  for (const [key, name] of GROUPS) {
    const members = scene.objects.filter(object => groupOf(object) === key).sort(readingOrder);
    if (!members.length) continue;
    const heading = document.createElement('h3');
    heading.className = 'review-group';
    heading.dataset.group = key;
    const count = document.createElement('span'); count.textContent = String(members.length);
    heading.append(name, count);
    if (key === 'check') {
      const hideAll = document.createElement('button');
      hideAll.type = 'button'; hideAll.className = 'btn btn-ghost btn-small review-hide-uncertain';
      hideAll.textContent = tr('Alle abwählen');
      hideAll.title = tr('Alle unsicheren Objekte aus dem Ergebnis nehmen');
      hideAll.addEventListener('click', () => {
        for (const object of members) {
          decisions.get(object.id).enabled = false;
          list.querySelector(`[data-object-id="${CSS.escape(object.id)}"] .review-enabled`).checked = false;
          updateObject(object);
        }
      });
      heading.append(hideAll);
    }
    orderedObjects.push(...members.map((object, index) => ({ object, heading: index ? null : heading })));
  }
  for (const { object, heading } of orderedObjects) {
    if (heading) list.appendChild(heading);
    const decision = decisions.get(object.id);
    const row = document.createElement('div');
    row.className = 'review-row';
    row.dataset.objectId = object.id;
    row.dataset.role = object.role;
    const shortLabel = String(object.label || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const enabled = document.createElement('input');
    enabled.type = 'checkbox'; enabled.className = 'review-enabled'; enabled.checked = decision.enabled !== false;
    enabled.setAttribute('aria-label', shortLabel
      ? tr`${roleLabel(object.role)} „${shortLabel}“ übernehmen` : tr`${roleLabel(object.role)} übernehmen`);
    enabled.addEventListener('change', () => { decision.enabled = enabled.checked; updateObject(object); });
    const confidence = document.createElement('span');
    // The weaker one of object and text counts. Correcting the text settles its doubt.
    const showConfidence = () => {
      const value = shownConfidence(object, decision), own = object.confidence ?? 0;
      confidence.className = 'review-confidence ' + (value >= 0.8 ? 'is-good' : value >= UNCERTAIN_BELOW ? 'is-warning' : 'is-critical');
      confidence.textContent = percent(value);
      confidence.setAttribute('aria-label', tr`Sicherheit ${percent(value)}`);
      confidence.title = value >= 0.8 ? tr('Sicher erkannt')
        : value < own ? tr('Text unsicher gelesen, bitte mit der Vorlage vergleichen')
          : value >= UNCERTAIN_BELOW ? tr('Wahrscheinlich richtig') : tr('Unsicher, bitte mit der Vorlage vergleichen');
      overlay.querySelectorAll(`[data-object-id="${CSS.escape(object.id)}"]`).forEach(node => {
        node.classList.toggle('is-uncertain', value < UNCERTAIN_BELOW);
        if (node.hasAttribute('aria-label')) node.setAttribute('aria-label', overlayObjectLabel(object, decision));
      });
    };
    showConfidence();
    const fields = document.createElement('div');
    fields.className = 'review-row-fields';
    const label = document.createElement('input');
    label.type = 'text'; label.placeholder = tr('Beschriftung');
    // One line here; an unchanged label keeps its line breaks in the diagram.
    label.value = (decision.label !== undefined ? decision.label : object.label || '').replace(/\s*\n\s*/g, ' ');
    label.setAttribute('aria-label', tr`Beschriftung für ${roleLabel(object.role)}`);
    if (object.role === 'background') {
      label.disabled = true; label.placeholder = tr('Fläche hinter dem Diagramm');
    }
    label.addEventListener('input', () => { decision.label = label.value; showConfidence(); refreshReview(); });
    fields.appendChild(label);
    row.append(enabled, fields, confidence);
    if (object.evidence?.reconstruction) {
      decision.reconstructionMode = decision.reconstructionMode || 'container';
      const interpretation = document.createElement('select');
      interpretation.className = 'review-interpretation';
      interpretation.setAttribute('aria-label', tr('Umriss übernehmen als'));
      for (const [value, text] of [['container', tr('Als Bereich')], ['lines', tr('Als Linien')]]) {
        const option = document.createElement('option'); option.value = value; option.textContent = text;
        option.selected = decision.reconstructionMode === value; interpretation.appendChild(option);
      }
      interpretation.title = tr`Aus Linienstücken zusammengesetzt. Sichtbar sind ${percent(object.evidence.reconstruction.visibleCoverage || 0)} des Umrisses.`;
      interpretation.addEventListener('change', () => {
        decision.reconstructionMode = interpretation.value;
        overlay.clearSelection(); overlay.refreshGeometry?.(); refreshReview({ immediate: true });
      });
      fields.appendChild(interpretation);
    }
    if (object.role === 'edge') {
      const repair = document.createElement('div');
      repair.className = 'review-edge-repair';
      const makeTerminalSelect = (key, caption) => {
        const select = document.createElement('select');
        select.id = uid('review-terminal');
        select.className = `review-terminal review-terminal-${key === 'sourceId' ? 'source' : 'target'}`;
        select.setAttribute('aria-label', caption); select.title = caption;
        const open = document.createElement('option'); open.value = ''; open.textContent = tr('Offener Endpunkt');
        select.appendChild(open);
        repairableShapes.forEach((shape, index) => {
          const option = document.createElement('option');
          option.value = shape.id; option.textContent = terminalLabel(shape, index);
          select.appendChild(option);
        });
        const current = Object.prototype.hasOwnProperty.call(decision, key)
          ? decision[key] : object[key];
        select.value = current || '';
        select.addEventListener('change', () => {
          Object.assign(decision, repairConnectorDecision(
            scene, object, decision, { [key]: select.value || null }, decisions,
          ));
          updateObject(object);
        });
        return select;
      };
      const sourceSelect = makeTerminalSelect('sourceId', tr('Quelle'));
      repair.appendChild(sourceSelect);
      const between = document.createElement('span');
      between.className = 'review-between'; between.setAttribute('aria-hidden', 'true'); between.textContent = '→';
      repair.appendChild(between);
      const targetSelect = makeTerminalSelect('targetId', tr('Ziel'));
      repair.appendChild(targetSelect);
      const reverse = document.createElement('button');
      reverse.type = 'button'; reverse.className = 'btn btn-ghost btn-icon review-reverse-edge';
      reverse.title = tr('Richtung tauschen'); reverse.setAttribute('aria-label', tr('Verbindungsrichtung tauschen'));
      reverse.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" '
        + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        + '<path d="M4 8h15"/><path d="m15.5 4.5 3.5 3.5-3.5 3.5"/><path d="M20 16H5"/><path d="m8.5 12.5-3.5 3.5 3.5 3.5"/></svg>';
      reverse.addEventListener('click', () => {
        Object.assign(decision, repairConnectorDecision(scene, object, decision, { reverse: true }, decisions));
        sourceSelect.value = decision.sourceId || ''; targetSelect.value = decision.targetId || '';
        updateObject(object);
      });
      repair.appendChild(reverse);
      row.appendChild(repair);
    }
    if (object.role === 'shape' && ['contour', 'image'].includes(object.shapeType)) {
      const kind = document.createElement('span');
      kind.className = 'review-kind'; kind.textContent = object.shapeType === 'image' ? tr('Symbol') : tr('Freie Form');
      fields.appendChild(kind);
    }
    if (object.role === 'shape' && !['contour', 'image'].includes(object.shapeType)) {
      const select = document.createElement('select');
      select.setAttribute('aria-label', tr('Formtyp'));
      const currentType = decision.shapeType || object.shapeType;
      for (const [value, text] of [['rect', tr('Rechteck')], ['ellipse', tr('Ellipse')], ['rhombus', tr('Raute')], ['cylinder', tr('Zylinder')],
        ['person', tr('Person')], ['cloud', tr('Wolke')], ['hexagon', tr('Sechseck')], ['parallelogram', tr('Parallelogramm')]]) {
        const option = document.createElement('option'); option.value = value; option.textContent = text;
        option.selected = currentType === value; select.appendChild(option);
      }
      select.addEventListener('change', () => {
        decision.shapeType = select.value; refreshReview({ immediate: true });
      });
      fields.appendChild(select);
    }
    row.addEventListener('mouseenter', () => overlay.querySelectorAll(`[data-object-id="${CSS.escape(object.id)}"]`).forEach(node => node.classList.add('is-focused')));
    row.addEventListener('mouseleave', () => overlay.querySelectorAll(`[data-object-id="${CSS.escape(object.id)}"]`).forEach(node => node.classList.remove('is-focused')));
    row.addEventListener('click', event => {
      if (event.target.closest('input, select, button')) return;
      overlay.selectObject(object.id);
    });
    list.appendChild(row);
    updateObject(object);
  }
  for (const item of hypothesisInputs) item.card.classList.toggle('is-selected', item.hypothesis.id === activeHypothesis.id);
  resetGeometry.disabled = overlay.geometryEditCount() === 0;
  // Baseline for "did the user change anything?" (asked before discarding).
  const initialOutput = { cells: reviewedCells(scene, decisions), residual: residualCheck.checked };
  const isDirty = () => !!initialState?.dirty || residualCheck.checked !== initialOutput.residual
    || reviewedCells(scene, decisions) !== initialOutput.cells;
  const snapshotState = () => ({
    decisions: structuredClone(decisions), residual: residualCheck.checked, hypothesisId: activeHypothesis.id,
  });
  lastReview = { canvas, result, profile, pixelRatio, onRetry, state: initialState };
  reviewReady = true;
  refreshReview({ immediate: true });

  let accepting = false;
  const accept = async (close) => {
    if (accepting || reviewClosed) return;
    accepting = true;
    close.setBusy?.(true);
    clearTimeout(renderTimer);
    renderVersion++;
    try {
      const baseCells = reviewedCells(scene, decisions);
      if (!baseCells) {
        setStatus(tr('Keine Objekte ausgewählt. Mindestens ein Objekt aktivieren oder den Dialog abbrechen.'),
          { kind: 'warning', timeout: 6000 });
        refreshReview({ immediate: true });
        return;
      }
      let residualXml = '';
      if (residualCheck.checked) {
        resultStatus.textContent = tr('Restdetails werden in Ausgabeauflösung gesichert …');
        residualXml = await outputResidualXml(baseCells);
      }
      if (reviewClosed) return;
      const counts = materializeReview(baseCells);
      close();
      await insertCellsXml(placeResidualBehind(baseCells, residualXml), null, { timeout: 9000, sticky: true });
      setStatus(tr`Übernommen: ${countText(counts.shapes, counts.edges, { texts: counts.texts })} als Gruppe. Rückgängig mit ${shortcutLabel('Mod+Z')}.`
        + (residualXml ? tr(' Restdetails liegen als gesperrte Bildebene hinter den Formen.') : ''),
      { kind: 'success', timeout: 9000, sticky: true });
    } catch (error) {
      console.error(error);
      setStatus(tr`Übernahme fehlgeschlagen: ${plainMessage(error)}`, { kind: 'error' });
    } finally {
      accepting = false;
      if (!reviewClosed) close.setBusy?.(false);
    }
  };
  const actions = [
    residualItem,
    { label: tr('Geprüfte Objekte übernehmen'), kind: 'primary', onClick: accept },
    { label: tr('Als Bild einfügen'), onClick: async (close) => { close(); await insertImageCanvas(canvas, pixelRatio); } },
  ];
  if (onRetry) actions.push({ label: tr('Erneut auswählen'), onClick: (close) => { close(); onRetry(); } });
  // No onClick: "Abbrechen" goes through confirmClose like Esc.
  actions.push({ label: tr('Abbrechen'), kind: 'ghost' });
  const closeReview = showModal({
    title: tr('Erkennung prüfen und korrigieren'), body, actions, className: 'modal-review',
    // Corrections are valuable: a stray backdrop click never closes, Esc and
    // "Abbrechen" ask first when something was changed.
    closeOnBackdrop: false,
    initialFocus: 'dialog',
    confirmClose: async () => {
      if (!isDirty()) return true;
      const discard = await confirmDialog({
        title: tr('Korrekturen verwerfen?'),
        body: tr('Im Prüf-Dialog wurden Objekte, Beschriftungen oder Positionen geändert. Beim Schließen gehen diese Änderungen verloren.'),
        confirmLabel: tr('Verwerfen'), cancelLabel: tr('Weiter prüfen'),
      });
      if (discard) discarded = true;
      return discard;
    },
    onClose: () => {
      reviewClosed = true;
      clearTimeout(renderTimer);
      renderVersion++;
      // Keep the corrections for "Letzte Prüfung wieder öffnen" unless the
      // user explicitly discarded them.
      if (!discarded) lastReview = { canvas, result, profile, pixelRatio, onRetry, state: snapshotState() };
      updateReopenReviewButton();
    },
  });
  closeReview.dialog.dataset.review = 'recognition';
  // Title, counts and help share one line.
  const heading = closeReview.dialog.querySelector('h2');
  const head = document.createElement('div');
  head.className = 'review-head';
  heading.replaceWith(head);
  head.append(heading, summary, helpLink(tr('So liest Dromedraft Bilder')));
  // Wide pictures stand above each other, tall ones side by side: whichever
  // shows them larger.
  const arrange = () => {
    const width = panes.clientWidth, height = panes.clientHeight, w = previewSource.width, h = previewSource.height;
    if (!width || !height) return;
    const beside = Math.min(width / 2 / w, height / h), stacked = Math.min(width / w, height / 2 / h);
    panes.dataset.arrange = stacked > beside ? 'stacked' : 'beside';
  };
  const arranger = new ResizeObserver(arrange);
  arranger.observe(panes); arrange();
  if (initialState?.connecting) setConnecting(true);
  return closeReview;
}

/** "6 Formen, 1 Verbindung, 2 Texte"; texts are left out when there are none. */
function countText(shapes, edges, { texts = 0, separator = ', ' } = {}) {
  return [count(shapes, 'Form', 'Formen'), count(edges, 'Verbindung', 'Verbindungen'),
    ...(texts ? [count(texts, 'Text', 'Texte')] : [])].join(separator);
}

/** Link to the chapter of the manual that explains the recognition. */
function helpLink(text) {
  const link = document.createElement('a');
  link.className = 'help-link';
  link.href = `${currentLanguage().manual}#erkennung`; link.target = '_blank'; link.rel = 'noopener';
  link.textContent = text;
  return link;
}

// The steps of a recognition as the progress dialog shows them. `until` is
// the progress value at which a step is finished.
const RECOGNITION_STEPS = [
  { until: 0.25, title: msg('Bild vorbereiten'), text: msg('Rahmen, Raster und Hintergrund trennen') },
  { until: 0.6, title: msg('Texte lesen'), text: msg('Beschriftungen in Deutsch und Englisch'), ocr: true },
  { until: 0.86, title: msg('Formen finden'), text: msg('Kästen, Bereiche, Symbole und ihre Farben') },
  { until: 0.94, title: msg('Verbindungen verfolgen'), text: msg('Linien von Form zu Form, mit Richtung') },
  { until: 1, title: msg('Ergebnis bewerten'), text: msg('Sicherheit je Objekt berechnen') },
];

function recognitionProgress(withOcr) {
  const element = document.createElement('div');
  const bar = document.createElement('progress'); bar.max = 1; bar.value = 0;
  bar.setAttribute('aria-label', tr('Fortschritt der Bilderkennung'));
  const list = document.createElement('ol'); list.className = 'progress-steps';
  const steps = RECOGNITION_STEPS.filter(step => withOcr || !step.ocr);
  const items = steps.map((step) => {
    const item = document.createElement('li');
    const title = document.createElement('strong'); title.textContent = tr(step.title);
    const text = document.createElement('span'); text.textContent = tr(step.text);
    item.append(title, text); list.appendChild(item);
    return item;
  });
  element.append(bar, list);
  const update = (value) => {
    bar.value = value;
    const current = steps.findIndex(step => value < step.until);
    items.forEach((item, index) => {
      item.dataset.state = current < 0 || index < current ? 'done' : index === current ? 'active' : 'open';
      if (index === current) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
    });
  };
  update(0);
  return { element, update };
}

// One image analysis at a time: parallel runs would interleave in the shared
// OCR worker. Start buttons are disabled while a run is active.
let analysisBusy = false;

function setAnalysisBusy(on) {
  analysisBusy = on;
  for (const id of ['#btn-capture', '#btn-demo', '#btn-recrop', '#btn-reopen-review']) {
    const button = $(id);
    if (!button) continue;
    if (on) {
      if (!button.disabled) { button.disabled = true; button.dataset.analysisDisabled = '1'; }
    } else if (button.dataset.analysisDisabled) {
      button.disabled = false; delete button.dataset.analysisDisabled;
    }
  }
}

function analysisAlreadyRunning() {
  if (!analysisBusy) return false;
  setStatus(tr('Es läuft bereits eine Analyse. Bitte warten, bis sie abgeschlossen ist, oder sie abbrechen.'),
    { kind: 'warning', timeout: 5000 });
  return true;
}

export async function detectShapesFromCanvas(canvas, useOcr, pixelRatio = 1, { profile = 'faithful', onRetry = null } = {}) {
  if (analysisAlreadyRunning()) return;
  const controller = new AbortController();
  const withOcr = useOcr && ocrAvailable();
  const progress = recognitionProgress(withOcr);
  let finished = false;
  const closeProgress = showModal({
    title: tr('Bild wird analysiert'), body: progress.element, className: 'modal-progress',
    // A stray click next to the dialog must not abort a long analysis; Esc does.
    closeOnBackdrop: false,
    actions: [{ label: tr('Analyse abbrechen'), kind: 'ghost', onClick: (close) => { controller.abort(); close(); } }],
    onClose: () => { if (!finished) controller.abort(); },
  });
  // After the dialog has noted the focus: a disabled button loses it.
  setAnalysisBusy(true);
  setStatus(tr('Bild wird analysiert …'), { spin: true });
  try {
    const origin = await nextOrigin();
    const result = await imageToShapes(canvas, {
      ocr: withOcr ? recognize : null,
      origin, pixelRatio, profile, signal: controller.signal,
      onProgress: ({ value }) => progress.update(value),
    });
    lastRecognitionResult = result;
    finished = true;
    setAnalysisBusy(false);
    closeProgress();
    setStatus(tr('Analyse abgeschlossen. Ergebnis vor dem Einfügen prüfen.'), { timeout: 5000 });
    showRecognitionReview(canvas, result, { profile, pixelRatio, onRetry });
  } catch (err) {
    finished = true;
    setAnalysisBusy(false);
    closeProgress();
    if (err?.name === 'AbortError') {
      setStatus(tr('Analyse abgebrochen.'), { timeout: 4000 });
      return;
    }
    console.error(err);
    setStatus(tr`Formerkennung: ${plainMessage(err)}`, { kind: 'error' });
  }
}

/** Reopen the last review with its latest decisions. */
function reopenLastReview() {
  if (!lastReview || analysisAlreadyRunning()) return;
  if (document.querySelector('[data-review="recognition"]')) return; // already open
  const { canvas, result, profile, pixelRatio, onRetry, state } = lastReview;
  showRecognitionReview(canvas, result, { profile, pixelRatio, onRetry, initialState: state });
}

async function replaceDiagramNow(xml, label) {
  try {
    const normalized = await normalizeToMxFile(xml);
    diagram.load(normalized);
    persistDiagram(normalized);
    setStatus(label || tr('Diagramm geladen.'), { timeout: 4000 });
  } catch (err) {
    setStatus(tr`Laden fehlgeschlagen: ${plainMessage(err)}`, { kind: 'error' });
  }
}

function replaceDiagram(xml, label) {
  return enqueueMutation(() => replaceDiagramNow(xml, label));
}

async function importDiagramXml(xml, name, contents = '') {
  const taken = contents ? tr`${name} übernommen: ${contents}.` : tr`${name} übernommen.`;
  // The emptiness check and the replace form one queued step, so two
  // imports into an empty diagram cannot both "replace" it.
  const replaced = await enqueueMutation(async () => {
    if (!(await isEmptyDiagram(diagram.currentXml || emptyMxFile()))) return false;
    await replaceDiagramNow(xml, taken);
    return true;
  });
  if (replaced) return;
  showModal({
    title: tr('Diagramm übernehmen'),
    body: contents
      ? tr`${name} (${contents}) unter dem aktuellen Diagramm einfügen oder es ersetzen?`
      : tr`${name} unter dem aktuellen Diagramm einfügen oder es ersetzen?`,
    actions: [
      {
        label: tr('Einfügen'), kind: 'primary', onClick: async (close) => {
          close();
          try {
            const cells = await cellsFromMxFile(xml);
            await insertCellsXml(cells,
              contents
              ? tr`${name} unter dem Diagramm eingefügt: ${contents}.` : tr`${name} unter dem Diagramm eingefügt.`, { placeBelow: true });
          } catch (err) {
            setStatus(tr`Einfügen fehlgeschlagen: ${plainMessage(err)}`, { kind: 'error' });
          }
        },
      },
      { label: tr('Ersetzen'), onClick: async (close) => { close(); await replaceDiagram(xml, taken); } },
      { label: tr('Abbrechen'), kind: 'ghost' },
    ],
  });
}

// ---------------------------------------------------------------------------
// Image action dialog (used by capture, paste and file drop)
// ---------------------------------------------------------------------------

export function showImageActions(canvas, {
  embeddedXml = null, structuredSvg = null,
  sourceLabel = tr('Aufnahme'), sourceFrame = null, pixelRatio = 1,
} = {}) {
  const body = document.createElement('div');
  const thumbWrap = document.createElement('div');
  thumbWrap.className = 'thumb';
  const thumb = document.createElement('canvas');
  const ts = Math.min(1, 460 / canvas.width, 220 / canvas.height);
  const tdpr = Math.max(1, window.devicePixelRatio || 1);
  const tw = Math.max(1, Math.round(canvas.width * ts));
  const th = Math.max(1, Math.round(canvas.height * ts));
  thumb.width = tw * tdpr;
  thumb.height = th * tdpr;
  // Upper limits only: the canvas shrinks in proportion in small windows.
  thumb.style.setProperty('--thumb-w', tw + 'px');
  thumb.style.setProperty('--thumb-h', th + 'px');
  thumb.setAttribute('role', 'img');
  thumb.setAttribute('aria-label', tr('Vorschau des Ausschnitts'));
  const tctx = thumb.getContext('2d');
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  thumbWrap.appendChild(thumb);
  body.appendChild(thumbWrap);

  if (structuredSvg?.cells) {
    const note = document.createElement('p'); note.className = 'muted';
    note.textContent = tr`SVG-Struktur erkannt: ${structuredSvg.stats.shapes} Formen, ${structuredSvg.stats.edges} Linien/Verbindungen und ${structuredSvg.stats.texts} Texte (${Math.round(structuredSvg.stats.coverage * 100)} % der grafischen Elemente direkt lesbar).`;
    body.appendChild(note);
  }

  // Both settings only affect "In Formen umwandeln" and stay next to it.
  const settings = document.createElement('div');
  settings.className = 'takeover-settings';
  let ocrCheck = null;
  if (ocrAvailable()) {
    const lbl = document.createElement('label');
    lbl.className = 'check';
    ocrCheck = document.createElement('input');
    ocrCheck.type = 'checkbox';
    ocrCheck.checked = true;
    lbl.appendChild(ocrCheck);
    lbl.appendChild(document.createTextNode(tr(' Texte automatisch erkennen (OCR)')));
    settings.appendChild(lbl);
  }

  const profileField = document.createElement('label');
  profileField.className = 'select-field';
  profileField.appendChild(document.createTextNode(tr('Übernahmeprofil')));
  const profileSelect = document.createElement('select');
  for (const [value, label] of [
    ['faithful', tr('Strukturtreu: alle erkannten Objekte prüfen')],
    ['clean', tr('Bereinigt: unsichere Objekte zunächst ausblenden')],
  ]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label;
    profileSelect.appendChild(option);
  }
  profileField.appendChild(profileSelect);
  settings.appendChild(profileField);

  const actions = [];
  const choices = [];
  if (embeddedXml) {
    actions.push({
      label: tr('Original-Diagramm übernehmen'), kind: 'primary',
      onClick: async (close) => { close(); await importDiagramXml(embeddedXml, sourceLabel); },
    });
  }
  if (!embeddedXml && structuredSvg?.cells) {
    actions.push({
      label: tr('SVG-Struktur direkt übernehmen'), kind: 'primary',
      onClick: async (close) => {
        close();
        try {
          const xml = await appendCells(emptyMxFile(), structuredSvg.cells);
          await importDiagramXml(xml, sourceLabel, countText(structuredSvg.stats.shapes ?? 0, structuredSvg.stats.edges ?? 0));
        } catch (error) {
          console.error(error);
          setStatus(tr`SVG-Struktur konnte nicht übernommen werden: ${plainMessage(error)}`, { kind: 'error' });
        }
      },
    });
  }
  const directSource = !!(embeddedXml || structuredSvg?.cells);
  const convert = {
    label: tr('In Formen umwandeln'), kind: 'primary', icon: 'shapes', hint: tr('Bild analysieren und prüfen'),
    onClick: async (close) => {
      const useOcr = !!(ocrCheck && ocrCheck.checked);
      const profile = profileSelect.value;
      const retry = async () => {
        if (sourceFrame) {
          const cropped = await cropImage(sourceFrame);
          if (cropped) showImageActions(cropped, {
            embeddedXml, structuredSvg: null, sourceLabel, sourceFrame, pixelRatio,
          });
        } else {
          showImageActions(canvas, { embeddedXml, structuredSvg, sourceLabel, sourceFrame, pixelRatio });
        }
      };
      if (analysisAlreadyRunning()) return;
      close();
      await detectShapesFromCanvas(canvas, useOcr, pixelRatio, { profile, onRetry: retry });
    },
  };
  if (directSource) choices.push(convert);
  else { body.appendChild(settings); actions.push(convert); }
  choices.push({
    label: tr('Als Bild einfügen'), icon: 'image', hint: tr('Ausschnitt bleibt unverändert'),
    onClick: async (close) => { close(); await insertImageCanvas(canvas, pixelRatio); },
  });
  if (ocrAvailable()) {
    choices.push({
      label: tr('Als formatierten Text einfügen'), icon: 'text', hint: tr('Position, Größe und Farbe bleiben'),
      onClick: async (close) => {
        if (analysisAlreadyRunning()) return;
        close();
        setAnalysisBusy(true);
        setStatus(tr('Lese Text (OCR)…'), { spin: true });
        try {
          const origin = await nextOrigin();
          const { cells, stats } = await imageToShapes(canvas, { ocr: recognize, origin, mode: 'text', pixelRatio });
          setAnalysisBusy(false);
          await insertCellsXml(cells,
            count(stats.texts, 'Textblock mit Position, Größe und Farbe eingefügt (als Gruppe).',
                'Textblöcke mit Position, Größe und Farbe eingefügt (als Gruppe).'));
        } catch (err) {
          setStatus(tr`Texterkennung: ${plainMessage(err)}`, { kind: 'error' });
        } finally {
          setAnalysisBusy(false);
        }
      },
    });
    choices.push({
      label: tr('Text ins Textfeld'), icon: 'field', hint: tr('Unformatiert weiterbearbeiten'),
      onClick: async (close) => {
        if (analysisAlreadyRunning()) return;
        close();
        setAnalysisBusy(true);
        setStatus(tr('Lese Text (OCR)…'), { spin: true });
        try {
          const text = await recognizeText(canvas);
          if (!text.trim()) { setStatus(tr('Kein Text erkannt.'), { kind: 'warning', timeout: 5000 }); return; }
          $('#text-input').value = text;
          setStatus(tr('Text übernommen. Im Textfeld prüfen und „Diagramm erzeugen“ wählen.'), { timeout: 6000 });
        } catch (err) {
          setStatus(tr`OCR fehlgeschlagen: ${plainMessage(err)}`, { kind: 'error' });
        } finally {
          setAnalysisBusy(false);
        }
      },
    });
  }
  actions.push({ group: tr('Oder anders übernehmen'), actions: choices });
  if (directSource) {
    settings.classList.add('is-secondary');
    settings.setAttribute('role', 'group');
    settings.setAttribute('aria-label', tr('Einstellungen für „In Formen umwandeln“'));
    const note = document.createElement('p');
    note.className = 'choices-title';
    note.textContent = tr('Einstellungen für „In Formen umwandeln“');
    settings.prepend(note);
    actions.push(settings);
  }
  const footer = document.createElement('div');
  footer.className = 'takeover-footer';
  const footerButton = (label, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.textContent = label;
    button.addEventListener('click', onClick);
    footer.appendChild(button);
  };
  if (sourceFrame) {
    // The dialog stays open below the crop view, so cancelling the crop
    // returns to the current selection and settings.
    footerButton(tr('Anderen Ausschnitt wählen'), async () => {
      const cropped = await cropImage(sourceFrame);
      if (!cropped) return;
      close();
      showImageActions(cropped, { embeddedXml, sourceLabel, sourceFrame, pixelRatio });
    });
  }
  footerButton(tr('Abbrechen'), () => close.requestClose('action'));
  actions.push(footer);

  const title = embeddedXml
    ? tr`${sourceLabel}: eingebettetes draw.io-Diagramm gefunden`
    : tr`${sourceLabel} übernehmen als …`;
  const close = showModal({ title, body, actions, className: 'modal-takeover' });
}

// ---------------------------------------------------------------------------
// Incoming files / blobs
// ---------------------------------------------------------------------------

// Input limits: files are checked before they are read into memory, and
// decoded images are capped so recognition and canvas stay within the
// browser's memory and canvas limits.
const MAX_IMPORT_BYTES = 150 * 1024 * 1024;
const MAX_IMAGE_EDGE = 8192;
const MAX_IMAGE_PIXELS = 40e6;
const MAX_DECODE_PIXELS = 256e6; // beyond this even decoding is refused

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(tr('Bild konnte nicht gelesen werden.')));
    img.src = src;
  });
}

function formatMegabytes(bytes) {
  return (bytes / (1024 * 1024)).toLocaleString(currentLanguage().locale, { useGrouping: false, maximumFractionDigits: bytes >= 10 * 1024 * 1024 ? 0 : 1 });
}

function canvasFromImage(source, width, height) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const context = c.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);
  return c;
}

/** Raster/SVG data URI → canvas, capped to MAX_IMAGE_EDGE / MAX_IMAGE_PIXELS. */
async function canvasFromDataUri(dataUri) {
  const img = await loadImage(dataUri);
  const fit = fitImageSize(img.naturalWidth || img.width || 400, img.naturalHeight || img.height || 300,
    { maxEdge: MAX_IMAGE_EDGE, maxPixels: MAX_IMAGE_PIXELS });
  return canvasFromImage(img, fit.width, fit.height);
}

/**
 * Image blob → canvas. Oversized images are decoded straight to the target
 * size with createImageBitmap(resize…), so no full-size canvas is created.
 */
async function canvasFromImageBlob(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const width = img.naturalWidth || img.width, height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error(tr('Bild konnte nicht gelesen werden.'));
    if (width * height > MAX_DECODE_PIXELS) {
      throw new Error(tr`Das Bild ist mit ${width} × ${height} Pixeln zu groß. Bitte verkleinert oder als Ausschnitt einfügen.`);
    }
    const fit = fitImageSize(width, height, { maxEdge: MAX_IMAGE_EDGE, maxPixels: MAX_IMAGE_PIXELS });
    if (fit.scale < 1 && typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob, {
          resizeWidth: fit.width, resizeHeight: fit.height, resizeQuality: 'high',
        });
        const canvas = canvasFromImage(bitmap, fit.width, fit.height);
        bitmap.close?.();
        return { canvas, scaled: true, width, height };
      } catch { /* fall back to the scaled draw below */ }
    }
    return { canvas: canvasFromImage(img, fit.width, fit.height), scaled: fit.scale < 1, width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function handleIncomingBlob(blob, name = '') {
  const lower = (name || blob.name || '').toLowerCase();
  const type = blob.type || '';
  if (blob.size > MAX_IMPORT_BYTES) {
    setStatus(tr`Die Datei ist mit ${formatMegabytes(blob.size)} MB zu groß. Importiert werden Dateien bis ${formatMegabytes(MAX_IMPORT_BYTES)} MB.`, { kind: 'error' });
    return;
  }
  try {
    if (lower.endsWith('.drawio') || lower.endsWith('.xml') || type === 'application/xml' || type === 'text/xml') {
      const text = await blob.text();
      await importDiagramXml(text, name || tr('Datei'));
      return;
    }
    if (lower.endsWith('.svg') || type === 'image/svg+xml') {
      const text = await blob.text();
      const embedded = extractXmlFromSvg(text);
      let structured = null;
      if (!embedded) {
        try {
          const candidate = await svgToDiagram(text);
          if (candidate.cells && candidate.stats.coverage >= 0.45) structured = candidate;
        } catch (error) {
          console.warn('Structured SVG import not possible, raster analysis is still available:', error);
        }
      }
      const dataUri = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(text)));
      let canvas = null;
      try { canvas = await canvasFromDataUri(dataUri); } catch { /* svg without size */ }
      if (canvas) showImageActions(canvas, {
        embeddedXml: embedded, structuredSvg: structured, sourceLabel: name || 'SVG',
      });
      else if (embedded) await importDiagramXml(embedded, name || 'SVG');
      else if (structured) {
        const xml = await appendCells(emptyMxFile(), structured.cells);
        await importDiagramXml(xml, name || 'SVG', countText(structured.stats.shapes ?? 0, structured.stats.edges ?? 0));
      }
      else setStatus(tr('SVG konnte nicht gerendert werden.'), { kind: 'error' });
      return;
    }
    if (lower.endsWith('.pptx')
        || type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
      setStatus(tr('PowerPoint wird gelesen …'), { spin: true });
      const structured = await pptxToDiagram(await blob.arrayBuffer());
      if (!structured.cells || structured.stats.coverage < 0.3) {
        throw new Error(tr('In der Präsentation wurde nicht genug direkt lesbare Folienstruktur gefunden.'));
      }
      const xml = await appendCells(emptyMxFile(), structured.cells);
      const { slides, shapes, edges } = structured.stats;
      await importDiagramXml(xml, name || 'PowerPoint', `${count(slides, 'Folie', 'Folien')}, ${countText(shapes, edges)}`);
      return;
    }
    if (lower.endsWith('.pdf') || type === 'application/pdf') {
      setStatus(tr('PDF wird gelesen …'), { spin: true });
      const structured = await pdfToDiagram(await blob.arrayBuffer());
      if (!structured.cells || structured.stats.coverage < 0.3) {
        throw new Error(tr('Die PDF-Struktur ist nicht direkt lesbar. Bitte die Seite öffnen und über „Fenster / Tab aufnehmen“ übernehmen.'));
      }
      const xml = await appendCells(emptyMxFile(), structured.cells);
      const { pages, shapes, edges } = structured.stats;
      await importDiagramXml(xml, name || 'PDF', `${count(pages, 'Seite', 'Seiten')}, ${countText(shapes, edges)}`);
      return;
    }
    if (lower.endsWith('.html') || lower.endsWith('.htm') || type === 'text/html') {
      setStatus(tr('HTML wird gelesen …'), { spin: true });
      const structured = await htmlToDiagram(await blob.text());
      if (!structured.cells) throw new Error(tr('Im HTML-Dokument wurde keine sichtbare Struktur gefunden.'));
      const xml = await appendCells(emptyMxFile(), structured.cells);
      await importDiagramXml(xml, name || 'HTML', countText(structured.stats.shapes, structured.stats.edges));
      return;
    }
    if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/.test(lower)) {
      let embedded = null;
      if (type === 'image/png' || lower.endsWith('.png')) {
        embedded = await extractXmlFromPng(await blob.arrayBuffer());
      }
      const { canvas, scaled, width, height } = await canvasFromImageBlob(blob);
      window.__dromedraftDiagnostics.imageImport = {
        width, height, canvasWidth: canvas.width, canvasHeight: canvas.height,
      };
      if (scaled) {
        setStatus(tr`Großes Bild (${width} × ${height} Pixel) auf ${canvas.width} × ${canvas.height} Pixel verkleinert.`,
          { timeout: 6000 });
      }
      showImageActions(canvas, { embeddedXml: embedded, sourceLabel: name || tr('Bild'), sourceFrame: canvas });
      return;
    }
    if (lower.endsWith('.txt') || lower.endsWith('.md') || type.startsWith('text/')) {
      $('#text-input').value = await blob.text();
      setStatus(tr('Text übernommen. Unten „Diagramm erzeugen“ wählen.'), { timeout: 6000 });
      return;
    }
    setStatus(tr`Dateityp wird nicht unterstützt: ${name || type || tr('unbekannt')}`, { timeout: 6000, kind: 'warning' });
  } catch (err) {
    console.error(err);
    setStatus(tr`Import fehlgeschlagen: ${plainMessage(err)}`, { kind: 'error' });
  }
}

// ---------------------------------------------------------------------------
// UI wiring
// ---------------------------------------------------------------------------

let lastCapture = null; // last full capture frame, reusable without a new picker

// Capture picker and crop overlay run at most once at a time.
let captureBusy = false;

function captureAlreadyRunning() {
  if (!captureBusy) return false;
  setStatus(tr('Eine Aufnahme ist bereits geöffnet. Bitte zuerst abschließen oder abbrechen.'),
    { kind: 'warning', timeout: 5000 });
  return true;
}

$('#btn-capture').addEventListener('click', async () => {
  if (captureAlreadyRunning() || analysisAlreadyRunning()) return;
  captureBusy = true;
  $('#btn-capture').setAttribute('aria-busy', 'true');
  try {
    setStatus(tr('Tab, Fenster oder Bildschirm im Browser-Dialog wählen …'), { spin: true });
    const frame = await captureScreenFrame();
    setStatus('');
    lastCapture = frame;
    $('#btn-recrop').hidden = false;
    const cropped = await cropImage(frame);
    captureBusy = false;
    // Captured pixels count as they are: tab, window and screen capture follow
    // window.devicePixelRatio differently, and a capture must give the same
    // result as the same picture from a file.
    if (cropped) showImageActions(cropped, { sourceLabel: tr('Aufnahme'), sourceFrame: frame, pixelRatio: 1 });
  } catch (err) {
    if (err?.name === 'NotReadableError' || /by system/i.test(err?.message || '')) {
      setStatus(tr('Der Browser konnte die Aufnahme nicht starten. Unter macOS braucht er die Berechtigung „Bildschirmaufnahme“.'), { kind: 'error' });
    } else if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      setStatus(tr('Aufnahme abgebrochen.'), { timeout: 3000 });
    } else {
      console.error(err);
      setStatus(tr`Aufnahme fehlgeschlagen: ${plainMessage(err)}`, { kind: 'error' });
    }
  } finally {
    captureBusy = false;
    $('#btn-capture').removeAttribute('aria-busy');
  }
});

$('#btn-recrop').addEventListener('click', async () => {
  if (!lastCapture || captureAlreadyRunning() || analysisAlreadyRunning()) return;
  captureBusy = true;
  try {
    const cropped = await cropImage(lastCapture);
    captureBusy = false;
    if (cropped) showImageActions(cropped, { sourceLabel: tr('Aufnahme'), sourceFrame: lastCapture, pixelRatio: 1 });
  } finally {
    captureBusy = false;
  }
});

$('#btn-reopen-review')?.addEventListener('click', reopenLastReview);

// Built-in example, drawn locally: works identically on file:// and offline,
// and leads straight into the review so the first success needs no own material.
// Built-in example: a small web shop with a region, services and a database.
const DEMO_SIZE = { w: 1200, h: 560 };
const DEMO_FONT = '600 22px system-ui, sans-serif';
const DEMO_NODES = [
  { text: 'Browser', x: 50, y: 244, w: 190, h: 84, fill: '#dbe9f8', stroke: '#4a7ab5' },
  { text: msg('API-Gateway'), x: 400, y: 244, w: 190, h: 84, fill: '#d9ecd9', stroke: '#5b9a57' },
  { text: msg('Katalog'), x: 650, y: 112, w: 190, h: 84, fill: '#fdebcf', stroke: '#cf8f1f' },
  { text: msg('Bestellungen'), x: 650, y: 376, w: 190, h: 84, fill: '#fdebcf', stroke: '#cf8f1f' },
  { text: msg('Datenbank'), x: 900, y: 230, w: 190, h: 112, fill: '#e6dcf1', stroke: '#8560ab', cylinder: true },
];

function demoDiagramCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = DEMO_SIZE.w; canvas.height = DEMO_SIZE.h;
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff'; context.fillRect(0, 0, DEMO_SIZE.w, DEMO_SIZE.h);
  // Region
  context.fillStyle = '#f5f7fa'; context.strokeStyle = '#8a97a8'; context.lineWidth = 2;
  context.beginPath(); context.roundRect(340, 40, 810, 480, 12); context.fill(); context.stroke();
  context.fillStyle = '#3a4657'; context.font = '600 20px system-ui, sans-serif';
  context.textAlign = 'left'; context.textBaseline = 'middle';
  context.fillText(tr('Webshop'), 362, 68);
  // Connections: the last segment ends in an arrow head
  context.lineWidth = 2.5; context.strokeStyle = '#3a4657';
  const arrow = (...points) => {
    const [x, y] = points.at(-1), [px, py] = points.at(-2);
    const angle = Math.atan2(y - py, x - px), at = (along, across) => [
      x + Math.cos(angle) * along - Math.sin(angle) * across, y + Math.sin(angle) * along + Math.cos(angle) * across];
    context.beginPath();
    for (const point of [...points.slice(0, -1), at(-12, 0)]) context.lineTo(...point);
    context.stroke();
    context.beginPath(); context.moveTo(x, y); context.lineTo(...at(-15, 7)); context.lineTo(...at(-15, -7));
    context.closePath(); context.fill();
  };
  arrow([240, 286], [400, 286]);
  arrow([495, 244], [495, 154], [650, 154]);
  arrow([495, 328], [495, 418], [650, 418]);
  arrow([840, 154], [995, 154], [995, 230]);
  arrow([840, 418], [995, 418], [995, 342]);
  context.font = '18px system-ui, sans-serif'; context.textAlign = 'center';
  context.fillText('HTTPS', 290, 266);
  // Shapes
  for (const node of DEMO_NODES) {
    const { x, y, w, h } = node;
    context.fillStyle = node.fill; context.strokeStyle = node.stroke; context.lineWidth = 2.5;
    context.beginPath();
    if (node.cylinder) {
      context.ellipse(x + w / 2, y + 14, w / 2, 14, 0, Math.PI, 0);
      context.lineTo(x + w, y + h - 14);
      context.ellipse(x + w / 2, y + h - 14, w / 2, 14, 0, 0, Math.PI);
      context.closePath(); context.fill(); context.stroke();
      context.beginPath(); context.ellipse(x + w / 2, y + 14, w / 2, 14, 0, 0, Math.PI); context.stroke();
    } else {
      context.roundRect(x, y, w, h, 10); context.fill(); context.stroke();
    }
    context.fillStyle = '#1f2733'; context.font = DEMO_FONT; context.textAlign = 'center';
    context.fillText(tr(node.text), x + w / 2, y + h / 2 + (node.cylinder ? 10 : 0));
  }
  return canvas;
}

$('#btn-demo').addEventListener('click', () => {
  if (captureAlreadyRunning()) return;
  detectShapesFromCanvas(demoDiagramCanvas(), ocrAvailable(), 1, { profile: 'faithful' });
});

// ---------------------------------------------------------------------------
// Workflow (FLOW): text panel, document file, notices, handover, preview
// tools and keyboard shortcuts.
// ---------------------------------------------------------------------------

const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform || '');

/** 'Mod+Shift+S' → '⌘⇧S' (macOS) or 'Strg+Umschalt+S' ('Ctrl+Shift+S'). */
function shortcutLabel(combo) {
  const mac = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Enter: '↩' };
  const other = { Mod: tr('Strg'), Shift: tr('Umschalt'), Alt: 'Alt', Enter: 'Enter' };
  const parts = combo.split('+');
  return IS_MAC ? parts.map(part => mac[part] || part).join('') : parts.map(part => other[part] || part).join('+');
}

function ariaShortcut(combo) {
  const names = { Mod: IS_MAC ? 'Meta' : 'Control', Shift: 'Shift', Alt: 'Alt', Enter: 'Enter' };
  return combo.split('+').map(part => names[part] || part).join('+');
}

// One source for every list of openable formats (picker, input, info card).
const IMPORT_FORMATS = [
  { mime: 'application/xml', ext: ['.drawio', '.xml'] },
  { mime: 'image/png', ext: ['.png'] },
  { mime: 'image/jpeg', ext: ['.jpg', '.jpeg'] },
  { mime: 'image/gif', ext: ['.gif'] },
  { mime: 'image/webp', ext: ['.webp'] },
  { mime: 'image/svg+xml', ext: ['.svg'] },
  { mime: 'application/pdf', ext: ['.pdf'] },
  { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: ['.pptx'] },
  { mime: 'text/html', ext: ['.html', '.htm'] },
  { mime: 'text/plain', ext: ['.txt'] },
  { mime: 'text/markdown', ext: ['.md'] },
];
const FORMAT_ALIASES = new Set(['.jpeg', '.htm']);
const DISPLAY_FORMATS = IMPORT_FORMATS.flatMap(format => format.ext).filter(ext => !FORMAT_ALIASES.has(ext));
const drawioFileTypes = () => [{ description: tr('draw.io-Diagramm'), accept: { 'application/xml': ['.drawio', '.xml'] } }];

function isDiagramFileName(name) {
  return /\.(drawio|xml)$/i.test(name || '');
}

// --- Notices (handover to draw.io) -----------------------------------------

let noticeTimer = 0;

let openNotice = null;

/** `text` and the labels of the actions are German; the notice follows the language. */
function showNotice(text, { id = 'general', actions = [], timeout = 0 } = {}) {
  const box = $('#flow-notice');
  if (!box) return;
  clearTimeout(noticeTimer);
  openNotice = [text, { id, actions, timeout }];
  box.dataset.noticeId = id;
  box.querySelector('.flow-notice-text').textContent = tr(text);
  box.querySelector('.flow-notice-actions').replaceChildren(...actions.map(action => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ' + (action.kind === 'primary' ? 'btn-primary' : 'btn-ghost');
    button.textContent = tr(action.label);
    button.addEventListener('click', () => {
      hideNotice(id);
      if (action.onClick) action.onClick();
    });
    return button;
  }));
  box.hidden = false;
  if (timeout) noticeTimer = setTimeout(() => hideNotice(id), timeout);
}

function hideNotice(id = null) {
  const box = $('#flow-notice');
  if (!box || box.hidden || (id && box.dataset.noticeId !== id)) return;
  clearTimeout(noticeTimer);
  box.hidden = true;
  openNotice = null;
}

onLanguageChange(() => { if (openNotice) showNotice(...openNotice); });

$('#flow-notice .flow-notice-close')?.addEventListener('click', () => hideNotice());

// --- Start and handover to draw.io -----------------------------------------

function onDiagramReady() {
  viewHistory.reset(diagram.currentXml || null);
  diagramView().requestFit();
  refreshView();
  updateViewTools();
}

function offerFileInstead(reason) {
  setStatus('');
  showNotice(HANDOVER_FAILED[reason], {
    id: 'drawio',
    actions: [{ label: msg('Als Datei speichern'), kind: 'primary', onClick: () => saveFromHost(false) }],
  });
}

const HANDOVER_FAILED = {
  blocked: msg('Der Browser hat das neue Fenster blockiert. Pop-ups für diese Seite erlauben oder das Diagramm als Datei speichern und in draw.io öffnen.'),
  closed: msg('Die Verbindung zum draw.io-Fenster ist abgebrochen. Das Diagramm lässt sich als Datei speichern und in draw.io öffnen.'),
  timeout: msg('draw.io hat nicht geantwortet. Das Diagramm lässt sich als Datei speichern und in draw.io öffnen.'),
  offline: msg('Ohne Netzverbindung lässt sich draw.io im Browser nicht öffnen. Die gespeicherte Datei öffnet auch draw.io Desktop.'),
};

/** Hand the current diagram over to draw.io in a new tab. */
async function openInDrawio({ base = drawioUrl } = {}) {
  if (!base) return 'disabled';
  hideNotice('drawio');
  const xml = diagram.currentXml || emptyMxFile();
  // No await before the window opens: it needs the click.
  if (!xmlHasContent(xml)) {
    setStatus(tr('Das Diagramm ist leer.'), { kind: 'warning', timeout: 5000 });
    return 'empty';
  }
  if (navigator.onLine === false && !isLoopback(base)) {
    offerFileInstead('offline');
    return 'offline';
  }
  const pending = sendToDrawio(xml, { base });
  setStatus(tr('draw.io wird geöffnet …'), { spin: true });
  const result = await pending;
  if (result === 'sent') setStatus(tr('Diagramm an draw.io übergeben. Dort speichern, um Änderungen zu behalten.'), { timeout: 8000, kind: 'success' });
  else offerFileInstead(result);
  return result;
}

// Any cell beyond the two structural root cells, or a compressed page.
function xmlHasContent(xml) {
  return (xml.match(/<mxCell\b/g) || []).length > 2 || !/<mxGraphModel\b/.test(xml);
}

function isLoopback(url) {
  return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);
}

$('#btn-drawio').addEventListener('click', () => openInDrawio());

// --- Document file: name, dirty state, open, save --------------------------

function renderDocumentName() {
  const box = $('#doc-name');
  if (!box) return;
  const name = flowState.fileName;
  box.hidden = !name;
  box.classList.toggle('is-dirty', !!name && flowState.dirty);
  $('#doc-name-text').textContent = name;
  box.title = name && flowState.dirty ? tr`${name}: ungespeicherte Änderungen` : name;
  document.title = name ? `${name} | Dromedraft` : 'Dromedraft';
}

/** Remember (or forget with null) the file the diagram belongs to. */
function setDocumentFile(name, { handle = null } = {}) {
  fileHandle = handle;
  flowState.fileName = name || '';
  flowState.dirty = false;
  renderDocumentName();
}

function markDirty() {
  if (flowState.dirty) return;
  flowState.dirty = true;
  renderDocumentName();
}

// A just-opened .drawio shows up as a 'loaded' diagram with the same cell
// ids (directly when the diagram was empty, or after "Ersetzen").
async function adoptOpenedFile() {
  const pending = flowState.pendingOpen;
  if (!pending) return;
  if (Date.now() - pending.at > 10 * 60 * 1000) { flowState.pendingOpen = null; return; }
  const fingerprint = await diagramFingerprint(diagram.currentXml || '');
  if (flowState.pendingOpen !== pending || fingerprint !== pending.fingerprint) return;
  flowState.pendingOpen = null;
  setDocumentFile(pending.name, { handle: pending.handle });
}

async function openFiles(files, handles = []) {
  flowState.pendingOpen = null;
  if (files.length === 1 && isDiagramFileName(files[0].name)) {
    try {
      const fingerprint = await diagramFingerprint(await files[0].text());
      if (fingerprint !== null) {
        flowState.pendingOpen = { handle: handles[0] || null, name: files[0].name, fingerprint, at: Date.now() };
      }
    } catch { /* unreadable: the import below reports it */ }
  }
  for (const file of files) await handleIncomingBlob(file, file.name);
}

async function openFromDisk() {
  if (!window.showOpenFilePicker) { $('#file-input').click(); return; }
  let handles;
  try {
    handles = await window.showOpenFilePicker({
      multiple: true,
      types: [{
        description: tr('Diagramme, Bilder und Dokumente'),
        accept: Object.fromEntries(IMPORT_FORMATS.map(format => [format.mime, format.ext])),
      }],
    });
  } catch (err) {
    if (err?.name !== 'AbortError') $('#file-input').click();
    return;
  }
  let files;
  try {
    files = await Promise.all(handles.map(handle => handle.getFile()));
  } catch (err) {
    // Moved, deleted or no longer readable since it was picked.
    setStatus(tr`Datei konnte nicht gelesen werden: ${plainMessage(err)}`, { kind: 'error' });
    return;
  }
  await openFiles(files, handles);
}

// Handles from the open picker start read-only; asking needs a user gesture.
async function ensureWritable(handle) {
  if (!handle.queryPermission) return true;
  const options = { mode: 'readwrite' };
  if (await handle.queryPermission(options) === 'granted') return true;
  return (await handle.requestPermission(options)) === 'granted';
}

/**
 * Save into the remembered file, or ask for one (first save, "Speichern
 * unter"). Without the File System Access API the file is downloaded.
 * Returns { ok, name?, cancelled?, needsGesture? }.
 */
async function saveToDisk({ saveAs = false, xml = null, download = false } = {}) {
  if (window.showSaveFilePicker && !download) {
    let handle = saveAs ? null : fileHandle;
    try {
      // Picker and permission prompt come first: both need the gesture.
      if (!handle) {
        handle = await window.showSaveFilePicker({
          suggestedName: flowState.fileName || `${tr('diagramm')}.drawio`, types: drawioFileTypes(),
        });
      }
      if (!(await ensureWritable(handle))) {
        setStatus(tr`Keine Schreibberechtigung für ${handle.name}. Mit Umschalt-Klick auf „Speichern“ unter neuem Namen sichern.`,
          { kind: 'warning' });
        return { ok: false };
      }
      const data = xml || diagram.currentXml || emptyMxFile();
      const writable = await handle.createWritable();
      await writable.write(new Blob([data], { type: 'application/xml' }));
      await writable.close();
      flowState.pendingOpen = null;
      setDocumentFile(handle.name, { handle });
      hideNotice('save');
      setStatus(tr`Gespeichert: ${handle.name}`, { timeout: 4000, kind: 'success' });
      return { ok: true, name: handle.name };
    } catch (err) {
      if (err?.name === 'AbortError') return { ok: false, cancelled: true };
      if (err?.name === 'SecurityError') return { ok: false, needsGesture: true };
      console.warn('Saving to the file failed, using a download instead.', err);
      if (handle === fileHandle) fileHandle = null;
    }
  }
  const name = flowState.fileName || `${tr('diagramm')}.drawio`;
  const data = xml || diagram.currentXml || emptyMxFile();
  const url = URL.createObjectURL(new Blob([data], { type: 'application/xml' }));
  triggerDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  setDocumentFile(name);
  setStatus(tr`Als Download gespeichert (${name}).`, { timeout: 4000, kind: 'success' });
  return { ok: true, name };
}

async function saveFromHost(saveAs) {
  let result = await saveToDisk({ saveAs });
  // The click was a gesture, so a SecurityError means the picker is not
  // allowed here at all (e.g. embedded page): fall back to a download.
  if (result.needsGesture) result = await saveToDisk({ download: true });
  return result;
}

$('#btn-save').addEventListener('click', (ev) => saveFromHost(ev.shiftKey));
$('#btn-open').addEventListener('click', () => openFromDisk());
$('#file-input').accept = IMPORT_FORMATS.flatMap(format => format.ext).join(',');
$('#file-input').addEventListener('change', async (ev) => {
  const files = Array.from(ev.target.files || []);
  ev.target.value = '';
  await openFiles(files);
});

$('#btn-new').addEventListener('click', () => {
  showModal({
    title: tr('Neues Diagramm'),
    body: flowState.fileName && flowState.dirty
      ? tr`Aktuelles Diagramm verwerfen und leer beginnen? Ungespeicherte Änderungen an ${flowState.fileName} gehen verloren.`
      : tr('Aktuelles Diagramm verwerfen und leer beginnen? Nicht gespeicherte Inhalte gehen verloren.'),
    actions: [
      {
        label: tr('Neu beginnen'), kind: 'primary', onClick: (close) => {
          close();
          flowState.pendingOpen = null;
          flowState.lastText = null;
          flowState.insertions = [];
          setDocumentFile(null);
          enqueueMutation(() => {
            diagram.load(emptyMxFile());
            return documentStore.clear();
          });
          updateTextReplaceOption();
          setStatus(tr('Neues Diagramm.'), { timeout: 3000 });
        },
      },
      { label: tr('Abbrechen'), kind: 'ghost' },
    ],
  });
});

diagram.addEventListener('loaded', () => {
  // A replaced document (open, replace, new) starts a new undo history: undo
  // must never bring back another document's content while this one's name
  // and file handle are shown.
  viewHistory.reset(diagram.currentXml || null);
  diagramView().requestFit();
  updateViewTools();
  adoptOpenedFile();
});
diagram.addEventListener('change', () => {
  if (!flowState.historyMuted) viewHistory.push(diagram.currentXml);
  markDirty();
  updateTextReplaceOption();
  updateViewTools();
});

// --- Insertions: zoom to the result, removal, text replacement --------

function xmlHasIds(xml, ids) {
  return !!xml && ids.length > 0 && ids.every(id => xml.includes(`id="${id}"`));
}

function lastExistingInsertion(xml = diagram.currentXml) {
  for (let index = flowState.insertions.length - 1; index >= 0; index--) {
    if (xmlHasIds(xml, flowState.insertions[index].ids)) return flowState.insertions[index];
  }
  return null;
}

diagram.addEventListener('inserted', (event) => {
  const { cells = '', bounds = null } = event.detail || {};
  const ids = topLevelIds(cells);
  if (ids.length) {
    flowState.insertions.push({ ids, bounds });
    if (flowState.insertions.length > 30) flowState.insertions.shift();
  }
  if (flowState.expectText && cells.includes(`id="${flowState.expectText}"`)) {
    flowState.lastText = { ids };
    flowState.expectText = null;
  }
  // Focus the new group once its render lands (or right away).
  if (bounds && flowState.viewRendering) diagramView().requestFocus(bounds, 40);
  else if (bounds) diagramView().focus(bounds, 40);
  updateTextReplaceOption();
  updateViewTools();
});

// --- View tools: undo/redo, remove last insertion, zoom --------------------

function diagramView() {
  if (!viewport) {
    viewport = createViewport($('#view-canvas'), {
      onChange: (state) => {
        const level = $('#view-zoom-level');
        if (level) level.textContent = state ? percent(state.percent / 100) : '';
      },
    });
  }
  return viewport;
}

function updateViewTools() {
  const undo = $('#btn-view-undo');
  if (!undo) return;
  undo.disabled = !viewHistory.canUndo;
  $('#btn-view-redo').disabled = !viewHistory.canRedo;
  $('#btn-view-remove').disabled = !lastExistingInsertion();
}

function stepHistory(direction) {
  return enqueueMutation(async () => {
    const xml = direction === 'undo' ? viewHistory.undo() : viewHistory.redo();
    if (xml == null) { updateViewTools(); return false; }
    flowState.historyMuted = true;
    try { diagram.update(xml); } finally { flowState.historyMuted = false; }
    setStatus(direction === 'undo' ? tr('Rückgängig gemacht.') : tr('Wiederhergestellt.'), { timeout: 2000, minor: true });
    updateViewTools();
    return true;
  });
}

function removeLastInsertion() {
  return enqueueMutation(async () => {
    const xml = diagram.currentXml || emptyMxFile();
    const record = lastExistingInsertion(xml);
    if (!record) { setStatus(tr('Keine Einfügung zum Entfernen gefunden.'), { timeout: 3000 }); updateViewTools(); return false; }
    const { xml: next, removed } = await removeCells(xml, record.ids);
    if (!removed) return false;
    diagram.update(next); // recorded by the history: undo brings it back
    diagramView().fit();
    setStatus(tr`Letzte Einfügung entfernt (${count(removed, 'Element', 'Elemente')}). Rückgängig mit ${shortcutLabel('Mod+Z')}.`, { timeout: 5000 });
    return true;
  });
}

$('#btn-view-undo').addEventListener('click', () => stepHistory('undo'));
$('#btn-view-redo').addEventListener('click', () => stepHistory('redo'));
$('#btn-view-remove').addEventListener('click', () => removeLastInsertion());
$('#btn-view-zoom-in').addEventListener('click', () => diagramView().zoomBy(1.25));
$('#btn-view-zoom-out').addEventListener('click', () => diagramView().zoomBy(0.8));
$('#btn-view-fit').addEventListener('click', () => diagramView().fit());

// --- Text panel: live feedback, examples, restore, replace -----------------

const TEXT_EXAMPLES = [
  {
    id: 'pfeile', title: msg('Pfeilnotation'), hint: msg('A -> B: Beschriftung'),
    text: msg('Browser -> API-Gateway: HTTPS\nAPI-Gateway -> Auth-Service: prüft Token\nAPI-Gateway -> Bestell-Service\nBestell-Service -> Datenbank: SQL'),
  },
  {
    id: 'mermaid', title: msg('Mermaid-Flowchart'), hint: msg('flowchart LR, A --> B'),
    text: msg('flowchart LR\n  A[Antrag eingegangen] --> B{Vollständig?}\n  B -->|ja| C[Fachliche Prüfung]\n  B -->|nein| D[Rückfrage]\n  D --> A\n  C --> E([Bescheid])'),
  },
  {
    id: 'c4', title: msg('C4-Modell'), hint: msg('Person(…), System(…), Rel(…)'),
    text: msg('C4Context\nPerson(kunde, "Kunde", "Bestellt online")\nSystem(shop, "Webshop", "Nimmt Bestellungen an")\nSystem_Ext(zahlung, "Zahlungsdienst", "Externer Anbieter")\nRel(kunde, shop, "Bestellt über", "HTTPS")\nRel(shop, zahlung, "Autorisiert Zahlung", "REST")'),
  },
  {
    id: 'tabelle', title: msg('Kantenliste aus Tabelle'), hint: msg('Quelle;Ziel;Beschriftung'),
    text: msg('Quelle;Ziel;Beschriftung\nBrowser;API-Gateway;HTTPS\nAPI-Gateway;Auth-Service;prüft Token\nAPI-Gateway;Bestell-Service;REST\nBestell-Service;Datenbank;SQL'),
  },
  {
    id: 'gliederung', title: msg('Gliederung'), hint: msg('Einrückung ergibt die Ebene'),
    text: msg('Plattform\n  Frontend\n    Web-App\n    Mobile-App\n  Backend\n    API\n    Datenbank'),
  },
  {
    id: 'schritte', title: msg('Schrittliste'), hint: msg('ein Schritt je Zeile'),
    text: msg('1. Antrag stellen\n2. Unterlagen prüfen\n3. Entscheidung treffen\n4. Bescheid versenden'),
  },
];

let textFeedbackTimer = 0;
const textValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');

function scheduleTextFeedback() {
  clearTimeout(textFeedbackTimer);
  textFeedbackTimer = setTimeout(renderTextFeedback, 150);
}

function renderTextFeedback() {
  clearTimeout(textFeedbackTimer);
  const line = $('#text-feedback');
  if (!line) return;
  const info = describeText(textValue.get.call($('#text-input')));
  line.replaceChildren();
  delete line.dataset.state;
  if (info.mode === 'leer' && !info.error) { line.hidden = true; return; }
  line.hidden = false;
  const summary = document.createElement('span');
  summary.className = 'text-feedback-summary';
  if (info.error) {
    line.dataset.state = 'error';
    summary.textContent = info.error;
  } else if (info.mode === 'notiz') {
    line.dataset.state = 'warning';
    summary.textContent = tr('Keine Struktur erkannt: wird als Notiz eingefügt. Beispiele unter „Schreibweisen“.');
  } else {
    if (info.warnings.length) line.dataset.state = 'warning';
    const parts = [tr`Erkannt: ${info.modeLabel}`, count(info.nodes, 'Form', 'Formen'), count(info.edges, 'Verbindung', 'Verbindungen')];
    if (info.containers) parts.push(count(info.containers, 'Rahmen', 'Rahmen'));
    summary.textContent = parts.join(', ');
  }
  line.appendChild(summary);
  const warnings = info.error ? [] : info.warnings;
  if (warnings.length) {
    const list = document.createElement('ul');
    for (const warning of warnings.slice(0, 3)) {
      const item = document.createElement('li');
      item.textContent = warning;
      list.appendChild(item);
    }
    if (warnings.length > 3) {
      const more = document.createElement('li');
      more.textContent = count(warnings.length - 3, 'weiterer Hinweis', 'weitere Hinweise');
      list.appendChild(more);
    }
    line.appendChild(list);
  }
}

function offerTextRestore(previous) {
  flowState.textRestore = previous;
  $('#text-restore').hidden = false;
}

function clearTextRestore() {
  flowState.textRestore = null;
  $('#text-restore').hidden = true;
}

// Programmatic writes (paste elsewhere, OCR, file import, examples) keep the
// previous text restorable and refresh the live feedback.
(() => {
  const input = $('#text-input');
  Object.defineProperty(input, 'value', {
    configurable: true,
    get() { return textValue.get.call(this); },
    set(next) {
      const previous = textValue.get.call(this);
      const value = String(next ?? '');
      textValue.set.call(this, value);
      if (previous.trim() && previous !== value) offerTextRestore(previous);
      scheduleTextFeedback();
    },
  });
  input.addEventListener('input', scheduleTextFeedback);
  $('#btn-text-restore').addEventListener('click', () => {
    if (flowState.textRestore == null) return;
    textValue.set.call(input, flowState.textRestore);
    clearTextRestore();
    renderTextFeedback();
    input.focus();
    setStatus(tr('Vorheriger Text wiederhergestellt.'), { timeout: 2500 });
  });
  const listExamples = () => $('#text-examples-list').replaceChildren(...TEXT_EXAMPLES.map(example => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-example';
    button.dataset.example = example.id;
    const title = document.createElement('strong');
    title.textContent = tr(example.title);
    const hint = document.createElement('code');
    hint.textContent = tr(example.hint);
    button.append(title, hint);
    button.addEventListener('click', () => {
      input.value = tr(example.text);
      input.focus();
      setStatus(tr`Beispiel „${tr(example.title)}“ im Textfeld. Mit ${shortcutLabel('Mod+Enter')} erzeugen.`, { timeout: 4000 });
    });
    return button;
  }));
  listExamples();
  onLanguageChange(() => { listExamples(); renderTextFeedback(); });
  renderTextFeedback();
})();

function updateTextReplaceOption() {
  const row = $('#text-replace-row');
  if (!row) return;
  const available = !!flowState.lastText && xmlHasIds(diagram.currentXml, flowState.lastText.ids);
  row.hidden = !available;
}

// Replace the previous text diagram in one mutation (one undo
// step), placed where that group currently is.
function replaceTextInsertion(text, previous) {
  return enqueueMutation(async () => {
    const current = diagram.currentXml || emptyMxFile();
    if (!(await hasCells(current, previous.ids))) return null;
    const box = await cellGeometry(current, previous.ids[0]);
    const { cells, stats } = textToCells(text, box ? { x: box.x, y: box.y } : await nextOrigin());
    // text2diagram may already return one group; do not nest it again.
    const payload = topLevelIds(cells).length > 1 ? groupCells(cells) : cells;
    const { xml: without } = await removeCells(current, previous.ids);
    const merged = await appendCells(without, payload);
    flowState.expectText = null;
    flowState.lastText = { ids: topLevelIds(payload) };
    diagram.update(merged);
    diagram.dispatchEvent(new CustomEvent('inserted', { detail: { cells: payload, bounds: cellsBounds(payload) } }));
    persistDiagram(merged);
    return stats;
  });
}

function textResultMessage(stats, replaced) {
  const warnings = stats.warnings?.length || 0;
  const mode = stats.modeLabel || stats.mode, contents = countText(stats.nodes, stats.edges);
  return (replaced ? tr`Vorherige Texteinfügung ersetzt (${mode}): ${contents}.` : tr`Diagramm erzeugt (${mode}): ${contents}.`)
    + (warnings ? ` ${count(warnings, 'Hinweis unter dem Textfeld.', 'Hinweise unter dem Textfeld.')}` : '');
}

async function generateFromText() {
  const input = $('#text-input');
  const text = input.value;
  if (!text.trim()) {
    setStatus(tr('Bitte zuerst Text eingeben oder einfügen.'), { timeout: 4000, kind: 'warning' });
    input.focus();
    return;
  }
  const replace = !$('#text-replace-row').hidden && $('#text-replace').checked && flowState.lastText;
  try {
    clearTextRestore();
    if (replace) {
      const stats = await replaceTextInsertion(text, flowState.lastText);
      if (stats) {
        setStatus(textResultMessage(stats, true), { timeout: 6000, kind: stats.warnings?.length ? 'warning' : 'success' });
        return;
      }
    }
    const origin = await nextOrigin();
    const { cells, stats } = textToCells(text, origin);
    flowState.expectText = /\sid="([^"]+)"/.exec(cells)?.[1] || null;
    await insertCellsXml(cells, textResultMessage(stats, false), {
      timeout: 6000, sticky: !!stats.warnings?.length, group: topLevelIds(cells).length > 1,
    });
  } catch (err) {
    flowState.expectText = null;
    setStatus(tr`Text-Umwandlung: ${plainMessage(err)}`, { kind: 'error' });
  }
}

$('#btn-text').addEventListener('click', () => generateFromText());

// --- Keyboard shortcuts ----------------------------------------------------

function isEditableTarget(target) {
  return !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

// A dialog or the crop overlay is open: it owns keyboard, paste and drop.
function modalLayerOpen() {
  return !!document.querySelector('[aria-modal="true"]');
}

function handleShortcut(ev) {
  if (ev.defaultPrevented || ev.isComposing) return;
  const mod = IS_MAC ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
  const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  const saveKey = mod && !ev.altKey && key === 's';
  const openKey = mod && !ev.altKey && !ev.shiftKey && key === 'o';
  // These never reach the browser's own "save page" / "open file" dialogs,
  // also not while they rest (key repeat, open dialog or crop overlay).
  if (saveKey || openKey) ev.preventDefault();
  if (ev.repeat && !/^[zy]$/i.test(ev.key)) return; // only undo/redo may auto-repeat
  // Dialogs and the crop overlay own the keyboard while open.
  if (modalLayerOpen()) return;
  if (saveKey) { saveFromHost(ev.shiftKey); return; }
  if (openKey) { openFromDisk(); return; }
  if (mod && !ev.altKey && !ev.shiftKey && key === 'Enter' && ev.target === $('#text-input')) {
    ev.preventDefault();
    generateFromText();
    return;
  }
  // Alt+Shift+F: code-based, so macOS option characters do not interfere.
  if (ev.altKey && ev.shiftKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyF' && !isEditableTarget(ev.target)) {
    ev.preventDefault();
    $('#btn-capture').click();
    return;
  }
  if (mod && !ev.altKey && !isEditableTarget(ev.target)) {
    const redo = (key === 'z' && ev.shiftKey) || (!IS_MAC && key === 'y' && !ev.shiftKey);
    if (key === 'z' && !ev.shiftKey) { ev.preventDefault(); stepHistory('undo'); return; }
    if (redo) { ev.preventDefault(); stepHistory('redo'); }
  }
}

window.addEventListener('keydown', handleShortcut);

// Titles and aria-keyshortcuts show the platform's keys.
function describeControls() {
  const describe = (selector, title, combos = []) => {
    const element = $(selector);
    if (!element) return;
    element.title = title;
    if (combos.length) element.setAttribute('aria-keyshortcuts', combos.map(ariaShortcut).join(' '));
  };
  describe('#btn-open', tr`Datei öffnen (${shortcutLabel('Mod+O')}). Formate: ${DISPLAY_FORMATS.join(', ')}`, ['Mod+O']);
  describe('#btn-save', tr`Als .drawio-Datei speichern (${shortcutLabel('Mod+S')}). Speichern unter: Umschalt-Klick oder ${shortcutLabel('Mod+Shift+S')}`, ['Mod+S', 'Mod+Shift+S']);
  describe('#btn-capture', tr`Tab, Fenster oder Bildschirm als Standbild aufnehmen (${shortcutLabel('Alt+Shift+F')})`, ['Alt+Shift+F']);
  $('#paste-key').textContent = shortcutLabel('Mod+V');
  describe('#btn-text', tr`Diagramm aus dem Text erzeugen (${shortcutLabel('Mod+Enter')})`, ['Mod+Enter']);
  describe('#btn-view-undo', tr`Rückgängig (${shortcutLabel('Mod+Z')})`, ['Mod+Z']);
  describe('#btn-view-redo', IS_MAC ? tr`Wiederholen (${shortcutLabel('Mod+Shift+Z')})` : tr`Wiederholen (${shortcutLabel('Mod+Shift+Z')} oder Strg+Y)`,
    IS_MAC ? ['Mod+Shift+Z'] : ['Mod+Shift+Z', 'Mod+Y']);
  renderDocumentName();
  updateViewTools();
}
describeControls();
onLanguageChange(describeControls);

$('#format-list').replaceChildren(...DISPLAY_FORMATS.flatMap((ext, index) => {
  const code = document.createElement('code');
  code.textContent = ext;
  return index ? [document.createTextNode(' '), code] : [code];
}));

// ---------------------------------------------------------------------------
// Export: PNG/SVG with the diagram embedded, clipboard image and draw.io data.
// All exports use the local SVG renderer and work offline.
// ---------------------------------------------------------------------------

function exportBaseName() {
  const name = flowState.fileName || fileHandle?.name || '';
  return name.replace(/\.(drawio|xml)$/i, '') || tr('diagramm');
}

async function localDiagramExport(xml, format) {
  const host = document.createElement('div');
  const { svg, viewBox } = await renderDiagram(xml, host, null, { ariaLabel: tr('Diagramm') });
  if (!(viewBox.w > 0 && viewBox.h > 0)) throw emptyDiagramError();
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', String(Math.ceil(viewBox.w)));
  svg.setAttribute('height', String(Math.ceil(viewBox.h)));
  if (format === 'svg') {
    // draw.io convention: the uncompressed mxfile in the root "content"
    // attribute keeps the vector file re-importable as a diagram.
    svg.setAttribute('content', await normalizeToMxFile(xml));
    return new Blob(['<?xml version="1.0" encoding="UTF-8"?>\n', new XMLSerializer().serializeToString(svg)],
      { type: 'image/svg+xml' });
  }
  // 2x raster for crisp slides, capped so huge diagrams stay within canvas limits.
  const scale = Math.max(0.25, Math.min(2, 8000 / Math.max(viewBox.w, viewBox.h)));
  const canvas = await rasterizeSvg(svg, Math.round(viewBox.w * scale), Math.round(viewBox.h * scale));
  const png = canvas.convertToBlob
    ? await canvas.convertToBlob({ type: 'image/png' })
    : await new Promise((resolve, reject) => canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error(tr('PNG konnte nicht erzeugt werden.'))), 'image/png'));
  return new Blob([embedXmlInPng(await png.arrayBuffer(), await normalizeToMxFile(xml))], { type: 'image/png' });
}

function emptyDiagramError() {
  const error = new Error(tr('Das Diagramm ist leer.'));
  error.code = 'empty-diagram';
  return error;
}

async function diagramExportBlob(format) {
  const xml = diagram.currentXml || emptyMxFile();
  if (await isEmptyDiagram(xml)) throw emptyDiagramError();
  return localDiagramExport(xml, format);
}

async function runExport(kind) {
  const labels = { png: 'PNG', svg: 'SVG', 'copy-png': tr('Bild'), 'copy-xml': tr('draw.io-Daten') };
  setStatus(tr`${labels[kind]} wird erstellt …`, { spin: true });
  try {
    if (kind === 'copy-xml') {
      const xml = diagram.currentXml || emptyMxFile();
      if (await isEmptyDiagram(xml)) throw emptyDiagramError();
      await navigator.clipboard.writeText(await firstModelXml(xml));
      setStatus(tr`draw.io-Daten kopiert. In draw.io oder Confluence mit ${shortcutLabel('Mod+V')} einfügen.`, { timeout: 6000 });
    } else if (kind === 'copy-png') {
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        throw new Error(tr('Dieser Browser kann keine Bilder in die Zwischenablage legen. Bitte als PNG exportieren.'));
      }
      // Passing the pending blob keeps the click's user activation for the write.
      const pending = diagramExportBlob('png').then(blob => new Blob([blob], { type: 'image/png' }));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pending })]);
      setStatus(tr`Bild kopiert. In Folien, Chat oder Wiki mit ${shortcutLabel('Mod+V')} einfügen.`, { timeout: 6000 });
    } else {
      const blob = await diagramExportBlob(kind);
      const url = URL.createObjectURL(blob);
      triggerDownload(url, `${exportBaseName()}.${kind}`);
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      setStatus(tr`${labels[kind]} exportiert. Die Datei enthält das Diagramm und bleibt importierbar.`, { timeout: 6000 });
    }
  } catch (err) {
    // An empty diagram is a hint; every other failure is an error.
    setStatus(`${labels[kind]}: ${plainMessage(err)}`, err?.code === 'empty-diagram'
      ? { kind: 'warning', timeout: 6000 } : { kind: 'error' });
  }
}

/** Menu button pattern: click or arrow keys open, choose(item) runs the entry. */
function menuButton(button, menu, choose) {
  const items = () => [...menu.querySelectorAll('[role^="menuitem"]')];
  const close = ({ focus = false } = {}) => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (focus) button.focus();
  };
  const open = ({ last = false } = {}) => {
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const list = items();
    (last ? list[list.length - 1] : list[0])?.focus();
  };
  button.addEventListener('click', () => (menu.hidden ? open() : close()));
  // Arrow keys open the menu on the first or last item.
  button.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open({ last: event.key === 'ArrowUp' });
  });
  menu.addEventListener('click', event => {
    const item = event.target.closest('[role^="menuitem"]');
    if (!item) return;
    close({ focus: true });
    choose(item);
  });
  menu.addEventListener('keydown', event => {
    const list = items();
    const index = list.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); close({ focus: true }); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); list[(index + 1) % list.length].focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); list[(index - 1 + list.length) % list.length].focus(); }
    else if (event.key === 'Home') { event.preventDefault(); list[0].focus(); }
    else if (event.key === 'End') { event.preventDefault(); list[list.length - 1].focus(); }
    else if (event.key === 'Tab') close();
  });
  document.addEventListener('pointerdown', event => {
    if (event.target.closest('.menu-wrap') !== button.closest('.menu-wrap')) close();
  });
  window.addEventListener('blur', () => close());
}

menuButton($('#btn-export'), $('#export-menu'), item => runExport(item.dataset.export));

// ---------------------------------------------------------------------------
// Language: German is the original, the choice is kept for the next visit.
// ---------------------------------------------------------------------------

{
  const button = $('#btn-language'), menu = $('#language-menu');
  const show = () => {
    const { name, short } = currentLanguage();
    button.querySelector('.language-current').textContent = short;
    button.setAttribute('aria-label', tr`Sprache wählen, aktuell ${name}`);
    button.title = tr('Sprache wählen');
    for (const item of menu.children) item.setAttribute('aria-checked', String(item.lang === currentLanguage().code));
  };
  menu.append(...LANGUAGES.map(({ code, name }) => {
    const item = document.createElement('button');
    item.type = 'button'; item.lang = code; item.tabIndex = -1; item.textContent = name;
    item.setAttribute('role', 'menuitemradio');
    return item;
  }));
  menuButton(button, menu, ({ lang }) => {
    writeSetting(LANGUAGE_SETTING, lang);
    if (query.has('lang')) { // the address must not override the choice
      const url = new URL(location.href);
      url.searchParams.delete('lang');
      history.replaceState(history.state, '', url);
    }
    if (setLanguage(lang)) setStatus(''); // an older message would stay in the other language
  });
  show();
  onLanguageChange(() => { show(); applyTheme(currentTheme()); refreshView(); });
}

// ---------------------------------------------------------------------------
// Theme (light/dark): the tokens depend on data-theme.
// ---------------------------------------------------------------------------

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const btn = $('#btn-theme');
  if (btn) {
    const label = theme === 'dark' ? tr('Helles Design aktivieren') : tr('Dunkles Design aktivieren');
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

applyTheme(currentTheme());

$('#btn-theme').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  writeSetting(LS_THEME, next);
  applyTheme(next);
  setStatus(next === 'dark' ? tr('Dunkles Design aktiv.') : tr('Helles Design aktiv.'), { timeout: 3500 });
});

// Without a stored choice follow the system preference.
function onSystemThemeChange(dark) {
  if (!readSetting(LS_THEME)) applyTheme(dark ? 'dark' : 'light');
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', ev => onSystemThemeChange(ev.matches));

function triggerDownload(href, name) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Paste anywhere (except while typing in the textarea → default behavior).
// Text pasted elsewhere replaces the text field; the old text stays restorable there.
window.addEventListener('paste', async (ev) => {
  // An open dialog or the crop overlay owns the input: native paste into its
  // fields only, no import behind it or a new dialog on top of it.
  if (modalLayerOpen()) return;
  const inText = isEditableTarget(ev.target);
  const items = Array.from(ev.clipboardData?.items || []);
  const imgItem = items.find(i => i.type.startsWith('image/'));
  if (imgItem) {
    ev.preventDefault();
    const blob = imgItem.getAsFile();
    if (blob) await handleIncomingBlob(blob, tr('Zwischenablage'));
    return;
  }
  if (inText) return;
  const text = ev.clipboardData?.getData('text/plain');
  if (text && text.trim()) {
    ev.preventDefault();
    if (text.includes('<mxfile') || text.includes('<mxGraphModel')) {
      await importDiagramXml(text, tr('Zwischenablage'));
    } else {
      const replacedText = !!$('#text-input').value.trim() && $('#text-input').value !== text;
      $('#text-input').value = text;
      setStatus(replacedText
        ? tr('Text aus der Zwischenablage ersetzt den bisherigen Text; er lässt sich im Textfeld wiederherstellen.')
        : tr`Text aus der Zwischenablage übernommen. Mit „Diagramm erzeugen“ oder ${shortcutLabel('Mod+Enter')} umwandeln.`,
      { timeout: 6000 });
    }
  }
});

// Drag & drop files onto the whole window.
let dragDepth = 0;
window.addEventListener('dragenter', (ev) => {
  ev.preventDefault();
  dragDepth++;
  if (!modalLayerOpen()) $('#drop-hint').hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('#drop-hint').hidden = true;
});
window.addEventListener('dragover', (ev) => ev.preventDefault());
window.addEventListener('drop', async (ev) => {
  ev.preventDefault(); // always: the browser must not open the file itself
  dragDepth = 0;
  $('#drop-hint').hidden = true;
  if (modalLayerOpen()) {
    setStatus(tr('Zum Importieren zuerst den geöffneten Dialog abschließen.'), { kind: 'warning', timeout: 5000 });
    return;
  }
  // File handles (Chromium) must be requested synchronously inside the event;
  // a dropped .drawio then saves back into the same file.
  const items = [...(ev.dataTransfer?.items || [])].filter(item => item.kind === 'file');
  const pendingHandles = items.map(item => {
    try { return item.getAsFileSystemHandle ? item.getAsFileSystemHandle() : null; } catch { return null; }
  });
  const files = Array.from(ev.dataTransfer?.files || []);
  const handles = await Promise.all(pendingHandles.map(pending => Promise.resolve(pending).catch(() => null)));
  await openFiles(files, handles.length === files.length ? handles.map(h => (h?.kind === 'file' ? h : null)) : []);
});

// Debug/testing surface (used by automated checks, harmless in production).
window.App = {
  diagram, textToCells, imageToShapes, insertCellsXml, handleIncomingBlob, insertImageCanvas,
  getXml: () => diagram.currentXml,
  getLastRecognitionResult: () => lastRecognitionResult,
  // OCR hook for the single-file smoke test (blob worker, mode switching).
  recognize,
  refreshView,
  setStatus,
  // Workflow hooks for the self-tests.
  flow: {
    state: flowState, history: viewHistory, diagramView: () => diagramView(), stepHistory, removeLastInsertion,
    saveToDisk, openInDrawio, openFiles, generateFromText, renderTextFeedback, showNotice, hideNotice,
    shortcutLabel, importFormats: IMPORT_FORMATS, localDiagramExport, runExport,
    isMac: IS_MAC, onSystemThemeChange,
  },
  // Dialog hooks for the self-tests.
  showModal, showRecognitionReview, detectShapesFromCanvas, showImageActions, demoDiagramCanvas,
  demo: { get nodes() { return DEMO_NODES.map(node => ({ ...node, text: tr(node.text) })); }, font: DEMO_FONT },
  reopenLastReview,
  modalDepth: () => modalLayerState().stack.length,
  // Residual layer of a recognition result with default decisions (same code
  // path as the review dialog).
  reviewResidual: async (canvas, result, { maxEdge = Infinity } = {}) => {
    const { scene } = result;
    const decisions = new Map(scene.objects.map(object => [object.id, { enabled: true }]));
    const source = scaledCanvas(canvas, maxEdge);
    const rendered = await renderReviewCells(reviewedCells(scene, decisions), reviewFrame(scene), source.width, source.height);
    return reviewResidualPatch(scene, decisions, source, rendered);
  },
};
