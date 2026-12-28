#!/usr/bin/env node
// csp-probe.mjs: loads the deployed app in a throwaway headless Chrome and
// reports every Content-Security-Policy violation (page, iframes and
// workers), then optionally runs the built-in demo (recognition + local OCR).
// The handover to draw.io is covered by tools/csp-probe.mjs, which also runs
// against a deployed instance.
//
// Usage:
//   node deploy/scripts/csp-probe.mjs --base http://localhost:8090
//        [--path index.html] [--demo]
//        [--wait 25] [--chrome /path/to/chrome]
// Exit: 0 = no violation (and expectations met), 1 = violation/expectation
// failed, 2 = probe error. Needs Node 22+ (global WebSocket) and Chrome.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const flag = name => args.includes(name);
const base = String(opt('--base', 'http://localhost:8090')).replace(/\/+$/, '');
const path = opt('--path', 'index.html');
const waitSec = Number(opt('--wait', '25'));
const runDemo = flag('--demo');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function findChrome() {
  const candidates = [opt('--chrome', process.env.CHROME_PATH || ''),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean);
  const found = candidates.find(candidate => existsSync(candidate));
  if (!found) throw new Error('Chrome not found (--chrome or CHROME_PATH).');
  return found;
}

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'dromedraft-csp-probe-'));
  const chrome = spawn(findChrome(), ['--headless=new', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--window-size=1440,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chrome started without a DevTools endpoint.')), 20000);
    chrome.stderr.on('data', chunk => {
      buffer += chunk.toString();
      const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  return { endpoint, close() {
    try { chrome.kill('SIGKILL'); } catch { /* gone */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  } };
}

function connect(endpoint) {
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
    } else for (const listener of listeners) listener(message);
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

const CSP_PATTERN = /Content Security Policy|Refused to (load|execute|frame|connect|create|apply|compile)|violates the following/i;

async function main() {
  const { endpoint, close } = await launch();
  const cdp = connect(endpoint);
  const violations = [];
  const consoleErrors = [];
  const workers = new Set();
  const loaded = [];
  let exitCode = 0;
  try {
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sessions = new Set([sessionId]);
    const enable = async sid => {
      await cdp.send('Runtime.enable', {}, sid).catch(() => {});
      await cdp.send('Log.enable', {}, sid).catch(() => {});
      await cdp.send('Network.enable', {}, sid).catch(() => {});
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid).catch(() => {});
      await cdp.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
    };
    cdp.on(async message => {
      const { method, params = {} } = message;
      if (method === 'Target.attachedToTarget') {
        const child = params.sessionId;
        sessions.add(child);
        if (/worker/.test(params.targetInfo?.type || '')) workers.add(params.targetInfo.url);
        await enable(child);
        return;
      }
      if (!sessions.has(message.sessionId)) return;
      if (method === 'Log.entryAdded') {
        const text = params.entry?.text || '';
        if (CSP_PATTERN.test(text)) violations.push(`[log] ${text}`);
        else if (params.entry?.level === 'error') consoleErrors.push(`[log] ${text} ${params.entry?.url || ''}`);
      } else if (method === 'Runtime.consoleAPICalled') {
        const text = (params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' ');
        if (text.startsWith('CSPV ')) violations.push(`[event] ${text.slice(5)}`);
        else if (CSP_PATTERN.test(text)) violations.push(`[console] ${text}`);
        else if (params.type === 'error') consoleErrors.push(`[console] ${text}`);
      } else if (method === 'Runtime.exceptionThrown') {
        consoleErrors.push(`[exception] ${params.exceptionDetails?.exception?.description || params.exceptionDetails?.text}`);
      } else if (method === 'Network.responseReceived') {
        loaded.push(`${params.response.status} ${params.response.url.replace(base, '')}`);
      }
    });
    await enable(sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    // Report violations as structured console lines (page and same-origin frames).
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      addEventListener('securitypolicyviolation', e => console.log('CSPV ' + e.effectiveDirective + ' blocked ' + (e.blockedURI || 'inline') + ' in ' + (e.sourceFile || location.href) + ':' + e.lineNumber));
    ` }, sessionId);
    await cdp.send('Page.navigate', { url: `${base}/${path}` }, sessionId);
    const evaluate = async expression => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
    await sleep(3000);
    const state = {};
    if (runDemo) {
      await evaluate(`document.querySelector('#btn-demo')?.click(), true`);
      const until = Date.now() + waitSec * 1000;
      while (Date.now() < until) {
        await sleep(1000);
        if (await evaluate(`!!document.querySelector('.modal')`)) break;
      }
      state.demoDialog = await evaluate(`!!document.querySelector('.modal')`);
      state.ocrLanguageDataLoaded = loaded.some(line => /traineddata\.gz/.test(line));
    } else {
      await sleep(Math.min(waitSec, 10) * 1000);
    }
    state.appErrors = await evaluate(`JSON.stringify((window.__dromedraftDiagnostics || {}).errors || [])`);
    const report = { url: `${base}/${path}`, violations, consoleErrors: consoleErrors.slice(0, 15), workers: [...workers], state };
    console.log(JSON.stringify(report, null, 2));
    if (violations.length) exitCode = 1;
    if (runDemo && !state.demoDialog) exitCode = 1;
  } finally {
    cdp.close();
    close();
  }
  process.exit(exitCode);
}

main().catch(error => { console.error(error.message); process.exit(2); });
