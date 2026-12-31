// Whole-client scenarios over the in-memory server: contacts, messages,
// devices, files, groups, reconnection and restarts.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, texts, closeAllClients, world, connect, gatedWebSocket } from './helpers.js';

afterEach(closeAllClients);
import { sealText, seal, random, H } from '../js/crypto.js';
import { b64u, unb64u, stringify, obj } from '../js/json.js';
import { filePart, PART_SIZE } from '../js/files.js';
import { PROTOCOL_VERSION } from '../js/wire.js';

test('direct chat: key exchange, messages both ways, names, and the key is hidden after the hello', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const { chatId, keyText } = await Alice.newContact({ title: 'Bobby', via: 'scan' });
  assert.equal(Alice.chatKeyText(chatId), keyText, 'the key can be shown before the other side joins');
  const info = Bob.inspectKey(keyText);
  assert.equal(info.kind, 'chat');
  assert.equal(info.existing, null);
  await Bob.addContact({ keyText, title: 'Al', via: 'text' });
  await Bob.send(chatId, 'hello Alice');
  await Alice.send(chatId, 'hello Bob');
  await waitFor(async () => (await texts(Alice, chatId)).length === 2 && (await texts(Bob, chatId)).length === 2);
  assert.deepEqual(await texts(Alice, chatId), await texts(Bob, chatId));
  assert.equal(Alice.getChat(chatId).peerName, 'Bob');
  assert.equal(Bob.getChat(chatId).peerName, 'Alice');
  assert.equal(Bob.getChat(chatId).via, 'text');
  assert.throws(() => Alice.chatKeyText(chatId), /no longer shown/);
  const msgs = await Alice.messages(chatId);
  const mine = msgs.find((m) => m.text === 'hello Bob');
  assert.equal(mine.own, true);
  assert.equal(msgs.find((m) => m.text === 'hello Alice').author.status, 'peer');
  assert.equal(Alice.contacts().length, 1);
  assert.deepEqual(Alice.events.filter((e) => e.e !== 'invitation'), []);
  close();
});

test('pages of a chat: the last ones, those before a number and those after it', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  for (let i = 1; i <= 6; i++) await Bob.send(chatId, `m${i}`);
  await waitFor(async () => (await texts(Alice, chatId)).includes('m6'));
  const all = (await Alice.messages(chatId, { limit: 100 })).filter((m) => m.text?.startsWith('m'));
  const seq = (t) => all.find((m) => m.text === t).seq;
  const page = async (opts) => (await Alice.messages(chatId, opts)).map((m) => m.text);
  assert.deepEqual(await page({ after: seq('m2'), limit: 3 }), ['m3', 'm4', 'm5'], 'the first ones after, oldest first');
  assert.deepEqual(await page({ before: seq('m5'), limit: 2 }), ['m3', 'm4'], 'the last ones before');
  assert.deepEqual(await page({ after: seq('m5'), limit: 3 }), ['m6'], 'a short page: the end of the chat');
  // a queued message comes after the last page only
  Alice.pause();
  await Alice.send(chatId, 'queued');
  assert.ok((await page({ limit: 3 })).find((t) => t === 'queued'));
  assert.ok((await Alice.messages(chatId)).find((m) => m.text === 'queued').pending);
  assert.ok(!(await page({ after: seq('m5'), limit: 3 })).includes('queued'));
  close();
});

test('a second device signs in, gets the history, and its messages are the user own', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Alice.send(chatId, 'one');
  await waitFor(async () => (await texts(Bob, chatId)).includes('one'));
  const Alice2 = await newClient(srv.WebSocket);
  await Alice2.signIn(Alice.accountKeyText());
  await waitFor(async () => Alice2.listChats().length === 1 && (await texts(Alice2, chatId)).includes('one'), 3000, 'history');
  await Alice2.send(chatId, 'from device 2');
  await waitFor(async () => (await texts(Alice, chatId)).includes('from device 2'));
  const m = (await Alice.messages(chatId)).find((x) => x.text === 'from device 2');
  assert.equal(m.own, true);
  assert.equal(Alice2.getChat(chatId).title, 'Bob');
  // a third `from` in a direct chat is a warning; the second device writes with the same `me`
  assert.equal(Bob.events.filter((e) => e.code === 'third-participant').length, 0);
  Alice2.close();
  close();
});

test('rename a contact: the title changes on every device of the user, never for the other person', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const Alice2 = await newClient(srv.WebSocket);
  await Alice2.signIn(Alice.accountKeyText());
  await waitFor(() => Alice2.listChats().length === 1, 3000, 'second device');
  const changed = [];
  Alice.on('chats-changed', (e) => changed.push(e));
  await Alice.renameContact(chatId, '  Bobby  ');
  assert.equal(Alice.getChat(chatId).title, 'Bobby', 'trimmed, and shown at once');
  assert.ok(changed.length > 0, 'the chat list is told to reload');
  assert.deepEqual(Alice.contacts(), [{ chatId, title: 'Bobby' }]);
  await waitFor(() => Alice2.getChat(chatId).title === 'Bobby', 3000, 'the second device');
  assert.equal(Bob.getChat(chatId).title, 'Alice', 'the other person keeps their own title');
  // wrong input changes nothing
  await assert.rejects(Alice.renameContact(chatId, '   '), (e) => e.code === 'empty');
  await assert.rejects(Alice.renameContact(chatId, 'x'.repeat(65)), (e) => e.code === 'toolong');
  await Alice.renameContact(chatId, 'x'.repeat(64));
  const { chatId: group } = await Alice.createGroup('Garden club');
  await assert.rejects(Alice.renameContact(group, 'Club'), (e) => e.code === 'notdirect');
  // a hidden contact can be renamed too, and stays hidden
  await Alice.hide(chatId);
  await Alice.renameContact(chatId, 'Bob');
  assert.equal(Alice.getChat(chatId).title, 'Bob');
  assert.equal(Alice.getChat(chatId).left, true);
  await waitFor(() => Alice2.getChat(chatId).title === 'Bob' && Alice2.getChat(chatId).left, 3000, 'hidden on the second device');
  Alice2.close();
  close();
});

