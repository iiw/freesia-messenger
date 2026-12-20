// Changing the master secret (draft "Changing the Master Secret"): the
// change on one device while another follows the account, conflicts in
// step 4, an interrupted change, the move after an `invite` refusal,
// creating the account box again, and what a stopped device carries over.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, texts, closeAllClients, world, connect, copyStorage, killAfter, gatedWebSocket } from './helpers.js';
import { sealText, boxKeys } from '../js/crypto.js';
import { clone, parse, b64u, unb64u } from '../js/json.js';
import { blobText, applyChange, entryText } from '../js/blob.js';

afterEach(closeAllClients);

/** A second device of `c`, signed in with its key; returns it and the server connections it opened. */
async function secondDevice(srv, c) {
  const before = new Set(srv.conns);
  const d = await newClient(srv.WebSocket);
  await d.signIn(c.accountKeyText());
  return { d, conns: new Set([...srv.conns].filter((x) => !before.has(x))) };
}

/** A blob record another device would write: the current blob with a change, one more rev. */
function otherWrite(c, change, extra = {}) {
  const acc = c.account;
  const blob = clone(acc.current.blob);
  if (change) applyChange(blob, change);
  blob.rev = acc.current.rev + 1;
  Object.assign(blob, extra);
  return sealText(acc.keys, blobText(blob));
}

const SRV_ENTRY = (srv, n) => entryText({
  secret: b64u(new Uint8Array(32).fill(n)), server: srv.url, me: b64u(new Uint8Array(16).fill(n)),
  title: 'Extra ' + n, kind: 'direct', via: 'text', created: 1, gen: 1,
});

test('a change on one device: the other device stops, signs in with the new key and keeps its unstored change', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const { d: Alice2, conns } = await secondDevice(srv, Alice);
  await waitFor(() => Alice2.listChats().length === 1, 3000, 'second device has the chat');
  const oldKey = Alice.accountKeyText();
  const oldBox = Alice.account.keys.idText;

  // Alice2 renames the account, but its write never reaches the server
  srv.hooks.beforeRequest = (conn, h) => (conns.has(conn) && h.t === 'put' && h.box === oldBox ? 'drop' : undefined);
  Alice2.setName('Alice B');
  await waitFor(() => Alice2.account.changes.length === 1, 3000, 'unstored change');

  // step 1-3 on Alice, with a new code from the operator
  const fresh = randomInvite();
  srv.addInvite(fresh);
  const v = await Alice.changeMaster({ reason: 'leak', invite: fresh });
  assert.equal(v.phase, 'save');
  assert.notEqual(v.keyText, oldKey);
  assert.equal(Alice.accountKeyText(), oldKey, 'the old key stays in use until step 4');
  assert.deepEqual(Alice.masterChange().keyText, v.keyText);
  // step 4 and 5
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.equal(Alice.masterChange(), null);
  assert.equal(Alice.accountKeyText(), v.keyText);
  assert.equal(Alice.profile().invite, fresh, 'the blob holds the code it used');
  assert.equal(srv.boxes.has(oldBox), false, 'the old box is deleted');
  assert.ok(Alice.signedIn);
  assert.equal(await Alice.storage.kvGet('master-change'), undefined, 'the change is finished');
  assert.equal(await Alice.storage.kvGet('account-next'), undefined);

  // the other device stops and asks for the current key
  await waitFor(() => Alice2.accountState().stopped, 3000, 'second device stops');
  assert.equal(Alice2.signedIn, false);
  assert.ok(Alice2.events.some((e) => e.e === 'account' && (e.state === 'moved' || e.state === 'gone')));
  // the old key no longer signs in
  const Alice3 = await newClient(srv.WebSocket);
  await assert.rejects(Alice3.signIn(oldKey), (e) => ['notfound', 'moved', 'refused'].includes(e.code));

  srv.hooks.beforeRequest = undefined;
  const r = await Alice2.continueAccount(v.keyText);
  assert.equal(r.continues, true);
  assert.deepEqual(r.restore, []);
  assert.ok(Alice2.signedIn);
  await waitFor(() => Alice.profile().name === 'Alice B', 3000, 'the unstored change reaches the new account');
  assert.equal(Alice2.profile().name, 'Alice B');
  // the chats and their history stay on the second device
  await Alice2.send(chatId, 'after the change');
  await waitFor(async () => (await texts(Bob, chatId)).includes('after the change'), 3000, 'message');

  // after a leak: the chats to replace
  const list = Alice.leakChecklist();
  assert.deepEqual(list.direct.map((x) => [x.chatId, x.state]), [[chatId, 'todo']]);
  const repl = await Alice.newContact({ title: 'Bob', replaces: chatId });
  assert.equal(Alice.leakChecklist().direct.find((x) => x.chatId === chatId).state, 'replaced');
  assert.ok(!Alice.leakChecklist().direct.some((x) => x.chatId === repl.chatId), 'new chats are not listed');
  // the replacement chat is created with the new code
  assert.equal(srv.boxes.get(repl.chatId).invite, fresh.replace(/-/g, ''));
  await Alice.dismissLeakChecklist();
  assert.equal(Alice.leakChecklist(), null);
});

test('step 4 conflict: another device changed the blob; the change is carried over and step 4 tried again', async () => {
  const { srv, people: { Alice } } = await world(['Alice']);
  const oldBox = Alice.account.keys.idText;
  const v = await Alice.changeMaster({ reason: 'leak' });
  assert.equal(v.phase, 'save');
  let injected = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!injected && h.t === 'put' && h.box === oldBox && h.expect !== undefined) {
      injected = true;
      // another device stores a change just before the `moved` blob arrives
      const box = srv.boxes.get(oldBox);
      srv._store({ open: false }, { n: 0 }, box, otherWrite(Alice, { op: 'add', entry: SRV_ENTRY(srv, 7) }));
    }
    return undefined;
  };
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.ok(injected);
  assert.equal(Alice.accountKeyText(), v.keyText);
  assert.ok(Alice.account.current.text.includes('"title":"Extra 7"'), 'the other device\'s entry is in the new box');
  assert.equal(srv.boxes.has(oldBox), false);
  // the `moved` blob was written after the conflict
  const moved = srv.log.filter((x) => x.header.t === 'put' && x.header.box === oldBox && x.header.expect > 0);
  assert.equal(moved.length, 2);
});

