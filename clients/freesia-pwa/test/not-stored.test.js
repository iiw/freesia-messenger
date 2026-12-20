// What this device could not store is not lost (box.js, NotStored): the
// cursor stays below a record whose message was not written, and a message
// is stored together with what it changes in its chat.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { newClient, waitFor, texts, world, connect, closeAllClients, copyStorage, killAfter } from './helpers.js';
import { MemoryStorage } from '../js/db.js';

afterEach(closeAllClients);

const full = () => Object.assign(new Error('the quota has been exceeded'), { name: 'QuotaExceededError' });

/** A clock whose timers run `by` times faster. */
const fast = (by) => ({
  now: () => Date.now(), random: Math.random, setTimeout: (f, ms) => setTimeout(f, ms / by), clearTimeout: (t) => clearTimeout(t),
});

test('a message that could not be stored comes back once there is space, with its effects once', async () => {
  const { people: { alice, bob } } = await world(['alice', 'bob'], { clock: fast(50) });
  const chat = await connect(alice, bob, 'Bob', 'Alice');
  await bob.send(chat, 'before');
  await waitFor(async () => (await texts(alice, chat)).length === 1);

  const write = alice.storage.recordPut.bind(alice.storage);
  let refused = 0;
  alice.storage.recordPut = async () => { refused++; throw full(); };
  await bob.send(chat, 'one');
  await bob.send(chat, 'two');
  await waitFor(() => refused >= 4, 5000, 'several tries');
  assert.deepEqual(await texts(alice, chat), ['before']);
  assert.equal(alice.getChat(chat).unread, 1);
  assert.equal(alice.events.filter((e) => e.code === 'not-stored').length, 1, 'the user is told once');

  alice.storage.recordPut = write;
  await waitFor(async () => (await texts(alice, chat)).length === 3, 5000, 'the messages');
  assert.deepEqual(await texts(alice, chat), ['before', 'one', 'two']);
  assert.equal(alice.getChat(chat).unread, 3);
});

test('a message missed for want of space is there after a restart', async () => {
  const { srv, people: { alice, bob } } = await world(['alice', 'bob']);
  const chat = await connect(alice, bob, 'Bob', 'Alice');
  const write = alice.storage.recordPut.bind(alice.storage);
  alice.storage.recordPut = async (c, m) => { if (m.text === 'lost?') throw full(); return write(c, m); };
  await bob.send(chat, 'lost?');
  await bob.send(chat, 'after');
  await waitFor(() => alice.events.some((e) => e.code === 'not-stored'));
  alice.close();
  alice.storage.recordPut = write;
  const again = await newClient(srv.WebSocket, { storage: alice.storage, fileStore: alice.files_ });
  await waitFor(async () => (await texts(again, chat)).length === 2);
  assert.deepEqual(await texts(again, chat), ['lost?', 'after']);
});

test('a group member whose hello could not be stored is a member once, and confirmed, after the retry', async () => {
  const { people: { alice, bob } } = await world(['alice', 'bob'], { clock: fast(50) });
  await connect(alice, bob, 'Bob', 'Alice');
  const { chatId: g } = await alice.createGroup('G');
  await waitFor(() => alice.members(g).members.length === 1);
  const write = alice.storage.recordPut.bind(alice.storage);
  let refused = 0;
  alice.storage.recordPut = async () => { refused++; throw full(); };
  await bob.addContact({ keyText: alice.groupKeyText(g) });
  await waitFor(() => refused >= 2);
  assert.deepEqual(alice.members(g).members.map((m) => m.name), ['alice'], 'nothing of it is kept in memory');
  alice.storage.recordPut = write;
  await waitFor(() => alice.members(g).confirmedContacts.length === 1);
  assert.deepEqual(alice.members(g).members.map((m) => m.name), ['alice', 'bob']);
});