test('a server of a newer protocol version is reported once; this version is still used', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  srv.version = PROTOCOL_VERSION + 1;
  const Alice = await newClient(srv.WebSocket);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  await waitFor(() => Alice.events.some((e) => e.code === 'newer-version'), 3000, 'the warning');
  const { chatId } = await Alice.newContact({ title: 'Bob', via: 'scan' });
  assert.ok(chatId, 'the client still works with it');
  assert.equal(Alice.events.filter((e) => e.code === 'newer-version').length, 1, 'once');
  Alice.close();
});

test('a chat entry of an unknown kind in the blob is reported as needing a newer version', async () => {
  const { people: { Alice }, close } = await world(['Alice']);
  await Alice.account.addEntry({ kind: 'channel', secret: b64u(random(32)), server: 'wss://example.org/x', created: 1 });
  await waitFor(() => Alice.events.some((e) => e.code === 'newer-version'), 3000, 'the warning');
  assert.equal(Alice.listChats().length, 0, 'the entry is not shown');
  close();
});

test('a new account is marked until its key is saved; signing in with the key is not', async () => {
  const { srv, people: { Alice }, close } = await world(['Alice']);
  assert.equal(await Alice.getLocal('keyUnsaved'), true, 'set by createAccount');
  await Alice.setLocal('keyUnsaved', false); // what the Save key screen does
  assert.equal(await Alice.getLocal('keyUnsaved'), false);
  const Alice2 = await newClient(srv.WebSocket);
  await Alice2.signIn(Alice.accountKeyText());
  assert.equal(await Alice2.getLocal('keyUnsaved'), false, 'the key was used to sign in');
  Alice2.close();
  close();
});

test('a key given as text marks the chat text on every device of the creator', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const Alice2 = await newClient(srv.WebSocket);
  await Alice2.signIn(Alice.accountKeyText());
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob', via: 'scan' });
  assert.equal(Alice.getChat(chatId).via, 'scan', 'made to be shown as a code');
  await waitFor(() => Alice2.listChats().some((c) => c.id === chatId), 3000, 'second device');
  await Alice.keyGivenAsText(chatId);
  assert.equal(Alice.getChat(chatId).via, 'text', 'shown at once');
  await waitFor(() => Alice2.getChat(chatId).via === 'text', 3000, 'the blob entry says text');
  await Alice.keyGivenAsText(chatId); // a second copy changes nothing
  await Bob.addContact({ keyText, title: 'Alice', via: 'text' });
  await waitFor(() => Alice.getChat(chatId).peerName !== null, 3000, 'hello arrives');
  assert.equal(Alice.getChat(chatId).via, 'text');
  const { chatId: group } = await Alice.createGroup('Club');
  await Alice.keyGivenAsText(group);
  assert.equal(Alice.getChat(group).via, null, 'groups have no via');
  Alice2.close();
  close();
});

test('someone else who knows the key and writes is reported as a third participant', async () => {
  const { srv, invite, people: { Alice, Bob, Eve }, close } = await world(['Alice', 'Bob', 'Eve']);
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText, title: 'Alice' });
  await Eve.addContact({ keyText, title: 'stolen' });
  await waitFor(() => Alice.events.some((e) => e.code === 'third-participant'), 3000, 'warning');
  assert.ok(Alice.getChat(chatId).thirdParticipant);
  close();
});

test('hide a direct chat and add it again: the same `me`, and contacts change', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText, title: 'Alice' });
  await Bob.send(chatId, 'before');
  await waitFor(async () => (await texts(Alice, chatId)).includes('before'));
  const me = Bob.account.entries()[0].me;
  await Bob.hide(chatId);
  assert.equal(Bob.getChat(chatId).left, true);
  assert.equal(Bob.contacts().length, 0);
  await assert.rejects(Bob.send(chatId, 'x'), (e) => e.code === 'left');
  await Bob.addContact({ keyText, title: 'Alice again' });
  assert.equal(Bob.getChat(chatId).left, false);
  assert.equal(Bob.account.entries()[0].me, me);
  assert.equal(Bob.account.entries().length, 1);
  await Bob.send(chatId, 'after');
  await waitFor(async () => (await texts(Alice, chatId)).includes('after'));
  assert.equal(Alice.events.filter((e) => e.code === 'third-participant').length, 0);
  close();
});

test('delete a direct chat: both sides see it deleted and keep the history', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'keep me');
  await waitFor(async () => (await texts(Alice, chatId)).includes('keep me'));
  const r = await Bob.deleteChat(chatId);
  assert.equal(r.filesRemain, false);
  await waitFor(() => Alice.getChat(chatId).deleted, 3000, 'Alice learns');
  assert.ok(Alice.events.some((e) => e.code === 'chat-deleted'));
  assert.deepEqual(await texts(Alice, chatId), ['keep me']);
  assert.equal(srv.boxes.has(chatId), false);
  assert.equal(Alice.account.entries().length, 1, 'the entry stays in the blob');
  await assert.rejects(Alice.send(chatId, 'x'), (e) => e.code === 'deleted');
  close();
});

test('a deletion interrupted after the files box is gone is finished once the server can be reached again', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'keep me');
  await waitFor(async () => (await texts(Alice, chatId)).includes('keep me'));
  let refuse = true;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!refuse || h.t !== 'del' || h.box !== chatId) return undefined;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'bad' }); // the messages box stays
    return 'drop';
  };
  await assert.rejects(Bob.deleteChat(chatId));
  assert.equal(srv.boxes.has(chatId), true);
  assert.ok(!Bob.getChat(chatId).deleted);
  refuse = false;
  Bob.boxes.dropAll(); // the connection comes back: the deletion is finished
  await waitFor(() => !srv.boxes.has(chatId) && Bob.getChat(chatId).deleted, 3000, 'deleted');
  await waitFor(() => Alice.getChat(chatId).deleted, 3000, 'Alice learns');
  assert.deepEqual(await texts(Bob, chatId), ['keep me']);
  close();
});