test('step 4 conflict: another device closed the box first; the new box is deleted and the account stops', async () => {
  const { srv, people: { Alice } } = await world(['Alice']);
  const oldBox = Alice.account.keys.idText;
  const v = await Alice.changeMaster({ reason: 'leak' });
  const newBox = Alice.master.next.keys.idText;
  assert.ok(srv.boxes.has(newBox));
  let injected = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!injected && h.t === 'put' && h.box === oldBox && h.expect !== undefined) {
      injected = true;
      srv._store({ open: false }, { n: 0 }, srv.boxes.get(oldBox), otherWrite(Alice, null, { moved: true }));
    }
    return undefined;
  };
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.equal(srv.boxes.has(newBox), false, 'the new box is deleted');
  assert.equal(Alice.masterChange(), null);
  assert.equal(Alice.accountState().stopped, 'moved');
  assert.equal(await Alice.storage.kvGet('master-change'), undefined, 'the new secret is forgotten');
  assert.notEqual(Alice.accountKeyText(), v.keyText);
});

test('an interrupted change goes on after a restart: in step 3, and after the ok of step 4 was lost', async () => {
  const { srv, people: { Alice } } = await world(['Alice']);
  const storage = Alice.storage;
  const oldBox = Alice.account.keys.idText;
  const v = await Alice.changeMaster({ reason: 'leak' });
  Alice.close();

  // restarted in step 3: the same new key is shown again
  const A2 = await newClient(srv.WebSocket, { storage });
  assert.equal(A2.masterChange().phase, 'save');
  assert.equal(A2.masterChange().keyText, v.keyText);
  assert.ok(A2.signedIn, 'the old account is in use until step 4');

  // step 4 is stored, but its ok never arrives
  let drop = null;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!drop && h.t === 'put' && h.box === oldBox && h.expect !== undefined) drop = { conn, n: h.n };
    return undefined;
  };
  srv.hooks.send = (conn, h) => !(drop && conn === drop.conn && h.t === 'ok' && h.n === drop.n);
  A2.confirmMasterSaved().catch(() => {});
  await waitFor(() => drop && srv.boxes.get(oldBox)?.records.length >= 1 && srv.log.some((x) => x.header.n === drop.n), 3000, 'moved stored');
  await new Promise((r) => setTimeout(r, 20));
  A2.close();
  srv.hooks.send = undefined;
  srv.hooks.beforeRequest = undefined;

  const A3 = await newClient(srv.WebSocket, { storage });
  await waitFor(() => A3.masterChange() === null, 3000, 'the change finishes');
  assert.equal(A3.accountKeyText(), v.keyText);
  assert.equal(srv.boxes.has(oldBox), false);
  assert.ok(A3.signedIn);
  assert.equal(A3.accountState().stopped, null);
  // the `moved` blob was written once: the stored one was recognised as this device's own
  assert.equal(srv.log.filter((x) => x.header.t === 'put' && x.header.box === oldBox && x.header.expect > 0).length, 1);
});

test('step 2 refused: nothing changes and the account stays in use', async () => {
  const { srv, people: { Alice } } = await world(['Alice']);
  const key = Alice.accountKeyText();
  await assert.rejects(Alice.changeMaster({ reason: 'leak', invite: randomInvite() }), (e) => e.code === 'invite');
  assert.equal(Alice.masterChange(), null);
  assert.equal(Alice.accountKeyText(), key);
  assert.equal(await Alice.storage.kvGet('master-change'), undefined);
  const r = await Alice.setName('Still');
  assert.ok(r.ok);
  assert.equal(srv.boxes.size, 1);
});

test('a change refused with limit in its first put leaves every device on the old account', async () => {
  const { srv, invite, people: { Alice } } = await world(['Alice']);
  const { d: Alice2 } = await secondDevice(srv, Alice);
  const key = Alice.accountKeyText();
  const boxes = srv.boxes.size;
  srv.setFull(invite); // no room for the new account box
  await assert.rejects(Alice.changeMaster({ reason: 'leak' }), (e) => e.code === 'limit');
  assert.equal(Alice.masterChange(), null);
  assert.equal(srv.boxes.size, boxes, 'no box was made');
  srv.setFull(invite, false);
  for (const d of [Alice, Alice2]) {
    assert.equal(d.accountKeyText(), key);
    assert.equal(d.accountState().stopped, null);
  }
  // both go on using the old account
  assert.ok((await Alice.setName('Still Alice')).ok);
  await waitFor(() => Alice2.profile().name === 'Still Alice', 3000, 'the other device sees it');
  assert.ok((await Alice2.setName('Alice again')).ok);
  await waitFor(() => Alice.profile().name === 'Alice again', 3000, 'and the first one');
});

test('a put refused with invite: the account moves to a new box with a new code', async () => {
  const { srv, invite, people: { Alice } } = await world(['Alice']);
  const { d: Alice2 } = await secondDevice(srv, Alice);
  const oldBox = Alice.account.keys.idText;
  srv.removeInvite(invite); // the operator disables the code
  const r = await Alice.setName('Renamed');
  assert.equal(r.err, 'invite');
  assert.equal(Alice.accountState().inviteRefused, true);
  assert.ok(Alice.events.some((e) => e.code === 'account-invite'));

  await assert.rejects(Alice.changeMaster({ reason: 'invite' }), (e) => e.code === 'invite');
  const fresh = randomInvite();
  srv.addInvite(fresh);
  const v = await Alice.changeMaster({ reason: 'invite', invite: fresh });
  assert.equal(v.phase, 'save');
  assert.equal(await Alice.confirmMasterSaved(), null);
  // step 4 was refused with `invite`, so the old box was deleted at once
  assert.equal(srv.boxes.has(oldBox), false);
  assert.equal(Alice.accountKeyText(), v.keyText);
  assert.equal(Alice.profile().invite, fresh);
  await waitFor(() => Alice.profile().name === 'Renamed', 3000, 'the refused change is stored in the new box');
  assert.equal(Alice.accountState().inviteRefused, false);
  assert.equal(Alice.leakChecklist(), null, 'no leak: no chats to replace');
  await waitFor(() => Alice2.accountState().stopped === 'gone', 3000, 'the other device stops');
  const c = await Alice2.continueAccount(v.keyText);
  assert.equal(c.continues, false, 'an account without chats cannot be shown to continue the old one');
  assert.equal(Alice2.accountState().stopped, 'gone', 'nothing changed');
});

