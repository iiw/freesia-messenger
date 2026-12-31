// js/push.js with a stand-in for the browser's service worker and Push API,
// over the in-memory server: when `here` is sent (draft "Push
// Notifications", section "Client"). A connection that stays open while
// the user can see new messages arrive must have sent `here`, or the
// server pushes the user's own messages to this device.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, closeAllClients, gatedWebSocket } from './helpers.js';
import { Push } from '../js/push.js';
import { b64u } from '../js/json.js';

// ---- the browser, as far as push.js uses it --------------------------------

const doc = new EventTarget();
doc.visibilityState = 'visible';
globalThis.document = doc;
globalThis.Notification = { permission: 'granted', requestPermission: async () => globalThis.Notification.permission };
globalThis.window = { PushManager: function PushManager() {}, Notification: globalThis.Notification };
let endpoints = 0;
const registrations = new Map();
function registration(scope) {
  let r = registrations.get(scope);
  if (r) return r;
  let sub = null;
  r = {
    scope, active: {},
    update: async () => {},
    pushManager: {
      getSubscription: async () => sub,
      subscribe: async ({ applicationServerKey }) => {
        sub = { endpoint: `https://push.example/${++endpoints}`, options: { applicationServerKey: applicationServerKey.buffer },
          unsubscribe: async () => { sub = null; return true; } };
        return sub;
      },
    },
  };
  registrations.set(scope, r);
  return r;
}
// the service worker container also hears the workers' messages (sw.js
// posts `push-renewed`)
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  serviceWorker: Object.assign(new EventTarget(), {
    register: async (url, { scope }) => registration(scope),
    getRegistrations: async () => [...registrations.values()],
  }),
} });

function setVisible(v) {
  doc.visibilityState = v ? 'visible' : 'hidden';
  doc.dispatchEvent(new Event('visibilitychange'));
}

// ---- helpers -----------------------------------------------------------------

const pushes = [];
afterEach(() => {
  for (const p of pushes.splice(0)) p.stop();
  closeAllClients();
  registrations.clear();
  endpoints = 0;
  doc.visibilityState = 'visible';
  globalThis.Notification.permission = 'granted';
});

const VAPID = b64u(new Uint8Array(65).fill(4));
const timing = { backoffMin: 5, backoffMax: 20 };

async function world({ contact = true } = {}) {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite], vapid: VAPID });
  const a = await newClient(srv.WebSocket, { timing });
  await a.createAccount({ server: srv.url, invite, name: 'A' });
  let chatId = null;
  if (contact) {
    const b = await newClient(srv.WebSocket, { timing });
    await b.createAccount({ server: srv.url, invite, name: 'B' });
    const r = await a.newContact({ title: 'B' });
    chatId = r.chatId;
    await b.addContact({ keyText: r.keyText, title: 'A' });
    await waitFor(() => a.getChat(chatId).peerName !== null, 3000, 'hello arrives');
  }
  return { srv, a, chatId };
}

// Push with two windows into it: `sent` lists every `here` it asked the
// client to send, and settled() resolves once it has decided about every
// connection that opened so far. A test that expects no `here` waits for
// that decision, not for a while.
function startPush(client) {
  const p = new Push(client, 'http://localhost/sw.js');
  pushes.push(p);
  p.sent = [];
  const here = client.here.bind(client);
  client.here = (server, endpoint) => {
    p.sent.push(endpoint);
    return here(server, endpoint);
  };
  const opens = [];
  const onOpen = p._onOpen.bind(p);
  p._onOpen = (server) => {
    const done = onOpen(server);
    opens.push(done);
    return done;
  };
  // _here() hands the request to the client a microtask later: past that
  p.settled = async () => {
    await Promise.all(opens);
    await p.busy;
    await Promise.resolve();
  };
  p.start();
  return p;
}

