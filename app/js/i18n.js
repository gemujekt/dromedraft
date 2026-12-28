// i18n.js: the languages of the interface.
//
// The interface is written in German. The German text in the code is the key
// of every translation, so the code stays readable and a text without a
// translation still appears in German. `python3 tools/build_release.py --check`
// reports texts that js/lang/en.js does not know.

import { ENGLISH } from './lang/en.js';

export const LANGUAGES = [
  { code: 'de', name: 'Deutsch', short: 'DE', locale: 'de-DE', manual: 'anleitung.html' },
  { code: 'en', name: 'English', short: 'EN', locale: 'en-US', manual: 'manual.html' },
];
export const LANGUAGE_SETTING = 'dromedraft.language';

const known = code => LANGUAGES.find(language => language.code === code);
const listeners = new Set();
// index.html decides before the first paint and leaves its choice in lang.
let current = known(globalThis.document?.documentElement.lang) || LANGUAGES[0];

/** The language in use: { code, name, short, locale, manual }. */
export const currentLanguage = () => current;

/** Runs `listener` after every change of the language. */
export function onLanguageChange(listener) {
  listeners.add(listener);
}

export function setLanguage(code) {
  const next = known(code);
  if (!next || next === current) return false;
  current = next;
  if (globalThis.document) document.documentElement.lang = next.code;
  for (const listener of listeners) listener(next);
  return true;
}

function translate(text, values) {
  const [, before, key, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  const found = current.code === 'en' ? ENGLISH[key] ?? key : key;
  return before + found.replace(/\{(\d+)\}/g, (_, index) => values[index]) + after;
}

/**
 * The text in the current language: tr('Speichern'), or with values
 * tr`Als Download gespeichert (${name}).`, whose key is
 * 'Als Download gespeichert ({0}).'
 */
export function tr(text, ...values) {
  return translate(typeof text === 'string' ? text
    : text.reduce((all, part, index) => `${all}{${index - 1}}${part}`), values);
}

/** Marks a German text that is defined once and translated where it is used. */
export const msg = text => text;

/** Number and noun: count(2, 'Form', 'Formen') is '2 Formen' or '2 shapes'. */
export function count(number, one, many) {
  return translate(`{0} ${number === 1 ? one : many}`, [number]);
}

/** A share between 0 and 1 as '62 %' or '62%'. */
export function percent(share) {
  return translate('{0} %', [Math.round(share * 100)]);
}

// ---------------------------------------------------------------------------
// Texts written in index.html
// ---------------------------------------------------------------------------

const ATTRIBUTES = ['title', 'aria-label', 'placeholder'];

/**
 * Collects the German texts below `root` and returns a function that shows
 * them in the current language. What the code has changed since is left alone.
 */
export function translatePage(root) {
  const places = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.currentNode; node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!/^(SCRIPT|STYLE)$/.test(node.parentNode.nodeName) && node.data.trim() && !node.parentNode.closest('[translate="no"]')) {
        places.push({ german: node.data, get: () => node.data, set: text => { node.data = text; } });
      }
      continue;
    }
    for (const name of ATTRIBUTES) {
      const german = node.getAttribute(name);
      if (german) places.push({ german, get: () => node.getAttribute(name), set: text => node.setAttribute(name, text) });
    }
  }
  for (const place of places) place.shown = place.german;
  return () => {
    for (const place of places) {
      if (place.get() !== place.shown) continue;
      place.shown = tr(place.german);
      place.set(place.shown);
    }
  };
}
