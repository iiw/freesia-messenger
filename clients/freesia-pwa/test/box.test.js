// Receiving rules (cursor, generation, gaps, deleted records), own-record
// detection on resend, refused connections and the keepalive probe, with
// the in-memory server as a fake transport.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { waitFor } from './helpers.js';
import { BoxManager } from '../js/box.js';
import { Connection, PROTOCOL_VERSION } from '../js/wire.js';
import { boxKeys, random, sealText, openPadded } from '../js/crypto.js';
import { fromUtf8 } from '../js/json.js';

function setup(opts = {}) {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const mgr = new BoxManager({ WebSocket: srv.WebSocket, timing: opts.timing });
  return { srv, mgr, invite };
}

/** Writes texts to a new box with a separate manager; returns the keys. */
async function makeBox(srv, invite, texts) {
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  const keys = boxKeys(random(32));
  for (const [i, t] of texts.entries()) {
    const r = await w.put({ keys, server: srv.url }, sealText(keys, t), i === 0 ? { invite } : {});
    assert.ok(r.ok, 'stored ' + t);
  }
  w.closeAll();
  return keys;
}

function follower(mgr, srv, keys, extra = {}) {
  const got = [];
  const events = [];
  const box = mgr.follow({
    keys, server: srv.url, cursor: extra.cursor || 0, gen: extra.gen ?? null, priority: 1,
    handler: {
      onRecord: (b, r) => { got.push({ seq: r.seq, text: fromUtf8(openPadded(keys, r.record)), contiguous: r.contiguous }); },
      onGone: (b, reason) => events.push(reason),
      onServerLost: () => { events.push('lost'); return extra.reread === true; },
    },
  });
  return { box, got, events };
}

test('a followed box is read in order of seq, and new records arrive through the subscription', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a', 'b', 'c']);
  const { box, got } = follower(mgr, srv, keys);
  await waitFor(() => box.synced, 2000, 'sync');
  assert.deepEqual(got.map((g) => g.text), ['a', 'b', 'c']);
  assert.ok(got.every((g) => g.contiguous));
  assert.equal(box.cursor, 3);
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys, server: srv.url }, sealText(keys, 'd'));
  await waitFor(() => got.length === 4);
  assert.equal(got[3].seq, 4);
  w.closeAll(); mgr.closeAll();
});

test('a gap in the subscription is filled with get from the cursor before the kept record', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const { box, got } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  // the server "forgets" to deliver seq 2 to the subscriber
  srv.hooks.send = (conn, h) => !(h.t === 'rec' && h.n === undefined && h.seq === 2);
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys, server: srv.url }, sealText(keys, 'b'));
  await w.put({ keys, server: srv.url }, sealText(keys, 'c'));
  await waitFor(() => got.length === 3, 2000, 'gap filled');
  assert.deepEqual(got.map((g) => [g.seq, g.text]), [[1, 'a'], [2, 'b'], [3, 'c']]);
  const gets = srv.log.filter((l) => l.header.t === 'get' && l.header.after === 1);
  assert.ok(gets.length >= 1, 'a get with after = cursor was sent');
  w.closeAll(); mgr.closeAll();
});

test('a kept record deleted before the gap is read is still processed: the client received it', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const { box, got } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  const stored = () => srv.boxes.get(keys.idText).records;
  srv.hooks.send = (conn, h) => {
    if (h.t !== 'rec' || h.n !== undefined) return true;
    if (h.seq === 2) return false; // seq 2 is not delivered to the subscriber
    // seq 3 is delivered, then records 1 to 3 are deleted before the gap is read
    if (h.seq === 3) queueMicrotask(() => stored().splice(0, stored().length));
    return true;
  };
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys, server: srv.url }, sealText(keys, 'b'));
  await w.put({ keys, server: srv.url }, sealText(keys, 'c'));
  await waitFor(() => box.cursor === 3, 2000, 'gap read');
  assert.deepEqual(got.map((g) => [g.seq, g.text]), [[1, 'a'], [3, 'c']]);
  assert.equal(stored().length, 0, 'the server holds none of them');
  assert.ok(srv.log.some((l) => l.header.t === 'get' && l.header.after === 1), 'the gap was read');
  w.closeAll(); mgr.closeAll();
});