test('step 4 notfound: the user says another device made a new key, so this change is given up', async () => {
  const { srv, people: { Alice } } = await world(['Alice']);
  const oldBox = Alice.account.keys.idText;
  await Alice.changeMaster({ reason: 'leak' });
  const newBox = Alice.master.next.keys.idText;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'put' && h.box === oldBox && h.expect !== undefined) srv.boxes.delete(oldBox);
    return undefined;
  };
  const v = await Alice.confirmMasterSaved();
  assert.equal(v.phase, 'ask');
  assert.equal(await Alice.answerMasterChange(true), null);
  assert.equal(srv.boxes.has(newBox), false);
  assert.ok(Alice.accountState().stopped);
});

test('the account box deleted: a new one from this device\'s copy; another device continues and is offered missing chats', async () => {
  const { srv, invite, people: { Alice, Bob, Carol } } = await world(['Alice', 'Bob', 'Carol']);
  const bobChat = await connect(Alice, Bob, 'Bob', 'Alice');
  const { d: Alice2 } = await secondDevice(srv, Alice);
  await waitFor(() => Alice2.listChats().length === 1, 3000, 'second device has the chat');
  const storage = Alice.storage;
  Alice.close(); // offline while Alice2 adds a chat
  const carolChat = await connect(Alice2, Carol, 'Carol', 'Alice');
  await waitFor(() => Alice2.account.current.text.includes('"title":"Carol"'), 3000, 'stored');
  const oldBox = Alice2.account.keys.idText;

  srv.deleteBox(oldBox); // deleted by someone: neither device knows who
  await waitFor(() => Alice2.accountState().stopped === 'gone', 3000, 'Alice2 stops');
  const A = await newClient(srv.WebSocket, { storage });
  await waitFor(() => A.accountState().stopped === 'gone', 3000, 'Alice stops');
  assert.equal(A.signedIn, false);
  await assert.rejects(A.changeMaster({ reason: 'leak' }), (e) => e.code === 'stopped');

  const v = await A.changeMaster({ reason: 'recreate', invite, leaked: true });
  assert.equal(v.phase, 'save');
  assert.equal(await A.confirmMasterSaved(), null);
  assert.ok(A.signedIn);
  assert.deepEqual(A.listChats().map((c) => c.id), [bobChat]);
  assert.ok(A.leakChecklist().direct.some((x) => x.chatId === bobChat), 'the box was not deleted by the user: chats to replace');

  // a key of someone else's account is not taken as a continuation
  const other = await Alice2.continueAccount(Bob.accountKeyText());
  assert.equal(other.continues, false);
  assert.equal(Alice2.accountState().stopped, 'gone');

  const r = await Alice2.continueAccount(v.keyText);
  assert.equal(r.continues, true);
  assert.deepEqual(r.restore.map((x) => [x.title, x.kind]), [['Carol', 'direct']]);
  assert.equal(Alice2.listChats().some((c) => c.id === carolChat), false, 'not listed until the user agrees');
  await Alice2.restoreEntries(r.restore.map((x) => x.secret));
  assert.deepEqual(Alice2.restoreOffer(), []);
  await waitFor(() => A.listChats().some((c) => c.id === carolChat), 3000, 'Carol chat reaches the other device');
  assert.ok(Alice2.listChats().some((c) => c.id === carolChat));
  await A.send(carolChat, 'hi Carol');
  await waitFor(async () => (await texts(Carol, carolChat)).includes('hi Carol'), 3000, 'message');
});

test('a change given up in step 3: the new box is deleted and the old key stays in use, after a restart too', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const oldKey = Alice.accountKeyText();
  const v = await Alice.changeMaster({ reason: 'leak' });
  assert.equal(v.phase, 'save');
  const newBox = boxKeys(unb64u(parse(v.keyText).secret, 64)).idText;
  assert.ok(srv.boxes.has(newBox));
  await Alice.cancelMasterChange();
  assert.equal(Alice.masterChange(), null);
  assert.equal(srv.boxes.has(newBox), false, 'the new box is deleted');
  assert.equal(Alice.accountKeyText(), oldKey);
  assert.equal(await Alice.storage.kvGet('master-change'), undefined);
  assert.equal(await Alice.storage.kvGet('account-next'), undefined);
  await assert.rejects(Alice.cancelMasterChange(), (e) => e.code === 'nochange');
  await Alice.setName('Still Alice');
  assert.equal(Alice.profile().name, 'Still Alice');
  Alice.close();
  const A = await newClient(srv.WebSocket, { storage: Alice.storage });
  assert.equal(A.accountState().masterChange, null);
  assert.equal(A.accountKeyText(), oldKey);
  await A.send(chatId, 'after giving up');
  await waitFor(async () => (await texts(Bob, chatId)).includes('after giving up'), 3000, 'message');
});

test('an app closed while it gives a change up does not go on with it after a restart', async () => {
  const { srv, people: { Alice } } = await world(['Alice']);
  const oldKey = Alice.accountKeyText();
  const v = await Alice.changeMaster({ reason: 'leak' });
  const newBox = boxKeys(unb64u(parse(v.keyText).secret, 64)).idText;
  // what the storage holds at the moment the new box is deleted
  let storage;
  srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'del' && h.box === newBox) storage ??= copyStorage(Alice.storage); };
  await Alice.cancelMasterChange();
  srv.hooks = {};
  assert.ok(storage, 'the moment was met');
  Alice.close();
  const A = await newClient(srv.WebSocket, { storage });
  assert.equal(A.accountState().masterChange, null);
  assert.equal(A.accountKeyText(), oldKey);
  await A.setName('Alice again');
  assert.equal(A.accountState().stopped, null);
});