// The open connections of the device whose `here` requests the server
// saw; the other device never sends `here`.
const heres = (srv) => srv.log.filter((e) => e.header.t === 'here');
const openWithHere = (srv) => [...srv.conns].filter((c) => c.accepted && c.here);
const opened = (client, srv) => client.status()[srv.url] === 'open';

// ---- tests ---------------------------------------------------------------------

test('here is sent on a connection that opens while the app is visible', async () => {
  const { srv, a } = await world();
  startPush(a);
  srv.dropAll(); // a connection that opens after push started
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here');
  assert.equal(heres(srv)[0].header.endpoint, 'https://push.example/1');
});

test('a connection opened in the background sends here once the app is visible again', async () => {
  const { srv, a } = await world();
  const p = startPush(a);
  srv.dropAll();
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here while visible');
  const before = heres(srv).length;
  const asked = p.sent.length;

  // In the background the connection that sent here is closed and a new
  // one opens without it: notifications must reach the device.
  setVisible(false);
  await waitFor(() => opened(a, srv) && [...srv.conns].some((c) => c.accepted), 3000, 'reconnected in the background');
  await p.settled();
  assert.equal(p.sent.length, asked, 'no here while hidden');
  assert.equal(openWithHere(srv).length, 0);
  assert.equal(heres(srv).length, before);

  // Back on screen: the same connection stays open and must silence pushes.
  setVisible(true);
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here after the app came back');
  assert.ok(heres(srv).every((e) => e.header.endpoint === 'https://push.example/1'));
});

test('turning notifications on sends here on the connection already open', async () => {
  globalThis.Notification.permission = 'default';
  const { srv, a } = await world();
  const p = startPush(a);
  srv.dropAll();
  await waitFor(() => opened(a, srv), 3000, 'open');
  await p.settled();
  assert.equal(p.sent.length, 0, 'no here without permission');
  globalThis.Notification.permission = 'granted';
  await p.enable();
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here after notifications were turned on');
});

test('push started on an open connection (right after sign-in) sends here', async () => {
  const { srv, a } = await world();
  await waitFor(() => opened(a, srv), 3000, 'open');
  startPush(a);
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here');
});

test('the first chat on a server, made while connected, sends here', async () => {
  const { srv, a } = await world({ contact: false });
  const p = startPush(a);
  srv.dropAll();
  await waitFor(() => opened(a, srv), 3000, 'open');
  await p.settled();
  assert.equal(p.sent.length, 0, 'no subscription yet, so no here');
  await a.newContact({ title: 'B' });
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here after the first chat');
});

test('here is sent at most once per connection and only on the connection it was meant for', async () => {
  const { srv, a } = await world();
  const p = startPush(a);
  // a here that loses its connection is not sent again on the next one
  let dropped = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'here' && !dropped) {
      dropped = true;
      setVisible(false); // the app goes away while here is in flight
      return 'drop';
    }
  };
  await waitFor(() => dropped, 3000, 'first here');
  await waitFor(() => opened(a, srv) && [...srv.conns].some((c) => c.accepted), 3000, 'reconnected');
  await p.settled();
  assert.equal(p.sent.length, 1, 'the lost here was not sent again on a background connection');
  setVisible(true);
  setVisible(true); // a second visible event sends nothing more
  await waitFor(() => openWithHere(srv).length === 1, 3000, 'here');
  await p.settled();
  assert.equal(p.sent.length, 2, 'one here per connection: the lost one and the last one');
  assert.equal(heres(srv).length, 2);
});

test('a subscription the browser renewed is sent to the server when the worker says so', async () => {
  const { srv, a, chatId } = await world();
  const pushReqs = () => srv.log.filter((e) => e.header.t === 'push' && !e.header.off);
  startPush(a);
  await waitFor(() => pushReqs().length === 1, 3000, 'the first subscription');
  const first = pushReqs()[0].header.endpoint;
  // the browser drops the subscription and the worker makes a new one
  const reg = [...registrations.values()][0];
  const old = await reg.pushManager.getSubscription();
  await old.unsubscribe();
  await reg.pushManager.subscribe({ applicationServerKey: new Uint8Array(old.options.applicationServerKey) });
  const ev = new Event('message');
  ev.data = { t: 'push-renewed' };
  navigator.serviceWorker.dispatchEvent(ev);
  await waitFor(() => pushReqs().length === 2, 3000, 'the new endpoint is sent');
  const second = pushReqs()[1].header;
  assert.notEqual(second.endpoint, first);
  assert.ok(chatId);
});

