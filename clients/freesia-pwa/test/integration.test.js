// Integration with a real Freesia server. Skipped unless FREESIA_SERVER
// and FREESIA_INVITE are set, for example by server/scripts/dev.sh (the
// tests that need more invite codes also need FREESIA_ADMIN_URL and
// FREESIA_ADMIN_TOKEN):
//
//   server/scripts/dev.sh --env /tmp/freesia.env &
//   set -a; . /tmp/freesia.env; set +a
//   node --test clients/freesia-pwa/test/integration.test.js
//
// Uses Node's global WebSocket.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { newClient, waitFor, texts, closeAllClients } from './helpers.js';
import { H } from '../js/crypto.js';
import { b64u } from '../js/json.js';
import { PART_SIZE } from '../js/files.js';

const SERVER = process.env.FREESIA_SERVER;
const INVITE = process.env.FREESIA_INVITE;
const skip = !SERVER || !INVITE ? 'FREESIA_SERVER and FREESIA_INVITE are not set' : false;
const T = 20000;

afterEach(closeAllClients);

async function person(name) {
  const c = await newClient(globalThis.WebSocket, { timing: { backoffMin: 200, backoffMax: 2000 } });
  await c.createAccount({ server: SERVER, invite: INVITE, name });
  return c;
}

async function connect(a, b, aTitle, bTitle) {
  const { chatId, keyText } = await a.newContact({ title: aTitle, via: 'scan' });
  await b.addContact({ keyText, title: bTitle, via: 'scan' });
  await waitFor(() => a.getChat(chatId).peerName !== null, T, 'hello');
  return chatId;
}

test('two clients: contact exchange, messages both ways, a multi-part file, a reconnect', { skip }, async () => {
  const alice = await person('Alice');
  const bob = await person('Bob');
  const chatId = await connect(alice, bob, 'Bob', 'Alice');
  await alice.send(chatId, 'hi Bob');
  await bob.send(chatId, 'hi Alice');
  await waitFor(async () => (await texts(alice, chatId)).length === 2 && (await texts(bob, chatId)).length === 2, T, 'texts');
  assert.deepEqual(await texts(alice, chatId), await texts(bob, chatId));

  const size = 2 * PART_SIZE + 4321;
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 7 + (i >> 9)) & 255;
  const { fileId } = await bob.sendFile(chatId, { data, name: 'big.bin', mime: 'application/octet-stream' });
  assert.equal(await bob.files.uploaded(fileId), 'done');
  let msg;
  await waitFor(async () => (msg = (await alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), T, 'file message');
  assert.equal(msg.file.hash, b64u(H(data, 32)));
  const r = await alice.downloadFile(chatId, msg.seq);
  assert.equal(r.status, 'complete');
  const back = await alice.readFile(r.key);
  assert.equal(back.length, size);
  assert.ok(back.every((v, i) => v === data[i]));

  // a reconnect: drop the connections, keep writing
  alice.pause();
  bob.pause();
  await bob.send(chatId, 'after reconnect');
  await waitFor(async () => (await texts(alice, chatId)).includes('after reconnect'), T, 'after reconnect');
  await alice.send(chatId, 'and back');
  await waitFor(async () => (await texts(bob, chatId)).includes('and back'), T, 'and back');

  // a second device of Alice
  const alice2 = await newClient(globalThis.WebSocket);
  await alice2.signIn(alice.accountKeyText());
  await waitFor(async () => (await texts(alice2, chatId)).includes('and back'), T, 'history on a second device');
});

test('a group of three with confirmed authorship', { skip }, async () => {
  const alice = await person('Alice');
  const bob = await person('Bob');
  const carol = await person('Carol');
  const ab = await connect(alice, bob, 'Bob', 'Alice');
  const ac = await connect(alice, carol, 'Carol', 'Alice');
  const { chatId: g } = await alice.createGroup('Family');
  await alice.inviteToGroup(g, ab);
  await alice.inviteToGroup(g, ac);
  for (const p of [bob, carol]) {
    let inv;
    await waitFor(async () => (inv = (await p.pendingInvitations())[0]), T, 'invitation');
    await p.acceptInvitation(inv.id);
  }
  // Alice tags only contacts confirmed as members (draft "Whom to Tag"):
  // she must see their hellos before her message is confirmed to them.
  await waitFor(() => alice.members(g).members.length === 3, T, 'hellos of Bob and Carol');
  await alice.send(g, 'from Alice');
  await bob.send(g, 'from Bob');
  await carol.send(g, 'from Carol');
  for (const p of [alice, bob, carol]) await waitFor(async () => (await texts(p, g)).length === 3, T, 'group texts');
  const by = async (p, text) => (await p.messages(g)).find((m) => m.text === text).author;
  assert.equal((await by(alice, 'from Bob')).status, 'contact');
  assert.equal((await by(alice, 'from Carol')).status, 'contact');
  assert.equal((await by(bob, 'from Alice')).status, 'contact');
  assert.equal((await by(carol, 'from Alice')).status, 'contact');
  assert.equal((await by(bob, 'from Carol')).status, 'unconfirmed');
  assert.equal((await by(alice, 'from Alice')).status, 'own');
  assert.deepEqual(alice.members(g).members.map((m) => m.name).sort(), ['Alice', 'Bob', 'Carol']);
  for (const p of [alice, bob, carol]) assert.deepEqual(p.events.filter((e) => e.e === 'error'), []);
});

