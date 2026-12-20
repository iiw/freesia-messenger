// Checks the translation files in locales/ against the strings the code
// uses: no stale keys, the same {placeholders}, plural tables with
// "other", and every string translated.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

/** The strings passed to t() and tn() in the client's code. */
export function usedStrings() {
  const strings = new Set();
  const plurals = new Set();
  const re = /\b(tn?)\(\s*'((?:[^'\\]|\\.)*)'/g;
  for (const f of walk(join(root, 'js'))) {
    for (const [, fn, s] of readFileSync(f, 'utf8').matchAll(re)) {
      const key = s.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
      (fn === 'tn' ? plurals : strings).add(key);
    }
  }
  return { strings, plurals };
}

const holes = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const { strings, plurals } = usedStrings();
const locales = readdirSync(join(root, 'locales')).filter((f) => f.endsWith('.json'));

test('there are 19 languages', () => assert.equal(locales.length, 19));

for (const file of locales) {
  const code = file.replace('.json', '');
  test(`locales/${file}`, () => {
    const data = JSON.parse(readFileSync(join(root, 'locales', file), 'utf8'));
    for (const [k, v] of Object.entries(data)) {
      assert.ok(strings.has(k) || plurals.has(k), `${code}: stale key ${JSON.stringify(k)}`);
      if (plurals.has(k)) {
        assert.equal(typeof v, 'object', `${code}: ${k} must be a plural table`);
        assert.ok(typeof v.other === 'string', `${code}: ${k} has no "other"`);
        for (const form of Object.values(v)) assert.equal(holes(form), holes(k), `${code}: placeholders of ${k}`);
      } else {
        assert.equal(typeof v, 'string', `${code}: ${k}`);
        assert.equal(holes(v), holes(k), `${code}: placeholders of ${JSON.stringify(k)}`);
      }
    }
    for (const k of plurals) assert.ok(k in data, `${code}: missing plural ${JSON.stringify(k)}`);
    if (code !== 'en') {
      const missing = [...strings].filter((k) => !(k in data));
      assert.deepEqual(missing, [], `${code}: untranslated strings`);
    }
  });
}
