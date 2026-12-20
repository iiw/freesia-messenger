// js/rescue.js: a version that does not start still offers "Update"
// (review 18). Without it the worker kept serving the approved, broken
// version for good. Runs the plain script in a context with a fake page
// and a fake service worker registration.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../js/rescue.js', import.meta.url), 'utf8');

function el(tag) {
  return {
    tag, children: [], attrs: {}, textContent: '', className: '', disabled: false,
    appendChild(c) { this.children.push(c); return c; },
    replaceChildren(...c) { this.children = c; },
    querySelector(sel) { return sel === '.loading' ? this.children.find((c) => c.className === 'loading') || null : null; },
    setAttribute(k, v) { this.attrs[k] = v; },
  };
}

const text = (e) => e.textContent + e.children.map(text).join(' ');
const find = (e, tag) => (e.tag === tag ? e : e.children.map((c) => find(c, tag)).find(Boolean));

// A worker that answers 'state' and 'update' like sw.js.
function worker(log, { pending = false } = {}) {
  return {
    state: 'activated',
    postMessage(m, ports) {
      log.push(m.type);
      const answer = m.type === 'state' ? { pending } : m.type === 'update' ? { approved: '1' } : null;
      if (ports?.[0] && answer) queueMicrotask(() => ports[0].onmessage?.({ data: answer }));
    },
    addEventListener() {},
  };
}

function page({ controller = true, reg, loading = true }) {
  const root = el('main');
  if (loading) { const l = el('div'); l.className = 'loading'; root.appendChild(l); }
  const timers = [];
  const ctx = {
    reloads: 0, log: [],
    document: { getElementById: (id) => (id === 'app' ? root : null), createElement: el },
    navigator: {
      serviceWorker: {
        controller: controller ? {} : null,
        getRegistration: async () => reg,
        addEventListener: (type, f) => { if (type === 'controllerchange') ctx.onchange = f; },
      },
    },
    MessageChannel: class { constructor() { this.port1 = {}; this.port2 = this.port1; } },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
    clearTimeout() {},
    queueMicrotask,
    Promise,
  };
  ctx.location = { reload: () => { ctx.reloads++; } };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, root, timers };
}

const settle = () => new Promise((r) => setImmediate(r));

test('a page the worker serves that never started shows Update after 15 s', () => {
  const { root, timers } = page({ reg: null });
  const watch = timers.find((t) => t.ms === 15000);
  assert.ok(watch, 'a watchdog');
  watch.f();
  assert.match(text(root), /could not start/);
  assert.ok(find(root, 'button'), 'an Update button');
});

test('the watchdog stays quiet once main.js started, or without a worker', () => {
  const a = page({ reg: null });
  a.ctx.freesiaStarted = true;
  a.timers.find((t) => t.ms === 15000).f();
  assert.doesNotMatch(text(a.root), /could not start/);
  const b = page({ controller: false, reg: null });
  b.timers.find((t) => t.ms === 15000).f();
  assert.doesNotMatch(text(b.root), /could not start/);
  // an older main.js that sets no flag, but whose app is on screen
  const c = page({ reg: null, loading: false });
  c.timers.find((t) => t.ms === 15000).f();
  assert.equal(c.root.children.length, 0);
});

test('Update approves a newer active version that waits for approval, and reloads', async () => {
  const log = [];
  const reg = { active: worker(log, { pending: true }), waiting: null, installing: null, update: async () => { log.push('fetch'); } };
  const { ctx, root } = page({ reg });
  ctx.freesiaRescue('boom');
  assert.match(text(root), /boom/);
  find(root, 'button').onclick();
  for (let i = 0; i < 5; i++) await settle();
  assert.ok(log.includes('update'), log.join());
  assert.ok(!log.includes('fetch'), 'no network needed');
  assert.equal(ctx.reloads, 1);
});

test('Update fetches a newer version and hands over to it', async () => {
  const log = [];
  const reg = { active: worker(log), waiting: null, installing: null };
  reg.update = async () => { log.push('fetch'); reg.waiting = worker(log); };
  const { ctx, root } = page({ reg });
  ctx.freesiaRescue('');
  find(root, 'button').onclick();
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual(log.filter((x) => x !== 'state'), ['fetch', 'update']);
  ctx.onchange();
  assert.equal(ctx.reloads, 1);
});

test('without a newer version the screen says so and the button works again', async () => {
  const log = [];
  const reg = { active: worker(log), waiting: null, installing: null, update: async () => { log.push('fetch'); } };
  const { ctx, root } = page({ reg });
  ctx.freesiaRescue('');
  const button = find(root, 'button');
  button.onclick();
  for (let i = 0; i < 5; i++) await settle();
  assert.match(text(root), /No newer version/);
  assert.equal(button.disabled, false);
  assert.equal(ctx.reloads, 0);
});

test('a newer version whose install fails is told as a failure', async () => {
  const log = [];
  const reg = { active: worker(log), waiting: null, installing: null };
  reg.update = async () => { reg.installing = { state: 'redundant', addEventListener() {} }; };
  const { ctx, root } = page({ reg });
  ctx.freesiaRescue('');
  find(root, 'button').onclick();
  for (let i = 0; i < 5; i++) await settle();
  assert.match(text(root), /could not be installed/);
});
