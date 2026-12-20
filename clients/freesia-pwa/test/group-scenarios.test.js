// Groups across servers and devices (plan section 8 "Groups"): a member
// whose account is on another server, deleting a group only as its owner,
// a leave or a join cut short on one device and finished by another, a
// device with an old blob that must not undo a leave, a leave whose `ok`
// was lost followed by a rejoin from another device, a hidden direct chat
// that stops confirming authorship on both sides, and a replaced direct
// chat that confirms authorship in its place.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, texts, closeAllClients, connect, gatedWebSocket } from './helpers.js';
import { inviteToGroup } from '../js/invitations.js';
import { b64u } from '../js/json.js';

afterEach(closeAllClients);

const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };

/**
 * People on one server, each with a WebSocket of their own name (seen by
 * server hooks as conn.ws.name) and a gate to take them offline.
 */
async function people(names, { srv } = {}) {
  const invite = randomInvite();
  srv ??= new FakeServer({ invites: [invite] });
  srv.addInvite(invite);
  const out = { srv, invite, gates: {} };
  for (const name of names) {
    const net = gatedWebSocket(srv, name);
    out.gates[name] = net.gate;
    out[name] = await newClient(net.WebSocket, FAST);
    await out[name].createAccount({ server: srv.url, invite, name });
  }
  return out;
}

/** A second device of `c`, signed in with its key. */
async function secondDevice(srv, c, name) {
  const net = gatedWebSocket(srv, name);
  const d = await newClient(net.WebSocket, FAST);
  await d.signIn(c.accountKeyText());
  return { device: d, gate: net.gate };
}

async function invite(owner, g, chatWith, p) {
  await owner.inviteToGroup(g, chatWith);
  let inv;
  await waitFor(async () => (inv = (await p.pendingInvitations()).find((i) => i.title === owner.getChat(g).title)), 3000, 'the invitation');
  await p.acceptInvitation(inv.id);
}

const names = (c, g) => c.members(g).members.map((m) => m.name).sort();
const author = async (c, g, text) => (await c.messages(g)).find((m) => m.text === text)?.author;

test('a member whose account is on another server: messages, authorship and files both ways', async () => {
  const [ia, ib] = [randomInvite(), randomInvite()];
  const A = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/a' });
  const B = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/b' });
  const net = gatedWebSocket([A, B]);
  const Alice = await newClient(net.WebSocket);
  const Bob = await newClient(net.WebSocket);
  await Alice.createAccount({ server: A.url, invite: ia, name: 'Alice' });
  await Bob.createAccount({ server: B.url, invite: ib, name: 'Bob' });
  // the direct chat is on Alice's server, the group on Bob's
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  assert.ok(A.boxes.has(ab) && !B.boxes.has(ab));
  const { chatId: g } = await Bob.createGroup('Across');
  assert.ok(B.boxes.has(g) && !A.boxes.has(g));
  await invite(Bob, g, ab, Alice);
  await waitFor(() => names(Bob, g).length === 2 && names(Alice, g).length === 2, 5000, 'both members');
  await Alice.send(g, 'from server A');
  await Bob.send(g, 'from server B');
  for (const c of [Alice, Bob]) await waitFor(async () => (await texts(c, g)).length === 2, 5000, 'both texts');
  assert.equal((await author(Bob, g, 'from server A')).status, 'contact');
  assert.equal((await author(Alice, g, 'from server B')).status, 'contact');
  // Alice reaches Bob's server for the group, Bob reaches Alice's for the chat
  assert.equal(Alice.status()[B.url], 'open');
  assert.equal(Bob.status()[A.url], 'open');
  // a file in the group goes to its files box on Bob's server
  const data = new Uint8Array(1500).map((_, i) => i & 255);
  const { fileId } = await Alice.sendFile(g, { data, name: 'a.bin' });
  assert.equal(await Alice.files.uploaded(fileId), 'done');
  assert.ok(B.boxes.has(Alice.chats.get(g).filesKeys.idText));
  let msg;
  await waitFor(async () => (msg = (await Bob.messages(g)).find((m) => m.type === 'file' && !m.pending)), 5000, 'the file message');
  const r = await Bob.downloadFile(g, msg.seq);
  assert.equal(r.status, 'complete');
  assert.ok(Buffer.from(await Bob.readFile(r.key)).equals(Buffer.from(data)));
  // no invite code of one server was offered to the other
  assert.ok(A.log.every((x) => x.header.invite === undefined || x.header.invite === ia));
  assert.ok(B.log.every((x) => x.header.invite === undefined || x.header.invite === ib));
});

test('only the owner deletes a group: a member is refused before anything is sent', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Owned');
  await invite(Alice, g, ab, Bob);
  const groupBoxes = [g, Alice.chats.get(g).filesKeys.idText];
  const dels = () => srv.log.filter((x) => x.header.t === 'del' && groupBoxes.includes(x.header.box));
  await assert.rejects(Bob.deleteChat(g), (e) => e.code === 'notowner');
  assert.deepEqual(dels(), [], 'no del reached the server');
  assert.ok(srv.boxes.has(g));
  // the owner's del carries the owner token, which the server checks
  await Alice.deleteChat(g);
  const own = dels();
  assert.equal(own.length, 2, 'the files box and the messages box');
  for (const x of own) assert.equal(x.header.owner, Alice.chats.get(g).owner);
  assert.ok(Alice.chats.get(g).owner, 'the owner token is known to the owner');
  assert.equal(srv.boxes.get(g), undefined);
  await waitFor(() => Bob.getChat(g).deleted, 3000, 'Bob learns');
});

