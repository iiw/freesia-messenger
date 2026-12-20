// What a client does when a server refuses its first request, when the
// network goes away in the middle of it, and with chats that could not be
// created or whose boxes are gone.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './fake-dom.js';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, closeAllClients, waitFor, texts, connect, gatedWebSocket, copyStorage, world } from './helpers.js';
import { PART_SIZE } from '../js/files.js';
import { MAX_TIME } from '../js/archives.js';

afterEach(() => closeAllClients());
const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };
const T = { timeout: 30000 };

/** Alice on one server, Bob on another; Bob's network can be taken down. */
async function twoServers() {
  const ia = randomInvite(), ib = randomInvite();
  const sa = new FakeServer({ invites: [ia], url: 'ws://127.0.0.1:9/server-a' });
  const sb = new FakeServer({ invites: [ib], url: 'ws://127.0.0.1:9/server-b' });
  const { WebSocket, gate } = gatedWebSocket([sa, sb]);
  const Alice = await newClient(gatedWebSocket([sa, sb]).WebSocket, FAST);
  await Alice.createAccount({ server: sa.url, invite: ia, name: 'Alice' });
  const Bob = await newClient(WebSocket, FAST);
  await Bob.createAccount({ server: sb.url, invite: ib, name: 'Bob' });
  return { sa, sb, WebSocket, gate, Alice, Bob };
}

/** The account of `c` on a new start of the app. */
const restart = (c, WebSocket) => { c.close(); return newClient(WebSocket, { ...FAST, storage: copyStorage(c.storage), fileStore: c.files_ }); };

const fileMessage = (c, id, name) => waitFor(async () => (await c.messages(id)).find((m) => m.file?.name === name && !m.pending), 5000, name);

test('a server that is not the account\'s is tried again after the app starts offline', T, async () => {
  const { sa, WebSocket, gate, Alice, Bob } = await twoServers();
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  gate.down = true;
  const again = await restart(Bob, WebSocket);
  await waitFor(() => again.status()[sa.url] === 'waiting', 3000, 'a retry is planned');
  gate.down = false;
  await Alice.send(id, 'are you there?');
  await waitFor(async () => (await texts(again, id)).includes('are you there?'), 5000, 'the message');
});

test('a new device reads the live chats of a server where others were deleted', T, async () => {
  const { WebSocket, Alice, Bob } = await twoServers();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await connect(Alice, Bob, 'Bob', 'Alice ' + i));
  await Alice.send(ids[3], 'still here');
  for (const id of ids.slice(0, 3)) await Alice.deleteChat(id);
  const other = await newClient(WebSocket, FAST);
  await other.signIn(Bob.accountKeyText());
  await waitFor(async () => (await texts(other, ids[3]).catch(() => [])).length === 1, 5000, 'the live chat');
});

test('a new key is taken after the only chat of its server was deleted', T, async () => {
  const { sa, WebSocket, Alice, Bob } = await twoServers();
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  Bob.close();
  await Alice.deleteChat(id);
  const { keyText } = await Alice.newContact({ title: 'Bob again' });
  const again = await restart(Bob, WebSocket);
  await waitFor(() => again.getChat(id).deleted || again.status()[sa.url] === 'refused', 5000, 'the server refuses the deleted chat');
  const { chatId } = await again.addContact({ keyText, title: 'Alice again' });
  await waitFor(() => Alice.getChat(chatId).peerName === 'Bob', 5000, 'the hello');
});

test('going to the background while connecting is not a refusal', T, async () => {
  const { srv, people: { Alice } } = await world(['Alice'], FAST);
  // `hi` does not come until the answers are let through
  const receive = srv._receive.bind(srv);
  const late = [];
  let hold = true;
  srv._receive = (conn, data) => (hold && !conn.accepted ? late.push([conn, data]) : receive(conn, data));
  Alice.pause(); // in the background; on screen again it connects
  await waitFor(() => late.length === 1, 3000, 'the first request');
  Alice.pause(); // in the background once more
  hold = false;
  await waitFor(() => Object.values(Alice.status())[0] === 'open', 5000, 'the connection');
  assert.equal(Alice.accountState().stopped, null);
  assert.equal(Alice.events.filter((e) => e.e === 'error' || e.e === 'warning').length, 0);
});

