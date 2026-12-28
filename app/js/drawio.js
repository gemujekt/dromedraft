// drawio.js: hands a diagram over to draw.io in its own window.
//
// Nothing of draw.io is shipped with or embedded into this app. The user
// asks for the handover, draw.io opens in a new tab and receives the diagram
// once by postMessage. This is draw.io's documented client mode (client=1):
// it reports 'ready' to its opener and takes one message with the XML.
// https://www.drawio.com/doc/faq/supported-url-parameters
//
// The diagram never becomes part of a URL (no browser history, no server
// log, no length limit) and is only posted to the origin that was opened.

export const DEFAULT_DRAWIO_URL = 'https://app.diagrams.net';

/** Origin of an http(s) URL without credentials, or null for anything else. */
export function httpOrigin(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

/** Address that opens draw.io in client mode, or null without a valid base. */
export function handoverUrl(base = DEFAULT_DRAWIO_URL) {
  if (!httpOrigin(base)) return null;
  const url = new URL(String(base).trim());
  url.search = '';
  url.hash = '';
  url.searchParams.set('client', '1');
  return url.href;
}

/**
 * Open draw.io and hand over `xml`. Call it directly from a click: the
 * browser only allows the new window there.
 *
 * Resolves with 'sent', or with the reason why nothing was handed over:
 * 'blocked' (no window), 'closed' (window closed before it was ready, or cut
 * off by a Cross-Origin-Opener-Policy other than same-origin-allow-popups),
 * 'timeout' (draw.io did not answer).
 */
export function sendToDrawio(xml, {
  base = DEFAULT_DRAWIO_URL, timeoutMs = 45000, host = window,
} = {}) {
  const address = handoverUrl(base);
  const target = address && host.open(address, '_blank');
  if (!target) return Promise.resolve('blocked');
  const origin = httpOrigin(address);
  return new Promise((resolve) => {
    const finish = (result) => {
      host.removeEventListener('message', onMessage);
      clearTimeout(timer);
      clearInterval(watch);
      resolve(result);
    };
    const onMessage = (event) => {
      if (event.source !== target || event.origin !== origin || event.data !== 'ready') return;
      target.postMessage(xml, origin);
      finish('sent');
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const watch = setInterval(() => { if (target.closed) finish('closed'); }, 500);
    host.addEventListener('message', onMessage);
  });
}