test('a leave cut short on one device is finished by another device', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Bob2 } = await secondDevice(srv, Bob, 'Bob2');
  const { chatId: g } = await Alice.createGroup('G');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => names(Alice, g).length === 2 && Bob2.listChats().some((c) => c.id === g), 5000, 'Bob in the group');
  // the first device changes the blob, then is closed before its `leave` is stored
  let cut = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'put' && h.box === g && conn.ws.name === 'Bob') { cut++; return 'drop'; }
  };
  // (leave() without its wait for the queue to empty: the blob change
  // makes the client write the leave)
  await Bob.account.patchEntry(Bob.chats.get(g).rec.secret, { left: true });
  await waitFor(() => cut === 1, 3000, 'the leave is sent');
  Bob.close();
  // the second device sees the entry marked left while Bob is still a member: it writes the leave
  await waitFor(() => names(Alice, g).length === 1, 5000, 'Alice sees Bob leave');
  assert.equal(Bob2.getChat(g).left, true);
  const leaves = (await Alice.messages(g)).filter((m) => m.type === 'leave');
  assert.equal(leaves.length, 1);
});

test('a join cut short on one device is finished by another device', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Bob2 } = await secondDevice(srv, Bob, 'Bob2');
  const { chatId: g } = await Alice.createGroup('G');
  let cut = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'put' && h.box === g && conn.ws.name === 'Bob') { cut++; return 'drop'; }
  };
  await invite(Alice, g, ab, Bob);
  await waitFor(() => cut === 1, 3000, 'the hello is sent');
  Bob.close();
  assert.deepEqual(names(Alice, g), ['Alice'], 'the hello was not stored');
  // the second device has the entry, not left, and no hello in the group: it writes one
  await waitFor(() => names(Alice, g).length === 2, 5000, 'Bob joins through his second device');
  assert.equal(Bob2.getChat(g).left, false);
  const hellos = (await Alice.messages(g)).filter((m) => m.type === 'hello' && m.from === Bob2.chats.get(g).rec.me);
  assert.equal(hellos.length, 1);
});

test('a device with an old blob does not undo a leave', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Bob2, gate } = await secondDevice(srv, Bob, 'Bob2');
  const { chatId: g } = await Alice.createGroup('G');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => Bob2.listChats().some((c) => c.id === g) && names(Bob2, g).length === 2, 5000, 'Bob2 follows the group');
  // Bob2 is offline while Bob leaves
  gate.down = true;
  Bob2.pause();
  await waitFor(() => Bob2.status()[srv.url] !== 'open', 3000, 'Bob2 offline');
  await Bob.leave(g);
  await waitFor(() => names(Alice, g).length === 1, 5000, 'Alice sees the leave');
  // back online, Bob2 reads the group before its account box: the group
  // says it left, its old blob says it did not
  const account = Bob.account.box.idText;
  let holding = true;
  const held = [];
  const puts = [];
  srv.hooks.beforeRequest = (conn, h) => {
    if (conn.ws.name !== 'Bob2') return undefined;
    if (h.t === 'put' && h.box === g) puts.push(h);
    if (holding && h.t === 'get' && h.box === account) {
      held.push(() => srv._handle(conn, h, null));
      return 'drop';
    }
    return undefined;
  };
  assert.equal(Bob2.getChat(g).left, false, 'the old blob');
  gate.down = false;
  await waitFor(() => held.length && names(Bob2, g).length === 1, 5000, 'Bob2 reads the leave in the group');
  assert.equal(Bob2.getChat(g).left, false, 'the blob is still the old one');
  holding = false;
  for (const answer of held) answer();
  await waitFor(() => Bob2.getChat(g).left === true, 5000, 'Bob2 reads the blob again');
  await Bob2.chats.flushed(g);
  assert.deepEqual(puts, [], 'Bob2 wrote nothing to the group');
  assert.deepEqual(names(Alice, g), ['Alice']);
});

test('a leave whose ok was lost, then a rejoin from another device: the rejoin stays', async () => {
  const { srv, Alice, Bob, gates } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Bob2 } = await secondDevice(srv, Bob, 'Bob2');
  const { chatId: g } = await Alice.createGroup('G');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => Bob2.listChats().some((c) => c.id === g) && names(Alice, g).length === 2, 5000, 'Bob in the group');
  const me = Bob.chats.get(g).rec.me;
  // the leave is stored, but its ok is lost with the connection, and Bob stays offline
  let lost = null;
  const after = [];
  srv.hooks.beforeRequest = (conn, h, record) => {
    if (h.t === 'put' && h.box === g && conn.ws.name === 'Bob') {
      if (!lost) lost = { conn, n: h.n, record };
      else after.push(record);
    }
  };
  srv.hooks.send = (conn, h) => {
    if (lost && conn === lost.conn && h.t === 'ok' && h.n === lost.n) {
      gates.Bob.down = true;
      srv._close(conn, 1006);
      return false;
    }
    return true;
  };
  const leaving = Bob.leave(g);
  // (and Bob2 has stopped following the group; a join while it stops is
  // the next test)
  await waitFor(() => names(Alice, g).length === 1 && Bob2.getChat(g).left && Bob2.chats.get(g).box === null, 5000, 'the leave is seen');
  // Bob's second device joins again with the group key
  await Bob2.addContact({ keyText: Alice.groupKeyText(g) });
  assert.equal(Bob2.chats.get(g).rec.me, me);
  await waitFor(() => names(Alice, g).length === 2, 5000, 'the rejoin');
  // Bob comes back: its leave is taken as stored, and the blob says it rejoined
  gates.Bob.down = false;
  await leaving;
  await waitFor(() => Bob.getChat(g).left === false, 5000, 'Bob reads the new blob');
  await Bob.chats.flushed(g);
  // at most the same leave again (draft "Sending": a put not acknowledged is
  // sent again), which readers drop by its id; never a new leave
  for (const r of after) assert.ok(Buffer.from(r).equals(Buffer.from(lost.record)), 'only the same record again');
  assert.deepEqual(names(Alice, g), ['Alice', 'Bob']);
  // Alice's view: the rejoin is Bob's last word. (Bob2 may write a leave of
  // its own when it reads the blob before Bob's leave is stored; a second
  // leave of a member who left changes nothing.)
  const mine = (await Alice.messages(g)).filter((m) => m.from === me);
  assert.equal(mine.at(-1).type, 'hello');
  assert.ok(mine.slice(1, -1).every((m) => m.type === 'leave'), JSON.stringify(mine.map((m) => m.type)));
  // the leave sent again is stored twice on the server and shown once
  assert.equal(new Set(mine.map((m) => m.id)).size, mine.length);
  if (after.length) {
    const copies = srv.boxes.get(g).records.filter((r) => Buffer.from(r.bytes).equals(Buffer.from(lost.record)));
    assert.equal(copies.length, 1 + after.length);
  }
});

