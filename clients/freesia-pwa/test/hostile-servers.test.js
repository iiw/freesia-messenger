// What the server of one contact can do to the client: send more than was
// asked for, ask it to wait, or never answer. Whatever it does, the client
// keeps no more than it asked for, and the user's other chats, new
// contacts and groups, and hiding that contact go on without it.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, gatedWebSocket, waitFor, world, connect, closeAllClients, copyStorage, killAfter, texts } from './helpers.js';
import { retryWait } from '../js/wire.js';
import { serverId } from '../js/keys.js';

afterEach(closeAllClients);

const timing = { idleProbe: 300, probeTimeout: 450, backoffMin: 5, backoffMax: 50 };

/** A (on good) with the contact M, whose chat is on evil. */
async function withEvil(aTiming = timing) {
  const i = randomInvite();
  const good = new FakeServer({ invites: [i], url: 'wss://good.example/a' });
  const evil = new FakeServer({ invites: [i], url: 'wss://evil.example/a' });
  const { WebSocket } = gatedWebSocket([good, evil], 'A');
  const a = await newClient(WebSocket, { timing: aTiming }), m = await newClient(gatedWebSocket([good, evil], 'M').WebSocket, { timing });
  await a.createAccount({ server: good.url, invite: i, name: 'A' });
  await m.createAccount({ server: evil.url, invite: i, name: 'M' });
  const { keyText, chatId } = await m.newContact({ title: 'A' });
  await a.addContact({ keyText, title: 'M' });
  await waitFor(() => m.getChat(chatId).peerName !== null, 3000, 'hello arrives');
  return { good, evil, WebSocket, a, m, chatId };
}

const within = (p, ms) => Promise.race([p.then(() => 'done', (e) => 'failed ' + e.code), new Promise((r) => setTimeout(() => r('held'), ms))]);

// Each answer is wrong in one way only: the others alone would not end it.
for (const [what, [count, rec]] of Object.entries({
  'more records than the limit': [(limit) => limit + 1, (h, k) => ({ box: h.box, seq: (h.after || 0) + k })],
  'a record of another box': [() => 2, (h, k) => ({ box: k === 1 ? h.box : 'B' + h.box.slice(1), seq: (h.after || 0) + k })],
  'a record twice': [() => 2, (h) => ({ box: h.box, seq: (h.after || 0) + 1 })],
})) {
  test(`an answer with ${what} ends the connection at once`, async () => {
    const { evil, a, chatId } = await withEvil();
    let flooded = null;
    evil.hooks.beforeRequest = (conn, h) => {
      // a get of one record (the first request, a probe) is answered as asked
      if (h.t !== 'get' || h.box !== chatId || conn.ws.name !== 'A' || flooded || (h.limit ?? 100) < 2) return undefined;
      flooded = conn;
      const n = count(h.limit ?? 100);
      for (let k = 1; k <= n; k++) evil._sendBinary(conn, { t: 'rec', n: h.n, ...rec(h, k), ts: 1 }, new Uint8Array(1000));
      return 'drop'; // and no end: the client would keep it all while it waits
    };
    evil.dropAll();
    await waitFor(() => flooded, 3000, 'asked');
    await waitFor(() => !flooded.open, 200, 'the client closes the connection');
    // the own server is not held
    assert.equal(await within(a.newContact({ title: 'friend' }), 3000), 'done');
  });
}

