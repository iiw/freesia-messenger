// The account blob: current selection, revisions, updates with conflicts,
// never losing an entry, `moved`, and keeping unknown members.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { waitFor } from './helpers.js';
import { BoxManager } from '../js/box.js';
import { MemoryStorage } from '../js/db.js';
import { Account } from '../js/account.js';
import { applyChange, blobText, entryText, readEntry, validBlob } from '../js/blob.js';
import { realClock } from '../js/wire.js';
import { boxKeys, random, sealText } from '../js/crypto.js';
import { parse, b64u, stringify } from '../js/json.js';

function ctx(srv) {
  const events = [];
  return {
    boxes: new BoxManager({ WebSocket: srv.WebSocket }), db: new MemoryStorage(), clock: realClock, events,
    emit: (e, d) => events.push({ e, ...d }),
  };
}

const SRV = 'ws://127.0.0.1:9/testpath';
const entry = (n, extra = {}) => entryText({
  secret: b64u(new Uint8Array(32).fill(n)), server: SRV, me: b64u(new Uint8Array(16).fill(n)), title: 'C' + n,
  kind: 'direct', via: 'scan', created: 1, gen: 1, ...extra,
});
const blob = (rev, entries, extra = '') => `{"v":1,"rev":${rev},"name":"A","invite":"X","chats":[${entries.join(',')}]${extra}}`;

/** Writes raw blob texts into an account box, as other devices (or an attacker) would. */
async function rawAccount(srv, invite, texts) {
  const secret = random(64);
  const keys = boxKeys(secret);
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  for (const [i, t] of texts.entries()) {
    const r = await w.put({ keys, server: srv.url }, sealText(keys, t), i === 0 ? { invite } : {});
    assert.ok(r.ok);
  }
  w.closeAll();
  return { secret, keys, keyText: `{"freesia":1,"kind":"account","server":"${srv.url}","secret":"${b64u(secret)}"}` };
}

test('the current blob: highest rev, then highest seq; a lower rev stored later is ignored', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [
    blob(1, []), blob(3, [entry(1)]), blob(3, [entry(1), entry(2)]), blob(2, [entry(9)]), 'not json', blob(1, [], ',"v":1'),
  ]);
  const c = ctx(srv);
  const acc = await Account.signIn(c, a.keyText);
  assert.equal(acc.current.rev, 3);
  assert.equal(acc.current.seq, 3);
  assert.deepEqual(acc.entries().map((e) => e.title), ['C1', 'C2']);
  assert.equal(acc.highestRev, 3);
  c.boxes.closeAll();
});

test('a blob with rev 2^53-1 makes the client warn that the master secret leaked', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [blob(1, []), blob(9007199254740991, [])]);
  const c = ctx(srv);
  const acc = await Account.signIn(c, a.keyText);
  assert.equal(c.events.filter((e) => e.code === 'master-leaked').length, 1);
  assert.equal(acc.leaked, true);
  // kept, so that the user is told even if nobody listened then
  acc.dispose();
  const again = await Account.load({ ...c, boxes: new BoxManager({ WebSocket: srv.WebSocket }) });
  assert.equal(again.leaked, true);
  again.dispose();
  c.boxes.closeAll();
});

test('updates from two devices are reapplied, not merged: a chat marked left does not come back', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [blob(1, [entry(1), entry(2)])]);
  const c1 = ctx(srv), c2 = ctx(srv);
  const d1 = await Account.signIn(c1, a.keyText);
  const d2 = await Account.signIn(c2, a.keyText);
  const s1 = b64u(new Uint8Array(32).fill(1));
  // both write against the same head; one gets conflict and reapplies its change
  const [r1, r2] = await Promise.all([
    d1.patchEntry(s1, { left: true }),
    d2.addEntry(parseEntryFields(entry(3))),
  ]);
  assert.ok(r1.ok && r2.ok);
  await waitFor(() => d1.current.rev === 3 && d2.current.rev === 3);
  for (const d of [d1, d2]) {
    const es = d.entries();
    assert.deepEqual(es.map((e) => e.title), ['C1', 'C2', 'C3']);
    assert.equal(es[0].left, true, 'left kept');
  }
  // older versions are deleted after a successful write
  await waitFor(() => srv.boxes.get(a.keys.idText).records.length === 1);
  c1.boxes.closeAll(); c2.boxes.closeAll();
});

function parseEntryFields(text) {
  const o = parse(text);
  return { ...o };
}

test('adding a chat that is listed reuses the entry and removes left; a change already made is done', () => {
  const b = validBlob(parse(blob(1, [entry(1, { left: true }), entry(1, { title: 'dup' })])));
  assert.equal(applyChange(b, { op: 'add', entry: entry(1, { me: b64u(new Uint8Array(16).fill(7)) }) }), true);
  assert.equal(b.chats.length, 2, 'no new entry');
  assert.equal(b.chats[0].me, b64u(new Uint8Array(16).fill(1)), 'its me is kept');
  assert.equal(Object.hasOwn(b.chats[0], 'left'), false);
  assert.equal(applyChange(b, { op: 'add', entry: entry(1) }), false, 'listed without left: done');
});

test('never lose a chat: an entry missing from the new current blob is added back', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [blob(1, [entry(1), entry(2)])]);
  const c = ctx(srv);
  const d = await Account.signIn(c, a.keyText);
  // another writer stores a newer blob that lacks entry 2
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  const r = await w.put({ keys: a.keys, server: srv.url }, sealText(a.keys, blob(2, [entry(1)])));
  assert.ok(r.ok);
  await waitFor(() => d.current.rev === 3, 3000, 'restored');
  assert.deepEqual(d.entries().map((e) => e.title), ['C1', 'C2']);
  w.closeAll(); c.boxes.closeAll();
});

