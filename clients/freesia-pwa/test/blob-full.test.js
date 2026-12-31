// An account whose blob is nearly full (review 18): a new contact, group
// or added key is refused with `blobfull` before any box is made. Before,
// the contact was made and told as made, its entry dropped from the blob:
// it lived on this device only, unknown to the user's other devices.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, closeAllClients, waitFor, gatedWebSocket } from './helpers.js';
import { random, recordLength, MAX_RECORD } from '../js/crypto.js';
import { b64u, clone, utf8 } from '../js/json.js';
import { applyChange, blobText, entryText } from '../js/blob.js';

after(closeAllClients);

test('a new chat the account cannot list is refused before its boxes are made', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const A = await newClient(srv.WebSocket);
  await A.createAccount({ server: srv.url, invite, name: 'Alice' });
  const B = await newClient(srv.WebSocket);
  await B.createAccount({ server: srv.url, invite, name: 'Bob' });
  const bob = await B.newContact({ title: 'Alice' });
  const acc = A.account;
  // left groups, not followed, written in one flush; the last few are
  // dropped as too large
  const filler = [];
  for (let i = 0; i < 4200; i++) {
    filler.push(acc.addEntry({ secret: b64u(random(32)), server: srv.url, me: b64u(random(16)), title: 'Old group number ' + i,
      kind: 'group', created: 1765000000000 + i, gen: 1765000000000, self: b64u(random(32)), left: true }));
  }
  await Promise.all(filler);
  const entries = acc.entries().length;
  const boxes = srv.boxes.size;
  const chats = A.listChats().length;
  await assert.rejects(A.newContact({ title: 'Bob' }), (e) => e.code === 'blobfull');
  await assert.rejects(A.createGroup('Garden'), (e) => e.code === 'blobfull');
  await assert.rejects(A.addContact({ keyText: bob.keyText, title: 'Bob' }), (e) => e.code === 'blobfull');
  assert.equal(srv.boxes.size, boxes, 'no box was made');
  assert.equal(acc.entries().length, entries);
  assert.equal(A.listChats().length, chats, 'no chat lives on this device only');
});

// Chats being made count too: their entries are queued only once their
// boxes exist, so two made at once, or one after the other offline, both
// passed the check and the second was dropped (a reader of the fix).
for (const offline of [false, true]) test(`two contacts made ${offline ? 'one after the other offline' : 'at once'} into a blob with room for one`, async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  // an answer to a record near 1 MiB takes over 300 ms on a slow machine, and the contact would be "queued"
  const A = await newClient(net.WebSocket, { timing: { backoffMin: 5, backoffMax: 20, answerWait: 5000 } });
  await A.createAccount({ server: srv.url, invite, name: 'Alice' });
  const acc = A.account;
  const filler = (i, title) => ({ secret: b64u(random(32)), server: srv.url, me: b64u(random(16)), title,
    kind: 'group', created: 1765000000000 + i, gen: 1765000000000, self: b64u(random(32)), left: true });
  const ps = [];
  for (let i = 0; i < 3000; i++) ps.push(acc.addEntry(filler(i, 'Old group number ' + i)));
  await Promise.all(ps);
  // a contact entry as large as the check assumes
  const probe = { secret: b64u(random(32)), server: srv.url, me: b64u(random(16)), title: 'Contact 1',
    kind: 'direct', via: 'text', created: Number.MAX_SAFE_INTEGER, gen: Number.MAX_SAFE_INTEGER };
  const size = (extra) => {
    const blob = clone(acc.current.blob);
    for (const ch of acc.changes) applyChange(blob, ch);
    for (const f of extra) applyChange(blob, { op: 'add', entry: entryText(f) });
    blob.rev = acc.current.rev + 1;
    return recordLength(utf8(blobText(blob)).length);
  };
  const last = filler(99999, '');
  let lo = 0, hi = 2000000;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; last.title = 'x'.repeat(m); if (size([last, probe]) <= MAX_RECORD) lo = m; else hi = m - 1; }
  last.title = 'x'.repeat(lo);
  await acc.addEntry(last);
  assert.ok(acc.takes(probe), 'room for one');
  const errors = [];
  A.on('error', (e) => errors.push(e.code));
  const entries = acc.entries().length;
  const chats = A.listChats().length;
  let r;
  if (!offline) {
    r = await Promise.allSettled([A.newContact({ title: 'Carol' }), A.newContact({ title: 'Dave' })]);
  } else {
    net.gate.down = true; srv.dropAll();
    await waitFor(() => A.status()[srv.url] !== 'open', 3000, 'offline');
    r = [];
    for (const title of ['Carol', 'Dave']) {
      try { r.push({ status: 'fulfilled', value: await A.newContact({ title }) }); }
      catch (e) { r.push(e.code === 'queued' ? { status: 'fulfilled', value: { chatId: e.chatId }, queued: true } : { status: 'rejected', reason: e }); }
    }
    net.gate.down = false; A.wake();
    await waitFor(() => A.status()[srv.url] === 'open', 5000, 'online');
    await waitFor(() => r.filter((x) => x.status === 'fulfilled').every((x) => !A.chats.get(x.value.chatId).rec.pending), 10000, 'made');
  }
  await new Promise((res) => setTimeout(res, 500));
  const made = r.filter((x) => x.status === 'fulfilled').map((x) => x.value.chatId);
  const listed = new Set(acc.entries().map((e) => e.secretText));
  const unlisted = made.filter((id) => !listed.has(A.chats.get(id).rec.secret));
  assert.deepEqual(r.map((x) => x.status === 'fulfilled' ? 'made' : x.reason?.code), ['made', 'blobfull']);
  assert.equal(unlisted.length, 0, 'a chat lives on this device only');
});
