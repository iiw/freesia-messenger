// sw.js run in a small stand-in for a service worker's global scope:
// the app's registration and a push registration (push/<hash>/) share
// the origin's caches, and only the app's worker may fill or clear them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'sw.js'), 'utf8');
const VERSION = src.match(/const VERSION = '(\d+)'/)[1];
const APP = 'https://chat.example/app/';

/** The origin's caches: name -> Map(url -> body). */
function originCaches() {
  const all = new Map();
  const open = (name) => {
    if (!all.has(name)) all.set(name, new Map());
    const c = all.get(name);
    return {
      addAll: async (reqs) => { for (const r of reqs) c.set(r.url, `${name} shell`); },
      match: async (r) => {
        const k = typeof r === 'string' ? new URL(r, APP).href : r.url;
        return c.has(k) ? new Response(c.get(k)) : undefined;
      },
      put: async (k, v) => { c.set(new URL(k, APP).href, v instanceof Response ? await v.text() : v); },
    };
  };
  return {
    all,
    api: {
      keys: async () => [...all.keys()],
      has: async (name) => all.has(name),
      open: async (name) => open(name),
      delete: async (name) => all.delete(name),
    },
  };
}

/**
 * Loads sw.js as the worker of `scope`; returns fire(type, data) that runs
 * an event to its end. `registration` and `clients` add to the stand-ins.
 */
function worker(scope, caches, registration = {}, clients = {}) {
  const handlers = {};
  const self = {
    location: new URL('sw.js', APP),
    registration: { scope, ...registration },
    clients: { claim: async () => {}, matchAll: async () => [], ...clients },
    addEventListener: (t, f) => { handlers[t] = f; },
    skipWaiting: async () => { self.skipped = true; },
  };
  vm.runInNewContext(src, { self, caches: caches.api, URL, Request: class { constructor(u) { this.url = new URL(u, APP).href; } }, Response, console, fetch: async () => new Response('network') });
  const fire = async (type, data = {}) => {
    const waits = [];
    let answer;
    handlers[type]?.({ ...data, waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; } });
    await Promise.all(waits);
    return answer && (await (await answer).text());
  };
  fire.self = self;
  return fire;
}

test('a push worker of a new version keeps the shell the app runs from; the app worker replaces it', async () => {
  const caches = originCaches();
  const old = `freesia-${Number(VERSION) - 1}`;
  (await caches.api.open(old)).put(`${APP}index.html`, 'old shell');
  (await caches.api.open('freesia-strings')).put('strings', '{}');

  // the push worker takes over at once (no page waits for it)
  const push = worker(`${APP}push/abc/`, caches);
  await push('install');
  await push('activate');
  assert.deepEqual([...caches.all.keys()].sort(), [old, 'freesia-strings'].sort(),
    'nothing added, nothing deleted by a push worker');

  // the app's worker after "Update"
  const app = worker(APP, caches);
  await app('install');
  assert.ok(caches.all.get(`freesia-${VERSION}`)?.has(`${APP}index.html`), 'the new shell is cached');
  await app('activate');
  assert.deepEqual([...caches.all.keys()].sort(), [`freesia-${VERSION}`, 'freesia-strings', 'freesia-approved'].sort(),
    'the old shell goes, the strings stay');
});

test('every push shows one generic notification: the earlier one is closed first', async () => {
  const shown = [];
  const reg = {
    getNotifications: async () => shown.filter((n) => !n.closed),
    showNotification: async (title, opts) => { shown.push({ title, ...opts, close() { this.closed = true; } }); },
  };
  const push = worker(`${APP}push/abc/`, originCaches(), reg);
  await push('push');
  await push('push');
  assert.equal(shown.length, 2);
  assert.ok(shown[0].closed, 'the first was closed before the second');
  assert.ok(!shown[1].closed);
  for (const n of shown) {
    assert.equal(n.tag, 'freesia');
    assert.equal(n.renotify, true);
    assert.equal(n.title, 'Freesia');
    assert.equal(n.body, 'New message', 'nothing from the message: the push carries nothing');
  }
});