test('a message stored although the storage reported a failure counts, is shown, and its sender is a member', async () => {
  const { people: { alice, bob } } = await world(['alice', 'bob'], { clock: fast(50) });
  const chat = await connect(alice, bob, 'Bob', 'Alice');
  const { chatId: g } = await alice.createGroup('G');
  await waitFor(() => alice.members(g).members.length === 1);
  const write = alice.storage.recordPut.bind(alice.storage);
  const failed = new Set();
  alice.storage.recordPut = async (c, m) => {
    await write(c, m);
    if (!failed.has(m.id)) { failed.add(m.id); throw new Error('the connection was lost'); }
  };
  const shown = [];
  alice.on('message', ({ message }) => { if (message.type === 'text') shown.push(message.text); });
  for (const t of ['one', 'two', 'three']) await bob.send(chat, t);
  await waitFor(() => shown.length === 3, 5000, 'three messages shown');
  assert.deepEqual(shown, ['one', 'two', 'three']);
  assert.equal(alice.getChat(chat).unread, 3);
  assert.equal((await alice.storage.chatGet(chat)).unread, 3);
  // read between the failure and the next try: only the new one counts
  let read;
  alice.storage.recordPut = async (c, m) => {
    await write(c, m);
    if (!read) { read = new Promise((r) => setTimeout(r)).then(() => alice.markRead(chat)); throw new Error('the connection was lost'); }
  };
  await bob.send(chat, 'four');
  await waitFor(() => shown.length === 4, 5000, 'the fourth');
  await read;
  assert.equal(alice.getChat(chat).unread, 1);
  alice.storage.recordPut = async (c, m) => {
    await write(c, m);
    if (!failed.has(m.id)) { failed.add(m.id); throw new Error('the connection was lost'); }
  };
  await bob.addContact({ keyText: alice.groupKeyText(g) });
  await waitFor(() => alice.members(g).members.length === 2, 5000, 'the member');
  assert.equal(alice.members(g).confirmedContacts.length, 1);
  assert.equal(failed.size, 4);
});

test('killed at any write of the first read of a chat, a device has everything after a restart', async () => {
  const { srv, people: { alice, bob } } = await world(['alice', 'bob']);
  const chat = await connect(alice, bob, 'Bob', 'Alice');
  const { chatId: g } = await alice.createGroup('G');
  await bob.addContact({ keyText: alice.groupKeyText(g) });
  await waitFor(() => alice.members(g).members.length === 2);
  await bob.send(g, 'hi');
  const key = alice.accountKeyText();
  let last = false;
  for (let n = 1; !last; n++) {
    const storage = new MemoryStorage();
    const kill = killAfter(storage, n);
    const c = await newClient(srv.WebSocket, { storage });
    const state = (x) => JSON.stringify([x.members(g).members.map((m) => m.name).sort(), x.members(g).confirmedContacts.length,
      x.getChat(chat)?.peerName]);
    const want = JSON.stringify([['alice', 'bob'], 1, 'bob']);
    const signedIn = c.signIn(key).catch(() => {});
    const done = await Promise.race([
      signedIn.then(() => waitFor(() => { try { return state(c) === want; } catch { return false; } }, 300)).then(() => kill.writes <= n, () => false),
      new Promise((r) => setTimeout(() => r(false), 350)),
    ]);
    last = done;
    c.close();
    const again = await newClient(srv.WebSocket, { storage: copyStorage(storage) });
    if (!again.signedIn) await again.signIn(key);
    await waitFor(() => { try { return state(again) === want; } catch { return false; } }, 3000, `the whole state after ${n} writes`);
    again.close();
    assert.ok(n < 200);
  }
});

