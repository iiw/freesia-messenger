// What still waits to be sent when its chat ends: a text that the user
// wrote is never lost without a word, a file does not follow the user out
// of a chat, and a server cannot make an upload fill the memory.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, connect, newClient, waitFor, closeAllClients, copyStorage, gatedWebSocket, texts } from './helpers.js';
import { PART_SIZE } from '../js/files.js';
import { FakeServer, randomInvite } from './fake-server.js';
import { installFakeDom } from './fake-dom.js';

afterEach(closeAllClients);

const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };
const ups = async (c) => (await c.storage.transferAll()).filter((t) => t.dir === 'up');

/** Alice with her own switch to go offline, and Bob, in a direct chat. */
async function pair() {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const { WebSocket, gate } = gatedWebSocket(srv);
  const Alice = await newClient(WebSocket, FAST);
  const Bob = await newClient(srv.WebSocket, FAST);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const offline = () => { gate.down = true; Alice.pause(); };
  const online = () => { gate.down = false; Alice.wake(); };
  return { srv, invite, Alice, Bob, chatId, offline, online };
}

test('texts and files that wait when somebody deletes the chat are named, after a restart too', async () => {
  const { srv, Alice, Bob, chatId, offline, online } = await pair();
  await Bob.send(chatId, 'hi');
  await waitFor(async () => (await texts(Alice, chatId)).length);
  offline();
  await Alice.send(chatId, 'first');
  await Alice.send(chatId, 'second');
  await Alice.sendFile(chatId, { data: new Uint8Array(5), name: 'photo.jpg' });
  await Bob.deleteChat(chatId);
  online();
  await waitFor(() => Alice.events.some((e) => e.code === 'chat-deleted'));
  const want = [{ chatId, title: 'Bob', items: [{ text: 'first' }, { text: 'second' }, { name: 'photo.jpg' }] }];
  assert.deepEqual(Alice.unsent(), want);
  await waitFor(async () => (await Alice.listArchives()).length, 5000, 'the archive');
  assert.deepEqual(Alice.unsent(), want, 'once the history is an archive');
  Alice.close();
  const A = await newClient(srv.WebSocket, { storage: copyStorage(Alice.storage), fileStore: Alice.files_, ...FAST });
  assert.deepEqual(A.unsent(), want, 'after a restart');
  await A.seenUnsent(chatId);
  assert.deepEqual(A.unsent(), []);
});

test('the message whose answer says that the chat is gone is named too', async () => {
  const { srv, Alice, chatId } = await pair();
  // the box goes while the message is on its way, and no `gone` arrives
  srv.hooks.send = (conn, h) => h.t !== 'gone';
  srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'put' && srv.boxes.has(h.box)) srv.boxes.delete(h.box); };
  const { outboxAll } = Alice.storage;
  Alice.storage.outboxAll = async function () { await new Promise((r) => setTimeout(r, 5)); return outboxAll.call(this); };
  await Alice.send(chatId, 'too late');
  await waitFor(() => Alice.events.some((e) => e.code === 'chat-deleted'));
  assert.deepEqual(Alice.unsent().map((x) => x.items), [[{ text: 'too late' }]]);
  await waitFor(async () => !(await Alice.storage.outboxAll()).length, 5000, 'the queue to be empty');
});

test("the user's own deletion names nothing, and neither does a chat with nothing written", async () => {
  const { Alice, Bob, chatId, offline, online } = await pair();
  const other = await connect(Alice, Bob, 'Bob 2', 'Alice 2');
  await Bob.deleteChat(other);
  await waitFor(() => Alice.getChat(other).deleted);
  offline();
  await Alice.send(chatId, 'never mind');
  online();
  await Alice.deleteChat(chatId);
  await waitFor(() => Alice.getChat(chatId).deleted);
  assert.deepEqual(Alice.unsent(), []);
});

