// Client security (draft "Client Requirements", plan section 8 "Client
// security"): the code never turns a string into markup or code, user
// text goes into the page as text nodes, and a received file opens inside
// the app only as a raster picture, a video or audio recognised from its
// bytes: never HTML or SVG, whatever its name and media type say.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { installFakeDom, FakeText, FakeElement } from './fake-dom.js';
import { world, connect, waitFor, closeAllClients } from './helpers.js';
import { sniffMedia } from '../js/files.js';
import { memberPicture, chatPicture } from '../js/avatar.js';

installFakeDom();
const { h, userText, append } = await import('../js/ui/dom.js');

afterEach(closeAllClients);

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

// What builds DOM, or runs code, from a string.
const SINKS = [
  /\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\s*\.\s*write(ln)?\b/,
  /\bsrcdoc\b/, /\beval\s*\(/, /\bnew\s+Function\b/, /\bDOMParser\b/, /\bparseFromString\b/,
  /\bcreateContextualFragment\b/, /\bsetHTML(Unsafe)?\b/, /\bset(Timeout|Interval)\s*\(\s*['"`]/,
  /javascript:/i,
];

// The places that are provably safe, each by its exact line.
const ALLOWED = [
  // The page for browsers without modules empties the loading logo with an
  // empty literal: nothing is parsed.
  { file: 'js/nomodule.js', line: "root.innerHTML = '';" },
  // pictures.js parses the SVG of an avatar. That text comes only from
  // js/avatar.js, which builds it from the numbers of a BLAKE2b seed; no
  // text from a message or a peer reaches it (the test "an avatar never
  // carries the text it is drawn for" below).
  { file: 'js/ui/pictures.js', line: 'svgParser ??= new DOMParser();' },
  { file: 'js/ui/pictures.js', line: "const svg = document.importNode(svgParser.parseFromString(svgText, 'image/svg+xml').documentElement, true);" },
];

test('no module builds DOM or runs code from a string', () => {
  const files = [...walk(join(root, 'js')), join(root, 'sw.js')];
  assert.ok(files.length > 40, 'the modules were found');
  assert.ok(files.some((f) => f.includes('/js/ui/')), 'js/ui is scanned');
  const found = [];
  const used = new Set();
  for (const f of files) {
    const rel = relative(root, f);
    readFileSync(f, 'utf8').split('\n').forEach((text, i) => {
      const line = text.trim();
      // comments may name a sink to say it is not used
      if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) return;
      if (!SINKS.some((re) => re.test(line))) return;
      const allow = ALLOWED.findIndex((a) => a.file === rel && a.line === line);
      if (allow >= 0) used.add(allow);
      else found.push(`${rel}:${i + 1}: ${line}`);
    });
  }
  assert.deepEqual(found, [], 'markup or code built from a string');
  const stale = ALLOWED.filter((_, i) => !used.has(i));
  assert.deepEqual(stale, [], 'an allowed place is gone: remove it from ALLOWED');
});

test('the page allows no inline script, no eval and no plugins', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
  assert.ok(csp, 'index.html has a CSP');
  const dirs = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.ok(dirs['script-src'], 'script-src is set');
  for (const bad of ["'unsafe-inline'", "'unsafe-eval'", 'blob:', 'data:', '*']) {
    assert.ok(!dirs['script-src'].includes(bad), `script-src allows ${bad}`);
    assert.ok(!dirs['default-src'].includes(bad), `default-src allows ${bad}`);
  }
  assert.deepEqual(dirs['object-src'], ["'none'"]);
  // a received file reaches the page only through img, video and audio
  assert.equal(dirs['frame-src'], undefined, 'frames fall back to default-src');
  assert.ok(!/<script>/.test(html), 'no inline script in index.html');
});

test('h() and userText() put every string in as text, never as markup', () => {
  const evil = '<img src=x onerror="alert(1)"><script>alert(2)</script>&amp;';
  const el = h('p', { class: 'msg', title: evil, dataset: { name: evil } }, evil, ['nested', [evil]], 42);
  assert.ok(el instanceof FakeElement);
  assert.deepEqual(el.childNodes.map((n) => n instanceof FakeText), [true, true, true, true]);
  assert.deepEqual(el.childNodes.map((n) => n.data), [evil, 'nested', evil, '42']);
  // attribute values are values, not markup
  assert.equal(el.getAttribute('title'), evil);
  assert.equal(el.dataset.name, evil);
  const name = userText('span', evil, { class: 'file-name' });
  assert.equal(name.getAttribute('dir'), 'auto');
  assert.deepEqual(name.childNodes.map((n) => [n instanceof FakeText, n.data]), [[true, evil]]);
  // an element given as a child stays that element; a string never becomes one
  const inner = h('b', null, 'x');
  append(el, [inner, '<b>y</b>']);
  assert.equal(el.childNodes.at(-2), inner);
  assert.ok(el.childNodes.at(-1) instanceof FakeText);
});

test('an avatar never carries the text it is drawn for', () => {
  const secret = new Uint8Array(32).fill(3);
  for (const from of ['"><script>alert(1)</script>', '<foreignObject><iframe srcdoc="x"/>', 'AAECAwQFBgcICQoLDA0ODw']) {
    const svg = memberPicture(secret, from);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="[-\d. ]+">.*<\/svg>$/);
    assert.ok(!svg.includes(from), 'the member id is not in the picture');
    assert.doesNotMatch(svg, /<script|<foreignObject|<iframe|href|on\w+=|style=/i);
  }
  assert.doesNotMatch(chatPicture(secret, 'group'), /<script|<foreignObject|href|on\w+=/i);
});

// ---- received files ----------------------------------------------------