test('a click on the notification focuses the open app, or opens it at its root', async () => {
  const opened = [];
  const notification = { close() {} };
  const push = (windows) => worker(`${APP}push/abc/`, originCaches(), {},
    { matchAll: async () => windows, openWindow: async (url) => { opened.push(url); } });
  await push([])('notificationclick', { notification });
  assert.deepEqual(opened, [APP], 'opened at the app root, not at the push scope');
  let focused = false;
  await push([{ url: 'https://chat.example/elsewhere/' }, { url: `${APP}#chat`, focus: () => { focused = true; } }])('notificationclick', { notification });
  assert.ok(focused);
  assert.deepEqual(opened, [APP], 'nothing more opened');
});

/** Sends `data` to a worker as the page does, with a port; resolves its answer. */
async function post(fire, data) {
  let answer;
  await fire('message', { data, ports: [{ postMessage: (m) => { answer = m; } }] });
  return answer && JSON.parse(JSON.stringify(answer)); // an object of the worker's realm
}

const get = (fire, path, mode = 'no-cors') => fire('fetch', { request: { method: 'GET', url: `${APP}${path}`, mode } });

test('a new version the browser activates by itself serves the approved shell until "Update"', async () => {
  const caches = originCaches();
  const old = String(Number(VERSION) - 1);
  (await caches.api.open(`freesia-${old}`)).put(`${APP}index.html`, 'old shell');
  (await caches.api.open('freesia-approved')).put('version', old);

  // every window was closed: the browser activates the waiting worker, no "Update"
  const app = worker(APP, caches);
  await app('install');
  await app('activate');
  assert.ok(caches.all.has(`freesia-${old}`), 'the approved shell stays');
  assert.equal(await get(app, '', 'navigate'), 'old shell', 'the page comes from the approved version');
  assert.deepEqual(await post(app, { type: 'state' }), { version: VERSION, pending: true });
  assert.equal(app.self.skipped, undefined);

  // the user taps "Update"
  assert.deepEqual(await post(app, { type: 'update' }), { approved: VERSION });
  assert.ok(!caches.all.has(`freesia-${old}`), 'the old shell goes once approved');
  assert.equal(caches.all.get('freesia-approved').get(`${APP}version`), VERSION);
  assert.equal(await get(app, '', 'navigate'), `freesia-${VERSION} shell`, 'the new version serves its own shell');
  assert.deepEqual(await post(app, { type: 'state' }), { version: VERSION, pending: false });
});

test('"Update" sent to a waiting worker approves it and lets it take over', async () => {
  const caches = originCaches();
  const old = String(Number(VERSION) - 1);
  (await caches.api.open(`freesia-${old}`)).put(`${APP}index.html`, 'old shell');
  (await caches.api.open('freesia-approved')).put('version', old);
  const app = worker(APP, caches, { waiting: {} });
  await app('install');
  await app('message', { data: { type: 'update' } }); // the page of the old version sends no port
  assert.equal(app.self.skipped, true);
  // until it activates, the active worker still serves the old shell, offline too
  assert.ok(caches.all.has(`freesia-${old}`), 'the old shell stays until activate');
  await app('activate');
  assert.deepEqual([...caches.all.keys()].sort(), ['freesia-approved', `freesia-${VERSION}`].sort());
  assert.deepEqual(await post(app, { type: 'state' }), { version: VERSION, pending: false });
});

test('a first install, or a shell that is gone, approves the version that is there', async () => {
  const caches = originCaches();
  (await caches.api.open('freesia-approved')).put('version', '1'); // its shell was evicted
  const app = worker(APP, caches);
  await app('install');
  await app('activate');
  assert.equal(caches.all.get('freesia-approved').get(`${APP}version`), VERSION);
  assert.deepEqual(await post(app, { type: 'state' }), { version: VERSION, pending: false });
});