// The server forgets a subscription without telling the client: its push
// service answered 403 or 410, or the server came back from a backup.
test('a push the server accepted is sent again once in each run of the app', async () => {
  const { srv, a, chatId } = await world();
  const asked = () => srv.log.filter((e) => e.header.t === 'push' && e.header.box === chatId && !e.header.off).length;
  const p = startPush(a);
  await waitFor(() => asked() === 1, 3000, 'the first push');
  await p.settled();
  // the same run: neither a new connection nor a change of the chats repeats it
  srv.dropAll();
  await waitFor(() => p.sent.length === 2, 3000, 'reconnected');
  await p.settled();
  await p.sync();
  assert.equal(asked(), 1, 'once in a run');
  // the next start of the app
  p.stop();
  const next = startPush(a);
  await waitFor(() => asked() === 2, 3000, 'sent again after a restart');
  await next.settled();
  await next.sync();
  assert.equal(asked(), 2);
  // a page that stays open for days
  next.renewed.set(chatId, Date.now() - 25 * 3600 * 1000);
  await next.sync();
  assert.equal(asked(), 3, 'and once a day');
});

test('a push turned off stays off, and one refused at its renewal is not repeated', async () => {
  const { srv, a, chatId } = await world();
  let refuse = false;
  let asked = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'push' || h.box !== chatId || h.off) return undefined;
    asked++;
    if (!refuse) return undefined;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit' });
    return 'drop';
  };
  const warnings = [];
  a.on('warning', (w) => warnings.push(w.code));
  // a sync asked for while one runs is done after it
  const synced = async () => { while (p.busy) await p.busy; };
  let p = startPush(a);
  await waitFor(() => asked === 1, 3000, 'the first push');
  await p.setChat(chatId, false);
  await synced();
  p.stop();
  p = startPush(a);
  await synced();
  assert.equal(asked, 1, 'off: nothing to renew');
  await p.setChat(chatId, true);
  await synced();
  assert.equal(asked, 2);
  // the server forgot it, and others took every place
  refuse = true;
  for (const told of [1, 1]) {
    p.stop();
    p = startPush(a);
    await synced();
    await p.sync();
    assert.equal(asked, 3, 'asked once, then left until the user asks');
    assert.equal(warnings.filter((w) => w === 'push-limit').length, told);
  }
});

test('here does not wait for the pushes of all chats', async () => {
  const { srv, a } = await world();
  for (const title of ['C', 'D']) await a.newContact({ title });
  startPush(a);
  const order = () => srv.log.map((e) => e.header.t).filter((t) => t === 'here' || t === 'push');
  await waitFor(() => order().length >= 4, 3000, 'all sent');
  assert.ok(order().indexOf('here') <= 1, order().join());
});

/** A has `n` chats on their own server and one on B's. */
async function twoServers(n, vapidB = VAPID) {
  const ia = randomInvite(), ib = randomInvite();
  const sa = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/server-a', vapid: VAPID });
  const sb = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/server-b', vapid: vapidB });
  const { WebSocket } = gatedWebSocket([sa, sb]);
  const a = await newClient(WebSocket, { timing });
  await a.createAccount({ server: sa.url, invite: ia, name: 'A' });
  const b = await newClient(WebSocket, { timing });
  await b.createAccount({ server: sb.url, invite: ib, name: 'B' });
  for (let i = 0; i < n; i++) await a.newContact({ title: 'own ' + i });
  const { chatId, keyText } = await b.newContact({ title: 'A' });
  await a.addContact({ keyText, title: 'B' });
  await waitFor(() => b.getChat(chatId).peerName !== null, 3000, 'hello');
  return { sa, sb, a, b, chatId };
}