test('a connection lost while a gap is read: the missing record is read after the reconnect, in order', async () => {
  for (const deleted of [false, true]) {
    const { srv, mgr, invite } = setup();
    const keys = await makeBox(srv, invite, ['a']);
    const { box, got } = follower(mgr, srv, keys);
    await waitFor(() => box.synced);
    srv.hooks.send = (conn, h) => !(h.t === 'rec' && h.n === undefined && h.seq === 2);
    let cut = false;
    srv.hooks.beforeRequest = (conn, h) => {
      if (cut || h.t !== 'get' || h.after !== 1 || !box.aside.size) return undefined;
      cut = true;
      // with `deleted`, the record kept aside is gone from the server by then
      if (deleted) srv.boxes.get(keys.idText).records.pop();
      srv.dropAll();
      return 'drop';
    };
    const w = new BoxManager({ WebSocket: srv.WebSocket });
    await w.put({ keys, server: srv.url }, sealText(keys, 'b'));
    await w.put({ keys, server: srv.url }, sealText(keys, 'c'));
    await waitFor(() => got.length === 3, 5000, 'everything after the reconnect');
    assert.ok(cut);
    assert.deepEqual(got.map((g) => [g.seq, g.text]), [[1, 'a'], [2, 'b'], [3, 'c']]);
    assert.equal(box.aside.size, 0);
    w.closeAll(); mgr.closeAll();
  }
});

test('records deleted as a prefix: later records are processed, the cursor rises to the head', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a', 'b', 'c']);
  srv.boxes.get(keys.idText).records.splice(0, 2); // records 1 and 2 deleted
  const { box, got } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  assert.deepEqual(got.map((g) => [g.seq, g.contiguous]), [[3, false]], 'not contiguous: earlier records are gone');
  // every record deleted: the end raises the cursor to the head
  srv.boxes.get(keys.idText).records.length = 0;
  srv.boxes.get(keys.idText).head = 7;
  srv.dropAll();
  await waitFor(() => box.cursor === 7, 5000, 'cursor raised to the head');
  mgr.closeAll();
});

test('another generation means the box was deleted and created again: nothing is processed', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const realGen = srv.boxes.get(keys.idText).gen;
  const { box, got, events } = follower(mgr, srv, keys, { gen: realGen + 1 });
  await waitFor(() => events.length > 0);
  assert.deepEqual(events, ['recreated']);
  assert.equal(got.length, 0);
  assert.equal(box.state, 'recreated');
  mgr.closeAll();
});

test('notfound and gone end the box', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const { box, events } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  srv.deleteBox(keys.idText);
  await waitFor(() => events.length > 0);
  assert.deepEqual(events, ['gone']);
  assert.equal(box.state, 'deleted');
  mgr.closeAll();
});

test('a record stored without its ok is taken as acknowledged after reconnecting, and not sent again', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const other = await makeBox(srv, invite, ['x']); // a second box on the server, followed too
  const { box, got } = follower(mgr, srv, keys);
  follower(mgr, srv, other);
  await waitFor(() => box.synced);
  // drop the ok of the next put and then the connection
  srv.hooks.send = (conn, h) => {
    if (h.t === 'ok' && h.seq === 2) { setTimeout(() => srv.dropAll(), 5); return false; }
    return true;
  };
  const p = mgr.put(box, sealText(keys, 'b'));
  const res = await p;
  srv.hooks.send = null;
  assert.ok(res.ok);
  assert.equal(res.seq, 2);
  assert.equal(res.detected, true, 'detected from the record bytes');
  assert.equal(srv.boxes.get(keys.idText).records.length, 2, 'stored once');
  await waitFor(() => got.length === 2);
  mgr.closeAll();
});

test('a put whose connection is lost is sent again after reconnecting', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const { box } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  let dropped = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'put' && !dropped) { dropped = true; setTimeout(() => srv.dropAll(), 1); return 'drop'; }
  };
  const res = await mgr.put(box, sealText(keys, 'b'));
  assert.ok(res.ok);
  assert.equal(srv.boxes.get(keys.idText).records.length, 2);
  mgr.closeAll();
});