const ascii = (s) => new TextEncoder().encode(s);
const MEDIA = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/flac', 'audio/wav']);

const HOSTILE = [
  '<!DOCTYPE html><script>alert(1)</script>',
  '<html><body onload=alert(1)>',
  '<HTML><SCRIPT>alert(1)</SCRIPT>',
  '﻿<html><script>alert(1)</script>',
  '   \r\n\t<html>',
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  '﻿<svg onload=alert(1)>',
  '<!-- x --><svg/onload=alert(1)>',
  '<head><meta http-equiv="refresh" content="0;url=https://example.org/"></head>',
  '<?xml version="1.0"?><!DOCTYPE svg><svg/>',
  '<xml><x:script xmlns:x="http://www.w3.org/1999/xhtml">alert(1)</x:script></xml>',
];

test('HTML, SVG and XML bytes are never taken for a picture, a video or audio', () => {
  for (const text of HOSTILE) assert.equal(sniffMedia(ascii(text).subarray(0, 32)), null, JSON.stringify(text));
  // what sniffMedia ever answers is a raster picture, a video or audio
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
  const heads = [[0xff, 0xd8, 0xff], [0x89, ...ascii('PNG\r\n\x1a\n')], [...ascii('GIF89a')], [...ascii('RIFF\0\0\0\0WEBP')],
    [0x1a, 0x45, 0xdf, 0xa3], [...ascii('\0\0\0\x18ftyp')], [...ascii('<svg')], [...ascii('<html')],
    [...ascii('RIFF\0\0\0\0WAVE')], [...ascii('OggS')], [...ascii('fLaC')], [...ascii('ID3')], [0xff, 0xfb], [0xff, 0xf1]];
  for (let i = 0; i < 20000; i++) {
    const head = heads[i % heads.length];
    const b = new Uint8Array(32).map(rnd);
    if (i % 3) b.set(head.slice(0, 32));
    const kind = sniffMedia(b);
    assert.ok(kind === null || MEDIA.has(kind), `sniffMedia answered ${kind}`);
  }
});

test('a received file whose name and media type claim a picture is not opened when its bytes are HTML or SVG', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const files = [
    { name: 'photo.png', mime: 'image/png', text: HOSTILE[0] },
    { name: 'cat.jpg', mime: 'image/jpeg', text: HOSTILE[6] },
    { name: 'page.html', mime: 'text/html', text: HOSTILE[1] },
    { name: 'logo.svg', mime: 'image/svg+xml', text: HOSTILE[5] },
    { name: 'clip.mp4', mime: 'video/mp4', text: HOSTILE[3] },
  ];
  for (const f of files) await Bob.sendFile(chatId, { data: ascii(f.text), name: f.name, mime: f.mime });
  // a real picture in the same chat is opened: the check is not "never"
  const gif = ascii('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
  await Bob.sendFile(chatId, { data: gif, name: 'dot.gif', mime: 'application/octet-stream' });
  let got;
  await waitFor(async () => (got = (await Alice.messages(chatId)).filter((m) => m.type === 'file' && !m.pending)).length === files.length + 1,
    5000, 'every file message');
  for (const m of got) {
    const r = await Alice.downloadFile(chatId, m.seq);
    assert.equal(r.status, 'complete');
    const bytes = await Alice.readFile(r.key);
    // what js/ui/message.js decides with: the first 32 bytes, not mime or name
    const kind = sniffMedia(bytes.subarray(0, 32));
    if (m.file.name === 'dot.gif') assert.equal(kind, 'image/gif');
    else assert.equal(kind, null, `${m.file.name} (${m.file.mime}) would open inside the app`);
  }
});

test('the interface decides how a received file opens from its bytes alone', () => {
  const ui = join(root, 'js', 'ui');
  const sources = Object.fromEntries(walk(ui).map((f) => [relative(ui, f), readFileSync(f, 'utf8')]));
  // the media type a sender wrote is never read by the interface
  for (const [f, src] of Object.entries(sources)) assert.doesNotMatch(src, /\.mime\b/, `${f} reads a message's mime`);
  // every blob URL of a received file is typed by sniffMedia() or is a JPEG preview
  const calls = [];
  for (const [f, src] of Object.entries(sources)) {
    for (const m of src.matchAll(/\bblobURL\(\s*[^,()]+,\s*([^)]+)\)(\s*\{)?/g)) {
      if (m[2]) continue; // the definition
      calls.push([f, m[1].trim()]);
    }
  }
  assert.ok(calls.length >= 3, 'the blob URLs were found');
  for (const [f, arg] of calls) assert.ok(arg === 'kind' || arg === "'image/jpeg'", `${f}: blobURL typed by ${arg}`);
  const message = sources['message.js'];
  assert.match(message, /const kind = sniffMedia\(new Uint8Array\(await file\.slice\(0, 32\)\.arrayBuffer\(\)\)\);/);
  assert.match(message, /if \(kind && kind !== 'image\/heic' && !audio\) \{\s*const url = blobURL\(file, kind\);/);
  // a file that is not shown leaves the app only as a download of no type,
  // or shared with the type its bytes show or its name says, never the
  // sender's (Chrome on Android shares no file of no type)
  assert.match(sources['dom.js'], /export function download\(data, name, mime = 'application\/octet-stream'\)/);
  assert.match(sources['media.js'], /new File\(\[file\], name, \{ type: shareType\(name, kind\) \}\)/);
  assert.match(sources['media.js'], /export function shareType\(name, kind\) \{/);
  for (const m of message.matchAll(/fileActions\(file, name, \{[^}]*\}\)/g)) assert.match(m[0], /\bkind\b/, 'the sniffed kind is passed on');
});