test('what is written to a chat that could not be created yet waits for it', T, async () => {
  const { srv, invite, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  srv.setFull(invite);
  await assert.rejects(Alice.newContact({ title: 'Bob' }), { code: 'limit' });
  const id = Alice.listChats()[0].id;
  assert.equal(Alice.getChat(id).canShowKey, false, 'there is no key to show yet');
  await Alice.send(id, 'written early');
  const { fileId } = await Alice.sendFile(id, { data: new Uint8Array(10).fill(1), name: 'early' });
  assert.equal(await Alice.files.uploaded(fileId), 'waiting');
  assert.equal(Alice.getChat(id).deleted, false);
  srv.setFull(invite, false);
  srv.dropAll();
  await waitFor(() => !Alice.getChat(id).pending, 5000, 'the chat is created');
  await Bob.addContact({ keyText: Alice.chatKeyText(id), title: 'Alice' });
  await waitFor(async () => (await texts(Bob, id)).includes('written early'), 5000, 'the message');
  await fileMessage(Bob, id, 'early');
});

test('a chat that could not be created stays away once deleted', T, async () => {
  const { srv, invite, people: { Alice } } = await world(['Alice'], FAST);
  srv.setFull(invite);
  await assert.rejects(Alice.newContact({ title: 'Bob' }), { code: 'limit' });
  const id = Alice.listChats()[0].id;
  await Alice.send(id, 'never mind');
  await Alice.deleteChat(id);
  assert.deepEqual(Alice.listChats(), []);
  assert.deepEqual(await Alice.storage.outboxAll(), []);
  srv.setFull(invite, false);
  const boxes = srv.boxes.size;
  srv.dropAll();
  // a chat made after the reconnection: whatever was resumed came before it
  await waitFor(() => Object.values(Alice.status())[0] === 'open', 5000, 'the connection');
  await Alice.newContact({ title: 'Carol' });
  assert.deepEqual(Alice.listChats().map((c) => c.title), ['Carol']);
  assert.equal(srv.boxes.size, boxes + 2);
});

test('freeing space keeps the only copy when the files box was created again', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  await Alice.sendFile(id, { data: new Uint8Array(10).fill(1), name: 'old' });
  const old = await fileMessage(Bob, id, 'old');
  await Bob.downloadFile(id, old.seq);
  srv.deleteBox(Alice.chats.get(id).filesKeys.idText);
  // the server times must differ, as they do after a deletion
  const before = Date.now();
  await waitFor(() => Date.now() > before + 2, 1000, 'a later time');
  await Alice.sendFile(id, { data: new Uint8Array(10).fill(2), name: 'new' });
  const fresh = await fileMessage(Bob, id, 'new');
  await Bob.downloadFile(id, fresh.seq);
  assert.equal(await Bob.freeFileSpace(id), 1, 'one file is kept');
  assert.equal((await Bob.downloadFile(id, old.seq)).status, 'complete', 'the old file is still here');
  assert.equal((await fileMessage(Bob, id, 'new')).file.download.status, 'freed');
});

test('parts deleted on the server during an upload are sent again', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  const box = Alice.chats.get(id).filesKeys.idText;
  let full = true;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!full || h.t !== 'put' || h.box !== box || srv.boxes.get(box).head < 2) return undefined;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit' });
    return 'drop';
  };
  const { fileId } = await Alice.sendFile(id, { data: new Uint8Array(2 * PART_SIZE + 31).fill(7), name: 'big' });
  assert.equal(await Alice.files.uploaded(fileId), 'waiting');
  await Alice.deleteServerFiles(id);
  full = false;
  srv.dropAll();
  const m = await fileMessage(Bob, id, 'big');
  assert.equal((await Bob.downloadFile(id, m.seq)).status, 'complete');
});

test('parts deleted between two parts of a running upload are sent again', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  const box = Alice.chats.get(id).filesKeys.idText;
  let freed = null;
  srv.hooks.beforeRequest = (conn, h) => {
    // asked for before the second part is answered
    if (h.t === 'put' && h.box === box && srv.boxes.get(box).head === 2) freed ??= Alice.deleteServerFiles(id);
  };
  await Alice.sendFile(id, { data: new Uint8Array(2 * PART_SIZE + 31).fill(7), name: 'big' });
  const m = await fileMessage(Bob, id, 'big');
  await freed;
  assert.equal((await Bob.downloadFile(id, m.seq)).status, 'complete');
});

