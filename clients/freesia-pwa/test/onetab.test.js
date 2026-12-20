// One tab at a time (js/ui/onetab.js): the tab that runs holds a lock, a
// second one waits and may take over. Tabs are simulated over Node's own
// BroadcastChannel and a small Web Locks stand-in: no browser runs here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onlyTab } from '../js/ui/onetab.js';

/** Web Locks for one lock name: a queue, `signal` and `steal`; `client` is the page. */
class Locks {
  constructor() { this.holder = null; this.queue = []; }
  request(client, options, cb) {
    return new Promise((resolve, reject) => {
      const r = { client, cb, reject };
      if (options.steal) {
        this.holder?.reject(new DOMException('stolen', 'AbortError'));
        this.holder = r;
        r.cb();
        return;
      }
      options.signal?.addEventListener('abort', () => {
        if (!this.queue.includes(r)) return;
        this.queue = this.queue.filter((x) => x !== r);
        reject(options.signal.reason);
      });
      this.queue.push(r);
      this._grant();
    });
  }
  _grant() {
    queueMicrotask(() => {
      if (this.holder || !this.queue.length) return;
      this.holder = this.queue.shift();
      this.holder.cb();
    });
  }
  leave(client) {
    this.queue = this.queue.filter((r) => r.client !== client);
    if (this.holder?.client === client) { this.holder = null; this._grant(); }
  }
}

/** A browser tab: load() runs the guard as main.js does; a reload is a new page. */
class Tab {
  constructor(locks) {
    this.locks = locks;
    this.session = new Map();
    this.frozen = false;
    this.loads = 0;
    this.load();
  }
  load() {
    this.loads++;
    this.state = 'loading';
    const page = this.page = { channels: [] };
    const tab = this;
    onlyTab((take) => { if (tab.page === page) { tab.state = 'waiting'; tab.take = take; } }, {
      navigator: { locks: {
        request: (name, options, cb) => this.locks.request(page, options, cb),
        query: async () => ({ held: this.locks.holder ? [{ name: 'freesia-tab' }] : [] }),
      } },
      document: { visibilityState: 'visible', addEventListener: (type, f) => { page.show = f; } },
      sessionStorage: {
        getItem: (k) => this.session.get(k) ?? null, setItem: (k, v) => this.session.set(k, v), removeItem: (k) => this.session.delete(k),
      },
      location: { reload: () => { if (tab.page === page) { tab.close(); tab.load(); } } },
      BroadcastChannel: class extends BroadcastChannel {
        constructor(name) { super(name); this.unref(); page.channels.push(this); }
        set onmessage(f) { super.onmessage = (e) => { if (!tab.frozen) f(e); }; }
      },
    }).then(() => { if (tab.page === page) tab.state = 'running'; });
  }
  close() {
    for (const c of this.page.channels) c.close();
    const page = this.page;
    this.page = null;
    this.state = 'closed';
    this.locks.leave(page);
  }
}

const until = async (what, f) => {
  for (const end = Date.now() + 8000; !f();) {
    assert.ok(Date.now() < end, what);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('a second tab waits, takes over when asked, and the first one then waits', async () => {
  const locks = new Locks();
  const a = new Tab(locks);
  await until('the only tab runs', () => a.state === 'running');
  const b = new Tab(locks);
  await until('the second tab waits', () => b.state === 'waiting');
  assert.equal(a.state, 'running');
  b.take();
  await until('the second tab runs', () => b.state === 'running');
  await until('the first tab waits', () => a.state === 'waiting');
  assert.equal(b.state, 'running');
  a.close();
  b.close();
});

test('a waiting tab starts when it is shown after the running one closed', async () => {
  const locks = new Locks();
  const a = new Tab(locks);
  await until('runs', () => a.state === 'running');
  const b = new Tab(locks);
  await until('waits', () => b.state === 'waiting');
  await b.page.show();
  assert.equal(b.loads, 1, 'the other tab still runs');
  a.close();
  await b.page.show();
  await until('starts', () => b.state === 'running');
  assert.equal(b.loads, 2, 'a new load, with the files of the current version');
  b.close();
});

test('a reload does not show the waiting screen', async () => {
  const locks = new Locks();
  const a = new Tab(locks);
  await until('runs', () => a.state === 'running');
  a.close();
  a.load();
  await until('runs again', () => a.state === 'running');
  assert.equal(a.loads, 2);
  // nor does it give a waiting tab the place
  const b = new Tab(locks);
  await until('waits', () => b.state === 'waiting');
  a.close();
  a.load();
  await until('runs a third time', () => a.state === 'running');
  assert.equal(b.state, 'waiting');
  a.close();
  b.close();
});

test('the lock of a frozen tab is taken away', async () => {
  const locks = new Locks();
  const a = new Tab(locks);
  await until('runs', () => a.state === 'running');
  a.frozen = true;
  const b = new Tab(locks);
  await until('waits', () => b.state === 'waiting');
  b.take();
  await until('runs', () => b.state === 'running');
  await until('the first tab reloads and waits', () => a.state === 'waiting');
  a.close();
  b.close();
});

test('with three tabs open, the one the user chose runs', async () => {
  const locks = new Locks();
  const tabs = [new Tab(locks)];
  await until('runs', () => tabs[0].state === 'running');
  tabs.push(new Tab(locks), new Tab(locks));
  await until('both wait', () => tabs[1].state === 'waiting' && tabs[2].state === 'waiting');
  tabs[2].take();
  await until('the chosen one runs', () => tabs[2].state === 'running');
  await until('the others wait', () => tabs[0].state === 'waiting' && tabs[1].state === 'waiting');
  assert.equal(tabs[2].state, 'running');
  for (const t of tabs) t.close();
});