test('a change is not given up once the old box is being closed', async () => {
  const { srv, people: { Alice } } = await world(['Alice'], { timing: { backoffMin: 5, backoffMax: 20 } });
  const v = await Alice.changeMaster({ reason: 'leak' });
  const oldBox = Alice.account.keys.idText;
  const newBox = boxKeys(unb64u(parse(v.keyText).secret, 64)).idText;
  // the server does not answer for a moment
  const handle = srv._handle.bind(srv);
  const held = [];
  srv._handle = (...a) => held.push(a);
  const going = Alice.confirmMasterSaved();
  await waitFor(() => held.length);
  await assert.rejects(Alice.cancelMasterChange(), (e) => e.code === 'busy');
  srv._handle = handle;
  for (const a of held) handle(...a);
  assert.equal(await going, null, 'the change is finished');
  assert.deepEqual([srv.boxes.has(oldBox), srv.boxes.has(newBox)], [false, true]);
  assert.equal(Alice.accountKeyText(), v.keyText);
  await Alice.setName('Still here');
});

test('a change given up while its new box is being made leaves nothing', async () => {
  const { srv, people: { Alice } } = await world(['Alice'], { timing: { backoffMin: 5, backoffMax: 20 } });
  const oldKey = Alice.accountKeyText();
  const boxes = new Set(srv.boxes.keys());
  for (const n of [1, 2]) { // at the put, at the first read
    const handle = srv._handle.bind(srv);
    const held = [];
    let seen = 0;
    srv._handle = (conn, h, r) => { if (!boxes.has(h.box) && ++seen >= n && h.t !== 'del') held.push([conn, h, r]); else handle(conn, h, r); };
    const going = Alice.changeMaster({ reason: 'leak' }).catch(() => {});
    await waitFor(() => held.length);
    const cancelled = Alice.cancelMasterChange();
    await waitFor(() => Alice.masterChange() === null);
    srv._handle = handle;
    for (const a of held) handle(...a);
    await Promise.all([going, cancelled]);
    assert.deepEqual([...srv.boxes.keys()], [...boxes], `request ${n}: the new box is gone`);
    assert.equal(await Alice.storage.kvGet('master-change'), undefined);
    assert.equal(await Alice.storage.kvGet('account-next'), undefined);
    assert.equal(Alice.accountKeyText(), oldKey);
  }
  assert.equal((await Alice.changeMaster({ reason: 'leak' })).phase, 'save', 'another change can be made');
});

test('an account closed without a change that goes on can be made anew', async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  Alice.account.stop('closed');
  srv.deleteBox(Alice.account.keys.idText);
  assert.equal(Alice.accountState().stopped, 'gone');
  assert.equal((await Alice.changeMaster({ reason: 'recreate', invite })).phase, 'save');
  await Alice.confirmMasterSaved();
  assert.equal(Alice.accountState().stopped, null);
  await Alice.send(chatId, 'back');
  await waitFor(async () => (await texts(Bob, chatId)).includes('back'), 3000, 'message');
});

const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };
const newBoxOf = (v) => boxKeys(unb64u(parse(v.keyText).secret, 64)).idText;

for (const changed of [true, false]) {
  test(`a new account box that is gone stops step 4 before the old one is closed (${changed ? 'with' : 'without'} changes to carry over)`, async () => {
    const { srv, people: { Alice } } = await world(['Alice'], FAST);
    const code = randomInvite();
    srv.addInvite(code);
    const v = await Alice.changeMaster({ reason: 'leak', invite: code });
    const oldBox = Alice.account.keys.idText;
    if (changed) await Alice.setName('Alice 2');
    if (!changed) srv.down = true; // the device does not hear of it
    srv.dropAll();
    srv.deleteInvite(code); // the operator deletes the code with its boxes
    srv.down = false;
    if (changed) await waitFor(() => Alice.master.next.stopped);
    const r = await Alice.confirmMasterSaved().catch((e) => e.code);
    // not connected yet, the step waits for that and finds it then
    assert.ok(r === 'next-gone' || (!changed && r.phase === 'close'), String(r));
    await waitFor(() => Alice.masterChange().phase === 'save');
    assert.ok(srv.boxes.has(oldBox), 'the only box left');
    // after a restart too, the user can cancel and start again
    Alice.close();
    const again = await newClient(srv.WebSocket, { storage: copyStorage(Alice.storage), ...FAST });
    await assert.rejects(again.confirmMasterSaved(), (e) => e.code === 'next-gone');
    await again.cancelMasterChange();
    const w = await again.changeMaster({ reason: 'leak' });
    assert.equal(await again.confirmMasterSaved(), null);
    assert.deepEqual([again.accountKeyText(), srv.boxes.has(oldBox), srv.boxes.has(newBoxOf(v))], [w.keyText, false, false]);
  });
}

test('a disabled code of the new box shows before the old one is closed, if changes have to go there', async () => {
  const { srv, people: { Alice } } = await world(['Alice'], FAST);
  const code = randomInvite();
  srv.addInvite(code);
  await Alice.changeMaster({ reason: 'leak', invite: code });
  await Alice.setName('Alice 2');
  srv.removeInvite(code);
  await assert.rejects(Alice.confirmMasterSaved(), (e) => e.code === 'invite');
  assert.equal(Alice.masterChange().phase, 'save');
  srv.addInvite(code); // enabled again: the same change goes on
  assert.equal(await Alice.confirmMasterSaved(), null);
  await waitFor(() => Alice.profile().name === 'Alice 2');
});

test('any write of the last steps may fail once: the change ends on the new key all the same', async () => {
  for (const reason of ['leak', 'recreate']) for (let n = 0; ; n++) {
    const { srv, invite, people: { Alice } } = await world(['Alice'], FAST);
    if (reason === 'recreate') {
      srv.deleteBox(Alice.account.keys.idText);
      await waitFor(() => Alice.accountState().stopped);
    }
    const v = await Alice.changeMaster({ reason, invite });
    const oldBox = Alice.account.keys.idText;
    await new Promise((r) => setTimeout(r, 20));
    let writes = 0;
    const { kvSet } = Alice.storage;
    Alice.storage.kvSet = function (...a) { return writes++ === n ? Promise.reject(new Error('full')) : kvSet.apply(this, a); };
    await Alice.confirmMasterSaved().catch(() => {});
    if (writes <= n) break;
    for (let i = 0; i < 3 && Alice.masterChange(); i++) {
      await (Alice.masterChange().phase === 'save' ? Alice.confirmMasterSaved() : Alice.retryMasterChange()).catch(() => {});
    }
    assert.deepEqual([Alice.masterChange(), Alice.accountKeyText(), Alice.accountState().stopped], [null, v.keyText, null], `write ${n}`);
    assert.deepEqual([srv.boxes.has(oldBox), srv.boxes.has(newBoxOf(v))], [false, true], `write ${n}`);
    assert.equal(await Alice.storage.kvGet('account-next'), undefined, `write ${n}`);
    assert.ok((await Alice.setName('Alice ' + n)).ok);
    Alice.close();
    const again = await newClient(srv.WebSocket, { storage: copyStorage(Alice.storage), ...FAST });
    assert.deepEqual([again.accountKeyText(), again.profile().name], [v.keyText, 'Alice ' + n], `write ${n}`);
  }
});