test("the user's own deletion whose answer was lost names nothing", async () => {
  const { srv, Alice, chatId } = await pair();
  const box = Alice.chats.get(chatId).keys.idText;
  let gone = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.box !== box) return undefined;
    if (h.t === 'put') return 'drop'; // the text waits
    if (h.t !== 'del') return undefined;
    srv.boxes.delete(box);
    gone = true;
    return 'drop';
  };
  await Alice.send(chatId, 'never mind');
  Alice.deleteChat(chatId).catch(() => {});
  await waitFor(() => gone);
  srv.hooks = {};
  srv.dropAll();
  await waitFor(() => Alice.getChat(chatId).deleted);
  await waitFor(async () => !(await Alice.storage.outboxAll()).length, 5000, 'the queue to be empty');
  assert.deepEqual(Alice.unsent(), []);
});

test('the dialog shows what was not sent as plain text, chat by chat, and only until it is closed', async () => {
  installFakeDom();
  const { FakeElement } = await import('./fake-dom.js');
  document.body = new FakeElement('body');
  FakeElement.prototype.showModal = function () { this.open = true; };
  FakeElement.prototype.close = function () { this.open = false; closeIt(this); };
  globalThis.matchMedia = () => ({ matches: true }); // less motion: closed at once
  const textOf = (n) => n.data ?? n.childNodes.map(textOf).join(' ');
  const buttons = (n) => [...(n.tagName === 'BUTTON' ? [n] : []), ...n.childNodes.flatMap(buttons)];
  const press = (d) => buttons(d).find((b) => textOf(b) === 'Close').listeners.find(([type]) => type === 'click')[1]({});
  const closeIt = (d) => { for (const [type, fn] of d.listeners) if (type === 'close') fn(); };
  const { showUnsent } = await import('../js/ui/unsent.js');
  const left = [
    { chatId: 'a', title: 'Bob', items: [{ text: '<b>one</b>' }, { name: 'photo.jpg' }] },
    { chatId: 'b', title: 'Carol', items: [{ name: 'film.mp4' }] },
  ];
  const client = { signedIn: true, unsent: () => [...left], seenUnsent: async (id) => { left.splice(left.findIndex((x) => x.chatId === id), 1); } };
  const open = () => document.body.childNodes.filter((n) => n.tagName === 'DIALOG');
  const done = showUnsent(client);
  showUnsent(client); // a second chat goes while the dialog is open
  await waitFor(() => open().length);
  assert.equal(open().length, 1);
  assert.match(textOf(open()[0]), /Bob[^]*<b>one<\/b>[^]*photo\.jpg/);
  assert.equal(left.length, 2, 'not seen while it is open');
  // a tap beside it closes it too, but then it is shown again
  closeIt(open()[0]);
  await done;
  assert.equal(left.length, 2, 'not seen until the user presses Close');
  const again = showUnsent(client);
  press(open()[0]);
  await waitFor(() => left.length === 1 && open().length);
  assert.match(textOf(open()[0]), /Carol[^]*film\.mp4/);
  press(open()[0]);
  await again;
  assert.deepEqual(left, []);
});

for (const kind of ['group', 'direct']) {
  test(`a file that waits is not sent after the user left the ${kind} chat`, async () => {
    const { srv, Alice, Bob, chatId, offline, online } = await pair();
    let id = chatId;
    if (kind === 'group') {
      id = (await Alice.createGroup('G')).chatId;
      await Alice.inviteToGroup(id, chatId);
      const inv = await waitFor(async () => (await Bob.pendingInvitations())[0]);
      await Bob.acceptInvitation(inv.id);
    }
    const box = Alice.chats.get(id).filesKeys.idText;
    const head = () => srv.boxes.get(box)?.head ?? 0;
    const before = head();
    // the connection goes while the first part is on its way
    let held = false;
    srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'put' && h.box === box) { held = true; return 'drop'; } };
    const { fileId } = await Alice.sendFile(id, { data: new Uint8Array(PART_SIZE + 5), name: 'late.bin' });
    await waitFor(() => held);
    if (kind === 'group') await Alice.leave(id); else await Alice.hide(id);
    srv.hooks = {};
    offline();
    online();
    const told = await waitFor(() => Alice.events.find((e) => e.code === 'upload-left'));
    assert.deepEqual([told.name, told.fileId], ['late.bin', fileId]);
    assert.deepEqual([await ups(Alice), [...Alice.files_.files.keys()]], [[], []], 'nothing of it stays on the device');
    assert.equal(head(), before, 'no part was sent');
  });
}