test('unknown members, unknown kinds and invalid entries are carried over unchanged', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const weird = blob(1, [
    entry(1, {}).replace('}', ',"future":{"x":[1.5,-2]}}'),
    '{"secret":"zz","kind":"direct"}',
    `{"secret":"${b64u(new Uint8Array(32).fill(5))}","server":"${SRV}","kind":"channel","whatever":true}`,
  ], ',"later":12345678901234567890');
  const a = await rawAccount(srv, invite, [weird]);
  const c = ctx(srv);
  const d = await Account.signIn(c, a.keyText);
  assert.deepEqual(d.entries().map((e) => e.title), ['C1']);
  await d.setName('B');
  const text = d.current.text;
  assert.ok(text.includes('"future":{"x":[1.5,-2]}'));
  assert.ok(text.includes('{"secret":"zz","kind":"direct"}'));
  assert.ok(text.includes('"kind":"channel","whatever":true'));
  assert.ok(text.includes('"later":12345678901234567890'));
  assert.ok(text.startsWith('{"v":1,"rev":2,"name":"B","invite":"X","chats":['));
  c.boxes.closeAll();
});

test('a blob with moved stops the account', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [blob(1, [])]);
  const c = ctx(srv);
  const d = await Account.signIn(c, a.keyText);
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys: a.keys, server: srv.url }, sealText(a.keys, blob(2, [], ',"moved":true')));
  await waitFor(() => d.stopped === 'moved');
  assert.ok(c.events.some((e) => e.e === 'account' && e.state === 'moved'));
  const r = await d.setName('x');
  assert.equal(r.err, 'moved');
  w.closeAll(); c.boxes.closeAll();
});

test('a blob with moved stops the account even with a lower rev', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [blob(5, [])]);
  const c = ctx(srv);
  const d = await Account.signIn(c, a.keyText);
  assert.equal(d.highestRev, 5);
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys: a.keys, server: srv.url }, sealText(a.keys, blob(3, [], ',"moved":true')));
  await waitFor(() => d.stopped === 'moved');
  w.closeAll(); c.boxes.closeAll();
});

test('the account box deleted: the account stops', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const c = ctx(srv);
  const d = await Account.create(c, { server: srv.url, invite, name: 'A' });
  srv.deleteBox(d.keys.idText);
  await waitFor(() => d.stopped === 'gone');
  c.boxes.closeAll();
});

test('create: the first blob, then sign in from another device', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const c = ctx(srv);
  const d = await Account.create(c, { server: srv.url, invite: invite.toLowerCase().replace(/-/g, ' '), name: 'Alice' });
  assert.equal(d.current.text, `{"v":1,"rev":1,"name":"Alice","invite":"${invite}","chats":[]}`);
  const first = srv.log[0].header;
  assert.equal(first.expect, 0);
  assert.equal(first.invite, invite, 'the code is sent in its displayed form');
  const c2 = ctx(srv);
  const d2 = await Account.signIn(c2, d.keyText());
  assert.equal(d2.name, 'Alice');
  c.boxes.closeAll(); c2.boxes.closeAll();
});

test('create with a value that is no invite code fails before the server is asked', async () => {
  const srv = new FakeServer({ invites: [randomInvite()] });
  const c = ctx(srv);
  for (const invite of [null, '', 'not a code']) {
    await assert.rejects(Account.create(c, { server: srv.url, invite, name: 'A' }), (e) => e.code === 'invite');
  }
  assert.equal(srv.boxes.size, 0);
  c.boxes.closeAll();
});

test('create with a wrong invite code is refused', async () => {
  const srv = new FakeServer({ invites: [randomInvite()] });
  const c = ctx(srv);
  await assert.rejects(Account.create(c, { server: srv.url, invite: randomInvite(), name: 'A' }), (e) => e.code === 'refused');
  c.boxes.closeAll();
});

test('the blob after the server lost records: the rev is forgotten and the box read again', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await rawAccount(srv, invite, [blob(1, [entry(1)]), blob(5, [entry(1), entry(2)])]);
  const c = ctx(srv);
  const d = await Account.signIn(c, a.keyText);
  assert.equal(d.current.rev, 5);
  // a restore from a backup: the rev 5 record is lost, the head raised by 2^32
  const box = srv.boxes.get(a.keys.idText);
  box.records.pop();
  box.head += 2 ** 32;
  const w = new BoxManager({ WebSocket: srv.WebSocket });
  await w.put({ keys: a.keys, server: srv.url }, sealText(a.keys, blob(2, [entry(1), entry(3)])));
  // rev 2 < 5, but after the loss the client forgets rev 5 and takes it, then restores entry 2
  await waitFor(() => d.entries().length === 3, 3000, 'reread and restored');
  assert.deepEqual(d.entries().map((e) => e.title).sort(), ['C1', 'C2', 'C3']);
  w.closeAll(); c.boxes.closeAll();
});

test('readEntry: a value of via it does not know reads as text and is kept', () => {
  const e = readEntry(parse(entry(1, { via: 'nfc' })));
  assert.equal(e.via, 'text');
  const b = validBlob(parse(blob(1, [entry(1, { via: 'nfc' })])));
  applyChange(b, { op: 'patch', secret: e.secretText, set: { title: 'New' } });
  assert.ok(blobText(b).includes('"via":"nfc"'));
  assert.equal(stringify(b.chats[0]).indexOf('"title":"New"') > 0, true);
});

test('an account created without a name has an empty one', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  for (const name of [undefined, null, '']) {
    const acc = await Account.create(ctx(srv), { server: srv.url, invite, name });
    assert.equal(acc.name, '');
    acc.dispose();
  }
});