test('a wrong invite code is refused', { skip }, async () => {
  const c = await newClient(globalThis.WebSocket);
  await assert.rejects(c.createAccount({ server: SERVER, invite: 'AAAAA-AAAAA-AAAAA-AAAAA', name: 'X' }),
    (e) => e.code === 'refused');
});

// Invite codes for the tests below come from the admin API, when it is set.
const ADMIN_URL = process.env.FREESIA_ADMIN_URL;
const ADMIN_TOKEN = process.env.FREESIA_ADMIN_TOKEN;
const skipAdmin = skip || (!ADMIN_URL || !ADMIN_TOKEN ? 'FREESIA_ADMIN_URL and FREESIA_ADMIN_TOKEN are not set' : false);

async function admin(method, path, body) {
  const r = await fetch(ADMIN_URL.replace(/\/$/, '') + path, {
    method, headers: { Authorization: 'Bearer ' + ADMIN_TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.ok(r.ok, `admin ${method} ${path}: ${r.status}`);
  return r.json();
}

test('changing the master secret with a new code: the second device stops and continues with the new key', { skip: skipAdmin }, async () => {
  const alice = await person('Alice');
  const bob = await person('Bob');
  const chatId = await connect(alice, bob, 'Bob', 'Alice');
  const alice2 = await newClient(globalThis.WebSocket, { timing: { backoffMin: 200, backoffMax: 2000 } });
  await alice2.signIn(alice.accountKeyText());
  await waitFor(() => alice2.listChats().length === 1, T, 'second device');

  const oldKey = alice.accountKeyText();
  const fresh = await admin('POST', '/admin/v1/invites', { note: 'pwa test: master change' });
  const v = await alice.changeMaster({ reason: 'leak', invite: fresh.code });
  assert.equal(v.phase, 'save');
  assert.equal(await alice.confirmMasterSaved(), null);
  assert.equal(alice.accountKeyText(), v.keyText);
  await waitFor(() => alice2.accountState().stopped, T, 'second device stops');
  const r = await alice2.continueAccount(v.keyText);
  assert.equal(r.continues, true);
  await alice2.send(chatId, 'after the change');
  await waitFor(async () => (await texts(bob, chatId)).includes('after the change'), T, 'message after the change');
  assert.equal(alice.leakChecklist().direct[0].state, 'todo');
  const old = await newClient(globalThis.WebSocket);
  await assert.rejects(old.signIn(oldKey), (e) => ['refused', 'notfound', 'moved'].includes(e.code), 'the old key opens nothing');
});

test('a disabled code of the account box: the account moves to a new box', { skip: skipAdmin }, async () => {
  const code = await admin('POST', '/admin/v1/invites', { note: 'pwa test: disabled code' });
  const alice = await newClient(globalThis.WebSocket, { timing: { backoffMin: 200, backoffMax: 2000 } });
  await alice.createAccount({ server: SERVER, invite: code.code, name: 'Alice' });
  await admin('PATCH', `/admin/v1/invites/${code.id}`, { enabled: false });
  const r = await alice.setName('Renamed');
  assert.equal(r.err, 'invite');
  assert.equal(alice.accountState().inviteRefused, true);
  const fresh = await admin('POST', '/admin/v1/invites', { note: 'pwa test: moved account' });
  const v = await alice.changeMaster({ reason: 'invite', invite: fresh.code });
  assert.equal(await alice.confirmMasterSaved(), null);
  assert.equal(alice.accountKeyText(), v.keyText);
  await waitFor(() => alice.profile().name === 'Renamed', T, 'the refused change is stored');
  const again = await newClient(globalThis.WebSocket);
  await again.signIn(v.keyText);
  assert.equal(again.profile().name, 'Renamed');
});
