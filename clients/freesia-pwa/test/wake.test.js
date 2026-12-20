// The network is back, or the app is on screen again (client.wake()): the
// wait for the next attempt to connect ends, without hammering a server.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../js/wire.js';
import { world, connect, newClient, gatedWebSocket, waitFor, texts, closeAllClients, copyStorage } from './helpers.js';

afterEach(closeAllClients);

/** A clock moved by hand; its timers stand still while the device sleeps. */
function handClock() {
  let now = 0;
  let slept = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => now + slept,
    sleep(ms) { slept += ms; },
    setTimeout: (f, ms) => { timers.set(++id, { at: now + ms, f }); return id; },
    clearTimeout: (t) => timers.delete(t),
    random: () => 1,
    run(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].f();
      }
      now = end;
    },
  };
}

/** A connection to a server that cannot be reached; `tries` holds the times of its attempts. */
function unreachable() {
  const clock = handClock();
  const tries = [];
  class Dead {
    constructor() {
      tries.push(clock.now());
      queueMicrotask(() => this.onclose?.());
    }
    close() {}
  }
  const c = new Connection('ws://x/', { WebSocket: Dead, clock, hooks: { wanted: () => true } });
  c.acceptedBefore = true;
  return { c, clock, tries };
}

const settle = () => new Promise((r) => setImmediate(r));

test('wake() ends a long wait, and the delays grow again from the shortest', async () => {
  const { c, clock, tries } = unreachable();
  c.ensure();
  await settle();
  for (let i = 0; i < 400; i++) { clock.run(1000); await settle(); }
  const gap = tries.at(-1) - tries.at(-2);
  assert.ok(gap >= 60000, `the delay has grown: ${gap}`);
  clock.run(61000 - (clock.now() - tries.at(-1))); // just after an attempt
  await settle();
  const from = clock.now();
  const n = tries.length;
  c.wake();
  for (let i = 0; i < 16; i++) { clock.run(500); await settle(); }
  assert.deepEqual(tries.slice(n).map((t) => t - from), [1000, 3000, 7000]);
});

test('wake() after the device slept during the wait', async () => {
  const { c, clock, tries } = unreachable();
  c.ensure();
  await settle();
  for (let i = 0; i < 200; i++) { clock.run(1000); await settle(); }
  clock.run(61000 - (clock.now() - tries.at(-1))); // just after an attempt
  await settle();
  clock.sleep(3600000);
  const from = clock.now();
  const n = tries.length;
  c.wake();
  for (let i = 0; i < 3; i++) { clock.run(500); await settle(); }
  assert.deepEqual(tries.slice(n).map((t) => t - from), [1000]);
});

test('wake() again and again makes no more attempts than one a second', async () => {
  const { c, clock, tries } = unreachable();
  c.ensure();
  await settle();
  for (let i = 0; i < 100; i++) { clock.run(1000); await settle(); }
  const n = tries.length;
  for (let i = 0; i < 100; i++) { c.wake(); clock.run(100); await settle(); } // ten seconds
  const more = tries.length - n;
  assert.ok(more >= 5 && more <= 10, `${more} attempts in 10 s`);
});

test('wake() leaves a connection that is open, refused, idle or closed as it is', async () => {
  for (const status of ['open', 'refused', 'idle']) {
    const { c, tries } = unreachable();
    c.status = status;
    c.wake();
    await settle();
    assert.deepEqual([c.status, tries.length, c.timer], [status, 0, null]);
  }
  const { c, clock, tries } = unreachable();
  c.ensure();
  await settle();
  c.close();
  const n = tries.length;
  c.wake();
  clock.run(100000);
  assert.equal(tries.length, n);
});

test('a message sent while the client was offline arrives soon after wake()', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b']);
  const id = await connect(a, b, 'B', 'A');
  a.close();
  const { WebSocket, gate } = gatedWebSocket(srv, 'a2');
  // a first delay already as long as the longest one
  const a2 = await newClient(WebSocket, { storage: copyStorage(a.storage), fileStore: a.files_ });
  await waitFor(() => a2.status()[srv.url] === 'open');
  gate.down = true;
  const conn = a2.boxes.conns.values().next().value;
  conn.backoff = 6;
  for (const c of [...srv.conns]) if (c.ws.name === 'a2') srv._close(c, 1006);
  await waitFor(() => a2.status()[srv.url] === 'waiting');
  assert.ok(conn.nextAt - Date.now() > 20000);
  await b.send(id, 'hello');
  gate.down = false;
  a2.wake();
  await waitFor(async () => (await texts(a2, id)).includes('hello'), 3000, 'the message');
});