test('a chat added while the new key waits stays when the old box goes before step 4', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const v = await Alice.changeMaster({ reason: 'leak' });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  srv.deleteBox(Alice.account.keys.idText);
  await waitFor(() => Alice.accountState().stopped);
  assert.equal((await Alice.confirmMasterSaved()).phase, 'ask');
  assert.equal(await Alice.answerMasterChange(false), null);
  const other = await newClient(srv.WebSocket, FAST);
  await other.signIn(v.keyText);
  await waitFor(() => other.listChats().some((c) => c.id === chatId));
});

test('an account closed by this device without a change that goes on takes the key another device made', async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  await connect(Alice, Bob, 'Bob', 'Alice');
  const { d: Alice2 } = await secondDevice(srv, Alice);
  Alice.account.stop('closed');
  assert.ok(Alice.events.some((e) => e.e === 'account' && e.state === 'closed'), 'the screens are told');
  srv.deleteBox(Alice.account.keys.idText);
  await waitFor(() => Alice2.accountState().stopped);
  const v = await Alice2.changeMaster({ reason: 'recreate', invite });
  await Alice2.confirmMasterSaved();
  assert.equal((await Alice.continueAccount(v.keyText)).continues, true);
  assert.equal(Alice.accountKeyText(), v.keyText);
});

test('the unchanged key entered after the server refused the device tries the same account again', async () => {
  const { srv, people: { Alice } } = await world(['Alice'], FAST);
  const key = Alice.accountKeyText();
  srv.refuseFirst = true;
  srv.dropAll();
  await waitFor(() => Alice.accountState().stopped === 'refused');
  await assert.rejects(Alice.continueAccount(key), (e) => e.code === 'refused');
  assert.equal(Alice.accountState().stopped, 'refused');
  srv.refuseFirst = false;
  // entered, and "Try again" pressed as well
  const entered = Alice.continueAccount(key);
  Alice.retryAccount();
  assert.equal((await entered).continues, true);
  assert.ok((await Alice.setName('Alice 2')).ok);
});

test('reopened with the old box closed by this device, the app goes on with the change', async () => {
  for (const phase of ['save', 'close', 'ask']) {
    const { srv, people: { Alice } } = await world(['Alice'], FAST);
    const v = await Alice.changeMaster({ reason: 'leak' });
    await Alice.master._set(phase);
    Alice.account.stop('closed');
    await Alice.account.save();
    srv.down = true;
    Alice.close();
    const again = await newClient(srv.WebSocket, { storage: copyStorage(Alice.storage), ...FAST });
    assert.deepEqual([again.signedIn, again.accountKeyText()], [true, v.keyText], phase);
    srv.down = false;
    await waitFor(() => again.masterChange() === null, 3000, phase);
  }
});

test('reopened while the new box of an account closed here waits for its key to be saved', async () => {
  const { srv, invite, people: { Alice } } = await world(['Alice'], FAST);
  const oldKey = Alice.accountKeyText();
  Alice.account.stop('closed');
  await Alice.account.save();
  const v = await Alice.changeMaster({ reason: 'recreate', invite });
  Alice.close();
  const again = await newClient(srv.WebSocket, { storage: copyStorage(Alice.storage), ...FAST });
  // the stopped screen leads to the new key
  assert.deepEqual([again.accountState().stopped, again.masterChange()?.phase, again.accountKeyText()], ['gone', 'save', oldKey]);
  await again.confirmMasterSaved();
  assert.deepEqual([again.accountState().stopped, again.accountKeyText()], [null, v.keyText]);
});

test('a change whose closing record got through is not given up', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const v = await Alice.changeMaster({ reason: 'leak' });
  Alice.account.stop('closed');
  await assert.rejects(Alice.cancelMasterChange(), (e) => e.code === 'busy');
  await assert.rejects(Alice.continueAccount(Bob.accountKeyText()), (e) => e.code === 'busy');
  assert.equal(Alice.accountState().stopped, null, 'it goes on: nothing to tell the user');
  assert.ok(srv.boxes.has(newBoxOf(v)));
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.equal(Alice.accountKeyText(), v.keyText);
});

test('chats offered back can be left out: the offer ends, after a restart too', async () => {
  const { srv, invite, people: { Alice, Bob, Carol } } = await world(['Alice', 'Bob', 'Carol']);
  await connect(Alice, Bob, 'Bob', 'Alice');
  const { d: Alice2 } = await secondDevice(srv, Alice);
  await waitFor(() => Alice2.listChats().length === 1, 3000, 'second device has the chat');
  const storage = Alice.storage;
  Alice.close();
  const carolChat = await connect(Alice2, Carol, 'Carol', 'Alice');
  await waitFor(() => Alice2.account.current.text.includes('"title":"Carol"'), 3000, 'stored');
  srv.deleteBox(Alice2.account.keys.idText);
  await waitFor(() => Alice2.accountState().stopped === 'gone', 3000, 'Alice2 stops');
  const A = await newClient(srv.WebSocket, { storage });
  await waitFor(() => A.accountState().stopped === 'gone', 3000, 'Alice stops');
  await A.changeMaster({ reason: 'recreate', invite });
  await A.confirmMasterSaved();
  const r = await Alice2.continueAccount(A.accountKeyText());
  assert.deepEqual(r.restore.map((x) => x.title), ['Carol']);
  assert.equal(Alice2.accountState().restore, true);
  await Alice2.dismissRestore();
  assert.deepEqual(Alice2.restoreOffer(), []);
  assert.equal(Alice2.accountState().restore, false);
  assert.equal(Alice2.listChats().some((c) => c.id === carolChat), false, 'not added back');
  Alice2.close();
  const B = await newClient(srv.WebSocket, { storage: Alice2.storage });
  assert.equal(B.accountState().restore, false);
  assert.deepEqual(B.restoreOffer(), []);
});