test('a put whose connection is lost is sent again also when no box is followed', async () => {
  const { srv, mgr, invite } = setup({ timing: { backoffMin: 5, backoffMax: 20 } });
  const put = () => { const keys = boxKeys(random(32)); return mgr.put({ keys, server: srv.url }, sealText(keys, 'x'), { invite }); };
  assert.ok((await put()).ok);
  let dropped = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'put' || dropped) return undefined;
    dropped = true;
    srv.dropAll();
    return 'drop';
  };
  const r = await Promise.race([put(), new Promise((res) => { setTimeout(() => res('still waiting'), 3000); })]);
  assert.ok(dropped);
  assert.ok(r.ok, JSON.stringify(r));
  mgr.closeAll();
});

test('the server lost records: a seq far above the cursor is reported', async () => {
  const { srv, mgr, invite } = setup();
  const keys = await makeBox(srv, invite, ['a']);
  const { box, events, got } = follower(mgr, srv, keys, { reread: true });
  await waitFor(() => box.synced);
  const b = srv.boxes.get(keys.idText);
  b.head += 2 ** 32; // a restore raised the head
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys, server: srv.url }, sealText(keys, 'after restore'));
  await waitFor(() => events.includes('lost'));
  await waitFor(() => got.some((g) => g.text === 'after restore'));
  // with reread, the box was read again from 0
  assert.equal(got.filter((g) => g.text === 'a').length, 2);
  w.closeAll(); mgr.closeAll();
});

test('a connection closed before hi to a new server is refused', async () => {
  const { srv, mgr } = setup();
  const keys = boxKeys(random(32));
  const r = await mgr.get(keys, srv.url, {});
  assert.equal(r.final.code, 'refused');
  // never accepted: not a permanent stop; a later request tries again
  assert.equal(mgr.status(srv.url), 'idle');
  mgr.closeAll();
});

test('a server that accepted the client before: each other box is tried once, then refused', async () => {
  const { srv, mgr, invite } = setup({ timing: { backoffMin: 5, backoffMax: 20 } });
  const k1 = await makeBox(srv, invite, ['a']);
  const k2 = await makeBox(srv, invite, ['b']);
  const f1 = follower(mgr, srv, k1);
  f1.box.priority = 10;
  const f2 = follower(mgr, srv, k2);
  await waitFor(() => f1.box.synced && f2.box.synced);
  // the server forgets both boxes: every first request is refused
  srv.boxes.clear();
  let refused = false;
  mgr.opts.onRefused = () => { refused = true; };
  srv.dropAll();
  await waitFor(() => refused, 3000, 'refused');
  const firsts = srv.log.filter((l) => l.header.v === PROTOCOL_VERSION).map((l) => l.header.box);
  assert.ok(firsts.includes(k1.idText) && firsts.includes(k2.idText), 'both boxes were tried');
  mgr.closeAll();
});

test('after a refusal, trying again at the user\'s request reaches the boxes again', async () => {
  const { srv, mgr, invite } = setup({ timing: { backoffMin: 5, backoffMax: 20 } });
  const k1 = await makeBox(srv, invite, ['a']);
  const k2 = await makeBox(srv, invite, ['b']);
  const f1 = follower(mgr, srv, k1);
  f1.box.priority = 10;
  const f2 = follower(mgr, srv, k2);
  await waitFor(() => f1.box.synced && f2.box.synced);
  // the server, or a proxy in front of it, closes every connection before hi
  srv.refuseFirst = true;
  let refused = false;
  mgr.opts.onRefused = () => { refused = true; };
  srv.dropAll();
  await waitFor(() => refused && mgr.status(srv.url) === 'refused', 3000, 'refused');
  // it is well again; the user taps "Try again"
  srv.refuseFirst = false;
  const before = srv.log.length;
  mgr.retry(srv.url);
  await waitFor(() => mgr.status(srv.url) === 'open', 3000, 'open again');
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys: k2, server: srv.url }, sealText(k2, 'c'));
  w.closeAll();
  await waitFor(() => f2.got.some((g) => g.text === 'c'), 3000, 'live again');
  assert.ok(srv.log.slice(before).some((l) => l.header.v === PROTOCOL_VERSION), 'a first request was sent');
  mgr.closeAll();
});

