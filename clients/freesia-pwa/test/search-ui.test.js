// Search results a page at a time (js/ui/search.js showPages): the next
// page is asked for only once the end of the list comes near the screen,
// goes on after the last message shown, and stops for a stale search.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './fake-dom.js';

installFakeDom();
const { h } = await import('../js/ui/dom.js');
const { showPages } = await import('../js/ui/search.js');

/** A stand-in for IntersectionObserver: `fire()` brings every watched element into view. */
function fakeObserver() {
  const live = new Set();
  globalThis.IntersectionObserver = class {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.els = []; live.add(this); }
    observe(el) { this.els.push(el); }
    disconnect() { live.delete(this); }
  };
  return { count: () => live.size, roots: () => [...live].map((o) => o.opts?.root ?? null), fire: () => { for (const o of [...live]) o.cb(o.els.map((target) => ({ target, isIntersecting: true }))); } };
}

const msg = (n) => ({ seq: n, text: `note ${n}` });
const texts = (el) => el.childNodes.filter((c) => c.tagName === 'P').map((c) => c.childNodes.map((t) => t.data).join(''));
const settle = () => new Promise((r) => setImmediate(r));

test('the next page comes once the end of the list is near, after the last message shown', async () => {
  const io = fakeObserver();
  const list = h('div');
  const asked = [];
  const pages = { 2: { total: 5, messages: [msg(3), msg(4)] }, 4: { total: 5, messages: [msg(5)] } };
  const find = async (after) => { asked.push(after.seq); return pages[after.seq]; };
  showPages(list, { total: 5, messages: [msg(1), msg(2)] }, find, (m) => h('p', null, m.text), () => true);
  assert.deepEqual(texts(list), ['note 1', 'note 2']);
  assert.deepEqual(asked, [], 'nothing more is asked for before the end is near');
  io.fire();
  await settle();
  assert.deepEqual(asked, [2]);
  assert.deepEqual(texts(list), ['note 1', 'note 2', 'note 3', 'note 4']);
  io.fire();
  await settle();
  assert.deepEqual(texts(list), ['note 1', 'note 2', 'note 3', 'note 4', 'note 5']);
  assert.equal(io.count(), 0, 'all shown: nothing is watched any more');
  assert.equal(list.childNodes.length, 5, 'no end marker is left');
  delete globalThis.IntersectionObserver;
});

test('a list that scrolls in a box of its own is watched in that box', () => {
  const io = fakeObserver();
  const box = h('div');
  showPages(box, { total: 2, messages: [msg(1)] }, async () => null, (m) => h('p', null, m.text), () => true, box);
  assert.deepEqual(io.roots(), [box], 'the head start counts inside the box, not the page');
  delete globalThis.IntersectionObserver;
});

test('a stale search asks for no more pages', async () => {
  const io = fakeObserver();
  const list = h('div');
  let current = true;
  let asked = 0;
  showPages(list, { total: 3, messages: [msg(1)] }, async () => { asked++; return { total: 3, messages: [msg(2)] }; },
    (m) => h('p', null, m.text), () => current);
  current = false; // a newer search started
  io.fire();
  await settle();
  assert.equal(asked, 0);
  assert.deepEqual(texts(list), ['note 1']);
  delete globalThis.IntersectionObserver;
});
