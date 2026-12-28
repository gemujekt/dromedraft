#!/usr/bin/env node
// Headless runner for the browser self-tests (test.html, reference-test.html).
// Starts Chrome with a throwaway profile, so no service
// worker or HTTP cache from earlier runs can serve stale modules, waits for
// the page title to report DONE and exits non-zero on any failure.
//
// Usage:
//   node tools/headless-test.mjs [page ...] [--base http://localhost:8017]
//                                [--timeout 600] [--chrome /path/to/chrome]
//   page defaults to test.html; "all" runs both.
//   --dump prints the full visible page text (for ad-hoc probe pages that
//   set document.title to "...DONE: ALL-PASS" when finished).
//   --json <file> writes the results incl. "passed/total" counts as JSON.
//
// Needs a running server (python3 serve.py) and Node 22+ (global WebSocket).

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
};
const base = option('--base', 'http://localhost:8017').replace(/\/+$/, '');
const timeoutSec = Number(option('--timeout', '600'));
const chromeOverride = option('--chrome', process.env.CHROME_PATH || '');
// --json <file>: machine-readable results (used by build_release.py --verify)
const jsonOut = option('--json', '');
const dumpIndex = args.indexOf('--dump');
const dump = dumpIndex >= 0;
if (dump) args.splice(dumpIndex, 1);
const SUITES = ['test.html', 'reference-test.html'];
let pages = args.length ? args : ['test.html'];
if (pages.includes('all')) pages = SUITES;

function findChrome() {
  const candidates = [
    chromeOverride,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  const found = candidates.find(path => existsSync(path));
  if (!found) throw new Error('Chrome not found. Give its path with --chrome or CHROME_PATH.');
  return found;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'dromedraft-headless-'));
  const chrome = spawn(findChrome(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chrome started without a DevTools endpoint.')), 20000);
    chrome.stderr.on('data', chunk => {
      buffer += chunk.toString();
      const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    chrome.on('exit', code => reject(new Error(`Chrome exited (code ${code}).`)));
  });
  const close = () => {
    try { chrome.kill('SIGKILL'); } catch { /* already gone */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  // Never leave an orphaned Chrome behind: killed parent, Ctrl+C, tool
  // timeouts, or a suite that never reports DONE (watchdog).
  process.once('exit', close);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => { close(); process.exit(130); });
  }
  const watchdog = setTimeout(() => {
    console.error('Watchdog: total run time exceeded, closing Chrome.');
    close();
    process.exit(3);
  }, (timeoutSec * pages.length + 90) * 1000);
  watchdog.unref();
  return { endpoint, close };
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

async function runSuite(cdp, page) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  cdp.on(message => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description
        || message.params.exceptionDetails?.text || 'Exception');
    }
    // A JS dialog (alert/confirm) blocks the page and every evaluate: dismiss
    // it and report it as an error instead of hanging until the timeout.
    if (message.method === 'Page.javascriptDialogOpening') {
      errors.push(`dialog ${message.params.type}(${JSON.stringify(message.params.message).slice(0, 120)}) dismissed`);
      cdp.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => {});
    }
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  const started = Date.now();
  await cdp.send('Page.navigate', { url: `${base}/${page}` }, sessionId);
  const evaluate = async expression => (await Promise.race([
    cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId),
    // a blocked main thread must not stall the runner past --timeout
    sleep(15000).then(() => { throw new Error('evaluate timeout'); }),
  ])).result.value;
  let title = '';
  while (Date.now() - started < timeoutSec * 1000) {
    await sleep(1500);
    title = await evaluate('document.title').catch(() => '');
    if (/DONE/.test(title)) break;
  }
  const report = await evaluate(`(() => {
    const text = document.body ? document.body.innerText : '';
    const lines = text.split('\\n').map(line => line.trim()).filter(Boolean);
    return {
      full: ${dump} ? text : '',
      summary: (document.getElementById('summary') || {}).textContent || '',
      headline: lines.slice(0, 3).join(' | '),
      failures: lines.filter(line => /^FAIL\\b/.test(line)).slice(0, 40),
    };
  })()`).catch(() => ({ headline: '', failures: [] }));
  await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  const seconds = Math.round((Date.now() - started) / 1000);
  const passed = /DONE: ALL-PASS/.test(title);
  return { page, title, seconds, passed, ...report, errors: errors.slice(0, 10) };
}

async function main() {
  const { endpoint, close } = await launch();
  const cdp = connect(endpoint);
  let exitCode = 0;
  const collected = [];
  try {
    await cdp.ready;
    for (const page of pages) {
      const result = await runSuite(cdp, page);
      collected.push(result);
      const mark = result.passed ? 'PASS' : 'FAIL';
      console.log(`${mark}  ${result.page}  (${result.seconds}s)  ${result.title}`);
      if (result.headline) console.log(`      ${result.headline}`);
      for (const line of result.failures) console.log(`      ${line}`);
      if (dump && result.full) console.log(result.full);
      if (!result.passed) {
        for (const error of result.errors) console.log(`      JS: ${error.split('\n')[0]}`);
        exitCode = 1;
      }
    }
  } finally {
    cdp.close();
    close();
  }
  if (jsonOut) {
    const suites = collected.map(({ page, passed, title, seconds, summary, failures, errors }) => {
      const count = /(\d+)\s*\/\s*(\d+)/.exec(summary || '');
      return { page, passed, title, seconds, summary: (summary || '').trim(),
        passedCount: count ? Number(count[1]) : null, total: count ? Number(count[2]) : null, failures, errors };
    });
    writeFileSync(jsonOut, JSON.stringify({ base, suites }, null, 2) + '\n');
  }
  process.exit(exitCode);
}

main().catch(error => { console.error(error.message); process.exit(2); });