test('keepalive: a probing get after silence, then a reconnection when nothing arrives', async () => {
  const { srv, mgr, invite } = setup({ timing: { idleProbe: 40, probeTimeout: 40, backoffMin: 5 } });
  const keys = await makeBox(srv, invite, ['a']);
  const { box } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  const conns = srv.conns.size;
  assert.equal(conns, 1);
  // the server goes silent: requests get no answer
  srv.hooks.beforeRequest = () => 'drop';
  const before = srv.log.length;
  await waitFor(() => srv.log.slice(before).some((l) => l.header.t === 'get' && l.header.limit === 1), 2000, 'probe');
  srv.hooks.beforeRequest = null;
  // the connection is dropped and a new one is made
  await waitFor(() => srv.log.slice(before).some((l) => l.header.v === PROTOCOL_VERSION), 2000, 'reconnect');
  mgr.closeAll();
});

test('unknown frames and frames for no request are ignored; a frame that cannot be parsed reconnects', async () => {
  const { srv, mgr, invite } = setup({ timing: { backoffMin: 5 } });
  const keys = await makeBox(srv, invite, ['a']);
  const { box, got } = follower(mgr, srv, keys);
  await waitFor(() => box.synced);
  const conn = [...srv.conns][0];
  srv._sendText(conn, { t: 'future', x: 1 });
  srv._sendText(conn, { t: 'ok', n: 999 });
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys, server: srv.url }, sealText(keys, 'b'));
  await waitFor(() => got.length === 2);
  assert.equal(srv.conns.size, 2, 'still connected (plus the writer)');
  conn.ws.onmessage({ data: '{"t":"ok","n":1,"n":2}' }); // duplicate member: cannot be parsed
  await waitFor(() => ![...srv.conns].includes(conn) || !conn.open, 2000);
  await waitFor(() => box.synced && srv.log.filter((l) => l.header.v === PROTOCOL_VERSION).length >= 3, 2000, 'reconnected');
  w.closeAll(); mgr.closeAll();
});

test('Connection numbers requests from 1 and sends v only in the first', async () => {
  const { srv, invite } = setup();
  const keys = boxKeys(random(32));
  const c = new Connection(srv.url, { WebSocket: srv.WebSocket });
  const r1 = c.request('put', { box: keys.idText, token: keys.tokenText, invite }, sealText(keys, 'x'));
  const r2 = c.request('get', { box: keys.idText, token: keys.tokenText, after: 0 });
  const a = await r1, b = await r2;
  assert.equal(a.final.t, 'ok');
  assert.equal(b.final.t, 'end');
  assert.equal(b.recs.length, 1);
  assert.deepEqual(srv.log.map((l) => [l.header.n, l.header.v]), [[1, PROTOCOL_VERSION], [2, undefined]]);
  c.close();
});

test('puts still waiting for an answer or a connection settle as closed when the manager closes', async () => {
  for (const lose of [true, false]) {
    const { srv, invite, mgr } = setup({ timing: { backoffMin: 5, backoffMax: 20 } });
    const keys = boxKeys(random(32));
    assert.equal((await mgr.put({ keys, server: srv.url }, sealText(keys, 'a'), { invite })).ok, true);
    // the next put is never answered
    let held = 0;
    srv.hooks.beforeRequest = (conn, h) => (h.t === 'put' ? (held++, 'drop') : undefined);
    const waiting = mgr.put({ keys, server: srv.url }, sealText(keys, 'b'));
    await waitFor(() => held === 1, 3000, 'the put reaches the server');
    if (lose) {
      // the connection is lost: the put waits for the next one
      srv.hooks.beforeRequest = () => 'drop';
      srv.dropAll();
      await waitFor(() => [...mgr.pending.values()].some((set) => set.size > 0), 3000, 'the put is parked');
    }
    mgr.closeAll();
    assert.deepEqual(await waiting, { err: 'closed' }, lose ? 'parked' : 'in flight');
  }
});
