// Languages at run time (js/i18n.js, plan section 8 "Languages"): a
// string missing from a language is shown in English, plural forms follow
// the language's rules, Arabic and Urdu lay the page out right to left,
// and user text inside such a page keeps its own direction. The real
// files in locales/ are loaded through a stand-in for fetch().

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installFakeDom } from './fake-dom.js';

installFakeDom();

const root = new URL('..', import.meta.url);
const locale = (code) => JSON.parse(readFileSync(new URL(`locales/${code}.json`, root), 'utf8'));

// keys to leave out of a language file as it is served, per language
const removed = new Map();
const loaded = [];
globalThis.fetch = async (url) => {
  const path = fileURLToPath(url);
  const code = path.match(/locales\/(\w+)\.json$/)?.[1];
  assert.ok(code, `fetch of ${url}`);
  loaded.push(code);
  const data = JSON.parse(readFileSync(path, 'utf8'));
  for (const k of removed.get(code) || []) delete data[k];
  return { ok: true, json: async () => data };
};

const { setLanguage, t, tn, language } = await import('../js/i18n.js');
const dir = () => document.documentElement.dir;

const MESSAGES = '{n} messages';

test('a string missing from a language is shown in English', async () => {
  const ru = locale('ru');
  // a plain string with a placeholder, and one without
  const withHole = Object.keys(ru).find((k) => typeof ru[k] === 'string' && /\{\w+\}/.test(k));
  assert.ok(withHole && typeof ru.Save === 'string' && typeof ru.Share === 'string', 'the strings exist in ru.json');
  const hole = withHole.match(/\{(\w+)\}/)[1];
  removed.set('ru', ['Save', withHole, MESSAGES]);
  try {
    await setLanguage('ru');
    assert.equal(language(), 'ru');
    assert.ok(loaded.includes('ru') && loaded.includes('en'), 'both files were read');
    // what is still in the file is translated
    assert.equal(t('Share'), ru.Share);
    assert.notEqual(ru.Share, 'Share');
    // what is not falls back to English, placeholders filled
    assert.equal(t('Save'), 'Save');
    assert.equal(t(withHole, { [hole]: 'X' }), withHole.replace(`{${hole}}`, 'X'));
    // a plural table missing from the language: the English table, with
    // the English categories of the language's count
    const en = locale('en')[MESSAGES];
    assert.equal(tn(MESSAGES, 1), en.one.replace('{n}', '1'));
    assert.equal(tn(MESSAGES, 5), en.other.replace('{n}', '5'));
    // a string no file has: the key itself
    assert.equal(t('No such string {x}', { x: 7 }), 'No such string 7');
  } finally {
    removed.clear();
  }
});

test('an empty translation is shown in English', async () => {
  removed.clear();
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const r = await original(url);
    const data = await r.json();
    if (fileURLToPath(url).endsWith('/de.json')) data.Save = '';
    return { ok: true, json: async () => data };
  };
  try {
    await setLanguage('de');
    assert.equal(t('Save'), 'Save');
    assert.equal(t('Share'), locale('de').Share);
  } finally {
    globalThis.fetch = original;
  }
});

test('Russian plural forms: 1, 2, 5, 21, 11', async () => {
  await setLanguage('ru');
  const table = locale('ru')[MESSAGES];
  const cases = [[1, 'one'], [2, 'few'], [5, 'many'], [21, 'one'], [11, 'many']];
  for (const [n, cat] of cases) assert.equal(tn(MESSAGES, n), table[cat].replace('{n}', String(n)), `${n} is ${cat}`);
  assert.deepEqual(cases.map(([n]) => tn(MESSAGES, n)), ['1 сообщение', '2 сообщения', '5 сообщений', '21 сообщение', '11 сообщений']);
});

test('Arabic plural forms: 0, 1, 2, 3, 11, 100', async () => {
  await setLanguage('ar');
  const table = locale('ar')[MESSAGES];
  const cases = [[0, 'zero'], [1, 'one'], [2, 'two'], [3, 'few'], [11, 'many'], [100, 'other']];
  const nf = new Intl.NumberFormat('ar');
  for (const [n, cat] of cases) {
    assert.equal(new Intl.PluralRules('ar').select(n), cat, `the platform's category of ${n}`);
    assert.equal(tn(MESSAGES, n), table[cat].replace('{n}', nf.format(n)), `${n} is ${cat}`);
  }
  // the dual and the few forms differ from the others, so a wrong choice shows
  assert.notEqual(table.two, table.other);
  assert.notEqual(table.few, table.other);
  assert.notEqual(table.two, table.few);
});

test('Arabic and Urdu lay the page out right to left; the others left to right', async () => {
  for (const [code, d] of [['ar', 'rtl'], ['ur', 'rtl'], ['ru', 'ltr'], ['en', 'ltr'], ['ar', 'rtl'], ['zh', 'ltr']]) {
    await setLanguage(code);
    assert.equal(document.documentElement.lang, code);
    assert.equal(dir(), d, code);
  }
  // an unknown code is English
  await setLanguage('xx');
  assert.equal(language(), 'en');
  assert.equal(dir(), 'ltr');
});

test('a Latin name inside a right-to-left phrase keeps its own direction', async () => {
  const { userText, isolate, isolateList } = await import('../js/ui/dom.js');
  await setLanguage('ar');
  // in a phrase: FIRST STRONG ISOLATE ... POP DIRECTIONAL ISOLATE
  assert.equal(isolate('Bob Smith'), '⁨Bob Smith⁩');
  assert.equal(isolateList(['Bob', 'Alice']), '⁨Bob⁩, ⁨Alice⁩');
  // standing alone (a message, a name): dir="auto"
  const el = userText('p', 'Hello, world');
  assert.equal(el.getAttribute('dir'), 'auto');
  assert.equal(el.childNodes[0].data, 'Hello, world');
});