test('a stopped device signs in to another person\'s account only with consent, and then keeps nothing', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  await connect(Alice, Bob, 'Bob', 'Alice');
  srv.deleteBox(Alice.account.keys.idText);
  await waitFor(() => Alice.accountState().stopped === 'gone', 3000, 'stops');
  const r = await Alice.continueAccount(Bob.accountKeyText(), { other: true });
  assert.equal(r.signedIn, true);
  assert.equal(Alice.profile().name, 'Bob');
  assert.equal(Alice.listChats().length, 1);
  assert.equal(Alice.listChats()[0].title, 'Alice', 'Bob\'s own entry, not Alice\'s');
  assert.equal(parse(Alice.accountKeyText()).kind, 'account');
});

test('the invite code deleted: a new account box, then the chats and groups made with the code are made anew', async () => {
  const [codeA, codeB, codeNew] = [randomInvite(), randomInvite(), randomInvite()];
  const srv = new FakeServer({ invites: [codeA, codeB, codeNew] });
  const person = async (name, invite) => {
    const c = await newClient(srv.WebSocket);
    await c.createAccount({ server: srv.url, invite, name });
    return c;
  };
  const Alice = await person('Alice', codeA);
  const Bob = await person('Bob', codeB);
  const Carol = await person('Carol', codeB);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');      // made with Alice's code
  const ca = await connect(Carol, Alice, 'Alice', 'Carol');  // made with Carol's: not affected
  const { chatId: g } = await Alice.createGroup('Garden');
  await Alice.inviteToGroup(g, ab);
  await waitFor(async () => (await Bob.pendingInvitations()).length === 1, 3000, 'invitation');
  await Bob.acceptInvitation((await Bob.pendingInvitations())[0].id);
  await waitFor(() => Alice.chats.get(g).state.confirmedContacts().includes(ab), 3000, 'Bob in the group');

  srv.deleteInvite(codeA);
  await waitFor(() => Alice.accountState().stopped === 'gone', 3000, 'the account stops');
  await waitFor(() => Alice.getChat(ab).deleted && Alice.getChat(g).deleted, 3000, 'chats deleted');
  assert.equal(Alice.leakChecklist(), null);
  await Alice.changeMaster({ reason: 'recreate', invite: codeNew });
  await Alice.confirmMasterSaved();

  const list = () => Alice.leakChecklist();
  assert.equal(list().deleted, true);
  assert.deepEqual(list().direct.map((c) => [c.chatId, c.state]), [[ab, 'todo']], 'Carol\'s chat is not listed');
  assert.deepEqual(list().groups.map((c) => [c.chatId, c.state]), [[g, 'todo']]);
  assert.ok(list().direct[0].archive, 'its history is an archive');
  assert.ok(Alice.listChats().some((c) => c.id === ca));

  // the direct chat anew: its key reaches Bob in person
  const archive = list().direct[0].archive;
  const { chatId: ab2, keyText } = await Alice.newContact({ title: 'Bob', replaces: ab });
  // its history is shown above the new chat (as the checklist screen does)
  await Alice.attachArchive(ab2, archive);
  assert.equal((await Alice.archives.get(archive)).attachedTo, ab2);
  await Bob.addContact({ keyText, title: 'Alice', via: 'scan', acceptReplace: true });
  await waitFor(() => Alice.getChat(ab2).peerName !== null, 3000, 'hello');
  assert.deepEqual(list().direct.map((c) => c.state), ['replaced']);

  // the group anew: the invitation goes through the chat that replaced Bob's
  const res = await Alice.recreateGroup(g);
  assert.deepEqual(res.invited, [ab2]);
  await waitFor(async () => (await Bob.pendingInvitations()).some((i) => i.fromChat.chatId === ab2), 3000, 'invitation to the new group');
  assert.deepEqual(list().groups.map((c) => c.state), ['recreated']);

  // the new code deleted too, before the list was closed: the chats made
  // with it (Dave's, and the one that replaced Bob's) are listed as well,
  // next to the ones already made anew
  const codeLast = randomInvite();
  srv.addInvite(codeLast);
  const Dave = await person('Dave', codeB);
  const ad = await connect(Alice, Dave, 'Dave', 'Alice');
  srv.deleteInvite(codeNew);
  await waitFor(() => Alice.accountState().stopped === 'gone', 3000, 'the account stops again');
  await waitFor(() => Alice.getChat(ad).deleted, 3000, 'Dave\'s chat deleted');
  await Alice.changeMaster({ reason: 'recreate', invite: codeLast });
  await Alice.confirmMasterSaved();
  assert.equal(list().deleted, true);
  assert.deepEqual(list().direct.map((c) => [c.chatId, c.state]).sort(), [[ab, 'replaced'], [ab2, 'todo'], [ad, 'todo']].sort());
  for (const c of [Alice, Bob, Carol, Dave]) c.close();
});

test('a leak\'s list kept by version 83 is widened, not narrowed, by a new account box after a deleted code', async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  await Alice.changeMaster({ reason: 'leak' });
  await Alice.confirmMasterSaved();
  assert.deepEqual(Alice.leakChecklist().direct.map((c) => c.chatId), [ab]);
  // the list as version 83 stored it: no `deleted`
  Alice.followUp.leak = { since: Alice.followUp.leak.since };
  await Alice.db.kvSet('leak-checklist', Alice.followUp.leak);

  srv.deleteInvite(invite);
  await waitFor(() => Alice.accountState().stopped === 'gone', 3000, 'the account stops');
  const fresh = randomInvite();
  srv.addInvite(fresh);
  await Alice.changeMaster({ reason: 'recreate', invite: fresh });
  await Alice.confirmMasterSaved();
  assert.equal(Alice.leakChecklist().deleted, false, 'chats readable with the leaked key stay listed');
  assert.deepEqual(Alice.leakChecklist().direct.map((c) => c.chatId), [ab]);
});