test('a hidden direct chat stops confirming authorship in shared groups, on both sides', async () => {
  const { Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('G');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => names(Alice, g).length === 2 && Alice.members(g).confirmedContacts.length === 1, 5000, 'Bob confirmed');
  await Alice.send(g, 'A before');
  await Bob.send(g, 'B before');
  for (const c of [Alice, Bob]) await waitFor(async () => (await texts(c, g)).length === 2, 5000, 'texts');
  assert.equal((await author(Bob, g, 'A before')).status, 'contact');
  assert.equal((await author(Alice, g, 'B before')).status, 'contact');
  await Alice.hide(ab);
  await Alice.send(g, 'A after');
  await Bob.send(g, 'B after');
  for (const c of [Alice, Bob]) await waitFor(async () => (await texts(c, g)).length === 4, 5000, 'texts');
  // Alice no longer tags for Bob, and no longer takes Bob's tag as a contact's
  assert.equal((await author(Bob, g, 'A after')).status, 'unconfirmed');
  await waitFor(async () => (await author(Alice, g, 'B after')).status === 'unconfirmed', 3000, 'Alice rechecks');
  assert.equal((await author(Alice, g, 'B before')).status, 'unconfirmed', 'her earlier view is rechecked');
  assert.equal((await author(Bob, g, 'A before')).status, 'contact', 'what Alice tagged before stays confirmed at Bob');
});

test('a replaced direct chat: the new one confirms authorship in a shared group', async () => {
  const { Alice, Bob } = await people(['Alice', 'Bob']);
  const old = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('G');
  await invite(Alice, g, old, Bob);
  await waitFor(() => names(Alice, g).length === 2, 5000, 'Bob in the group');
  const { chatId: fresh, keyText } = await Alice.newContact({ title: 'Bob', replaces: old });
  await assert.rejects(Bob.addContact({ keyText }), (e) => e.code === 'confirm-replace');
  await Bob.addContact({ keyText, acceptReplace: true });
  await waitFor(() => Alice.getChat(fresh).peerName === 'Bob', 3000, 'the new chat');
  // each side has one contact: the new chat
  assert.deepEqual(Alice.contacts().map((c) => c.chatId), [fresh]);
  assert.deepEqual(Bob.contacts().map((c) => c.chatId), [fresh]);
  // no invitation goes through the replaced chat: its key may have leaked
  for (const [c, name] of [[Alice, 'A2'], [Bob, 'B2']]) {
    const { chatId: g2 } = await c.createGroup(name);
    await assert.rejects(c.inviteToGroup(g2, old), (e) => e.code === 'replaced');
    await c.inviteToGroup(g2, fresh);
  }
  await Bob.send(g, 'B after');
  await Alice.send(g, 'A after');
  for (const c of [Alice, Bob]) await waitFor(async () => (await texts(c, g)).length === 2, 5000, 'texts');
  const b = await author(Alice, g, 'B after');
  assert.equal(b.status, 'contact');
  assert.deepEqual(b.contacts.map((c) => c.chatId), [fresh]);
  const a = await author(Bob, g, 'A after');
  assert.equal(a.status, 'contact');
  assert.deepEqual(a.contacts.map((c) => c.chatId), [fresh]);
});

test('a rejoin while the device stops following the group it left: the join keeps the box', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Bob2 } = await secondDevice(srv, Bob, 'Bob2');
  const { chatId: g } = await Alice.createGroup('G');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => Bob2.listChats().some((c) => c.id === g) && Bob2.chats.get(g).box?.synced, 5000, 'Bob2 follows the group');
  const chats = Bob2.chats;
  const box = chats.get(g).box;
  // Bob2's stop is held after its last read, until the join reads the box;
  // the join then reads only once the stop has finished
  let release, entered, stopped;
  const gate = new Promise((r) => { release = r; });
  const inside = new Promise((r) => { entered = r; });
  const done = new Promise((r) => { stopped = r; });
  const repair = chats._repairMembership.bind(chats);
  chats._repairMembership = async (rt) => {
    if (rt.rec.id === g && entered) { const e = entered; entered = null; e(); await gate; }
    return repair(rt);
  };
  const stop = chats._stopFollowing.bind(chats);
  chats._stopFollowing = async (rt) => { try { return await stop(rt); } finally { if (rt.rec.id === g) stopped(); } };
  const sync = chats.ctx.boxes.sync.bind(chats.ctx.boxes);
  chats.ctx.boxes.sync = async (b, ...rest) => {
    if (b === box && release && !entered) { const r = release; release = null; r(); await done; }
    return sync(b, ...rest);
  };
  await Bob.account.patchEntry(Bob.chats.get(g).rec.secret, { left: true });
  await inside;
  await Bob2.addContact({ keyText: Alice.groupKeyText(g) });
  assert.equal(release, null, 'the join read the box while the stop was held');
  assert.equal(Bob2.getChat(g).left, false);
  assert.equal(chats.get(g).box?.state, 'active', 'Bob2 follows the group again');
  await Alice.send(g, 'still here?');
  await waitFor(async () => (await texts(Bob2, g)).includes('still here?'), 5000, 'Bob2 reads the group');
});