test('here does not wait for the pushes to another server', async () => {
  const { sa, sb, a } = await twoServers(3);
  const synced = async (p) => { while (p.busy) await p.busy; };
  let p = startPush(a);
  await synced(p);
  p.stop();
  const before = heres(sb).length;
  // the next start of the app: the server answers no push yet (slow network)
  const held = [];
  sa.hooks.beforeRequest = (conn, h, record) => { if (h.t === 'push') { held.push(() => sa._handle(conn, h, record)); return 'drop'; } };
  for (const s of [sa, sb]) s.dropAll();
  await waitFor(() => Object.values(a.status()).every((s) => s === 'open'), 3000, 'open');
  p = startPush(a);
  await waitFor(() => held.length === 1, 3000, 'the first renewal');
  // the first renewal stays unanswered all this time: `here` must come without it
  await waitFor(() => heres(sb).length > before, 2000, 'here').catch(() => {});
  const got = heres(sb).length - before;
  sa.hooks.beforeRequest = null;
  held.forEach((f) => f());
  await synced(p);
  await waitFor(() => heres(sb).length > before, 3000, 'only after the pushes of the own server');
  assert.equal(got, 1, 'here on the contact\'s server while the own server renews');
});

test('a connection that opens while pushes are renewed sends here at once', async () => {
  const { srv, a } = await world();
  for (const t of ['C', 'D', 'E']) await a.newContact({ title: t });
  const held = [];
  srv.hooks.beforeRequest = (conn, h, record) => { if (h.t === 'push') { held.push(() => srv._handle(conn, h, record)); return 'drop'; } };
  startPush(a);
  await waitFor(() => held.length === 1 && openWithHere(srv).length === 1, 3000, 'first');
  a.pause(); // the connection is lost and opens again
  await waitFor(() => held.length === 2, 3000, 'the push is asked again on the new connection');
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  const n = openWithHere(srv).length;
  assert.equal(n, 1);
});

test('a refused chat turned off and on while pushes are renewed is asked for again', async () => {
  const { srv, a, chatId } = await world();
  for (const t of ['C', 'D']) await a.newContact({ title: t });
  const synced = async (p) => { while (p.busy) await p.busy; };
  let refuse = true;
  const asked = [];
  let held = null;
  let hold = false;
  srv.hooks.beforeRequest = (conn, h, record) => {
    if (h.t !== 'push' || h.off) return undefined;
    if (h.box === chatId) {
      asked.push(1);
      if (refuse) { srv._sendText(conn, { t: 'err', n: h.n, code: 'limit' }); return 'drop'; }
    } else if (hold && !held) {
      held = () => srv._handle(conn, h, record);
      return 'drop';
    }
    return undefined;
  };
  let p = startPush(a);
  await synced(p);
  assert.equal(asked.length, 1);
  p.stop();
  // the next start; another device has left the chat's list since
  refuse = false;
  hold = true;
  p = startPush(a);
  // (the previous version asks nothing here: go on without the hold)
  await waitFor(() => held, 500).catch(() => {});
  const off = p.setChat(chatId, false);
  await new Promise((r) => setTimeout(r, 20));
  const on = p.setChat(chatId, true);
  await new Promise((r) => setTimeout(r, 20));
  held?.();
  await Promise.all([off, on]);
  await synced(p);
  assert.ok(await p.isOn(chatId), 'the switch says on');
  assert.equal(asked.length, 2, 'asked again');
});

/** Resolves once the sync running now, and one asked for meanwhile, is over. */
const idle = async (p) => { while (p.busy) await p.busy; };

