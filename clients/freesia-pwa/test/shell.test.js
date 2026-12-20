// The service worker must cache every file of the app shell: a file
// missing from SHELL in sw.js breaks the client offline, an extra one
// breaks installation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const SKIP = [/^test\//, /(^|\/)README\.md$/, /(^|\/)LICENSE$/, /(^|\/)\.DS_Store$/, /^sw\.js$/, /^package\.json$/];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(relative(root, p));
  }
  return out;
}

test('sw.js caches exactly the files of the client', () => {
  const src = readFileSync(join(root, 'sw.js'), 'utf8');
  const list = src.slice(src.indexOf('const SHELL = ['), src.indexOf('];', src.indexOf('const SHELL = [')));
  const shell = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).filter((p) => p !== './').sort();
  const files = walk(root).filter((p) => !SKIP.some((re) => re.test(p))).sort();
  assert.deepEqual(shell, files);
});