test('two devices with different blobs after the server lost records agree again, writing nothing back and forth', async () => {
  const { srv, Alice, Bob, Carol } = await people(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Alice2, gate } = await secondDevice(srv, Alice, 'Alice2');
  await waitFor(() => Alice2.listChats().some((c) => c.id === ab), 3000, 'Alice2 has Bob');
  const account = Alice.account.keys.idText;
  const backup = srv.boxes.get(account).head; // the server's backup holds the account box up to here

  // Alice2 is offline while Alice adds Carol
  gate.down = true;
  Alice2.pause();
  await waitFor(() => Alice2.status()[srv.url] !== 'open', 3000, 'Alice2 offline');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  await waitFor(() => Alice.account.current.text.includes('"title":"Carol"'), 3000, 'Carol stored');
  // the server is restored from that backup: later records are lost, the head raised
  srv.restoreBackup(account, backup);

  // Alice2 comes back with the old blob and changes it
  gate.down = false;
  assert.ok((await Alice2.setName('Alice two')).ok);
  const agreed = (d) => d.profile().name === 'Alice two'
    && ['Bob', 'Carol'].every((t) => d.account.entries().some((e) => e.title === t))
    && d.listChats().some((c) => c.id === ac);
  await waitFor(() => agreed(Alice) && agreed(Alice2), 5000, 'both devices hold both chats and the new name');

  // from now on one change is one put, and the chats get no hello or leave
  const puts = (id) => srv.log.filter((x) => x.header.t === 'put' && x.header.box === id).length;
  const kinds = async (c, id) => (await c.messages(id)).filter((m) => m.type === 'hello' || m.type === 'leave').length;
  const before = { account: puts(account), ab: puts(ab), ac: puts(ac), helloAb: await kinds(Bob, ab), helloAc: await kinds(Carol, ac) };
  assert.ok((await Alice.setName('Alice')).ok);
  await waitFor(() => Alice2.profile().name === 'Alice', 3000, 'Alice2 reads the change');
  await Bob.send(ab, 'marker');
  await waitFor(async () => (await texts(Alice2, ab)).includes('marker'), 3000, 'marker');
  assert.deepEqual({ account: puts(account), ab: puts(ab), ac: puts(ac), helloAb: await kinds(Bob, ab), helloAc: await kinds(Carol, ac) },
    { ...before, account: before.account + 1, ab: before.ab + 1 });
});

/** The names of the user's own `hello` records in a chat, in the order of the server. */
const hellos = async (c, g, from) => (await c.messages(g, { limit: 1000 })).filter((m) => m.type === 'hello' && m.from === from).map((m) => m.name);
const ownId = (c, g) => c.members(g).members.find((m) => m.own).from;

test('a new name reaches the members of every group once, and no direct chat', async () => {
  const { srv, Alice, Bob, Carol } = await people(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  const { chatId: g2 } = await Alice.createGroup('Left');
  await invite(Alice, g, ab, Bob);
  await invite(Alice, g, ac, Carol);
  await waitFor(() => names(Alice, g).length === 3, 3000, 'three members');
  const { device: Alice2 } = await secondDevice(srv, Alice, 'Alice2');
  await waitFor(() => Alice2.listChats().length === 4, 3000, 'the second device');
  await Alice.leave(g2);
  const puts = (id) => srv.log.filter((x) => x.header.t === 'put' && x.header.box === id).length;
  const before = { ab: puts(ab), ac: puts(ac), g2: puts(g2), unread: Bob.getChat(g).unread };

  assert.ok((await Alice.setName('Alice B')).ok);
  for (const c of [Alice, Alice2, Bob, Carol]) await waitFor(() => names(c, g).includes('Alice B'), 3000, 'the new name');
  const me = ownId(Alice, g);
  // again from the other device, then a message from each as a mark
  assert.ok((await Alice2.setName('Alice C')).ok);
  for (const c of [Alice, Alice2, Bob, Carol]) await waitFor(() => names(c, g).includes('Alice C'), 3000, 'the second new name');
  for (const c of [Alice, Alice2]) { c.pause(); await c.send(g, 'mark'); }
  await waitFor(async () => (await texts(Bob, g)).length === 2, 3000, 'the marks');
  assert.deepEqual(await hellos(Bob, g, me), ['Alice', 'Alice B', 'Alice C'], 'one hello for each name');
  assert.deepEqual({ ab: puts(ab), ac: puts(ac), g2: puts(g2) }, { ab: before.ab, ac: before.ac, g2: before.g2 });
  assert.equal(Bob.getChat(g).unread, before.unread + 2, 'only the texts are unread');
  assert.equal((await author(Bob, g, 'mark')).status, 'contact');
  // the same name again writes nothing
  const n = puts(g);
  assert.ok((await Alice.setName('Alice C')).ok);
  await Alice.send(g, 'last');
  await waitFor(async () => (await texts(Bob, g)).includes('last'), 3000, 'last');
  assert.equal(puts(g), n + 1);
});

test('a new name whose hello was not written is told when the group is read; an outdated device does not bring the old name back', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => names(Alice, g).length === 2, 3000, 'two members');
  const { device: Alice2, gate } = await secondDevice(srv, Alice, 'Alice2');
  await waitFor(() => Alice2.listChats().length === 2 && names(Alice2, g).length === 2, 3000, 'the second device');
  const me = ownId(Alice, g);

  // the app is closed between the blob and the hello
  Alice.account.change({ op: 'profile', name: 'Alice B' });
  Object.defineProperty(Alice.account, 'renamed', { get: () => false, set: () => {}, configurable: true });
  await waitFor(() => Alice.profile().name === 'Alice B' && Alice2.profile().name === 'Alice B', 3000, 'stored');
  Alice.pause(); // the next read of the group finds the old name there
  await Alice.send(g, 'mark');
  await waitFor(() => names(Bob, g).includes('Alice B'), 3000, 'the new name');

  // Alice2 sleeps while the name changes
  gate.down = true;
  Alice2.pause();
  await waitFor(() => Alice2.status()[srv.url] !== 'open', 3000, 'Alice2 offline');
  delete Alice.account.renamed;
  Alice.account.renamed = false;
  assert.ok((await Alice.setName('Alice C')).ok);
  await waitFor(() => names(Bob, g).includes('Alice C'), 3000, 'Alice C');
  gate.down = false;
  await Alice2.send(g, 'awake');
  await waitFor(async () => (await texts(Bob, g)).includes('awake') && Alice2.profile().name === 'Alice C' && names(Alice2, g).includes('Alice C'), 3000, 'Alice2 caught up');
  Alice2.pause();
  await Alice2.send(g, 'again');
  await waitFor(async () => (await texts(Bob, g)).includes('again'), 3000, 'again');
  assert.deepEqual(await hellos(Bob, g, me), ['Alice', 'Alice B', 'Alice C']);
});