test('messages queued while offline are sent after reconnecting, without duplicates', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob'], { timing: { backoffMin: 10, backoffMax: 40 } });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  srv.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open');
  await Alice.send(chatId, 'offline 1');
  await Alice.send(chatId, 'offline 2');
  const pending = (await Alice.messages(chatId)).filter((m) => m.pending);
  assert.equal(pending.length, 2);
  srv.down = false;
  await waitFor(async () => (await texts(Bob, chatId)).length === 2, 5000, 'delivered');
  assert.deepEqual(await texts(Bob, chatId), ['offline 1', 'offline 2']);
  await waitFor(async () => (await Alice.messages(chatId)).every((m) => !m.pending));
  close();
});

test('the outbox survives a restart of the client', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const a = await newClient(srv.WebSocket);
  const b = await newClient(srv.WebSocket);
  await a.createAccount({ server: srv.url, invite, name: 'A' });
  await b.createAccount({ server: srv.url, invite, name: 'B' });
  const chatId = await connect(a, b, 'B', 'A');
  srv.down = true;
  srv.dropAll();
  await waitFor(() => a.status()[srv.url] !== 'open');
  await a.send(chatId, 'queued before restart');
  a.close();
  srv.down = false;
  const a2 = await newClient(srv.WebSocket, { storage: a.storage, fileStore: a.files_ });
  assert.ok(a2.signedIn);
  await waitFor(async () => (await texts(b, chatId)).includes('queued before restart'), 5000);
  a2.close(); b.close();
});

test('search finds texts and file names on this device', async () => {
  const { people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const other = await connect(Alice, Carol, 'Carol', 'Alice');
  await Bob.send(chatId, 'The Quick brown fox');
  await Bob.sendFile(chatId, { data: new Uint8Array([1, 2, 3]), name: 'Report.PDF', mime: 'application/pdf' });
  await Carol.send(other, 'a QUICK reply');
  const found = async (q, opts) => (await Alice.search(q, opts)).messages.map((m) => m.chatId).sort();
  await waitFor(async () => (await found('quick')).length === 2 && (await found('report')).length === 1, 3000);
  // across all chats, in any case
  assert.deepEqual(await found('quick'), [chatId, other].sort());
  assert.deepEqual(await found('report'), [chatId]);
  assert.equal((await Alice.search('zebra')).total, 0);
  // in one chat only
  assert.deepEqual(await found('quick', { chatId }), [chatId]);
  assert.deepEqual(await found('quick', { chatId: other }), [other]);
  assert.equal((await Alice.search('quick', { chatId: 'no-such-chat' })).total, 0);
  close();
});

test('search shows the newest matches first, counts them all, and goes on page by page', async () => {
  const { people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  for (let i = 1; i <= 12; i++) await Bob.send(ab, `note ${i}`);
  await waitFor(async () => (await Alice.search('note 12')).total === 1, 3000, 'Bob\'s notes arrived');
  // the server's clock counts milliseconds: Carol's note comes in a later one
  const last = (await Alice.search('note 12')).messages[0].serverTs;
  while (Date.now() <= last) await new Promise((r) => setImmediate(r));
  await Carol.send(ac, 'note from Carol');
  await waitFor(async () => (await Alice.search('note')).total === 13, 5000, 'every note arrived');
  const texts = (p) => p.messages.map((m) => m.text);
  const first = await Alice.search('note', { limit: 5 });
  assert.equal(first.total, 13, 'every match is counted, not only those shown');
  assert.equal(first.messages.length, 5);
  // the newest, from every chat: not the first ones in storage order
  assert.ok(texts(first).includes('note 12') && texts(first).includes('note from Carol'), texts(first).join());
  assert.ok(!texts(first).includes('note 1'));
  // a message that arrives between pages does not shift them
  await Bob.send(ab, 'note 13');
  await waitFor(async () => (await Alice.search('note')).total === 14, 3000, 'the new note arrived');
  const all = [...first.messages];
  for (let page = first; ;) {
    page = await Alice.search('note', { limit: 5, after: page.messages.at(-1) });
    if (!page.messages.length) break;
    all.push(...page.messages);
  }
  assert.deepEqual(all.map((m) => m.text).sort(), [...Array.from({ length: 12 }, (_, i) => `note ${i + 1}`), 'note from Carol'].sort(),
    'every match once, without the one that came later');
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].serverTs >= all[i].serverTs, 'newest first');
  assert.deepEqual(texts(await Alice.search('note', { chatId: ac })), ['note from Carol']);
  close();
});

test('a multi-part file: parts, skip list, download and verification', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const size = 2 * PART_SIZE + 12345;
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31 + (i >> 11)) & 255;
  // another writer slips a record into the files box between parts 0 and 1
  const filesKeys = Bob.chats.get(chatId).filesKeys;
  let injected = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (!injected && h.t === 'put' && h.box === filesKeys.idText && srv.boxes.get(h.box).head === 2) {
      injected = true;
      const box = srv.boxes.get(h.box);
      box.records.push({ seq: ++box.head, ts: 1, bytes: seal(filesKeys, filePart(random(16), 0, new Uint8Array(5))) });
    }
  };
  const { fileId } = await Bob.sendFile(chatId, { data, name: '../../etc/passwd', mime: 'text/plain' });
  assert.equal(await Bob.files.uploaded(fileId), 'done');
  srv.hooks.beforeRequest = null;
  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 5000, 'file message');
  assert.equal(msg.file.size, size);
  assert.equal(msg.file.last - msg.file.first, 3, 'three parts and one foreign record');
  assert.deepEqual(msg.file.skip, [msg.file.first + 1]);
  assert.equal(msg.file.hash, b64u(H(data, 32)));
  const r = await Alice.downloadFile(chatId, msg.seq);
  assert.equal(r.status, 'complete');
  const back = await Alice.readFile(r.key);
  assert.equal(back.length, size);
  assert.ok(back.every((v, i) => v === data[i]));
  // the sender keeps its own copy
  const own = (await Bob.messages(chatId)).find((m) => m.type === 'file' && !m.pending);
  assert.equal((await Bob.downloadFile(chatId, own.seq)).status, 'complete');
  close();
});