test('records of a subscription that pile up end the connection', async () => {
  const { evil, a, chatId } = await withEvil();
  const boxes = a.chats.ctx.boxes;
  const box = boxes.boxes.get(chatId);
  await waitFor(() => boxes.isOpen(evil.url), 3000, 'open');
  let release;
  boxes.exclusive(box, () => new Promise((r) => { release = r; })); // the box is busy
  const conn = [...evil.conns].find((c) => c.accepted && c.ws.name === 'A');
  const big = new Uint8Array(1 << 20);
  let sent = 0;
  while (sent < 80) evil._sendBinary(conn, { t: 'rec', box: chatId, seq: 1000 + ++sent, ts: 1 }, big);
  await waitFor(() => !evil.conns.has(conn), 3000, 'cut off');
  const kept = boxes.backlog.get(serverId(evil.url));
  assert.ok(kept > 0 && kept <= 64 * 1024 * 1024, `${kept} bytes kept`);
  release();
  await waitFor(() => boxes.backlog.get(serverId(evil.url)) === 0, 3000, 'all given back');
});

test('a retry that is too long, none or negative is not waited for', async () => {
  assert.equal(retryWait(2 ** 40), null);
  assert.equal(retryWait(60001), null);
  assert.equal(retryWait(-5), null);
  assert.equal(retryWait('5'), null);
  assert.equal(retryWait(0), 100);
  assert.equal(retryWait(1500), 1500);
  for (const retry of [2 ** 40, 0]) {
    const { evil, chatId } = await withEvil();
    let n = 0;
    evil.hooks.beforeRequest = (conn, h) => {
      if (h.t !== 'get' || h.box !== chatId) return undefined;
      n++;
      evil._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry });
      return 'drop';
    };
    evil.dropAll();
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(n <= 25, `retry ${retry}: ${n} requests in a second`);
  }
});

// The server of a contact answers the get of the chat's box with limit
// and an hour's retry, or not at all.
for (const how of ['retry', 'silence']) {
  test(`a contact's server that holds the get (${how}) holds up nothing else`, async () => {
    const { evil, a, chatId, WebSocket, m } = await withEvil();
    const g = (await m.createGroup('trap')).chatId;
    await m.inviteToGroup(g, chatId);
    const inv = await waitFor(async () => (await a.pendingInvitations())[0], 3000, 'invited');
    await a.acceptInvitation(inv.id);
    const a2 = await newClient(WebSocket, { timing });
    await a2.signIn(a.accountKeyText());
    evil.hooks.beforeRequest = (conn, h) => {
      if (h.t !== 'get' || (h.box !== chatId && h.box !== g)) return undefined;
      if (how === 'retry') evil._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: 3600e3 });
      return 'drop';
    };
    evil.dropAll();
    await new Promise((r) => setTimeout(r, 100));
    a.chats.get(g).rec.recheck = true; // checked again on the next reconcile, on the group's queue
    assert.equal(await within(a.hide(chatId), 3000), 'done', 'hide');
    assert.ok(!a.chats.ctx.boxes.boxes.has(chatId), 'the hidden chat is no longer followed');
    assert.equal(await within(a.leave(g), 3000), 'done', 'leave');
    assert.equal(await within(a.newContact({ title: 'X' }), 3000), 'done', 'new contact');
    assert.equal(await within(a.createGroup('G'), 3000), 'done', 'new group');
    assert.equal(await within(a2.newContact({ title: 'from the other device' }), 3000), 'done', 'other device');
    const storage = a.storage;
    a.close();
    const r = await newClient(WebSocket, { timing, storage, fileStore: a.files_ });
    assert.equal(await within(r.newContact({ title: 'Y' }), 3000), 'done', 'after a restart');
  });
}

async function family() {
  const { srv, people: { A, B, C } } = await world(['A', 'B', 'C']);
  await connect(A, B, 'B', 'A');
  await connect(A, C, 'C', 'A');
  const g = (await A.createGroup('Family')).chatId;
  for (const c of A.contacts()) await A.inviteToGroup(g, c.chatId);
  for (const x of [B, C]) {
    const i = await waitFor(async () => (await x.pendingInvitations())[0]);
    await x.acceptInvitation(i.id);
  }
  await waitFor(() => A.members(g).members.length === 3);
  const c = A.members(g).members.find((m) => m.name === 'C').from;
  return { srv, A, B, C, g, c };
}