test('with the account server out of reach, a device does not answer a newer name in a group with its old one', async () => {
  const [ia, ib] = [randomInvite(), randomInvite()];
  const A = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/a' });
  const B = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/b' });
  const net = gatedWebSocket([A, B]);
  const Alice = await newClient(net.WebSocket, FAST);
  const Bob = await newClient(net.WebSocket, FAST);
  await Alice.createAccount({ server: A.url, invite: ia, name: 'Alice' });
  await Bob.createAccount({ server: B.url, invite: ib, name: 'Bob' });
  const ab = await connect(Bob, Alice, 'Alice', 'Bob');
  const { chatId: g } = await Bob.createGroup('Garden');
  await invite(Bob, g, ab, Alice);
  await waitFor(() => names(Alice, g).length === 2, 3000, 'two members');
  const me = ownId(Alice, g);
  // the second device reaches only the servers that are not in `cut`
  const cut = new Set();
  const Alice2 = await newClient(class {
    constructor(url) { return new net.WebSocket(cut.has(url) ? 'ws://offline.invalid/' : url); }
  }, FAST);
  await Alice2.signIn(Alice.accountKeyText());
  await waitFor(() => Alice2.listChats().length === 2 && names(Alice2, g).length === 2, 3000, 'the second device');
  cut.add(A.url).add(B.url);
  Alice2.pause();
  await waitFor(() => [A, B].every((s) => Alice2.status()[s.url] !== 'open'), 3000, 'Alice2 offline');
  assert.ok((await Alice.setName('Alice B')).ok);
  await waitFor(() => names(Bob, g).includes('Alice B'), 3000, 'the new name');

  cut.delete(B.url); // only the group's server can be reached
  await Alice2.send(g, 'from the old device');
  await waitFor(async () => (await texts(Bob, g)).includes('from the old device'), 3000, 'the group goes on');
  await waitFor(() => names(Alice2, g).includes('Alice B'), 3000, 'Alice2 read the group');
  assert.equal(Alice2.profile().name, 'Alice', 'its blob is the old one');
  await Bob.send(g, 'to the old device');
  await waitFor(async () => (await texts(Alice2, g)).includes('to the old device'), 3000, 'and hears the others');
  cut.delete(A.url);
  await waitFor(() => Alice2.profile().name === 'Alice B', 3000, 'the new blob');
  Alice2.pause();
  await Alice2.send(g, 'up to date');
  await waitFor(async () => (await texts(Bob, g)).includes('up to date'), 3000, 'the last text');
  assert.deepEqual(await hellos(Bob, g, me), ['Alice', 'Alice B']);
});

test('a new name that waits for room does not bring the user back into a group left on another device', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  await invite(Alice, g, ab, Bob);
  await waitFor(() => names(Bob, g).length === 2, 3000, 'two members');
  const { device: Alice2 } = await secondDevice(srv, Alice, 'Alice2');
  await waitFor(() => Alice2.listChats().length === 2 && names(Alice2, g).length === 2, 3000, 'the second device');
  const me = ownId(Alice, g);
  let full = true;
  srv.hooks.beforeRequest = (conn, x) => {
    if (full && x.t === 'put' && x.box === g) {
      srv._sendText(conn, { t: 'err', n: x.n, code: 'limit' });
      return 'drop';
    }
  };
  assert.ok((await Alice.setName('Alice B')).ok);
  const waiting = async () => (await Alice.storage.outboxAll()).length;
  await waitFor(async () => (await Alice.storage.outboxAll())[0]?.state === 'waiting', 3000, 'the hello waits');
  full = false;
  await Alice2.leave(g);
  await waitFor(() => names(Bob, g).length === 1 && Alice.getChat(g).left, 3000, 'left');
  Alice.pause();
  await Alice.send(ab, 'after the reconnection');
  await waitFor(async () => (await texts(Bob, ab)).includes('after the reconnection') && await waiting() === 0, 3000, 'the queue is empty');
  await Bob.send(g, 'mark');
  await waitFor(async () => !(await Bob.messages(g)).some((m) => m.pending), 3000, 'the mark');
  assert.deepEqual(await hellos(Bob, g, me), ['Alice']);
  assert.deepEqual(names(Bob, g), ['Bob']);
  // joined again, the group learns the new name
  await Alice.addContact({ keyText: Bob.groupKeyText(g) });
  await waitFor(() => names(Bob, g).includes('Alice B'), 3000, 'back under the new name');
});