test('here does not wait on a connection that opens while another server\'s pushes are sent', async () => {
  const { sa, sb, a } = await twoServers(3);
  let p = startPush(a);
  await idle(p);
  p.stop();
  // the next start: the own server's connection opens first and answers pushes late
  sa.hooks.beforeRequest = (conn, h) => (h.t === 'push' ? 'drop' : undefined);
  sb.down = true;
  for (const s of [sa, sb]) s.dropAll();
  await waitFor(() => a.status()[sa.url] === 'open' && a.status()[sb.url] !== 'open', 3000, 'own open');
  const before = heres(sb).length;
  startPush(a);
  await waitFor(() => openWithHere(sa).length === 1, 3000, 'here on the own server');
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  sb.down = false;
  await waitFor(() => a.status()[sb.url] === 'open', 3000, 'the contact\'s server opens');
  await waitFor(() => heres(sb).length > before, 1000, 'here on the contact\'s server');
});

for (const how of ['a bad key in hi', 'a push service that fails']) {
  test(`a contact's server whose subscription fails (${how}) does not stop the pushes of the others`, async () => {
    const { sa, a } = await twoServers(2, how.startsWith('a bad') ? 'AAAA' : VAPID);
    const reg = navigator.serviceWorker.register;
    if (!how.startsWith('a bad')) {
      const scopeA = new Push(a, 'http://localhost/sw.js')._scope(sa.url);
      navigator.serviceWorker.register = async (u, o) => { const r = await reg(u, o); if (o.scope !== scopeA) r.pushManager.subscribe = async () => { throw new Error('push service error'); }; return r; };
    }
    const own = () => sa.log.filter((e) => e.header.t === 'push').length;
    const p = startPush(a);
    await idle(p);
    navigator.serviceWorker.register = reg;
    assert.equal(own(), 2, 'pushes of the own server\'s chats');
  });
}

test('notifications are not offered once the server says hi without vapid (plan 4.5)', async () => {
  for (const vapid of [VAPID, undefined]) {
    const invite = randomInvite();
    const srv = new FakeServer({ invites: [invite], vapid });
    const a = await newClient(srv.WebSocket, { timing });
    await a.createAccount({ server: srv.url, invite, name: 'A' });
    await waitFor(() => a.boxes.status(srv.url) === 'open', 3000, 'connected');
    assert.equal(a.pushOffered(srv.url), vapid !== undefined);
  }
});

test('turning a chat\'s notifications off, and hiding the chat, send push with off for its box', async () => {
  const { srv, a, chatId } = await world();
  const p = startPush(a);
  const pushes = (off) => srv.log.filter((e) => e.header.t === 'push' && e.header.box === chatId && !!e.header.off === off);
  await waitFor(() => pushes(false).length === 1, 3000, 'push on');
  const endpoint = pushes(false)[0].header.endpoint;
  await p.setChat(chatId, false);
  await waitFor(() => pushes(true).length === 1, 3000, 'push off');
  assert.equal(pushes(true)[0].header.endpoint, endpoint);
  await p.setChat(chatId, true);
  await waitFor(() => pushes(false).length === 2, 3000, 'push on again');
  await a.hide(chatId);
  await waitFor(() => pushes(true).length >= 2, 3000, 'push off when the chat is hidden');
});

test('a push the server refuses with bad, or with limit without retry, is not sent again until the user asks', async () => {
  const { srv, a, chatId } = await world();
  let answer = { code: 'bad' };
  let asked = 0;
  let taken = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'push' || h.box !== chatId || h.off) return undefined;
    if (!answer) return void taken++;
    asked++;
    srv._sendText(conn, { t: 'err', n: h.n, ...answer });
    return 'drop';
  };
  const warnings = [];
  a.on('warning', (w) => warnings.push(w.code));
  const p = startPush(a);
  await waitFor(() => asked === 1, 3000, 'push sent');
  for (let i = 0; i < 3; i++) await p.sync();
  assert.equal(asked, 1, 'bad: not repeated with the same endpoint');

  // the user turns the chat off and on: asked again, now the box is full
  answer = { code: 'limit' };
  await p.setChat(chatId, false);
  await p.setChat(chatId, true);
  assert.equal(asked, 2);
  for (let i = 0; i < 3; i++) await p.sync();
  assert.equal(asked, 2, 'limit without retry: not repeated');
  assert.deepEqual(warnings, ['push-limit'], 'the user is told once');

  answer = null; // room again: the next time the user asks, it is taken
  await p.setChat(chatId, false);
  await p.setChat(chatId, true);
  assert.equal(taken, 1);
});