test('a damaged or missing file is reported as such', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const data = new Uint8Array(PART_SIZE + 10).fill(7);
  await Bob.sendFile(chatId, { data, name: 'a.bin' });
  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 5000);
  // replace part 1 with other bytes of the same file id
  const fk = Bob.chats.get(chatId).filesKeys;
  const box = srv.boxes.get(fk.idText);
  const last = box.records.find((x) => x.seq === msg.file.last);
  last.bytes = seal(fk, filePart(unb64u(msg.file.file, 16), 1, new Uint8Array(10).fill(8)));
  assert.equal((await Alice.downloadFile(chatId, msg.seq)).status, 'damaged');
  // the files are deleted on the server for everyone: the file is no longer available
  await Bob.deleteServerFiles(chatId);
  assert.equal((await Alice.downloadFile(chatId, msg.seq)).status, 'missing');
  assert.ok(srv.boxes.has(fk.idText), 'the files box stays');
  close();
});

test('freeing space deletes only this device\'s copies: the file can be downloaded again', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.sendFile(chatId, { data: new Uint8Array([1, 2, 3]), name: 'three.bin' });
  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 5000);
  assert.deepEqual(Alice.getChat(chatId).preview, { type: 'file', name: 'three.bin' });
  const { key } = await Alice.downloadFile(chatId, msg.seq);
  assert.equal(await Alice.files_.size(key), 3);
  const records = srv.boxes.get(Alice.chats.get(chatId).filesKeys.idText).records.length;
  await Alice.freeFileSpace(chatId);
  assert.equal(await Alice.files_.size(key), -1, 'the local copy is deleted');
  assert.deepEqual((await Alice.messages(chatId)).find((m) => m.seq === msg.seq).file.download, { status: 'freed', key: null },
    'marked, so that automatic downloads leave it alone');
  assert.equal(srv.boxes.get(Alice.chats.get(chatId).filesKeys.idText).records.length, records, 'the server keeps the file');
  assert.equal((await Alice.downloadFile(chatId, msg.seq)).status, 'complete');
  close();
});

test('a download asked for while the space is being freed waits, then completes', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const msgs = [];
  for (const name of ['a.bin', 'b.bin', 'c.bin']) await Bob.sendFile(chatId, { data: new Uint8Array([1, 2, 3]), name });
  await waitFor(async () => (msgs.splice(0, msgs.length, ...(await Alice.messages(chatId)).filter((m) => m.type === 'file' && !m.pending))).length === 3, 5000);
  for (const m of msgs) assert.equal((await Alice.downloadFile(chatId, m.seq)).status, 'complete');
  const last = msgs[2];
  // freeing starts first; the user's Download comes while it runs
  const freeing = Alice.freeFileSpace(chatId);
  const again = Alice.downloadFile(chatId, last.seq);
  await freeing;
  const res = await again;
  assert.equal(res.status, 'complete');
  assert.equal(await Alice.files_.size(res.key), 3, 'the copy downloaded again is not deleted by the freeing');
  assert.deepEqual((await Alice.messages(chatId)).find((m) => m.seq === last.seq).file.download, { status: 'complete', key: res.key },
    'the message says complete, not freed');
  close();
});

test('a sent message is never missing from messages() between the put and its stored copy', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const box = Alice.chats.get(chatId).box;
  // Hold the box's queue, as a sync or a gap fill over a slow network
  // does: the record comes back from the put but is not processed yet.
  let release;
  Alice.ctx.boxes.exclusive(box, () => new Promise((r) => { release = r; }));
  const sent = [];
  Alice.on('sent', (e) => sent.push(e));
  const id = await Alice.send(chatId, 'held');
  await waitFor(() => srv.boxes.get(box.idText)?.records.some((r) => r.seq === box.cursor + 1), 3000, 'stored on the server');
  await new Promise((r) => setTimeout(r, 20));
  const during = (await Alice.messages(chatId)).filter((m) => m.id === id);
  assert.equal(during.length, 1, 'the message is in the feed while its copy waits');
  assert.equal(during[0].pending, true);
  release();
  await waitFor(async () => (await Alice.messages(chatId)).some((m) => m.id === id && !m.pending), 3000, 'stored');
  assert.equal((await Alice.messages(chatId)).filter((m) => m.id === id).length, 1);
  assert.equal(sent.filter((e) => e.id === id).length, 1, 'one sent event, with the seq');
  assert.ok(sent[0].seq > 0);
  close();
});

test('an upload is shown in the feed with its progress before its message is queued', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Bob.chats.get(chatId).filesKeys;
  // the second part is never answered
  let puts = 0;
  srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'put' && h.box === fk.idText && ++puts === 2) return 'drop'; };
  const events = [];
  Bob.on('transfer', (e) => events.push(e));
  const { fileId } = await Bob.sendFile(chatId, { data: new Uint8Array(PART_SIZE + 5), name: 'big.bin' });
  await waitFor(() => events.some((e) => e.done === 1), 5000, 'first part');
  const up = (await Bob.messages(chatId)).find((m) => m.id === fileId);
  assert.equal(up.pending, true);
  assert.equal(up.file.file, fileId);
  assert.deepEqual(up.upload, { done: 1, total: 2 });
  assert.ok(events.every((e) => e.fileId === fileId && e.dir === 'up'));
  // downloads report their progress under the file id too
  srv.hooks.beforeRequest = null;
  await Bob.sendFile(chatId, { data: new Uint8Array([5]), name: 'small.bin' });
  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 5000);
  const down = [];
  Alice.on('transfer', (e) => down.push(e));
  await Alice.downloadFile(chatId, msg.seq);
  assert.ok(down.length >= 2 && down.every((e) => e.fileId === msg.file.file && e.dir === 'down'));
  close();
});

test('an empty file has no parts', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.sendFile(chatId, { data: new Uint8Array(0), name: 'empty' });
  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 5000);
  assert.deepEqual([msg.file.size, msg.file.first, msg.file.last], [0, 0, 0]);
  assert.equal((await Alice.downloadFile(chatId, msg.seq)).status, 'complete');
  close();
});