test('a deleted chat has one archive, and a deleted group gives out no invitations', T, async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  await Alice.sendFile(id, { data: new Uint8Array(10).fill(1), name: 'a' });
  await Bob.downloadFile(id, (await fileMessage(Bob, id, 'a')).seq);
  const { chatId: group } = await Alice.createGroup('G');
  await Alice.deleteChat(group);
  await assert.rejects(Alice.inviteToGroup(group, id), { code: 'deleted' });
  await Alice.deleteChat(id);
  await waitFor(() => Bob.getChat(id).archive, 5000, 'the archive');
  assert.equal((await Bob.archiveChat(id)).id, Bob.getChat(id).archive);
  assert.equal((await Bob.listArchives()).length, 1);
});

test('a message dated after the last date of JavaScript can be shown, found and archived', T, async () => {
  installFakeDom();
  const { searchHit } = await import('../js/ui/search.js');
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  const now = Bob.chats.now;
  Bob.chats.now = () => Number.MAX_SAFE_INTEGER;
  await Bob.send(id, 'from the future');
  Bob.chats.now = now;
  const m = await waitFor(async () => (await Alice.messages(id)).find((x) => x.text === 'from the future'), 5000, 'the message');
  assert.equal(m.ts, MAX_TIME);
  new Date(m.ts).toISOString();
  searchHit(m, () => {});
  await Bob.deleteChat(id);
  const archive = await waitFor(() => Alice.getChat(id).archive, 5000, 'the archive');
  assert.ok((await Alice.archiveMessages(archive)).some((x) => x.text === 'from the future'), 'the archive has it');
});

/** Bob (account on server B) with a chat on Alice's server A and one with Carol on his own, then A goes down. */
async function deadFriend() {
  const x = await twoServers();
  const Carol = await newClient(x.WebSocket, FAST);
  await Carol.createAccount({ server: x.sb.url, invite: x.Bob.profile().invite, name: 'Carol' });
  const a = await connect(x.Alice, x.Bob, 'Bob', 'Alice');
  const c = await connect(Carol, x.Bob, 'Bob', 'Carol');
  return { ...x, Carol, a, c, kill: () => { x.sa.down = true; x.sa.dropAll(); } };
}
const tiny = (n, name) => ({ data: new Uint8Array(10).fill(n), name });

for (const when of ['before the app starts', 'while it runs']) {
  test(`a contact's server that goes down ${when} holds up nothing else`, T, async () => {
    const { sa, WebSocket, kill, Alice, Bob, Carol, a, c } = await deadFriend();
    await Carol.sendFile(c, tiny(1, 'fromCarol'));
    await fileMessage(Bob, c, 'fromCarol');
    await Alice.sendFile(a, tiny(2, 'fromAlice')); // newer: downloaded first
    const far = await fileMessage(Bob, a, 'fromAlice');
    kill();
    const bob = when === 'while it runs' ? Bob : await restart(Bob, WebSocket);
    await waitFor(() => bob.status()[sa.url] === 'waiting', 5000, 'the server is missed');
    assert.equal(bob.offline(), false, 'the user is not offline');
    await assert.rejects(bob.downloadFile(a, far.seq), { code: 'unreachable' });
    bob.setAutoDownload(true);
    await waitFor(async () => (await fileMessage(bob, c, 'fromCarol')).file.download, 5000, 'the download from the other server');
    await bob.freeAllFileSpace().catch((e) => assert.equal(e.code, 'unreachable'));
    await bob.send(a, 'for later'); // a message waits for the server
    await assert.rejects(bob.deleteChat(a), { code: 'unreachable' });
    await bob.newContact({ title: 'Dave' });
    sa.down = false;
    await waitFor(async () => (await texts(Alice, a)).includes('for later'), 5000, 'the message');
    assert.equal(bob.getChat(a).deleted, false, 'a deletion that failed is not carried out later');
    kill();
    await waitFor(() => bob.status()[sa.url] === 'waiting', 5000, 'the server is missed again');
    await bob.hide(a);
    await bob.newContact({ title: 'Eve' });
  });
}

test('the app starts offline with a hidden chat whose notifications are still on', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.hide(id);
  const storage = copyStorage(Bob.storage);
  // as the app leaves it when it ends before the server answers
  await storage.chatPut({ ...(await storage.chatGet(id)), push: 'https://push.example/x' });
  Bob.close();
  srv.down = true;
  const bob = await newClient(srv.WebSocket, { ...FAST, storage, fileStore: Bob.files_ });
  await waitFor(() => bob.offline(), 5000, 'the user is told');
});