test('a push refused with limit and retry is held until that time, then sent again by itself', async () => {
  const { srv, a, chatId } = await world();
  let asked = 0;
  let taken = 0;
  let full = true;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'push' || h.box !== chatId || h.off) return undefined;
    if (!full) return void taken++;
    asked++;
    // not sent again by the request layer: push holds it itself
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: 1500 });
    return 'drop';
  };
  const p = startPush(a);
  await waitFor(() => asked === 1, 3000, 'asked');
  const refusedAt = Date.now();
  await p.sync();
  assert.equal(asked, 1, 'not sent again before the time given');
  full = false;
  await waitFor(() => taken === 1, 4000, 'sent again once the time is over');
  assert.ok(Date.now() - refusedAt >= 1400, `not before the time given: ${Date.now() - refusedAt} ms`);
});

// Each server gets its pushes on its own: one that keeps the client waiting,
// with `limit` and a long `retry` or with silence, holds up nothing else.
for (const how of ['retry', 'silence']) {
  test(`a server that holds push (${how}) holds up no other server`, async () => {
    const i = randomInvite();
    const good = new FakeServer({ invites: [i], url: 'wss://good.example/a', vapid: VAPID });
    const evil = new FakeServer({ invites: [i], url: 'wss://evil.example/a', vapid: VAPID });
    const { WebSocket } = gatedWebSocket([good, evil]);
    const a = await newClient(WebSocket, { timing }), m = await newClient(WebSocket, { timing });
    await a.createAccount({ server: good.url, invite: i, name: 'A' });
    await m.createAccount({ server: evil.url, invite: i, name: 'M' });
    const k = await m.newContact({ title: 'A' });
    await a.addContact({ keyText: k.keyText, title: 'M' });
    const friend = (await a.newContact({ title: 'friend' })).chatId;
    await m.send(k.chatId, 'hello'); // the chat with the newest message, on the slow server, comes first
    await waitFor(() => a.listChats()[0]?.id === k.chatId, 3000, 'the slow server first');
    let asked = 0;
    evil.hooks.beforeRequest = (conn, h) => {
      if (h.t !== 'push') return undefined;
      asked++;
      if (how === 'retry') evil._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: 3600e3 });
      return 'drop';
    };
    const p = startPush(a);
    const friendBox = a.getChat(friend) && friend;
    await waitFor(() => good.log.some((e) => e.header.t === 'push' && e.header.box === friendBox), 3000, 'the friend chat notifies');
    // the switch waits a few seconds at most (USER_WAIT_MS), not for the server
    assert.equal(await Promise.race([p.enable(), new Promise((r) => setTimeout(() => r('held'), 5000))]), 'granted');
    await waitFor(() => asked > 0, 3000, 'the other server is asked');
    assert.equal(asked, 1, 'a push answered with retry is not sent again at once');
  });
}

// `push` with `off` for a box that no longer exists is done: nothing to
// turn off is asked again and again.
test('push off for a chat deleted on the server is sent once', async () => {
  const { srv, a, chatId } = await world();
  const p = startPush(a);
  await waitFor(async () => p.isOn(chatId), 3000, 'on');
  await a.hide(chatId);
  srv.deleteBox(chatId);
  const offs = () => srv.log.filter((e) => e.header.t === 'push' && e.header.off).length;
  await waitFor(() => offs() >= 1, 3000, 'off is asked');
  for (let i = 0; i < 10; i++) { a.emit('chats-changed', {}); await p.sync(); }
  // nor by the account's changes, which send what is left to switch off
  for (let i = 0; i < 3; i++) { await a.chats.reconcile(); await a.chats.pushesOff; }
  assert.equal(offs(), 1);
});