test('a deleted files box is created again by a participant on its account server', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Alice.chats.get(chatId).filesKeys;
  srv.deleteBox(fk.idText);
  const { fileId } = await Bob.sendFile(chatId, { data: new Uint8Array([9, 9]), name: 'x' });
  assert.equal(await Bob.files.uploaded(fileId), 'done');
  assert.ok(srv.boxes.has(fk.idText));
  close();
});

test('a group several contacts invite the user to is one pending invitation', async () => {
  const { people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  const bc = await connect(Bob, Carol, 'Carol', 'Bob');
  const { chatId: g } = await Alice.createGroup('Garden');
  await Alice.inviteToGroup(g, ab);
  let inv;
  await waitFor(async () => (inv = (await Bob.pendingInvitations())[0]), 3000, 'Bob gets the invitation');
  await Bob.acceptInvitation(inv.id);
  await Alice.inviteToGroup(g, ac);
  await Bob.inviteToGroup(Bob.listChats().find((c) => c.kind === 'group').id, bc);
  let list;
  await waitFor(async () => (list = await Carol.pendingInvitations())[0]?.ids.length === 2, 3000, 'both invitations');
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].from.map((f) => f.title).sort(), ['Alice', 'Bob']);
  assert.equal(list[0].title, 'Garden');
  assert.ok(list[0].ids.includes(list[0].id));
  // declining the entry declines both
  await Carol.declineInvitation(list[0].ids);
  assert.equal((await Carol.pendingInvitations()).length, 0);
  close();
});