test('what the user does offline still waits for their own server', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  await Alice.sendFile(id, tiny(1, 'a'));
  const m = await fileMessage(Bob, id, 'a');
  srv.down = true;
  srv.dropAll();
  await waitFor(() => Bob.offline(), 5000, 'offline');
  const download = Bob.downloadFile(id, m.seq);
  const rename = Bob.renameContact(id, 'Alice A.');
  // three more failed attempts to connect
  let attempts = 0;
  const off = Bob.on('status', (e) => { if (e.status === 'waiting') attempts++; });
  await waitFor(() => attempts >= 3, 5000, 'more attempts');
  off();
  srv.down = false;
  assert.equal((await download).status, 'complete');
  await rename;
  assert.equal(Bob.getChat(id).title, 'Alice A.');
});

test('a deletion asked for offline is not carried out after a restart', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  srv.down = true;
  srv.dropAll();
  await waitFor(() => Alice.offline(), 5000, 'offline');
  Alice.deleteChat(id).catch(() => {});
  let attempts = 0;
  Alice.on('status', (e) => { if (e.status === 'waiting') attempts++; });
  await waitFor(() => attempts >= 2, 5000, 'the deletion waits');
  const again = await restart(Alice, srv.WebSocket);
  srv.down = false;
  await again.send(id, 'let us keep this chat');
  await waitFor(async () => (await texts(Bob, id)).length === 1, 5000, 'the message');
  assert.equal(Bob.getChat(id).deleted, false);
  await again.deleteChat(id);
  await waitFor(() => Bob.getChat(id).deleted, 5000, 'the deletion');
});

test('freeing space keeps files that a restored server may have lost', T, async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const id = await connect(Alice, Bob, 'Bob', 'Alice');
  const box = Alice.chats.get(id).filesKeys.idText;
  const backup = srv.boxes.get(box).head;
  await Alice.sendFile(id, tiny(1, 'lost'));
  const lost = await fileMessage(Bob, id, 'lost');
  await Bob.downloadFile(id, lost.seq);
  srv.restoreBackup(box, backup);
  await Alice.sendFile(id, tiny(2, 'new'));
  await Bob.downloadFile(id, (await fileMessage(Bob, id, 'new')).seq);
  assert.equal(await Bob.freeFileSpace(id), 1);
  assert.equal((await Bob.downloadFile(id, lost.seq)).status, 'complete');
  assert.equal((await fileMessage(Bob, id, 'new')).file.download.status, 'freed');
});

test('a contact\'s server that does not answer at all is given up after a while', T, async () => {
  const { sa, Alice, Bob, Carol, a, c, WebSocket } = await deadFriend();
  const hole = { on: false };
  class Silent { constructor(url) { return hole.on && url === sa.url ? { close() {}, send() {} } : new WebSocket(url); } }
  Bob.close();
  const bob = await newClient(Silent, { timing: { ...FAST.timing, connect: 300 }, storage: copyStorage(Bob.storage), fileStore: Bob.files_ });
  await Carol.sendFile(c, tiny(1, 'fromCarol'));
  await fileMessage(bob, c, 'fromCarol');
  await Alice.sendFile(a, tiny(2, 'fromAlice'));
  const far = await fileMessage(bob, a, 'fromAlice');
  hole.on = true;
  sa.dropAll();
  await waitFor(() => bob.status()[sa.url] === 'connecting', 5000, 'the silence');
  await assert.rejects(bob.downloadFile(a, far.seq), { code: 'unreachable' });
  bob.setAutoDownload(true);
  await waitFor(async () => (await fileMessage(bob, c, 'fromCarol')).file.download, 5000, 'the download from the other server');
  await bob.hide(a);
  await bob.newContact({ title: 'Dave' });
});