// A server that answers push with `limit` and a tiny `retry`, or one that
// is no number: the push is not sent again at network speed.
for (const retry of [0, null, 1]) {
  test(`push refused with retry ${retry} is not sent again at once`, async () => {
    const { srv, a, chatId } = await world();
    let asked = 0;
    srv.hooks.beforeRequest = (conn, h) => {
      if (h.t !== 'push' || h.box !== chatId) return undefined;
      asked++;
      srv._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry });
      return 'drop';
    };
    const p = startPush(a);
    await waitFor(() => asked > 0, 3000, 'asked');
    const t0 = asked;
    await new Promise((r) => setTimeout(r, 1000));
    p.stop();
    assert.ok(asked - t0 <= 2, `${asked - t0} pushes in 1 s`);
  });
}

test('push refused with a retry that is no number is not sent again', async () => {
  const { srv, a, chatId } = await world();
  let asked = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'push' || h.box !== chatId) return undefined;
    asked++;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: null });
    return 'drop';
  };
  const p = startPush(a);
  await waitFor(() => asked > 0, 3000, 'asked');
  await new Promise((r) => setTimeout(r, 2500));
  p.stop();
  assert.equal(asked, 1, 'refused for good, like limit without retry');
});

// Two servers, one silent and one good, and A on both. `chats` are on the
// silent server first.
async function silentAndGood({ chats = 1, pushAnswer } = {}) {
  const i = randomInvite();
  const good = new FakeServer({ invites: [i], url: 'wss://good.example/a', vapid: VAPID });
  const evil = new FakeServer({ invites: [i], url: 'wss://evil.example/a', vapid: VAPID });
  const { WebSocket } = gatedWebSocket([good, evil]);
  const t = { ...timing, pushAnswer };
  const a = await newClient(WebSocket, { timing: t }), m = await newClient(WebSocket, { timing: t });
  await a.createAccount({ server: good.url, invite: i, name: 'A' });
  await m.createAccount({ server: evil.url, invite: i, name: 'M' });
  const slow = [];
  for (let n = 0; n < chats; n++) {
    const k = await m.newContact({ title: 'A' });
    slow.push((await a.addContact({ keyText: k.keyText, title: 'M' + n })).chatId);
  }
  const friend = (await a.newContact({ title: 'friend' })).chatId;
  return { good, evil, a, slow, friend };
}

// A server that does not answer push: one sync waits for it once, not
// once for each of its chats.
test('a silent push server is waited for once a sync', async () => {
  const { evil, a, slow } = await silentAndGood({ chats: 3, pushAnswer: 300 });
  let asked = 0;
  evil.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'push') return undefined;
    asked++;
    return 'drop';
  };
  assert.equal(slow.length, 3);
  const p = startPush(a);
  await waitFor(() => asked > 0, 3000, 'asked');
  await new Promise((r) => setTimeout(r, 1200));
  p.stop();
  assert.ok(asked <= 2, `${asked} pushes to the silent server`);
});

// Chats left on two servers: the push off of one that does not answer
// holds up no other server.
test('a silent server holds up no push off on another', async () => {
  const { good, evil, a, slow, friend } = await silentAndGood();
  const p = startPush(a);
  await waitFor(() => a.chats.get(slow[0]).rec.push && a.chats.get(friend).rec.push, 3000, 'on');
  p.stop(); // only the account's own switch-off below
  evil.hooks.beforeRequest = (conn, h) => (h.t === 'push' ? 'drop' : undefined);
  const offs = () => good.log.filter((e) => e.header.t === 'push' && e.header.off && e.header.box === friend).length;
  await a.hide(slow[0]);
  await a.hide(friend);
  await waitFor(() => offs() === 1, 3000, 'the good server gets its push off');
});