test('leaving while the hello of the join is on its way to the server ends with the user out of the group', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  let send = null;
  srv.hooks.beforeRequest = (conn, x, rec) => {
    if (send || x.t !== 'put' || x.box !== g || conn.ws.name !== 'Bob') return undefined;
    send = () => srv._handle(conn, x, rec);
    return 'drop';
  };
  await Bob.addContact({ keyText: Alice.groupKeyText(g) });
  await waitFor(() => send, 3000, 'the hello on its way');
  const leaving = Bob.leave(g);
  await waitFor(async () => (await Bob.storage.outboxAll()).some((i) => i.preview.type === 'leave'), 3000, 'the leave');
  send();
  await leaving;
  await waitFor(async () => (await Bob.storage.outboxAll()).length === 0, 3000, 'the queue is empty');
  await Alice.send(g, 'mark');
  await waitFor(async () => !(await Alice.messages(g)).some((m) => m.pending), 3000, 'the mark');
  assert.equal((await hellos(Alice, g, (await Alice.messages(g, { limit: 100 })).find((m) => m.type === 'hello' && !m.own).from)).length, 1, 'the server had the hello');
  assert.deepEqual(names(Alice, g), ['Alice']);
});

/** A laptop and a phone of Bob: the phone cannot reach his account's server while `cut`. */
async function bobsDevices() {
  const { srv: A, Alice } = await people(['Alice']);
  const ib = randomInvite();
  const B = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/bob' });
  const net = gatedWebSocket([A, B]);
  const state = { cut: false };
  const Laptop = await newClient(net.WebSocket, FAST);
  await Laptop.createAccount({ server: B.url, invite: ib, name: 'Bob' });
  const ab = await connect(Alice, Laptop, 'Bob', 'Alice');
  const Phone = await newClient(class { constructor(u) { return new net.WebSocket(state.cut && u === B.url ? 'ws://offline.invalid/' : u); } }, FAST);
  await Phone.signIn(Laptop.accountKeyText());
  await waitFor(() => Phone.listChats().length === 1, 3000, 'the phone');
  return { A, Alice, Laptop, Phone, ab, state };
}

test('a group joined on two devices while one could not reach the account: both know whose messages are whose', async () => {
  const { Alice, Laptop, Phone, ab, state } = await bobsDevices();
  const { chatId: g } = await Alice.createGroup('Garden');
  await Alice.inviteToGroup(g, ab);
  const invitation = async (c) => { let i; await waitFor(async () => (i = (await c.pendingInvitations())[0]), 3000, 'the invitation'); return i.id; };
  const [onLaptop, onPhone] = [await invitation(Laptop), await invitation(Phone)];
  state.cut = true;
  Phone.pause();
  await Laptop.acceptInvitation(onLaptop);
  await Laptop.send(g, 'from the laptop');
  await waitFor(async () => (await texts(Alice, g)).includes('from the laptop'), 3000, 'the message');
  const joining = Phone.acceptInvitation(onPhone);
  await waitFor(async () => (await Phone.storage.msgAll(g)).some((m) => m.json.includes('from the laptop')), 3000, 'the phone read the group');
  state.cut = false;
  await joining;
  await Alice.send(g, 'from Alice');
  await waitFor(async () => (await texts(Phone, g)).includes('from Alice'), 3000, 'the message of Alice');
  for (const c of [Laptop, Phone]) {
    const seen = (await c.messages(g)).filter((m) => m.type === 'text').map((m) => [m.text, m.own, m.warning ?? null]);
    assert.deepEqual(seen, [['from the laptop', true, null], ['from Alice', false, null]]);
    assert.deepEqual(names(c, g), ['Alice', 'Bob']);
  }
});

test('a contact added on two devices while one could not reach the account: no third participant', async () => {
  const { Alice, Laptop, Phone, state } = await bobsDevices();
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob again' });
  state.cut = true;
  Phone.pause();
  await Laptop.addContact({ keyText, title: 'Alice again' });
  await Laptop.send(chatId, 'from the laptop');
  const joining = Phone.addContact({ keyText, title: 'Alice again' });
  await waitFor(async () => (await Phone.storage.msgAll(chatId)).some((m) => m.json.includes('from the laptop')), 3000, 'the phone read the chat');
  state.cut = false;
  await joining;
  await Alice.send(chatId, 'from Alice');
  await waitFor(async () => (await texts(Phone, chatId)).includes('from Alice'), 3000, 'the message of Alice');
  for (const c of [Laptop, Phone, Alice]) {
    const seen = (await c.messages(chatId)).filter((m) => m.type === 'text').map((m) => [m.text, m.own, m.warning ?? null]);
    assert.deepEqual(seen, [['from the laptop', c !== Alice, null], ['from Alice', c === Alice, null]]);
  }
});

test('what the user wrote on the other device while this one was joining is not unread', async () => {
  const { Alice, Laptop, Phone, state } = await bobsDevices();
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob again' });
  state.cut = true;
  Phone.pause();
  const joining = Phone.addContact({ keyText, title: 'Alice again' });
  await waitFor(() => Phone.chats.rt.get(chatId)?.rec.caughtUp, 3000, 'the phone read the chat');
  await Laptop.addContact({ keyText, title: 'Alice again' });
  for (const t of ['one', 'two']) await Laptop.send(chatId, t);
  await waitFor(async () => (await Phone.storage.msgAll(chatId)).filter((m) => m.type === 'text').length === 2, 3000, 'the messages on the phone');
  state.cut = false;
  await joining;
  await waitFor(() => Phone.getChat(chatId).unread === 0, 3000, 'nothing unread');
  assert.deepEqual((await Phone.messages(chatId)).filter((m) => m.type === 'text').map((m) => m.own), [true, true]);
  await Alice.send(chatId, 'from Alice');
  await waitFor(() => Phone.getChat(chatId).unread === 1, 3000, 'the message of Alice is unread');
});