// The app is closed while "Recreate group" waits for a connection: the
// group is made, the old one closed and the members invited at the next
// start, and the member left out reads nothing new.
test('a recreation the app was closed in finishes at the next start', async () => {
  const { srv, A, B, C, g, c } = await family();
  const own = A.account.keys.idText;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'put' && h.box === own) { srv.down = true; srv.dropAll(); return 'drop'; }
    return undefined;
  };
  A.recreateGroup(g, { exclude: [c] }).catch(() => {});
  await waitFor(() => A.getChat(g).closed, 3000, 'the old group is closed at once');
  const storage = copyStorage(A.storage);
  A.close();
  srv.hooks = {};
  srv.down = false;
  const a = await newClient(srv.WebSocket, { storage, fileStore: A.files_ });
  await waitFor(async () => (await B.pendingInvitations()).length === 1, 5000, 'B is invited');
  const groups = a.listChats().filter((x) => x.kind === 'group');
  assert.deepEqual(groups.map((x) => !!x.closed).sort(), [false, true]);
  assert.ok(!(await C.pendingInvitations()).length, 'C is not invited');
  await a.send(g, 'now that C is out').catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!(await texts(C, g)).includes('now that C is out'));
});

// The app is killed after any write of "Join" for an invitation that
// continues a group: once the user is in the new group, the old one is
// closed.
test('a join of a recreated group killed anywhere closes the old group once joined', async () => {
  const { srv, A, B, g, c } = await family();
  await A.recreateGroup(g, { exclude: [c] });
  await waitFor(async () => (await B.pendingInvitations())[0]);
  B.close();
  const base = copyStorage(B.storage);
  for (let n = 0; ; n++) {
    assert.ok(n < 80, 'the join never ends');
    const storage = copyStorage(base);
    const b = await newClient(srv.WebSocket, { storage });
    const inv = await waitFor(async () => (await b.pendingInvitations())[0]);
    const k = killAfter(storage, n);
    let done = false;
    b.acceptInvitation(inv.id).then(() => { done = true; }, () => {});
    await waitFor(() => done || k.writes > n, 5000).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    const after = copyStorage(storage);
    b.close();
    const r = await newClient(srv.WebSocket, { storage: after });
    const joined = () => r.listChats().some((x) => x.kind === 'group' && x.id !== g);
    await new Promise((res) => setTimeout(res, 150));
    if (joined()) await waitFor(() => r.getChat(g).closed, 3000, `killed after ${n} writes: joined, and the old group stays open`);
    r.close();
    if (done) break;
    if (joined()) {
      // the server and the account keep the join: back to before it
      return;
    }
  }
});

// A recreation that is cancelled while it waits opens the old group again.
test('a recreation cancelled while it waits opens the old group again', async () => {
  const { srv, A, g, c } = await family();
  const own = A.account.keys.idText;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'put' && h.box === own) { srv.down = true; srv.dropAll(); return 'drop'; }
    return undefined;
  };
  A.recreateGroup(g, { exclude: [c] }).catch(() => {});
  await waitFor(() => A.getChat(g).closed, 3000, 'closed at once');
  const made = A.listChats().find((x) => x.kind === 'group' && x.id !== g);
  srv.hooks = {};
  srv.down = false;
  await A.cancelPending(made.id);
  assert.ok(!A.getChat(g).closed, 'the old group is open again');
});