test('a server that numbers the parts far apart ends the upload', async () => {
  for (const [step, ok] of [[25000, true], [100002, false], [2 ** 30, false]]) {
    const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
    const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
    const box = Alice.chats.get(chatId).filesKeys.idText;
    let puts = 0;
    srv.hooks.beforeRequest = (conn, h) => {
      if (h.t !== 'put' || h.box !== box) return;
      if (puts++) srv.boxes.get(box).head += step - 1;
    };
    const { fileId } = await Alice.sendFile(chatId, { data: new Uint8Array(3 * PART_SIZE), name: 'f.bin' });
    await Alice.files.uploaded(fileId);
    if (ok) {
      await waitFor(async () => (await Bob.messages(chatId)).some((m) => m.type === 'file'));
      continue;
    }
    const [up] = await ups(Alice);
    assert.deepEqual([up.state, up.error, puts], ['failed', 'numbering', 2], `step ${step}`);
    assert.deepEqual(await texts(Bob, chatId), []);
  }
});

test('a small file is not sent either when the user left the chat on another device meanwhile', async () => {
  const { srv, Alice, Bob, chatId, offline, online } = await pair();
  const Alice2 = await newClient(srv.WebSocket, FAST);
  await Alice2.signIn(Alice.accountKeyText());
  offline();
  await Alice.sendFile(chatId, { data: new Uint8Array(9), name: 'late.jpg' });
  await Alice2.hide(chatId);
  const box = Alice.chats.get(chatId).filesKeys.idText;
  const before = srv.boxes.get(box)?.head ?? 0;
  online();
  await waitFor(() => Alice.events.some((e) => e.code === 'upload-left'));
  assert.equal(srv.boxes.get(box)?.head ?? 0, before, 'no part was sent');
  assert.equal((await Bob.messages(chatId)).filter((m) => m.type === 'file').length, 0);
});

test('a user who leaves while the last step of sending copies the file sends nothing', async () => {
  const { Alice, Bob, chatId } = await pair();
  const write = Alice.files_.write.bind(Alice.files_);
  let left;
  Alice.files_.write = async (key, ...rest) => {
    await write(key, ...rest);
    if (key.startsWith('file/')) await (left ??= Alice.hide(chatId));
  };
  const { fileId } = await Alice.sendFile(chatId, { data: new Uint8Array(9), name: 'late.jpg' });
  await Alice.files.uploaded(fileId);
  assert.ok(left, 'the moment was met');
  assert.ok(Alice.events.some((e) => e.code === 'upload-left'));
  assert.deepEqual([await ups(Alice), [...Alice.files_.files.keys()], await Alice.storage.outboxAll()], [[], [], []]);
  assert.equal((await Bob.messages(chatId)).filter((m) => m.type === 'file').length, 0);
});

test('a file whose message is too large fails once and is not tried again', async () => {
  const { Alice, chatId } = await pair();
  let tries = 0;
  Alice.chats.sendFileMessage = async () => { tries++; throw Object.assign(new Error('too long'), { code: 'toolarge' }); };
  const { fileId } = await Alice.sendFile(chatId, { data: new Uint8Array(9), name: 'f.bin' });
  assert.equal(await Alice.files.uploaded(fileId), 'failed');
  await Alice.files.resume();
  assert.equal(await Alice.files.uploaded(fileId), 'failed');
  assert.equal(tries, 1);
  assert.deepEqual([...Alice.files_.files.keys()], ['out/' + fileId]);
});

test('a text whose put was stored, only its answer lost, is not named as unsent', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  const box = Alice.chats.get(chatId).keys.idText;
  // the answer to the put never comes; the record itself is read back
  let n;
  srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'put' && h.box === box) n = h.n; };
  srv.hooks.send = (conn, h) => !(h.t === 'ok' && n !== undefined && h.n === n);
  await Alice.send(chatId, 'arrived');
  await waitFor(async () => (await texts(Bob, chatId)).includes('arrived'));
  Alice.storage.outboxDel = async () => {}; // stopped before the queue knew
  await Alice.boxes.sync(Alice.chats.get(chatId).box);
  await Bob.deleteChat(chatId);
  await waitFor(() => Alice.events.some((e) => e.code === 'chat-deleted'));
  assert.deepEqual(Alice.unsent(), []);
});