test('going to the background while connecting does not fail a download', T, async () => {
  const { sa, Alice, Bob, a } = await deadFriend();
  await Alice.sendFile(a, tiny(1, 'f'));
  const m = await fileMessage(Bob, a, 'f');
  const receive = sa._receive.bind(sa);
  let held = 0;
  sa._receive = (conn, data) => { if (conn.accepted) receive(conn, data); else held++; }; // a slow network
  Bob.pause();
  await waitFor(() => held > 0, 3000, 'connecting');
  const download = Bob.downloadFile(a, m.seq);
  await waitFor(() => Bob.boxes.connection(sa.url).queue.length > 0, 1000, 'the request waits');
  Bob.pause();
  sa._receive = receive;
  assert.equal((await download).status, 'complete');
});

/** deadFriend() with a group on Alice's server that Bob was invited to. */
async function farGroup() {
  const x = await deadFriend();
  const { chatId: g } = await x.Alice.createGroup('G');
  await x.Alice.inviteToGroup(g, x.a);
  const inv = await waitFor(async () => (await x.Bob.pendingInvitations())[0], 3000, 'the invitation');
  const members = () => x.Alice.members(g).members.length;
  const types = async () => (await x.Alice.messages(g, { limit: 100 })).map((m) => m.type).join(' ');
  return { ...x, g, inv, members, types };
}

test('a second device that cannot read a group left elsewhere writes no second leave', T, async () => {
  const { sa, WebSocket, Alice, Bob, g, inv, members, types } = await farGroup();
  await Bob.acceptInvitation(inv.id);
  await waitFor(() => members() === 2, 3000, 'Bob in');
  const net = { down: false };
  class Own { constructor(url) { return new WebSocket(net.down && url === sa.url ? 'ws://offline.invalid/' : url); } }
  const second = await newClient(Own, FAST);
  await second.signIn(Bob.accountKeyText());
  await waitFor(() => second.chats.rt.get(g)?.state?.isMember(second.chats.get(g).rec.me), 3000, 'the second device reads');
  net.down = true;
  second.pause();
  await waitFor(() => second.status()[sa.url] === 'waiting', 3000, 'out of reach');
  await Bob.leave(g);
  await waitFor(() => second.getChat(g).left, 3000, 'the second device learns it');
  await second.chats.reconciling;
  assert.deepEqual(await second.storage.outboxAll(), [], 'nothing is written from an old member list');
  net.down = false;
  await waitFor(() => !second.chats.get(g).box, 3000, 'the group is read and no longer followed');
  await waitFor(() => members() === 1, 3000, 'Bob out');
  assert.equal(await types(), 'hello meta hello leave');
});

test('leaving a group while its server is down goes out once, also after a restart', T, async () => {
  const { sa, WebSocket, Bob, g, inv, members, types, kill } = await farGroup();
  await Bob.acceptInvitation(inv.id);
  await waitFor(() => members() === 2, 3000, 'Bob in');
  kill();
  await waitFor(() => Bob.status()[sa.url] === 'waiting', 3000, 'down');
  Bob.leave(g).catch(() => {});
  await waitFor(async () => (await Bob.storage.outboxAll()).length === 1, 3000, 'the leave is kept');
  await restart(Bob, WebSocket);
  sa.down = false;
  await waitFor(() => members() === 1, 5000, 'Bob out');
  assert.equal(await types(), 'hello meta hello leave');
});

test('leaving a group whose hello still waits writes both', T, async () => {
  const { sa, Bob, g, inv, types, kill } = await farGroup();
  const put = Bob.boxes.put.bind(Bob.boxes);
  Bob.boxes.put = (to, r, o) => { if (to.server === sa.url && !sa.down) kill(); return put(to, r, o); };
  await Bob.acceptInvitation(inv.id);
  await waitFor(() => Bob.status()[sa.url] === 'waiting', 3000, 'down');
  Bob.boxes.put = put;
  const left = Bob.leave(g);
  await waitFor(async () => (await Bob.storage.outboxAll()).length === 2, 3000, 'both are kept');
  sa.down = false;
  await left;
  await waitFor(async () => (await types()) === 'hello meta hello leave', 3000, 'both');
});

test('notifications of a hidden chat go off although another one was deleted', T, async () => {
  const { sa, WebSocket, Alice, Bob, a: x, kill } = await deadFriend();
  const y = await connect(Alice, Bob, 'Bob', 'Alice 2');
  for (const id of [x, y]) await Bob.setPush(id, 'https://push.example/1');
  kill();
  await waitFor(() => Bob.status()[sa.url] === 'waiting', 3000, 'down');
  await Bob.hide(x);
  await Bob.hide(y);
  Bob.close();
  sa.down = false;
  await waitFor(() => Alice.status()[sa.url] === 'open', 3000, 'Alice back');
  await Alice.deleteChat(x);
  const bob = await restart(Bob, WebSocket);
  await waitFor(() => !bob.chats.get(y).rec.push, 3000, 'the notifications are off');
});