// A group left on one device is joined again on another while this one
// still stops following it: it goes on following it.
test('a group joined again while it is being left stays followed', async () => {
  const { srv, people: { A, B } } = await world(['A', 'B']);
  await connect(A, B, 'B', 'A');
  const g = (await B.createGroup('G')).chatId;
  await B.inviteToGroup(g, B.contacts()[0].chatId);
  await A.acceptInvitation((await waitFor(async () => (await A.pendingInvitations())[0])).id);
  const A2 = await newClient(srv.WebSocket);
  await A2.signIn(A.accountKeyText());
  await waitFor(() => A2.getChat(g), 3000, 'the other device has the group');
  const key = A.groupKeyText(g);
  const repair = A.chats._repairMembership.bind(A.chats);
  let held = null, release;
  A.chats._repairMembership = async (rt) => {
    // only the call of the step that stops following (async stack traces)
    if (rt.rec.id === g && !held && new Error().stack.includes('_stopFollowing')) {
      held = new Promise((r) => { release = r; });
      await held;
    }
    return repair(rt);
  };
  await A.leave(g);
  await waitFor(() => !!held, 3000, 'stopping is under way');
  await A2.addContact({ keyText: key, title: 'G' }); // joined again on the other device
  await waitFor(() => !A.chats.isLeft(A.chats.get(g)), 3000, 'this device sees the rejoin');
  release();
  await new Promise((r) => setTimeout(r, 200));
  const rt = A.chats.get(g);
  assert.ok(rt.box && A.chats.ctx.boxes.boxes.get(g) === rt.box, 'the group is still followed');
});

// A chat checked again (two devices joined it at once) waits on its own
// queue: a server that holds its box holds nothing else.
test('a recheck on a held chat holds up nothing else', async () => {
  // a silent server is noticed after the real 45 s here
  const { evil, a, chatId } = await withEvil({ backoffMin: 5, backoffMax: 50 });
  evil.hooks.beforeRequest = (conn, h) => (h.t === 'get' && h.box === chatId ? 'drop' : undefined);
  evil.dropAll();
  await new Promise((r) => setTimeout(r, 100));
  a.chats.get(chatId).rec.recheck = true;
  assert.equal(await within(a.newContact({ title: 'X' }), 3000), 'done');
});

// The app is killed after each of the first writes of a recreation, while
// the server cannot be reached: once the new group is stored, the old one
// is closed at the next start, and what is written there goes nowhere.
for (const n of [1, 2, 3]) {
  test(`a recreation killed after ${n} writes, offline, closes the old group`, async () => {
    const { srv, A, C, g, c } = await family();
    const storage = A.storage;
    srv.down = true;
    srv.dropAll();
    const k = killAfter(storage, n);
    A.recreateGroup(g, { exclude: [c] }).catch(() => {});
    await waitFor(() => k.writes > n, 3000).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    const after = copyStorage(storage);
    A.close();
    const a = await newClient(srv.WebSocket, { storage: after, fileStore: A.files_ });
    await waitFor(() => a.getChat(g).closed, 3000, 'the old group is closed');
    await a.send(g, 'after the recreation').catch(() => {});
    srv.down = false;
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(!(await texts(C, g)).includes('after the recreation'), 'C read a message written after the recreation');
  });
}

// A group left while its server answers every get with a retry too long to
// wait for: it was not read to its head, so it is followed until it was,
// and its members are not repaired from an old list.
test('a group left while its server refuses to be read stays followed', async () => {
  const { evil, a, chatId, m } = await withEvil();
  const g = (await m.createGroup('trap')).chatId;
  await m.inviteToGroup(g, chatId);
  const inv = await waitFor(async () => (await a.pendingInvitations())[0], 3000, 'invited');
  await a.acceptInvitation(inv.id);
  evil.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'get' || h.box !== g) return undefined;
    evil._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: 3600e3 });
    return 'drop';
  };
  evil.dropAll();
  let repaired = 0;
  const repair = a.chats._repairMembership.bind(a.chats);
  a.chats._repairMembership = (rt) => {
    if (new Error().stack.includes('_stopFollowing')) repaired++; // a repair after a real read is right
    return repair(rt);
  };
  await a.leave(g);
  const rt = a.chats.get(g);
  await waitFor(() => !rt.stopping, 3000, 'the stop ended');
  assert.equal(repaired, 0, 'no repair from an old member list');
  assert.ok(rt.box, 'still followed');
});