test('a group of three: invitations, confirmed authorship, member list and leaving', async () => {
  const { srv, people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  const { chatId: g } = await Alice.createGroup('Family');
  assert.equal(Alice.getChat(g).title, 'Family');
  await Alice.inviteToGroup(g, ab);
  await Alice.inviteToGroup(g, ac);
  let inv;
  await waitFor(async () => (inv = (await Bob.pendingInvitations())[0]), 3000, 'Bob gets the invitation');
  assert.equal(inv.title, 'Family');
  assert.equal(inv.fromChat.title, 'Alice');
  // a client never joins on its own
  assert.equal(Bob.listChats().filter((c) => c.kind === 'group').length, 0);
  await Bob.acceptInvitation(inv.id);
  await waitFor(async () => (inv = (await Carol.pendingInvitations())[0]), 3000);
  await Carol.acceptInvitation(inv.id);
  assert.equal((await Bob.pendingInvitations()).length, 0);
  await Alice.send(g, 'from Alice');
  await Bob.send(g, 'from Bob');
  await Carol.send(g, 'from Carol');
  for (const p of [Alice, Bob, Carol]) {
    await waitFor(async () => (await texts(p, g)).length === 3, 5000, 'three messages');
  }
  const by = async (p, text) => (await p.messages(g)).find((m) => m.text === text).author;
  // Alice has both as contacts
  assert.equal((await by(Alice, 'from Bob')).status, 'contact');
  assert.equal((await by(Alice, 'from Bob')).contacts[0].title, 'Bob');
  assert.equal((await by(Alice, 'from Carol')).status, 'contact');
  assert.equal((await by(Alice, 'from Alice')).status, 'own');
  // Bob knows Alice, not Carol
  assert.equal((await by(Bob, 'from Alice')).status, 'contact');
  const carolAtBob = await by(Bob, 'from Carol');
  assert.equal(carolAtBob.status, 'unconfirmed');
  assert.equal(carolAtBob.name, 'Carol');
  assert.equal(carolAtBob.confirmed, false);
  const mem = Bob.members(g);
  assert.deepEqual(mem.members.map((m) => m.name).sort(), ['Alice', 'Bob', 'Carol']);
  assert.equal(mem.title, 'Family');
  // Carol leaves; the others see it, and her entry stays in her blob marked left
  await Carol.leave(g);
  await waitFor(() => Bob.members(g).members.length === 2, 5000, 'Carol left');
  assert.equal(Carol.account.entryBySecret(Carol.chats.get(g).rec.secret).left, true);
  close();
});

test('group forgeries: a message under the user own from, and a contact writing as another member', async () => {
  const { srv, people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  const { chatId: g } = await Alice.createGroup('G');
  await Alice.inviteToGroup(g, ab);
  await Alice.inviteToGroup(g, ac);
  for (const p of [Bob, Carol]) {
    let inv;
    await waitFor(async () => (inv = (await p.pendingInvitations())[0]), 3000);
    await p.acceptInvitation(inv.id);
  }
  await waitFor(() => Alice.members(g).members.length === 3, 5000);
  // Carol writes as Alice, tagging it for Alice with their direct chat secret
  const aliceFrom = Alice.chats.get(g).rec.me;
  const bobFrom = Bob.chats.get(g).rec.me;
  const gk = Carol.chats.get(g).keys;
  const acSecret = Carol.chats.get(ac).secret;
  const { makeAuth, groupRecordText } = await import('../js/groups.js');
  const { authKey } = await import('../js/crypto.js');
  const write = async (from, text) => {
    const m = stringify(obj({ id: b64u(random(16)), ts: 1, from, type: 'text', text }));
    const pt = groupRecordText(m, makeAuth(new TextEncoder().encode(m), from, [authKey(acSecret, gk.id)]));
    const r = await Carol.boxes.put(Carol.chats.get(g).box, sealText(gk, pt));
    assert.ok(r.ok);
  };
  await write(aliceFrom, 'I am Alice');
  await waitFor(() => Alice.events.some((e) => e.code === 'forgery-own-name'), 3000, 'own-name forgery');
  const m1 = (await Alice.messages(g)).find((m) => m.text === 'I am Alice');
  assert.equal(m1.warning, 'forgery-own-name');
  const x = JSON.parse((await Alice.exportChat(g)).text).messages.find((m) => m.text === 'I am Alice');
  assert.deepEqual([x.own, x.confirmed, x.warning], [undefined, undefined, 'forgery-own-name'], 'not hers in a history file either');
  // at Bob the same message is just not confirmed: Carol is not his contact
  await waitFor(async () => (await Bob.messages(g)).some((m) => m.text === 'I am Alice'));
  assert.equal((await Bob.messages(g)).find((m) => m.text === 'I am Alice').author.status, 'unconfirmed');
  // Carol, a contact of Alice, writes as Bob: Alice sees a forgery naming Carol
  await write(bobFrom, 'I am Bob');
  await waitFor(() => Alice.events.some((e) => e.code === 'forgery'), 3000, 'forgery');
  const m2 = (await Alice.messages(g)).find((m) => m.text === 'I am Bob');
  assert.equal(m2.warning, 'forgery');
  assert.equal(m2.warningContacts[0].title, 'Carol');
  close();
});

test('a group title from a message that a recheck finds forged is dropped', async () => {
  const { people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const bc = await connect(Bob, Carol, 'Carol', 'Bob');
  const bcKey = Bob.chats.keyTextOf(Bob.chats.get(bc), true);
  await Bob.hide(bc);
  const { chatId: g } = await Alice.createGroup('Real');
  await Bob.addContact({ keyText: Alice.groupKeyText(g) });
  await Carol.addContact({ keyText: Alice.groupKeyText(g) });
  // Carol writes as a second member, tagged with her chat with Bob, and renames the group
  const gk = Carol.chats.get(g).keys;
  const bcSecret = Carol.chats.get(bc).secret;
  const { makeAuth, groupRecordText } = await import('../js/groups.js');
  const { authKey } = await import('../js/crypto.js');
  const fake = b64u(random(16));
  for (const body of [{ type: 'hello', name: 'Dave' }, { type: 'meta', title: 'Forged' }]) {
    const m = stringify(obj({ id: b64u(random(16)), ts: 1, from: fake, ...body }));
    const pt = groupRecordText(m, makeAuth(new TextEncoder().encode(m), fake, [authKey(bcSecret, gk.id)]));
    assert.ok((await Carol.boxes.put(Carol.chats.get(g).box, sealText(gk, pt))).ok);
  }
  // Bob does not know Carol now: the rename looks like any member's
  await waitFor(() => Bob.getChat(g).title === 'Forged', 3000, 'renamed');
  // with Carol a contact again, her tag on Dave's records shows them forged
  await Bob.addContact({ keyText: bcKey });
  await waitFor(() => Bob.members(g).title === 'Real', 3000, 'recheck');
  assert.equal(Bob.getChat(g).title, 'Real');
  close();
});

test('rejoining a left group continues under the same `me`; hiding a contact rechecks groups', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('G');
  await Alice.inviteToGroup(g, ab);
  let inv;
  await waitFor(async () => (inv = (await Bob.pendingInvitations())[0]), 3000);
  await Bob.acceptInvitation(inv.id);
  await Bob.send(g, 'first');
  await waitFor(async () => (await texts(Alice, g)).includes('first'));
  assert.equal((await Alice.messages(g)).find((m) => m.text === 'first').author.status, 'contact');
  // Alice hides her chat with Bob: his messages are no longer confirmed
  await Alice.hide(ab);
  await waitFor(async () => (await Alice.messages(g)).find((m) => m.text === 'first').author.status === 'unconfirmed', 3000, 'recheck');
  const me = Bob.chats.get(g).rec.me;
  await Bob.leave(g);
  await waitFor(() => Alice.members(g).members.length === 1, 3000);
  // an invitation through a hidden chat is not seen by Alice; Bob re-joins with the group key
  await Bob.addContact({ keyText: Alice.groupKeyText(g) });
  assert.equal(Bob.chats.get(g).rec.me, me);
  await waitFor(() => Alice.members(g).members.length === 2, 3000);
  close();
});

test('leaving a group keeps its history; only a new invitation offers it again', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('G');
  await Alice.send(g, 'before');
  await Alice.inviteToGroup(g, ab);
  let inv;
  await waitFor(async () => (inv = (await Bob.pendingInvitations())[0]), 3000);
  await Bob.acceptInvitation(inv.id);
  await waitFor(async () => (await texts(Bob, g)).includes('before'));
  const me = Bob.chats.get(g).rec.me;
  await Bob.leave(g);
  // the history stays on the device; the invitation he accepted is not offered again
  assert.ok((await texts(Bob, g)).includes('before'));
  assert.equal(Bob.listChats().find((c) => c.id === g).left, true);
  assert.equal((await Bob.pendingInvitations()).length, 0);
  assert.ok(Bob.chats.get(g).rec.lastOwnTs > 0, 'the time of his leave is kept in the record');
  // a record from before lastOwnTs existed: the history is read once
  delete Bob.chats.get(g).rec.lastOwnTs;
  assert.equal((await Bob.pendingInvitations()).length, 0);
  assert.ok(Bob.chats.get(g).rec.lastOwnTs > 0);
  // a new invitation is
  await Alice.inviteToGroup(g, ab);
  await waitFor(async () => (inv = (await Bob.pendingInvitations())[0]), 3000, 'the new invitation');
  assert.equal(inv.rejoin, true);
  await Bob.acceptInvitation(inv.id);
  assert.equal(Bob.chats.get(g).rec.me, me);
  assert.equal((await Bob.pendingInvitations()).length, 0);
  close();
});

test('recreating a group without a member', async () => {
  const { people: { Alice, Bob, Carol }, close } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  const { chatId: g } = await Alice.createGroup('Old');
  await Alice.inviteToGroup(g, ab);
  await Alice.inviteToGroup(g, ac);
  for (const p of [Bob, Carol]) {
    let inv;
    await waitFor(async () => (inv = (await p.pendingInvitations())[0]), 3000);
    await p.acceptInvitation(inv.id);
  }
  await waitFor(() => Alice.members(g).confirmedContacts.length === 2, 5000);
  const carolFrom = Carol.chats.get(g).rec.me;
  const { chatId: g2, invited } = await Alice.recreateGroup(g, { exclude: [carolFrom], title: 'New' });
  assert.deepEqual(invited, [ab]);
  let inv;
  await waitFor(async () => (inv = (await Bob.pendingInvitations()).find((i) => i.title === 'New')), 3000);
  assert.equal(inv.replaces.chatId, g);
  assert.equal(inv.exclude[0].name, 'Carol');
  await Bob.acceptInvitation(inv.id);
  assert.deepEqual(Bob.getChat(g).continuedBy, [g2]);
  assert.equal((await Carol.pendingInvitations()).length, 0);
  close();
});

test('the invitation of a recreated group is forwarded to confirmed members, not to excluded ones', async () => {
  const { people: { Alice, Bob, Carol, Dave }, close } = await world(['Alice', 'Bob', 'Carol', 'Dave']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  const bc = await connect(Bob, Carol, 'Carol', 'Bob');
  const bd = await connect(Bob, Dave, 'Dave', 'Bob');
  const { chatId: g } = await Alice.createGroup('Old');
  await Alice.inviteToGroup(g, ab);
  await Alice.inviteToGroup(g, ac);
  for (const p of [Bob, Carol]) {
    let inv;
    await waitFor(async () => (inv = (await p.pendingInvitations())[0]), 3000);
    await p.acceptInvitation(inv.id);
  }
  await Dave.addContact({ keyText: Alice.groupKeyText(g) });
  await waitFor(() => Bob.members(g).confirmedContacts.length === 3, 5000, 'Bob confirms Alice, Carol and Dave');
  const daveFrom = Dave.chats.get(g).rec.me;
  const { chatId: g2 } = await Alice.recreateGroup(g, { exclude: [daveFrom], title: 'New' });
  let inv;
  await waitFor(async () => (inv = (await Bob.pendingInvitations()).find((i) => i.title === 'New')), 3000);
  await Bob.acceptInvitation(inv.id);
  await waitFor(() => Bob.members(g2).confirmedContacts.length === 1, 3000, 'Bob confirms Alice in the new group');
  // Alice joined already; Dave was excluded: only Carol is left to forward to
  assert.deepEqual(Bob.forwardTargets(g2), [{ chatId: bc, title: 'Carol' }]);
  await Bob.forwardInvitation(g2, [bc]);
  // Alice's and Bob's invitations to the new group are one entry
  let entry;
  await waitFor(async () => (entry = (await Carol.pendingInvitations()).find((i) => i.title === 'New'))?.ids.length === 2, 3000, 'two invitations');
  assert.equal((await Carol.pendingInvitations()).length, 1);
  assert.deepEqual(entry.from.map((f) => f.chatId).sort(), [ac, bc].sort());
  assert.equal(entry.replaces.chatId, g);
  assert.deepEqual(entry.exclude.map((x) => x.name), ['Dave']);
  const fromBob = entry.ids.find((id) => id.startsWith(`${bc}:`));
  // a declined invitation is not offered again; the other one stays
  await Carol.declineInvitation(fromBob);
  assert.deepEqual((await Carol.pendingInvitations()).map((i) => i.fromChat.chatId), [ac]);
  await Carol.acceptInvitation((await Carol.pendingInvitations())[0].id);
  await waitFor(() => Bob.forwardTargets(g2).length === 0, 3000, 'Carol joined');
  assert.equal((await Dave.pendingInvitations()).length, 0);
  close();
});

test('an invitation written by a third participant of a direct chat is not offered as the contact\'s', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Real');
  await Alice.inviteToGroup(g, chatId);
  // someone who knows the chat's key writes an invitation under a third `from`
  const rt = Alice.chats.get(chatId);
  await Alice.boxes.put(rt.box, sealText(rt.keys, stringify(obj({ id: b64u(random(16)), ts: 1, from: b64u(random(16)),
    type: 'invite', secret: b64u(random(32)), server: srv.url, title: 'Fake' }))));
  await waitFor(async () => (await Bob.messages(chatId)).some((m) => m.warning === 'third-participant'), 3000, 'the third participant');
  assert.deepEqual((await Bob.pendingInvitations()).map((i) => i.title), ['Real']);
  close();
});

test('an unknown message type is kept and shown as a placeholder unless quiet', async () => {
  const { people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const rt = Bob.chats.get(chatId);
  const put = (o) => Bob.boxes.put(rt.box, sealText(rt.keys, stringify(obj({ id: b64u(random(16)), ts: 1, from: rt.rec.me, ...o }))));
  await put({ type: 'poll', question: 'x' });
  await put({ type: 'receipt', quiet: true });
  await put({ type: 'text' }); // a known type without its member: not shown
  await put({ type: 'meta', title: 'x' }); // not allowed in direct chats
  // a known type with a member of a newer version: shown as usual
  await put({ type: 'text', text: 'with more', reactions: { x: [1, 2] }, format: 'future' });
  await waitFor(async () => (await Alice.messages(chatId)).filter((m) => m.type !== 'hello').length === 5, 3000);
  const ms = (await Alice.messages(chatId)).filter((m) => m.type !== 'hello');
  assert.deepEqual(ms.map((m) => [m.type, m.shown, m.placeholder || null]),
    [['poll', true, 'newer-version'], ['receipt', false, null], ['text', false, null], ['meta', false, null], ['text', true, null]]);
  assert.equal(ms[4].text, 'with more');
  close();
});

test('with the server gone the device keeps its full history: messages and downloaded files (the one-failure rule)', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'one');
  await Alice.send(chatId, 'two');
  await Bob.sendFile(chatId, { data: new Uint8Array([7, 8, 9]), name: 'a.bin' });
  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 3000, 'file');
  const r = await Alice.downloadFile(chatId, msg.seq);
  assert.equal(r.status, 'complete');
  await waitFor(async () => (await texts(Alice, chatId)).length === 2, 3000, 'texts');
  const before = await texts(Alice, chatId);
  close();

  srv.down = true; // the server is gone: every connection fails
  const A = await newClient(srv.WebSocket, { storage: Alice.storage, fileStore: Alice.files_ });
  assert.ok(A.signedIn);
  assert.deepEqual(A.listChats().map((c) => c.id), [chatId]);
  assert.deepEqual(await texts(A, chatId), before);
  assert.deepEqual([...await A.readFile(r.key)], [7, 8, 9]);
  await waitFor(() => A.boxes.status(srv.url) === 'waiting', 3000, 'the server cannot be reached');
  assert.deepEqual(await texts(A, chatId), before, 'nothing lost while it cannot be reached');
});