test('a group joined again after the account was made anew without it: earlier messages stay the user\'s', async () => {
  const { srv, invite: code, Alice, Bob } = await people(['Alice', 'Bob']);
  await connect(Alice, Bob, 'Bob', 'Alice');
  const { device: Phone } = await secondDevice(srv, Bob, 'Phone');
  await waitFor(() => Phone.listChats().length === 1, 3000, 'the phone');
  const { storage } = Bob;
  Bob.close();
  const { chatId: g } = await Alice.createGroup('Garden');
  await Phone.addContact({ keyText: Alice.groupKeyText(g) });
  await Phone.send(g, 'mine');
  await waitFor(async () => (await texts(Alice, g)).includes('mine'), 3000, 'the message');
  // the server loses the account, and the device that never saw the group makes it anew
  srv.deleteBox(Phone.account.keys.idText);
  await waitFor(() => Phone.accountState().stopped === 'gone', 3000, 'the phone stops');
  const Old = await newClient(srv.WebSocket, { storage });
  await waitFor(() => Old.accountState().stopped === 'gone', 3000, 'the other device stops');
  await Old.changeMaster({ reason: 'recreate', invite: code });
  await Old.confirmMasterSaved();
  await Phone.continueAccount(Old.accountKeyText());
  await Phone.dismissRestore();
  await Phone.addContact({ keyText: Alice.groupKeyText(g) });
  await Phone.send(g, 'mine too');
  await waitFor(async () => (await texts(Alice, g)).includes('mine too'), 3000, 'the second message');
  const seen = async (c) => (await c.messages(g)).filter((m) => m.type === 'text').map((m) => [m.text, m.own, m.warning ?? null]);
  await waitFor(async () => (await seen(Phone)).length === 2, 3000, 'both messages');
  assert.deepEqual(await seen(Phone), [['mine', true, null], ['mine too', true, null]]);
  assert.deepEqual(names(Alice, g), ['Alice', 'Bob']);
});

test('a leave that waited for room does not undo a later join from another device', async () => {
  const { srv, Alice, Bob } = await people(['Alice', 'Bob']);
  await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  const { device: Phone } = await secondDevice(srv, Bob, 'Phone');
  await Bob.addContact({ keyText: Alice.groupKeyText(g) });
  await waitFor(() => Phone.listChats().some((c) => c.id === g) && names(Phone, g).length === 2, 3000, 'the phone');
  let full = ['Bob', 'Phone'];
  srv.hooks.beforeRequest = (conn, x) => {
    if (full.includes(conn.ws.name) && x.t === 'put' && x.box === g) { srv._sendText(conn, { t: 'err', n: x.n, code: 'limit' }); return 'drop'; }
  };
  const waiting = async (c) => (await c.storage.outboxAll()).map((i) => i.preview.type);
  await Phone.setName('Bobby');
  await waitFor(async () => (await waiting(Phone)).includes('hello'), 3000, 'the new name waits');
  await Bob.leave(g);
  await waitFor(() => Phone.getChat(g).left, 3000, 'left');
  Phone.chats.resume();
  await waitFor(async () => (await waiting(Phone)).includes('leave'), 3000, 'the leave waits on the phone');
  full = ['Phone'];
  await Bob.chats.resume();
  await waitFor(async () => (await waiting(Bob)).length === 0, 3000, 'nothing waits on the other device');
  await Bob.addContact({ keyText: Alice.groupKeyText(g) });
  await waitFor(() => names(Alice, g).length === 2 && !Phone.getChat(g).left, 3000, 'joined again');
  full = [];
  Phone.chats.resume(); // an hour later, or the next connection
  await waitFor(async () => (await waiting(Phone)).length === 0, 3000, 'nothing waits on the phone');
  await Bob.send(g, 'still here');
  await waitFor(async () => (await texts(Alice, g)).includes('still here'), 3000, 'the message');
  const types = (await Alice.messages(g, { limit: 1000 })).map((m) => m.type);
  const left = types.indexOf('leave');
  assert.ok(left > 0 && types.indexOf('hello', left) > 0);
  assert.ok(!types.slice(types.indexOf('hello', left)).includes('leave'), types.join(' '));
  assert.equal(names(Alice, g).length, 2);
});

test('an accepted invitation with a long title and a long list stays small in the group\'s record', async () => {
  const { Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: old } = await Alice.createGroup('Old');
  const { chatId: g } = await Alice.createGroup('Garden');
  Alice.chats.get(g).state.title = 'T'.repeat(400000);
  const exclude = Array.from({ length: 12000 }, (_, i) => b64u(Uint8Array.from({ length: 16 }, (__, j) => (i >> (8 * (j % 2))) & 255)));
  await inviteToGroup(Alice.chats, g, ab, { replaces: old, exclude });
  let i;
  await waitFor(async () => (i = (await Bob.pendingInvitations())[0]), 3000, 'the invitation');
  await Bob.acceptInvitation(i.id);
  const rec = await Bob.storage.chatGet(g);
  assert.equal(rec.invitation.exclude.length, 1000);
  assert.ok(JSON.stringify(rec).length < 50000, `${JSON.stringify(rec).length} characters`);
});

