// The whole protocol between two clients over the in-memory server (plan
// section 8 "Whole protocol", in place of a browser automation
// framework): a contact made with the key given as text, messages both
// ways, the connection lost in the middle of the conversation, a record
// delivered twice and a record stored twice, and a second device of one
// account that gets the whole history.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, newClient, waitFor, texts, closeAllClients } from './helpers.js';

afterEach(closeAllClients);

const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };

/** The text messages of a chat as [text, own], and a check that no message id is there twice. */
async function feed(c, chatId) {
  const ms = (await c.messages(chatId, { limit: 1000 })).filter((m) => m.type === 'text');
  assert.equal(new Set(ms.map((m) => m.id)).size, ms.length, 'a message shown twice');
  return ms.map((m) => [m.text, m.own, !!m.pending]);
}

test('two clients: key as text, messages both ways, a lost connection, duplicates, a second device', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);

  // ---- the contact: Alice gives her key as text, Bob pastes it
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob', via: 'text' });
  assert.equal(typeof keyText, 'string');
  const info = Bob.inspectKey(keyText);
  assert.deepEqual([info.kind, info.existing, info.replaces, info.refused], ['chat', null, null, null]);
  await Bob.addContact({ keyText: ` \n${keyText}\n `, title: 'Alice', via: 'text' });
  await waitFor(() => Alice.getChat(chatId).peerName === 'Bob' && Bob.getChat(chatId).peerName === 'Alice', 3000, 'both hellos');
  assert.deepEqual([Alice.getChat(chatId).via, Bob.getChat(chatId).via], ['text', 'text']);

  // ---- messages both ways, in one order on both sides
  await Alice.send(chatId, 'one');
  await waitFor(async () => (await texts(Bob, chatId)).includes('one'), 3000, 'one');
  await Bob.send(chatId, 'two');
  await waitFor(async () => (await texts(Alice, chatId)).includes('two'), 3000, 'two');
  await Alice.send(chatId, 'three');
  await waitFor(async () => (await texts(Bob, chatId)).length === 3, 3000, 'three');
  assert.deepEqual(await texts(Alice, chatId), ['one', 'two', 'three']);
  assert.deepEqual(await texts(Bob, chatId), ['one', 'two', 'three']);

  // ---- the connection is lost right after the server stored Bob's
  // message, before its ok: every connection drops
  let dropped = false;
  srv.hooks.beforeRequest = (conn, h, record) => {
    if (dropped || h.t !== 'put' || h.box !== chatId) return undefined;
    dropped = true;
    srv._handle(conn, h, record); // stored; the ok is queued
    srv.dropAll(); // and lost with the connection
    return 'drop';
  };
  await Bob.send(chatId, 'lost ok');
  await waitFor(() => dropped, 3000, 'the drop');
  srv.hooks.beforeRequest = null;
  // Alice writes while both reconnect
  await Alice.send(chatId, 'while reconnecting');
  await waitFor(async () => (await texts(Bob, chatId)).includes('while reconnecting')
    && (await texts(Alice, chatId)).includes('lost ok'), 5000, 'both sides catch up');
  await waitFor(async () => (await Bob.messages(chatId)).every((m) => !m.pending), 5000, 'Bob\'s message acknowledged');

  // ---- one record delivered twice on a subscription, and the same
  // record stored again at another seq (a put sent again after a lost ok)
  await Bob.send(chatId, 'twice');
  await waitFor(async () => (await texts(Alice, chatId)).includes('twice'), 3000, 'twice');
  const box = srv.boxes.get(chatId);
  const rec = box.records.at(-1);
  const subs = [...box.subs].filter((c) => c.open);
  assert.equal(subs.length, 2, 'both clients follow the chat');
  for (const c of subs) srv._sendBinary(c, { t: 'rec', box: chatId, seq: rec.seq, ts: rec.ts }, rec.bytes);
  srv._store({ open: false }, { n: 0 }, box, rec.bytes);
  assert.equal(box.records.filter((r) => r.bytes === rec.bytes).length, 2, 'stored twice');
  // a message after them: once it is read, the duplicates were read too
  await Alice.send(chatId, 'after the duplicates');
  for (const c of [Alice, Bob]) await waitFor(async () => (await texts(c, chatId)).includes('after the duplicates'), 3000, 'the last message');

  const expected = ['one', 'two', 'three', 'lost ok', 'while reconnecting', 'twice', 'after the duplicates'];
  const ownAlice = new Set(['one', 'three', 'while reconnecting', 'after the duplicates']);
  // 'lost ok' and 'while reconnecting' were written at the same time: either order is right, the same on both sides
  const order = (list) => list.map(([t]) => t);
  const a = await feed(Alice, chatId);
  const b = await feed(Bob, chatId);
  assert.deepEqual(order(a).slice().sort(), expected.slice().sort());
  assert.deepEqual(order(a), order(b));
  assert.deepEqual(a.map(([t, own, pending]) => [own, pending]), a.map(([t]) => [ownAlice.has(t), false]));
  assert.deepEqual(b.map(([t, own]) => own), b.map(([t]) => !ownAlice.has(t)));

  // ---- a second device of Alice gets the whole history
  const Alice2 = await newClient(srv.WebSocket, FAST);
  await Alice2.signIn(Alice.accountKeyText());
  await waitFor(async () => Alice2.listChats().length === 1 && (await texts(Alice2, chatId)).length === expected.length, 5000, 'the history');
  assert.deepEqual(await feed(Alice2, chatId), a);
  assert.equal(Alice2.getChat(chatId).title, 'Bob');
  assert.equal(Alice2.getChat(chatId).peerName, 'Bob');
  // and writes as Alice: her own message on both of her devices, Bob's peer's at Bob
  await Alice2.send(chatId, 'from the second device');
  for (const c of [Alice, Bob]) await waitFor(async () => (await texts(c, chatId)).includes('from the second device'), 3000, 'the message');
  assert.equal((await Alice.messages(chatId)).find((m) => m.text === 'from the second device').own, true);
  assert.equal((await Bob.messages(chatId)).find((m) => m.text === 'from the second device').own, false);

  for (const c of [Alice, Bob, Alice2]) {
    assert.deepEqual(c.events.filter((e) => e.e === 'error' || e.code === 'third-participant'), [], 'no error or warning');
  }
});

test('someone without a name has joined all the same: the key is not shown again', async () => {
  const { people: { Alice, '': Nameless } } = await world(['Alice', ''], FAST);
  const { chatId, keyText } = await Alice.newContact({ title: 'Friend', via: 'text' });
  assert.equal(Alice.getChat(chatId).peerName, null);
  assert.equal(Alice.getChat(chatId).canShowKey, true);
  assert.equal(Alice.chatKeyText(chatId), keyText);

  await Nameless.addContact({ keyText, title: 'Alice', via: 'text' });
  await waitFor(() => Alice.getChat(chatId).peerName !== null, 3000, 'the hello without a name');
  assert.equal(Alice.getChat(chatId).peerName, '');
  assert.equal(Alice.getChat(chatId).canShowKey, false);
  assert.throws(() => Alice.chatKeyText(chatId), { code: 'keyhidden' });
});