test('two devices changing the account key at once end in one account, losing no change', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { d: Alice2 } = await secondDevice(srv, Alice);
  await waitFor(() => Alice2.listChats().some((c) => c.id === ab), 3000, 'Alice2 has Bob');
  const [v1, v2] = await Promise.all([Alice.changeMaster({ reason: 'leak' }), Alice2.changeMaster({ reason: 'leak' })]);
  assert.notEqual(v1.keyText, v2.keyText);
  // both users save their new key and go on at the same moment: one wins
  await Promise.all([Alice.confirmMasterSaved(), Alice2.confirmMasterSaved()]);
  const devices = [Alice, Alice2];
  const won = devices.find((d) => !d.accountState().stopped && [v1.keyText, v2.keyText].includes(d.accountKeyText()));
  const lost = devices.find((d) => d !== won);
  assert.ok(won && !won.accountState().stopped, 'one device is on its new account');
  await waitFor(() => lost.accountState().stopped === 'moved', 3000, 'the other is told the key changed');
  // its user enters the key of the winner
  await lost.continueAccount(won.accountKeyText());
  assert.equal(lost.accountKeyText(), won.accountKeyText());
  for (const d of devices) assert.equal(d.accountState().stopped, null);
  // one account: a change on either reaches the other, and the chat is there
  assert.ok((await lost.setName('Alice again')).ok);
  await waitFor(() => won.profile().name === 'Alice again', 3000, 'the change arrives');
  for (const d of devices) assert.ok(d.listChats().some((c) => c.id === ab));
});

test('killed at any write of the switch to the new key, the device goes on with one account after a restart', async () => {
  for (let n = 0; ; n++) {
    assert.ok(n < 60, 'the change ends');
    const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
    const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
    const oldKey = Alice.accountKeyText();
    const v = await Alice.changeMaster({ reason: 'leak', leaked: true });
    await new Promise((r) => setTimeout(r, 20)); // writes of the first step still running
    const kill = killAfter(Alice.storage, n);
    const ended = await Promise.race([
      Alice.confirmMasterSaved().then(() => new Promise((r) => setTimeout(r, 20))).then(() => kill.writes <= n),
      waitFor(() => kill.writes > n).then(() => new Promise((r) => setTimeout(r, 10))).then(() => false),
    ]);
    Alice.close();
    const again = await newClient(srv.WebSocket, { storage: copyStorage(Alice.storage), fileStore: Alice.files_ });
    const at = `after ${n} writes`;
    assert.ok(again.signedIn, `${at}: signed in`);
    if (again.masterChange()?.phase === 'save') await again.confirmMasterSaved();
    await waitFor(() => again.masterChange() === null || again.masterChange().phase === 'done', 5000, `${at}: the change ends`);
    assert.equal(again.accountKeyText(), v.keyText, `${at}: the new key`);
    assert.notEqual(again.accountKeyText(), oldKey);
    assert.equal(again.leakChecklist().direct.length, 1, `${at}: the list of chats to replace`);
    await waitFor(async () => (await again.storage.kvGet('master-change')) === undefined, 3000, `${at}: nothing is left of it`);
    assert.equal(await again.storage.kvGet('account-next'), undefined, at);
    // the account and its chats work, here and after one more restart
    await again.setName('Alice ' + n);
    await Bob.send(chatId, 'hi');
    await waitFor(async () => (await texts(again, chatId)).includes('hi'), 3000, `${at}: a message`);
    again.close();
    const third = await newClient(srv.WebSocket, { storage: again.storage, fileStore: Alice.files_ });
    assert.equal(third.accountKeyText(), v.keyText);
    assert.equal(third.profile().name, 'Alice ' + n);
    closeAllClients();
    if (ended) return;
  }
});

// ---- a stopped account starts over although a change waits on this device ----

/** Alice with a chat, on a device whose own change waits for the new key to be saved, stopped by a change made on another device. */
async function stoppedInAChange() {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const { d: Alice2 } = await secondDevice(srv, Alice);
  const own = await Alice.changeMaster({ reason: 'leak' });
  assert.equal(own.phase, 'save');
  const newBox = Alice.master.next.keys.idText;
  await Alice2.changeMaster({ reason: 'leak' });
  assert.equal(await Alice2.confirmMasterSaved(), null);
  await waitFor(() => Alice.accountState().stopped, 3000, 'this device stops');
  assert.equal(Alice.masterChange().phase, 'save');
  return { srv, invite, Alice, Alice2, chatId, newBox };
}

test('stopped in the middle of its own change, a device goes on with the key another device made', async () => {
  const { srv, Alice, Alice2, chatId, newBox } = await stoppedInAChange();
  const r = await Alice.continueAccount(Alice2.accountKeyText());
  assert.equal(r.continues, true);
  assert.equal(Alice.masterChange(), null, 'its own change is given up');
  assert.equal(srv.boxes.has(newBox), false, 'and its new box deleted');
  assert.ok(Alice.signedIn);
  assert.deepEqual(Alice.listChats().map((c) => c.id), [chatId]);
});

test('a wrong key entered on a stopped device leaves its own waiting change alone', async () => {
  const { srv, Alice, Alice2, newBox } = await stoppedInAChange();
  const other = await newClient(srv.WebSocket);
  const code = randomInvite();
  srv.addInvite(code);
  await other.createAccount({ server: srv.url, invite: code, name: 'Other' });
  await assert.rejects(Alice.continueAccount('{"freesia":1'), (e) => e.code === 'invalid');
  assert.deepEqual(await Alice.continueAccount(other.accountKeyText()), { continues: false });
  assert.equal(Alice.masterChange().phase, 'save');
  assert.ok(srv.boxes.has(newBox), 'the box the user may have the key of stays');
  assert.equal((await Alice.continueAccount(Alice2.accountKeyText())).continues, true);
});

test('its own new key, entered after another device changed the key, is said to be replaced', async () => {
  const { srv, Alice, Alice2, newBox } = await stoppedInAChange();
  await assert.rejects(Alice.continueAccount(Alice.masterChange().keyText), (e) => e.code === 'moved');
  assert.equal(srv.boxes.has(newBox), false);
  assert.equal((await Alice.continueAccount(Alice2.accountKeyText())).continues, true);
});

