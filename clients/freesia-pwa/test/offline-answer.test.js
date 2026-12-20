// What the user waits for answers offline too (review 12): saving the
// user's name, renaming a contact and creating a contact need the
// account's server; without it they used to wait until it came back, and
// their buttons spun. Now they answer `queued` after timing.answerWait,
// and the work is done once the server can be reached.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, closeAllClients, gatedWebSocket, copyStorage } from './helpers.js';

afterEach(closeAllClients);

const TIMING = { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } };

async function offlineAlice() {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, TIMING);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Bob = await newClient(srv.WebSocket, TIMING);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText, title: 'Alice' });
  await waitFor(() => Alice.getChat(chatId).peerName !== null, 3000, 'hello');
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
  const online = () => { net.gate.down = false; Alice.online?.(); };
  return { Alice, chatId, online };
}

const settles = (p) => p.then((v) => ({ v }), (e) => ({ code: e.code }));

test('offline, a name, a contact name and a new contact answer `queued`, and are done once online', async () => {
  const { Alice, chatId, online } = await offlineAlice();

  const name = await Alice.setName('Alicia');
  assert.deepEqual(name, { err: 'queued' });
  assert.deepEqual(await settles(Alice.renameContact(chatId, 'Bobby')), { code: 'queued' });
  const made = await settles(Alice.newContact({ title: 'Carol' }));
  assert.deepEqual(made, { code: 'queued' });
  const carol = Alice.listChats().find((c) => c.title === 'Carol');
  assert.ok(carol?.pending, 'the new contact is in the list, waiting to be created');

  online();
  await waitFor(() => Alice.getChat(chatId).title === 'Bobby', 5000, 'renamed once online');
  await waitFor(() => Alice.profile().name === 'Alicia', 5000, 'name saved once online');
  await waitFor(() => !Alice.getChat(carol.id).pending, 5000, 'contact created once online');
});

test('online, the same calls answer as before', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const Alice = await newClient(srv.WebSocket, TIMING);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  assert.deepEqual(await Alice.setName('Alicia'), { ok: true });
  const { chatId } = await Alice.newContact({ title: 'Bob' });
  assert.ok(!Alice.getChat(chatId).pending);
});

test('a chat replaced offline keeps the old history attached, and says which chat waits', async () => {
  const { Alice, chatId, online } = await offlineAlice();
  const { text } = await Alice.exportChat(chatId);
  const archive = await Alice.importHistory(text);
  const made = await Alice.newContact({ title: 'Bob', replaces: chatId, archive: archive.id }).then(() => null, (e) => e);
  assert.equal(made?.code, 'queued');
  assert.ok(made.chatId && made.chatId !== chatId, 'the error names the new chat');
  assert.equal((await Alice.chatArchive(made.chatId))?.id, archive.id, 'attached at once');
  // while the new chat waits, the old one counts as replaced and is not replaced again
  assert.equal(Alice.getChat(chatId).replaced, true);
  assert.equal((await settles(Alice.newContact({ title: 'Bob', replaces: chatId, archive: archive.id }))).code, 'replacing');
  online();
  await waitFor(() => !Alice.getChat(made.chatId).pending, 5000, 'made once online');
  assert.equal((await Alice.chatArchive(made.chatId))?.id, archive.id);
});

test('a refusal after `queued` is not-done, marked `retried` when the work is tried again', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const orig = srv._handle.bind(srv);
  srv._handle = (conn, h, record) => {
    if (srv.failNew && h.t === 'put' && !srv.boxes.has(h.box) && h.invite !== undefined) return srv._sendText(conn, { t: 'err', n: h.n, code: 'toolarge' });
    return orig(conn, h, record);
  };
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, TIMING);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const warned = [];
  Alice.on('warning', (w) => warned.push(w));
  const offline = async () => {
    net.gate.down = true;
    srv.dropAll();
    await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
  };
  await offline();
  assert.equal((await settles(Alice.newContact({ title: 'Carol' }))).code, 'queued');
  // a full quota: the chat waits and is tried again, which is said once
  srv.setFull(invite);
  net.gate.down = false; Alice.online?.(); Alice.wake();
  await waitFor(() => warned.some((w) => w.code === 'not-done'), 5000, 'the quota told');
  assert.deepEqual(warned.filter((w) => w.code === 'not-done').map((w) => [w.cause, w.retried]), [['limit', true]]);
  assert.ok(Alice.listChats().find((c) => c.title === 'Carol').pending);
  warned.length = 0;
  // a refusal for good is told
  await offline();
  assert.equal((await settles(Alice.newContact({ title: 'Dave' }))).code, 'queued');
  srv.failNew = true;
  net.gate.down = false; Alice.online?.(); Alice.wake();
  await waitFor(() => warned.some((w) => w.code === 'not-done' && w.cause === 'toolarge'), 5000, 'told');
  assert.equal(warned.find((w) => w.cause === 'toolarge').retried, undefined);
});