test('sign out erases local data; signing in again restores everything from the server', async () => {
  const { srv, people: { Alice, Bob }, close } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'remember');
  await waitFor(async () => (await texts(Alice, chatId)).includes('remember'));
  const key = Alice.accountKeyText();
  await Alice.signOut();
  assert.equal(Alice.signedIn, false);
  assert.equal(await Alice.storage.kvGet('account'), undefined);
  await Alice.signIn(key);
  await waitFor(async () => (await texts(Alice, chatId)).includes('remember'), 3000);
  close();
});

test('messages that came while the app was closed or offline count as unread; a new device\'s history does not', async () => {
  const { srv, invite, people: { Bob }, close } = await world(['Bob']);
  const timing = { backoffMin: 5, backoffMax: 20 };
  const { WebSocket, gate } = gatedWebSocket(srv);
  const Alice = await newClient(WebSocket, { timing });
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const unread = (c) => c.getChat(chatId).unread;
  const has = (c, t) => waitFor(async () => (await texts(c, chatId)).includes(t), 5000, t);
  await Bob.send(chatId, 'live');
  await has(Alice, 'live');
  assert.equal(unread(Alice), 1, 'while connected');

  // offline for a while: the count goes on from where it was
  gate.down = true;
  Alice.pause();
  await Bob.send(chatId, 'offline 1');
  await Bob.send(chatId, 'offline 2');
  gate.down = false;
  await has(Alice, 'offline 2');
  assert.equal(unread(Alice), 3, 'after a reconnect');
  await Alice.markRead(chatId);

  // the app closed and started again on the same data
  const key = Alice.accountKeyText();
  const { storage, files_: fileStore } = Alice;
  Alice.close();
  await Bob.send(chatId, 'closed 1');
  await Bob.send(chatId, 'closed 2');
  const again = await newClient(WebSocket, { storage, fileStore, timing });
  await has(again, 'closed 2');
  assert.equal(unread(again), 2, 'after a restart');

  // a message of one's own from this device says nothing about the others
  gate.down = true;
  again.pause();
  await Bob.send(chatId, 'before mine');
  await again.send(chatId, 'queued here');
  gate.down = false;
  await waitFor(async () => (await again.messages(chatId)).some((m) => m.text === 'queued here' && !m.pending));
  assert.equal(unread(again), 3, 'a queued message of this device does not clear the count');

  // a new device: the history is not news, what comes later is
  const phone = await newClient(srv.WebSocket);
  await phone.signIn(key);
  await has(phone, 'queued here');
  assert.equal(unread(phone), 0, 'the history on a new device');
  await Bob.send(chatId, 'news');
  await has(phone, 'news');
  await has(again, 'news');
  assert.equal(unread(phone), 1);
  // an answer from the phone: what came before it was read there
  await phone.markRead(chatId);
  await phone.send(chatId, 'from the phone');
  await has(again, 'from the phone');
  assert.equal(unread(again), 0, 'answered on another device');
  close();
});