test('stopped in the middle of its own change, a device can make a new account box, also after a restart', async () => {
  const { srv, invite, Alice, chatId } = await stoppedInAChange();
  Alice.close();
  const again = await newClient(srv.WebSocket, { storage: Alice.storage, fileStore: Alice.files_ });
  assert.ok(again.accountState().stopped);
  assert.equal(again.masterChange().phase, 'save');
  const v = await again.changeMaster({ reason: 'recreate', invite });
  assert.deepEqual([v.reason, v.phase], ['recreate', 'save']);
  assert.equal(await again.confirmMasterSaved(), null);
  assert.ok(again.signedIn);
  assert.deepEqual(again.listChats().map((c) => c.id), [chatId]);
});

/** Alice with a chat, on a device that saved its new key and then found the old account box gone. */
async function asking() {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const oldBox = Alice.account.keys.idText;
  const { keyText } = await Alice.changeMaster({ reason: 'leak' });
  srv.deleteBox(oldBox);
  await waitFor(() => Alice.accountState().stopped === 'gone', 3000, 'this device stops');
  assert.equal((await Alice.confirmMasterSaved()).phase, 'ask');
  return { srv, invite, Alice, chatId, keyText };
}

test('a device that asks whether another one made a new key takes the key it made itself once the user says no', async () => {
  const { Alice, chatId, keyText } = await asking();
  assert.deepEqual(await Alice.continueAccount(keyText), { continues: false, ask: true });
  assert.ok(Alice.accountState().stopped, 'nothing is decided yet');
  assert.equal(await Alice.answerMasterChange(false), null);
  assert.equal(Alice.masterChange(), null);
  assert.ok(Alice.signedIn);
  assert.equal(Alice.accountKeyText(), keyText);
  assert.deepEqual(Alice.listChats().map((c) => c.id), [chatId]);
});

test('its own new key on a device that was offline while another one changed the key: the user is asked, the account is not split', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  await connect(Alice, Bob, 'Bob', 'Alice');
  const { WebSocket, gate } = gatedWebSocket(srv);
  const phone = await newClient(WebSocket, { timing: { backoffMin: 5, backoffMax: 20 } });
  await phone.signIn(Alice.accountKeyText());
  const { keyText } = await phone.changeMaster({ reason: 'leak' });
  gate.down = true;
  phone.pause();
  await Alice.changeMaster({ reason: 'leak' });
  assert.equal(await Alice.confirmMasterSaved(), null);
  gate.down = false;
  await waitFor(() => phone.accountState().stopped === 'gone', 5000, 'the phone finds the old box gone');
  assert.equal(phone.masterChange().phase, 'save');
  assert.deepEqual(await phone.continueAccount(keyText), { continues: false, ask: true });
  assert.ok(phone.accountState().stopped);
  assert.equal(phone.masterChange().phase, 'ask');
  // yes, another device did: the phone goes on with that key
  await phone.answerMasterChange(true);
  assert.equal((await phone.continueAccount(Alice.accountKeyText())).continues, true);
  assert.equal(phone.accountKeyText(), Alice.accountKeyText());
});

test('the operator deleted the invite code with every box: a new code makes a new account box', async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob'], { timing: { backoffMin: 5, backoffMax: 20 } });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'x');
  await waitFor(async () => (await texts(Alice, chatId)).length, 3000, 'the message');
  srv.deleteInvite(invite);
  srv.dropAll(); // the chat's box is gone too, which this device does not know
  await waitFor(() => Alice.accountState().stopped, 5000, 'the account stops');
  const fresh = randomInvite();
  srv.addInvite(fresh);
  const v = await Alice.changeMaster({ reason: 'recreate', invite: fresh });
  assert.equal(v.phase, 'save');
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.equal(Alice.accountState().stopped, null);
});

test('the new account deleted while the old box was being deleted: a new account box can still be made', async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob'], { timing: { backoffMin: 5, backoffMax: 20 } });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'x');
  await waitFor(async () => (await texts(Alice, chatId)).length, 3000, 'the message');
  const old = Alice.account.keys.idText;
  await Alice.changeMaster({ reason: 'leak' });
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'del' || h.box !== old) return undefined;
    srv.deleteInvite(invite); // with the old box, the new one and the chats
    srv.dropAll();
    return 'drop';
  };
  await Alice.confirmMasterSaved();
  srv.hooks.beforeRequest = null;
  await waitFor(() => Alice.accountState().stopped, 5000, 'the account stops');
  assert.equal(Alice.masterChange().phase, 'delete');
  const fresh = randomInvite();
  srv.addInvite(fresh);
  const v = await Alice.changeMaster({ reason: 'recreate', invite: fresh });
  assert.equal(v.phase, 'save');
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.ok(Alice.signedIn);
});

test('a device that asks whether another one made a new key can make a new account box', async () => {
  const { Alice, invite, keyText } = await asking();
  const v = await Alice.changeMaster({ reason: 'recreate', invite });
  assert.equal(v.phase, 'save');
  assert.notEqual(v.keyText, keyText);
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.ok(Alice.signedIn);
});

test('the invite code deleted with the account: a wrong code is refused and a good one then works', async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob'], { timing: { backoffMin: 5, backoffMax: 20 } });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'old history');
  await waitFor(async () => (await texts(Alice, chatId)).length, 3000, 'the message');
  srv.deleteInvite(invite);
  await waitFor(() => Alice.accountState().stopped === 'gone', 3000, 'this device stops');
  // A new connection has no box left to start with: the server closes it
  // after the request with the wrong code, and is not contacted on its own.
  srv.dropAll();
  await assert.rejects(Alice.changeMaster({ reason: 'recreate', invite }), (e) => e.code === 'refused');
  assert.deepEqual(Object.values(Alice.status()), ['refused']);
  assert.equal(Alice.masterChange(), null, 'nothing is left waiting');
  const fresh = randomInvite();
  srv.addInvite(fresh);
  const v = await Alice.changeMaster({ reason: 'recreate', invite: fresh });
  assert.equal(v.phase, 'save');
  assert.equal(await Alice.confirmMasterSaved(), null);
  assert.ok(Alice.signedIn);
  assert.deepEqual(await texts(Alice, chatId), ['old history'], 'the history is still on this device');
});
