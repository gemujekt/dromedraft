// capture.js: one-shot screen/window/tab capture plus a crop overlay.
//
// Privacy model: getDisplayMedia() opens the browser's native picker where the
// user explicitly chooses a tab, window or screen. We grab exactly ONE frame
// and stop the track immediately, the app never keeps a live stream.

import { tr } from './i18n.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Capture a single still frame of a user-picked tab/window/screen. */
export async function captureScreenFrame() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    throw new Error(tr('Dieser Browser unterstützt keine Bildschirmaufnahme. Bitte Chrome oder Edge verwenden.'));
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 5, width: { max: 4096 }, height: { max: 4096 } },
    audio: false,
    // Chromium-only hints; safely ignored elsewhere:
    preferCurrentTab: false,
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    monitorTypeSurfaces: 'include',
  });
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();
    if (video.readyState < 2) {
      await new Promise((resolve, reject) => {
        video.onloadeddata = resolve;
        video.onerror = () => reject(new Error(tr('Videostream konnte nicht gelesen werden.')));
      });
    }
    // Give picker overlays/animations a moment to disappear from the frame.
    await sleep(400);
    const w = video.videoWidth, h = video.videoHeight;
    if (!w || !h) throw new Error(tr('Es wurde kein Bild empfangen.'));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0);
    return canvas;
  } finally {
    stream.getTracks().forEach(t => t.stop());
  }
}

/**
 * Show a fullscreen crop overlay for `canvas`.
 * Resolves with a cropped canvas (full resolution) or null if cancelled.
 */
export function cropImage(canvas) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'crop-overlay';
    // Modal layer: dialog semantics, focus inside, background inert.
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', tr('Ausschnitt wählen'));
    overlay.tabIndex = -1;
    const hintId = `crop-hint-${Math.random().toString(36).slice(2)}`;
    overlay.setAttribute('aria-describedby', hintId);
    overlay.innerHTML = `
      <div class="crop-toolbar">
        <span class="crop-hint" id="${hintId}">${tr('Ausschnitt mit der Maus aufziehen. Enter übernimmt, Esc bricht ab.')}</span>
        <span class="crop-actions">
          <button type="button" class="btn" data-act="all">${tr('Ganzes Bild übernehmen')}</button>
          <button type="button" class="btn btn-primary" data-act="crop" disabled>${tr('Ausschnitt übernehmen')}</button>
          <button type="button" class="btn btn-ghost" data-act="cancel">${tr('Abbrechen')}</button>
        </span>
      </div>
      <div class="crop-stage"><canvas role="img" aria-label="${tr('Aufnahme, Ausschnitt mit der Maus aufziehen')}"></canvas></div>`;
    const inerted = [];
    for (const child of document.body.children) {
      if (child === overlay || child.inert || /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(child.tagName)) continue;
      child.inert = true; inerted.push(child);
    }
    document.body.appendChild(overlay);
    overlay.focus({ preventScroll: true });

    const stage = overlay.querySelector('.crop-stage');
    const view = overlay.querySelector('canvas');
    const btnCrop = overlay.querySelector('[data-act="crop"]');
    const vctx = view.getContext('2d');
    // Selection accent from the design tokens (overlay sits on dark scrim).
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--info').trim() || '#60a5fa';

    // Render at device-pixel resolution so the preview stays crisp on
    // high-DPI displays; all interaction math runs in CSS pixels.
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    let scale = 1;
    let cssW = 1, cssH = 1;
    let sel = null;      // selection in CSS pixels {x,y,w,h}
    let dragStart = null;

    function fit() {
      const pad = 24;
      const availW = stage.clientWidth - pad, availH = stage.clientHeight - pad;
      scale = Math.min(availW / canvas.width, availH / canvas.height, 1);
      cssW = Math.max(1, Math.round(canvas.width * scale));
      cssH = Math.max(1, Math.round(canvas.height * scale));
      view.width = Math.round(cssW * dpr);
      view.height = Math.round(cssH * dpr);
      view.style.width = cssW + 'px';
      view.style.height = cssH + 'px';
      draw();
    }

    function draw() {
      vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      vctx.clearRect(0, 0, cssW, cssH);
      vctx.imageSmoothingEnabled = true;
      vctx.imageSmoothingQuality = 'high';
      vctx.drawImage(canvas, 0, 0, cssW, cssH);
      if (sel && sel.w > 2 && sel.h > 2) {
        vctx.save();
        vctx.fillStyle = 'rgba(10, 12, 20, 0.55)';
        vctx.beginPath();
        vctx.rect(0, 0, cssW, cssH);
        vctx.rect(sel.x, sel.y, sel.w, sel.h);
        vctx.fill('evenodd');
        vctx.strokeStyle = accent;
        vctx.lineWidth = 2;
        vctx.strokeRect(sel.x + 0.5, sel.y + 0.5, sel.w - 1, sel.h - 1);
        vctx.restore();
      }
    }

    function norm(a, b) { return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }; }

    function pointer(ev) {
      const r = view.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(cssW, ev.clientX - r.left)),
        y: Math.max(0, Math.min(cssH, ev.clientY - r.top)),
      };
    }

    view.addEventListener('pointerdown', (ev) => {
      dragStart = pointer(ev);
      sel = { ...dragStart, w: 0, h: 0 };
      view.setPointerCapture(ev.pointerId);
      draw();
    });
    view.addEventListener('pointermove', (ev) => {
      if (!dragStart) return;
      sel = norm(dragStart, pointer(ev));
      btnCrop.disabled = !(sel.w > 4 && sel.h > 4);
      draw();
    });
    view.addEventListener('pointerup', () => { dragStart = null; });

    function finish(result) {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', fit);
      overlay.remove();
      for (const element of inerted) element.inert = false;
      if (previousFocus?.isConnected && !previousFocus.closest('[inert]')) previousFocus.focus?.({ preventScroll: true });
      resolve(result);
    }

    function acceptCrop() {
      if (!(sel && sel.w > 4 && sel.h > 4)) return;
      const sx = sel.x / scale, sy = sel.y / scale;
      const sw = Math.max(1, sel.w / scale), sh = Math.max(1, sel.h / scale);
      const out = document.createElement('canvas');
      out.width = Math.round(sw); out.height = Math.round(sh);
      out.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
      finish(out);
    }

    function onKey(ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(null); return; }
      if (ev.key === 'Tab') {
        // Focus trap over the enabled toolbar buttons.
        const buttons = [...overlay.querySelectorAll('button:not(:disabled)')];
        if (!buttons.length) return;
        const index = buttons.indexOf(document.activeElement);
        ev.preventDefault();
        const next = index < 0 ? (ev.shiftKey ? buttons.length - 1 : 0)
          : (index + (ev.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        buttons[next].focus();
        return;
      }
      if (ev.key === 'Enter' && !ev.repeat && !ev.defaultPrevented) {
        // A focused button keeps its own meaning ("Abbrechen" cancels).
        if (ev.target instanceof Element && ev.target.closest('button')) return;
        ev.preventDefault(); ev.stopPropagation();
        if (sel && sel.w > 4 && sel.h > 4) acceptCrop(); else finish(canvas);
      }
    }

    overlay.addEventListener('click', (ev) => {
      const act = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-act');
      if (act === 'cancel') finish(null);
      else if (act === 'all') finish(canvas);
      else if (act === 'crop') acceptCrop();
    });
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', fit);
    requestAnimationFrame(fit);
  });
}