test('a deleted chat that could not be added again stays deleted', T, async () => {
  const { sa, Alice, Bob, kill } = await deadFriend();
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText, title: 'Alice' });
  await waitFor(() => Alice.getChat(chatId).peerName !== null, 3000, 'joined');
  await Alice.deleteChat(chatId);
  await waitFor(() => Bob.getChat(chatId).deleted, 3000, 'deleted');
  kill();
  await waitFor(() => Bob.status()[sa.url] === 'waiting', 3000, 'down');
  await assert.rejects(Bob.addContact({ keyText, title: 'Alice' }), { code: 'unreachable' });
  assert.equal(Bob.getChat(chatId).deleted, true);
  await assert.rejects(Bob.send(chatId, 'hello?'), { code: 'deleted' });
});

// ---- a refusal that was none ----

test('"Try again" reaches the server of an account that has no chat there', T, async () => {
  const { sa, sb, Alice, Bob } = await twoServers();
  await connect(Alice, Bob, 'Bob', 'Alice'); // the chat is on Alice's server
  sb.refuseFirst = true; // a proxy or a server that restarts breaks one connection before hi
  sb.dropAll();
  await waitFor(() => Bob.accountState().stopped === 'refused', 5000, 'the account stops');
  sb.refuseFirst = false;
  Bob.retryAccount();
  await waitFor(() => Bob.status()[sb.url] === 'open', 5000, 'a connection');
  assert.ok((await Bob.setName('Bobby')).ok);
  assert.equal(Bob.accountState().stopped ?? null, null);
  assert.equal(sa.refusals.length, 0);
});

/** Bob, whose only chat on Alice's server was named by a first request that the connection did not survive; the server is down. */
async function brokenBeforeHi() {
  const w = await twoServers();
  const { sa, Alice, Bob } = w;
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText, title: 'Alice' });
  await waitFor(() => Alice.getChat(chatId).peerName !== null, 5000, 'hello');
  Alice.close();
  const seen = [];
  Bob.on('status', (s) => { if (s.server === sa.url) seen.push(s.status); });
  const receive = sa._receive.bind(sa);
  let broke = false;
  sa._receive = (conn, data) => {
    if (conn.accepted) return receive(conn, data);
    broke = true;
    sa.down = true;
    sa.dropAll();
  };
  sa.dropAll();
  await waitFor(() => broke, 5000, 'the connection breaks before hi');
  sa._receive = receive;
  assert.ok(!seen.includes('refused'), 'one broken connection is no refusal while the server is down');
  return { ...w, chatId, keyText, seen };
}

test('a chat hidden and added back after its connection broke is read again', T, async () => {
  const { sa, Bob, chatId, keyText } = await brokenBeforeHi();
  await Bob.hide(chatId);
  await waitFor(() => Bob.status()[sa.url] === 'idle', 5000, 'nothing is wanted there');
  sa.down = false;
  await Bob.addContact({ keyText, title: 'Alice' });
  assert.equal(Bob.status()[sa.url], 'open');
  assert.ok(!Bob.getChat(chatId).left);
});

test('hiding the only chat of a server that is down does not mark it refused', T, async () => {
  const { sa, Bob, chatId, seen } = await brokenBeforeHi();
  // the next attempt reaches the server, but its socket opens only once
  // the chat is hidden: then there is nothing left to ask for
  const conn = Bob.boxes.connection(sa.url);
  const opened = conn._onSocketOpen.bind(conn);
  let open = null;
  conn._onSocketOpen = () => { open = opened; };
  const hidden = Bob.hide(chatId);
  await waitFor(() => !conn._needed(), 5000, 'the chat is not followed any more');
  sa.down = false;
  if (Bob.status()[sa.url] !== 'idle') await waitFor(() => open || Bob.status()[sa.url] === 'idle', 5000, 'the attempt');
  open?.();
  await hidden;
  await waitFor(() => Bob.status()[sa.url] === 'idle', 5000, 'the connection ends');
  assert.ok(!seen.includes('refused'), seen.join(', '));
});