test('sign-out while work waits is no failure to tell', async () => {
  const { Alice } = await offlineAlice();
  const warned = [];
  Alice.on('warning', (w) => warned.push(w));
  assert.deepEqual(await Alice.setName('Alicia'), { err: 'queued' });
  assert.equal((await settles(Alice.newContact({ title: 'Carol' }))).code, 'queued');
  await Alice.signOut();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(warned.filter((w) => w.code === 'not-done'), []);
});

// review 13: a key scanned with no connection spun without an answer, and
// was lost when the app was closed before the connection came back
test('a key added offline answers `queued`, and is added after a restart', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, TIMING);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Carol = await newClient(srv.WebSocket, TIMING);
  await Carol.createAccount({ server: srv.url, invite, name: 'Carol' });
  const carol = await Carol.newContact({ title: 'Alice' });
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
  assert.equal((await settles(Alice.addContact({ keyText: carol.keyText, via: 'scan' }))).code, 'queued');
  // the app is closed and opened again, online
  const Alice2 = await newClient(srv.WebSocket, { ...TIMING, storage: copyStorage(Alice.storage), fileStore: Alice.files_ });
  await waitFor(() => Alice2.listChats().some((c) => c.id === carol.chatId), 5000, 'the scanned chat');
  await waitFor(() => Carol.getChat(carol.chatId).peerName === 'Alice', 5000, 'Carol hears Alice');
  assert.equal(Alice2.getChat(carol.chatId).title, 'Carol');
});

test('a group, hiding and leaving answer `queued` offline', async () => {
  const { Alice, chatId, online } = await offlineAlice();
  const group = await settles(Alice.createGroup('Family'));
  assert.equal(group.code, 'queued');
  const g = Alice.listChats().find((c) => c.title === 'Family');
  assert.ok(g?.pending, 'the group waits in the list');
  assert.equal((await settles(Alice.hide(chatId))).code, 'queued');
  online();
  await waitFor(() => !Alice.getChat(g.id).pending, 5000, 'the group is made');
  await waitFor(() => Alice.getChat(chatId).left, 5000, 'the chat is hidden');
});

// check of PWA 133: a key a server refused was kept and sent to it again
// at every start and reconnection, unseen
test('a refused key is not kept and not tried again', async () => {
  const ia = randomInvite(), ib = randomInvite();
  const sa = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/server-a' });
  const sb = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/server-b' });
  const net = gatedWebSocket([sa, sb]);
  const Alice = await newClient(net.WebSocket, TIMING);
  await Alice.createAccount({ server: sa.url, invite: ia, name: 'Alice' });
  const Bob = await newClient(net.WebSocket, TIMING);
  await Bob.createAccount({ server: sb.url, invite: ib, name: 'Bob' });
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  await Alice.deleteChat(chatId); // the key names no box now
  assert.equal((await settles(Bob.addContact({ keyText, title: 'Alice' }))).code, 'refused');
  assert.equal((await Bob.storage.chatGet(chatId))?.joinArgs, undefined);
  const before = sa.refusals.length;
  const Bob2 = await newClient(net.WebSocket, { ...TIMING, storage: copyStorage(Bob.storage), fileStore: Bob.files_ });
  await waitFor(() => Bob2.status()[sb.url] === 'open', 3000, 'restarted');
  sb.dropAll();
  await waitFor(() => Bob2.status()[sb.url] === 'open', 3000, 'reconnected');
  assert.equal(sa.refusals.length, before, 'sent to server A again');
});

// check of PWA 134 in the iOS Simulator: a key whose chat was deleted said
// "This chat no longer exists", hidden at once by "A chat was deleted on
// the server. Its history stays on this device, in Archives": there was no
// chat and no history
test('a key whose chat is gone is told once, as a key, also after a restart', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const Alice = await newClient(srv.WebSocket, TIMING);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const net = gatedWebSocket(srv, 'B');
  const Bob = await newClient(net.WebSocket, TIMING);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const warned = [];
  Bob.on('warning', (w) => warned.push(w));
  const gone = await Alice.newContact({ title: 'Bob' });
  await Alice.deleteChat(gone.chatId);
  assert.equal((await settles(Bob.addContact({ keyText: gone.keyText, title: 'Alice' }))).code, 'notfound');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(warned.map((w) => w.code), []);
  assert.deepEqual(await Bob.listArchives(), []);
  // added offline, deleted meanwhile, given up after a restart
  const later = await Alice.newContact({ title: 'Bob' });
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Bob.status()[srv.url] !== 'open', 3000, 'offline');
  assert.equal((await settles(Bob.addContact({ keyText: later.keyText, title: 'Alice' }))).code, 'queued');
  await Alice.deleteChat(later.chatId);
  const Bob2 = await newClient(srv.WebSocket, { ...TIMING, storage: copyStorage(Bob.storage), fileStore: Bob.files_ });
  const warned2 = [];
  Bob2.on('warning', (w) => warned2.push(w));
  await waitFor(() => warned2.some((w) => w.code === 'not-done'), 5000, 'told after the restart');
  assert.deepEqual(warned2.map((w) => [w.code, w.cause]), [['not-done', 'notfound']]);
  assert.equal((await Bob2.storage.chatGet(later.chatId))?.joinArgs, undefined);
});