test('a text, a file name and a name with characters that I-JSON forbids arrive with U+FFFD in their place', async () => {
  const { Alice, Bob } = await people(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  await invite(Alice, g, ab, Bob);
  await Alice.send(ab, 'agree\ufffement \ud83d 🌷');
  await Alice.sendFile(ab, { data: new Uint8Array([1]), name: 'a\uffff.txt', mime: 'text/plain' });
  await waitFor(async () => (await Bob.messages(ab)).some((m) => m.type === 'file'), 3000, 'the file');
  assert.deepEqual(await texts(Bob, ab), ['agree\ufffdment \ufffd 🌷']);
  assert.equal((await Bob.messages(ab)).find((m) => m.type === 'file').file.name, 'a\ufffd.txt');
  assert.ok((await Alice.setName('Ali\ufdd0ce')).ok);
  await waitFor(() => names(Bob, g).includes('Ali\ufffdce'), 3000, 'the new name');
  Alice.pause(); // reads the group again: the name in the account is the same, so nothing is written
  await Alice.send(ab, 'mark');
  await waitFor(async () => (await texts(Bob, ab)).includes('mark'), 3000, 'the mark');
  assert.equal((await hellos(Bob, g, ownId(Alice, g))).length, 2);
});

/** Alice, Bob and Carol in a group of Alice's; Carol is the one left out later. */
async function threeInGroup() {
  const w = await people(['Alice', 'Bob', 'Carol']);
  const ab = await connect(w.Alice, w.Bob, 'Bob', 'Alice');
  const ac = await connect(w.Alice, w.Carol, 'Carol', 'Alice');
  const { chatId: g } = await w.Alice.createGroup('Old');
  await invite(w.Alice, g, ab, w.Bob);
  await invite(w.Alice, g, ac, w.Carol);
  await waitFor(() => [w.Alice, w.Bob, w.Carol].every((p) => p.members(g).members.length === 3), 5000, 'three members');
  return { ...w, ab, ac, g };
}

test('what still waits for a group when it is made anew is not sent there', async () => {
  const { srv, Alice, Carol, g } = await threeInGroup();
  const files = Alice.chats.get(g).filesKeys.idText;
  let refuse = true;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!refuse || h.t !== 'put' || ![g, files].includes(h.box)) return undefined;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit' });
    return 'drop';
  };
  await Alice.sendFile(g, { name: 'a.txt', data: new Uint8Array(9) });
  await Alice.send(g, 'still waiting');
  const waiting = async () => (await Alice.messages(g)).filter((m) => m.pending && m.waiting).length;
  await waitFor(async () => (await waiting()) === 2, 3000, 'both wait');
  await Alice.recreateGroup(g, { exclude: [Carol.chats.get(g).rec.me], title: 'New' });
  const failed = async () => (await Alice.messages(g)).filter((m) => m.failed).length;
  await waitFor(async () => (await failed()) === 2, 3000, 'both are shown as not sent');
  refuse = false;
  const [head, filesHead] = [g, files].map((id) => srv.boxes.get(id).head);
  await Alice.files.resume();
  // written while the screen did not know yet: the same, and the queue has run
  await Alice.send(g, 'too late');
  await waitFor(async () => (await failed()) === 3, 3000, 'the third one');
  await Alice.files.uploaded((await Alice.sendFile(g, { name: 'b.txt', data: new Uint8Array(9) })).fileId);
  assert.equal(await failed(), 4);
  assert.deepEqual([srv.boxes.get(g).head, srv.boxes.get(files).head], [head, filesHead], 'nothing new in the old group');
  assert.equal((await texts(Carol, g)).length, 0);
});

test('a message and a file on their way when the group is made anew are not sent once its server is back', async () => {
  const [ia, ib] = [randomInvite(), randomInvite()];
  const A = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/a' });
  const B = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/b' });
  const net = gatedWebSocket([A, B]);
  const [Alice, Bob, Carol] = await Promise.all([0, 1, 2].map(() => newClient(net.WebSocket, FAST)));
  await Alice.createAccount({ server: A.url, invite: ia, name: 'Alice' });
  await Bob.createAccount({ server: B.url, invite: ib, name: 'Bob' });
  await Carol.createAccount({ server: B.url, invite: ib, name: 'Carol' });
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const bc = await connect(Bob, Carol, 'Carol', 'Bob');
  for (const lost of [false, true]) { // whether the first try was under way when the server went
    const { chatId: g } = await Bob.createGroup('Old' + lost);
    await invite(Bob, g, ab, Alice);
    await invite(Bob, g, bc, Carol);
    await waitFor(() => Alice.members(g).members.length === 3, 3000, 'three members');
    const files = Alice.chats.get(g).filesKeys.idText;
    const heads = () => [g, files].map((id) => B.boxes.get(id).head);
    const before = heads();
    const write = async () => {
      await Alice.send(g, 'not for Carol');
      await Alice.sendFile(g, { name: 'a.txt', data: new Uint8Array(9) });
    };
    let swallowed = 0;
    if (lost) {
      B.hooks.beforeRequest = (conn, h) => (h.t === 'put' && [g, files].includes(h.box) ? (swallowed++, 'drop') : undefined);
      await write();
      await waitFor(() => swallowed === 2, 3000, 'both under way');
    }
    B.down = true;
    B.dropAll();
    if (!lost) {
      await waitFor(() => !Alice.boxes.isOpen(B.url), 3000, 'the connection is gone');
      await write();
    }
    await Alice.recreateGroup(g, { exclude: [Carol.chats.get(g).rec.me], title: 'New' + lost });
    B.hooks.beforeRequest = undefined;
    B.down = false;
    await waitFor(async () => (await Alice.messages(g)).filter((m) => m.failed).length === 2, 5000, `both are not sent (${lost})`);
    assert.deepEqual(heads(), before);
  }
});

test('a message refused for lack of room just after the group was made anew is not sent, and does not wait', async () => {
  const { srv, Alice, Carol, g } = await threeInGroup();
  let refuse;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'put' || h.box !== g || refuse) return undefined;
    refuse = () => srv._sendText(conn, { t: 'err', n: h.n, code: 'limit' });
    return 'drop';
  };
  await Alice.send(g, 'late answer');
  await waitFor(() => refuse, 3000, 'the put');
  await Alice.recreateGroup(g, { exclude: [Carol.chats.get(g).rec.me], title: 'New' });
  refuse();
  await waitFor(async () => (await Alice.messages(g)).some((m) => m.failed), 3000, 'shown as not sent');
});