// ---- first requests and reconnects -------------------------------------

/** Counts the connections a client opened (each `hi`). */
function countOpens(client) {
  const n = { opens: 0 };
  client.on('status', (st) => { if (st.status === 'open') n.opens++; });
  return n;
}

test('after newContact and dropped connections, every first request is accepted', async () => {
  const w = await world(['Alice']);
  const alice = w.people.Alice;
  const n = countOpens(alice);
  const { chatId } = await alice.newContact({ title: 'Bob' });
  for (let i = 1; i <= 3; i++) {
    w.srv.dropAll();
    await waitFor(() => n.opens >= i, 15000, 'reconnect ' + i);
  }
  await alice.send(chatId, 'still here');
  await waitFor(async () => (await alice.messages(chatId)).some((m) => m.text === 'still here' && !m.pending), 5000, 'sent');
  assert.deepEqual(w.srv.refusals, []);
});

test('a connection lost before the creating put is stored: the first request is still accepted', async () => {
  const w = await world(['Alice']);
  const alice = w.people.Alice;
  let dropped = false;
  w.srv.hooks.beforeRequest = (conn, h) => {
    // lose the connection instead of storing the new chat's first record
    if (!dropped && h.t === 'put' && h.invite !== undefined) {
      dropped = true;
      w.srv._close(conn, 1006);
      return 'drop';
    }
  };
  const { chatId } = await alice.newContact({ title: 'Bob' });
  await waitFor(() => dropped, 3000, 'dropped');
  await waitFor(() => alice.boxes.existing.has(alice.chats.get(chatId).keys.idText), 15000, 'chat box created');
  assert.deepEqual(w.srv.refusals, []);
});

test('a box refused as first request is not tried first again', async () => {
  const w = await world(['Alice', 'Bob']);
  const { Alice: alice, Bob: bob } = w.people;
  const chatId = await connect(alice, bob, 'Bob', 'Alice');
  const n = countOpens(alice);
  const chatBox = alice.chats.get(chatId).keys.idText;
  const accountBox = alice.account.box.idText;
  // the account box is refused once: the next box is the chat, which is gone
  w.srv.deleteBox(chatBox);
  alice.boxes.doubtful.add(accountBox);
  for (let i = 1; i <= 4; i++) {
    w.srv.dropAll();
    await waitFor(() => n.opens >= i || alice.boxes.status(w.srv.url) === 'refused', 20000, 'reconnect ' + i);
    if (alice.boxes.status(w.srv.url) === 'refused') break;
  }
  assert.ok(w.srv.refusals.filter((h) => h.box === chatBox).length <= 1, JSON.stringify(w.srv.refusals));
});