// check of PWA 134 in the iOS Simulator: a key on a contact's server that
// does not answer said `queued` ("done as soon as it can be reached"), and
// was then given up unseen: `unreachable` came after the answer
test('a key on a server that does not answer is told when it is given up', async () => {
  const ia = randomInvite(), ib = randomInvite();
  const sa = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/server-a' });
  const sb = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/server-b' });
  const Alice = await newClient(gatedWebSocket([sa, sb]).WebSocket, TIMING);
  await Alice.createAccount({ server: sa.url, invite: ia, name: 'Alice' });
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  // server A never answers Bob: no open, no error, until the connect timeout
  class Silent { constructor() { this.readyState = 0; } send() {} close() { this.readyState = 3; queueMicrotask(() => this.onclose?.({ code: 1006 })); } }
  class NoAnswerFromA { constructor(url) { return url === sa.url ? new Silent() : new sb.WebSocket(url); } }
  const Bob = await newClient(NoAnswerFromA, { timing: { ...TIMING.timing, connect: 1000 } });
  await Bob.createAccount({ server: sb.url, invite: ib, name: 'Bob' });
  const warned = [];
  Bob.on('warning', (w) => warned.push(w));
  assert.equal((await settles(Bob.addContact({ keyText, title: 'Alice' }))).code, 'queued');
  await waitFor(() => warned.some((w) => w.code === 'not-done'), 5000, 'told');
  assert.deepEqual(warned.filter((w) => w.code === 'not-done').map((w) => [w.cause, w.retried]), [['unreachable', undefined]]);
  assert.equal((await Bob.storage.chatGet(chatId))?.joinArgs, undefined);
});

test('offline, Join, Recreate group and deleting a waiting chat answer `queued`, and are done once online (review 16)', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, TIMING);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Bob = await newClient(srv.WebSocket, TIMING);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const ab = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText: ab.keyText, title: 'Alice' });
  await waitFor(() => Alice.getChat(ab.chatId).peerName && Bob.listChats()[0]?.peerName, 3000, 'hellos');
  // Alice's group with Bob, to recreate; Bob's group, to which he invites Alice
  const g = await Alice.createGroup('Ours');
  await Alice.inviteToGroup(g.chatId, ab.chatId);
  await waitFor(async () => (await Bob.pendingInvitations()).length === 1, 3000, 'Bob invited');
  await Bob.acceptInvitation((await Bob.pendingInvitations())[0].id);
  const bg = await Bob.createGroup('Bobs');
  await Bob.inviteToGroup(bg.chatId, Bob.listChats().find((c) => c.kind === 'direct').id);
  await waitFor(async () => (await Alice.pendingInvitations()).length === 1, 3000, 'Alice invited');
  await waitFor(() => Alice.members(g.chatId).confirmedContacts.length === 1, 3000, 'Bob joined Ours');

  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
  const waiting = await Alice.newContact({ title: 'Carol' }).then(() => null, (e) => e);
  assert.equal(waiting?.code, 'queued');

  const inv = (await Alice.pendingInvitations())[0];
  const [joined, recreated, deleted] = await Promise.all([
    Alice.acceptInvitation(inv.id).then(() => null, (e) => e),
    Alice.recreateGroup(g.chatId, { exclude: [] }).then(() => null, (e) => e),
    Alice.deleteChat(waiting.chatId).then(() => null, (e) => e),
  ]);
  assert.equal(joined?.code, 'queued');
  assert.equal(recreated?.code, 'queued');
  assert.ok(recreated.chatId && recreated.chatId !== g.chatId, 'the error names the new group');
  assert.equal(deleted?.code, 'queued');

  net.gate.down = false;
  Alice.wake();
  await waitFor(() => Alice.listChats().some((c) => c.id === bg.chatId && !c.pending), 5000, 'joined once online');
  await waitFor(() => !Alice.getChat(recreated.chatId).pending, 5000, 'recreated once online');
  await waitFor(() => !Alice.listChats().some((c) => c.id === waiting.chatId), 5000, 'deleted once online');
});