test('one failed write of any kind during a read leaves nothing unread', async () => {
  const { srv, people: { alice, bob } } = await world(['alice', 'bob']);
  const chat = await connect(alice, bob, 'Bob', 'Alice');
  await alice.send(chat, 'hi');
  await waitFor(async () => (await texts(bob, chat)).length === 1);
  bob.close();
  const want = ['hi'];
  for (let i = 0; i < 5; i++) { await alice.send(chat, `m${i}`); want.push(`m${i}`); }
  await waitFor(async () => (await texts(alice, chat)).length === want.length);
  let failed = true;
  let n = 0;
  while (failed) {
    n++;
    failed = false;
    const storage = copyStorage(bob.storage);
    let left = n;
    for (const name of ['chatPut', 'recordPut']) {
      const write = storage[name].bind(storage);
      storage[name] = async (...a) => { if (--left === 0) { failed = true; throw full(); } return write(...a); };
    }
    const c = await newClient(srv.WebSocket, { storage, clock: fast(50) });
    await waitFor(async () => (await texts(c, chat)).length === want.length, 3000, `every message after write ${n} failed`);
    assert.deepEqual(await texts(c, chat), want);
    c.close();
    assert.ok(n < 100);
  }
  assert.ok(n > 10, `${n - 1} writes were tried`);
});

// A chat deleted right after its last messages: they are on the device
// already, and the server has them no more.
for (const how of ['gone', 'notfound']) {
  test(`records that came before a deletion are kept (${how})`, async () => {
    const { srv, people: { alice, bob } } = await world(['alice', 'bob']);
    const chat = await connect(alice, bob, 'Bob', 'Alice');
    await alice.send(chat, 'zero');
    await waitFor(async () => (await texts(bob, chat)).length === 1);
    // the first of the new messages waits for the storage
    const write = bob.storage.recordPut.bind(bob.storage);
    let go;
    const held = new Promise((r) => { go = r; });
    let waiting = 0;
    bob.storage.recordPut = async (c, m) => { waiting++; await held; return write(c, m); };
    for (const t of ['one', 'two', 'three']) await alice.send(chat, t);
    await waitFor(() => waiting > 0);
    let late = false;
    if (how === 'notfound') {
      // Bob hears of the deletion only from the answer to his own message
      const send = srv._sendText.bind(srv);
      srv._sendText = (c, f) => {
        if (f.t === 'gone') return;
        if (f.t === 'err' && f.code === 'notfound') late = true;
        send(c, f);
      };
    }
    await alice.deleteChat(chat);
    if (how === 'notfound') {
      await bob.send(chat, 'too late');
      await waitFor(() => late, 3000, 'the answer to a put to the deleted box');
    }
    await new Promise((r) => setTimeout(r, 30)); // the frames are with Bob
    go();
    await waitFor(() => bob.getChat(chat).deleted, 3000, 'the deletion');
    assert.deepEqual(await texts(bob, chat), ['zero', 'one', 'two', 'three']);
  });
}

test('the history of a chat the user deletes holds the records still waiting for the storage', async () => {
  const { people: { alice, bob } } = await world(['alice', 'bob']);
  const chat = await connect(alice, bob, 'Bob', 'Alice');
  const write = bob.storage.recordPut.bind(bob.storage);
  let go;
  const held = new Promise((r) => { go = r; });
  let waiting = 0;
  bob.storage.recordPut = async (c, m) => { waiting++; await held; return write(c, m); };
  for (const t of ['one', 'two', 'three']) await alice.send(chat, t);
  await waitFor(() => waiting > 0);
  const deleted = bob.deleteChat(chat);
  await new Promise((r) => setTimeout(r, 50)); // the answers are there, the storage is not
  go();
  const { archive } = await deleted;
  assert.ok(archive);
  const kept = [...bob.storage.archived.values()].flat().filter((m) => m.type === 'text').map((m) => m.text);
  assert.deepEqual(kept, ['one', 'two', 'three']);
});

test('a failed write of a new chat\'s first generation is no unhandled rejection', async () => {
  const { people: { alice, bob } } = await world(['alice', 'bob'], { clock: fast(50) });
  const { keyText } = await alice.newContact({ title: 'Bob', via: 'scan' });
  const write = bob.storage.chatPut.bind(bob.storage);
  let n = 0;
  bob.storage.chatPut = async (c) => { if (++n === 1) throw full(); return write(c); };
  const { chatId } = await bob.addContact({ keyText, title: 'Alice', via: 'scan' }); // node:test fails on the rejection
  await bob.send(chatId, 'hi');
  await waitFor(async () => (await texts(alice, chatId)).length === 1);
});
