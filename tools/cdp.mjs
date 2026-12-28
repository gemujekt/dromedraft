// cdp.mjs: minimal Chrome DevTools Protocol helpers shared by the Node
// tools (smoke-single.mjs, csp-probe.mjs). No dependencies; needs Node 22+
// (global WebSocket). Every launch uses a throwaway profile, so no service
// worker, HTTP cache or storage from earlier runs can leak into a check.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.setMaxListeners(100); // every started Chrome adds a clean-up handler

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

/** Path of a local Chrome/Chromium/Edge, or null. */
export function findChrome(override = process.env.CHROME_PATH || '') {
  return [override, ...CHROME_CANDIDATES].filter(Boolean).find(path => existsSync(path)) || null;
}

/** One start of headless Chrome with a fresh profile. */
async function startChrome(chromePath, extraArgs) {
  const profile = mkdtempSync(join(tmpdir(), 'dromedraft-cdp-'));
  const chrome = spawn(chromePath, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--window-size=1440,900', ...extraArgs, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { chrome.kill('SIGKILL'); } catch { /* already gone */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('Chrome started without a DevTools endpoint.')), 20000);
      chrome.stderr.on('data', chunk => {
        buffer += chunk.toString();
        const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      chrome.on('error', error => { clearTimeout(timer); reject(error); });
      chrome.on('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited (code ${code}).`)); });
    });
    return { endpoint, close };
  } catch (error) { close(); throw error; }
}

/** Starts headless Chrome with a fresh profile. Returns {endpoint, close}.
 *  On a busy computer a start can hang, so it gets three attempts.
 *  watchdogMs > 0 ends the process (exit 3) when the whole run takes longer. */
export async function launchChrome({ chromePath = findChrome(), extraArgs = [], watchdogMs = 0 } = {}) {
  if (!chromePath) throw new Error('Chrome not found. Give its path with --chrome or CHROME_PATH.');
  let started = null;
  for (let attempt = 1; !started; attempt++) {
    started = await startChrome(chromePath, extraArgs).catch(error => { if (attempt === 3) throw error; });
  }
  const { endpoint, close } = started;
  // Never leave an orphaned Chrome behind: killed parent, Ctrl+C, tool
  // timeouts, or a check that never finishes (watchdog, same as
  // headless-test.mjs).
  process.once('exit', close);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => { close(); process.exit(130); });
  }
  if (watchdogMs > 0) {
    const watchdog = setTimeout(() => {
      console.error('Watchdog: total run time exceeded, closing Chrome.');
      close();
      process.exit(3);
    }, watchdogMs);
    watchdog.unref();
  }
  return { endpoint, close };
}

/** Browser-level CDP connection: {ready, send, on, close}. */
export function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    } else {
      for (const listener of listeners) listener(message);
    }
  });
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { ready, send, on: listener => listeners.add(listener), close: () => socket.close() };
}

/**
 * Opens a new tab, collects console output, exceptions, log entries (CSP
 * violations arrive there) and network requests, then navigates to `url`.
 * Returns helpers bound to that tab. followWorkers pauses new workers until
 * they are observed; a service worker cannot be installed that way.
 */
export async function openPage(cdp, url, { network = false, followWorkers = true } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const console = [], errors = [], log = [], requests = [], dialogs = [];
  const sessions = new Set([sessionId]);
  cdp.on(message => {
    if (!sessions.has(message.sessionId)) return;
    const { method, params } = message;
    // Dedicated workers (Tesseract) are separate targets: follow them so their
    // requests and log entries are visible too.
    if (method === 'Target.attachedToTarget') {
      const child = params.sessionId;
      sessions.add(child);
      (async () => {
        await cdp.send('Log.enable', {}, child).catch(() => {});
        if (network) await cdp.send('Network.enable', {}, child).catch(() => {});
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
      })();
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      errors.push(params.exceptionDetails?.exception?.description
        || params.exceptionDetails?.text || 'Exception');
    } else if (method === 'Runtime.consoleAPICalled') {
      console.push(`${params.type}: ${params.args.map(arg => arg.value ?? arg.description ?? '').join(' ')}`);
    } else if (method === 'Log.entryAdded') {
      log.push(`${params.entry.level}/${params.entry.source}: ${params.entry.text}`);
    } else if (method === 'Network.requestWillBeSent') {
      requests.push(params.request.url);
    } else if (method === 'Page.javascriptDialogOpening') {
      // a dialog blocks every evaluate: dismiss and record it
      dialogs.push(`${params.type}: ${params.message}`);
      errors.push(`dialog ${params.type}(${JSON.stringify(params.message).slice(0, 120)}) dismissed`);
      cdp.send('Page.handleJavaScriptDialog', { accept: false }, message.sessionId).catch(() => {});
    }
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  if (network) await cdp.send('Network.enable', {}, sessionId);
  if (followWorkers) await cdp.send('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
  }, sessionId).catch(() => {});
  await cdp.send('Page.navigate', { url }, sessionId);
  const evaluate = async (expression, { awaitPromise = true, timeoutMs = 60000 } = {}) => {
    let timer;
    const result = await Promise.race([
      cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('evaluate timeout')), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  const waitFor = async (expression, timeoutMs, intervalMs = 250) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = await evaluate(expression, { timeoutMs: Math.max(1000, timeoutMs - (Date.now() - started)) })
        .catch(() => null);
      if (value) return value;
      await sleep(intervalMs);
    }
    return null;
  };
  const close = () => cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  return { sessionId, targetId, evaluate, waitFor, close, console, errors, log, requests, dialogs };
}
