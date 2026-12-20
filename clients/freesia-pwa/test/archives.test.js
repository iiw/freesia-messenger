// Archives (plan 3.8): export, import, attaching to a chat, and that
// nothing of an archive reaches a server.

import { fileKey } from '../js/files.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { newClient, waitFor, texts, closeAllClients, world, connect } from './helpers.js';
import { parseHistory, historyFileName, MAX_HISTORY } from '../js/archives.js';
import { writeZip, readZip, entryBlob } from '../js/zip.js';

afterEach(closeAllClients);

/** How many records the fake server has stored, in every box. */
function serverRecords(srv) {
  let n = 0;
  for (const box of srv.boxes.values()) n += box.head;
  return n;
}

test('a chat exported and imported on another account: its messages, read only, in order', async () => {
  const { people: { Alice, Bob, Carol } } = await world(['Alice', 'Bob', 'Carol']);
  const chatId = await connect(Alice, Bob, 'Bobby', 'Al');
  await Alice.send(chatId, 'one');
  await Bob.send(chatId, 'two');
  await Alice.send(chatId, 'three');
  await waitFor(async () => (await texts(Alice, chatId)).length === 3);
  const { name, text } = await Alice.exportChat(chatId);
  assert.equal(name, 'Bobby history.json');
  const file = JSON.parse(text);
  assert.equal(file.format, 'freesia-history');
  assert.equal(file.version, 1);
  assert.equal(file.title, 'Bobby');
  assert.equal(file.kind, 'direct');
  const shown = file.messages.filter((m) => m.type === 'text');
  assert.deepEqual(shown.map((m) => [m.text, m.author, !!m.own]), [['one', 'Alice', true], ['two', 'Bob', false], ['three', 'Alice', true]]);
  assert.ok(file.messages.some((m) => m.type === 'hello' && m.name === 'Bob'), 'the arrivals are in the file');
  assert.ok(shown.every((m) => m.confirmed === undefined), 'a direct chat has no confirmation');

  const a = await Carol.importHistory(text);
  assert.equal(a.title, 'Bobby');
  assert.equal(a.count, file.messages.length);
  assert.deepEqual((await Carol.listArchives()).map((x) => x.id), [a.id]);
  const msgs = await Carol.archiveMessages(a.id, { limit: 1000 });
  assert.deepEqual(msgs.filter((m) => m.type === 'text').map((m) => [m.text, m.own, m.author.name ?? null]),
    [['one', true, null], ['two', false, 'Bob'], ['three', true, null]]);
  assert.ok(msgs.every((m) => m.archived && m.seq === null && m.from === null), 'nothing of a chat that could be written to');
  // in pages from the end, as a chat
  const last = await Carol.archiveMessages(a.id, { limit: 2 });
  assert.equal(last.length, 2);
  assert.equal(last[1].text, 'three');
  const before = await Carol.archiveMessages(a.id, { before: last[0].n, limit: 100 });
  assert.equal(before.length, msgs.length - 2);
  assert.equal(Carol.listChats().length, 0, 'an archive is not a chat');
});

test('a group export carries names and confirmation; a forgery keeps its warning', async () => {
  const { people: { Alice, Bob, Carol } } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const { chatId: g } = await Alice.createGroup('Garden');
  await Alice.inviteToGroup(g, ab);
  const inv = await waitFor(async () => (await Bob.pendingInvitations())[0], 3000, 'invitation');
  await Bob.acceptInvitation(inv.id);
  await Bob.send(g, 'hi all');
  await waitFor(async () => (await texts(Alice, g)).includes('hi all'));
  const file = JSON.parse((await Alice.exportChat(g)).text);
  assert.equal(file.kind, 'group');
  const m = file.messages.find((x) => x.text === 'hi all');
  assert.equal(m.author, 'Bob');
  assert.equal(m.confirmed, true);
  const a = await Carol.importHistory(JSON.stringify(file));
  const shown = (await Carol.archiveMessages(a.id)).find((x) => x.text === 'hi all');
  assert.equal(shown.author.status, 'member');
  assert.equal(shown.author.confirmed, true);

  file.messages.push({ seq: 999, ts: 1, server_ts: 1, author: 'Mallory', type: 'text', text: 'trust me', warning: 'forgery' });
  file.messages.push({ seq: 1000, ts: 1, server_ts: 1, author: 'X', type: 'text', text: 'odd', warning: 'some-new-code' });
  const b = await Carol.importHistory(JSON.stringify(file));
  const all = await Carol.archiveMessages(b.id, { limit: 1000 });
  assert.equal(all.find((x) => x.text === 'trust me').warning, 'forgery');
  assert.equal(all.find((x) => x.text === 'trust me').author.confirmed, false);
  assert.equal(all.find((x) => x.text === 'odd').warning, 'other', 'an unknown warning is still a warning');
});

test('a file that is not a history of this version is refused; bad messages are skipped', () => {
  assert.throws(() => parseHistory('not json'), { code: 'format' });
  assert.throws(() => parseHistory('[]'), { code: 'format' });
  assert.throws(() => parseHistory(JSON.stringify({ format: 'freesia-cli-history', version: 1, messages: [] })), { code: 'format' });
  assert.throws(() => parseHistory(JSON.stringify({ format: 'freesia-history', version: 2, messages: [] })), { code: 'version' });
  assert.throws(() => parseHistory(JSON.stringify({ format: 'freesia-history', version: 1, messages: {} })), { code: 'format' });
  assert.throws(() => parseHistory('x'.repeat(MAX_HISTORY + 1)), { code: 'toolarge' });
  const h = parseHistory(JSON.stringify({
    format: 'freesia-history', version: 1, exported: 5, title: 'T', kind: 'group', future: { x: 1 },
    messages: [
      { seq: 2, ts: 2, server_ts: 2, author: 'B', type: 'text', text: 'second', extra: true },
      { seq: 1, ts: 1, server_ts: 1, author: 'A', type: 'text', text: 'first' },
      { seq: -1, ts: 1, server_ts: 1, type: 'text', text: 'negative' },
      { seq: 3, ts: 1.5, server_ts: 1, type: 'text', text: 'fraction' },
      { seq: 4, ts: 1, server_ts: 1, type: 'text', text: 5 },
      { seq: 5, ts: 1, server_ts: 1, type: 'file', file: { name: 'a.txt', size: 'big' } },
      { seq: 6, ts: 1, server_ts: 1, type: 'file', file: { name: 'b.txt', mime: 'text/plain', size: 3 } },
      { seq: 7, ts: 1, server_ts: 1, type: 'reaction' },
      { seq: 8, ts: 8.64e15 + 1, server_ts: 1, type: 'text', text: 'past the last date' },
      'junk',
    ],
  }));
  assert.equal(h.kind, 'group');
  assert.deepEqual(h.messages.map((m) => m.seq), [1, 2, 6, 7], 'in seq order; broken ones left out, unknown types kept');
  assert.deepEqual(h.messages[2].file, { name: 'b.txt', mime: 'text/plain', size: 3 });
  assert.equal(parseHistory(JSON.stringify({ format: 'freesia-history', version: 1, exported: 9e15, messages: [] })).exported, 0,
    'a time past the last date reads as unknown');
});

test('the export file name keeps what file systems take', () => {
  assert.equal(historyFileName('Bob'), 'Bob history.json');
  assert.equal(historyFileName('a/b:c*?"<>|\\'), 'abc history.json');
  assert.equal(historyFileName('...'), 'chat history.json');
  assert.equal(historyFileName(''), 'chat history.json');
});

test('an archive attached to a chat: one per chat, moved between chats, detached and deleted; never on a server', async () => {
  const { srv, people: { Alice, Bob, Carol } } = await world(['Alice', 'Bob', 'Carol']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const ac = await connect(Alice, Carol, 'Carol', 'Alice');
  await Bob.send(ab, 'a secret word: periwinkle');
  await waitFor(async () => (await texts(Alice, ab)).length === 1);
  const text = (await Alice.exportChat(ab)).text;
  const stored = serverRecords(srv);
  const changed = [];
  Alice.on('messages-changed', ({ chatId }) => changed.push(chatId));
  const a1 = await Alice.importHistory(text);
  const a2 = await Alice.importHistory(text);
  assert.equal(await Alice.chatArchive(ac), null);
  await Alice.attachArchive(ac, a1.id);
  assert.equal((await Alice.chatArchive(ac)).id, a1.id);
  assert.deepEqual(changed, [ac], 'the chat shows it at once');
  await Alice.attachArchive(ac, a2.id);
  assert.equal((await Alice.chatArchive(ac)).id, a2.id, 'one archive per chat');
  assert.equal((await Alice.listArchives()).find((x) => x.id === a1.id).attachedTo, null);
  await Alice.attachArchive(ab, a2.id);
  assert.equal(await Alice.chatArchive(ac), null, 'an archive goes on above one chat at most');
  assert.equal((await Alice.chatArchive(ab)).id, a2.id);
  await Alice.detachArchive(ab);
  assert.equal(await Alice.chatArchive(ab), null);
  await Alice.attachArchive(ab, a1.id);
  await Alice.deleteArchive(a1.id);
  assert.equal(await Alice.chatArchive(ab), null);
  assert.deepEqual((await Alice.listArchives()).map((x) => x.id), [a2.id]);
  await assert.rejects(Alice.archiveMessages(a1.id), { code: 'noarchive' });
  // none of this wrote anything to a server
  assert.equal(serverRecords(srv), stored);
  // nor in the blob: another device of Alice has no archives
  const Alice2 = await newClient(srv.WebSocket);
  await Alice2.signIn(Alice.accountKeyText());
  assert.deepEqual(await Alice2.listArchives(), []);
});

test('the old chat after a replacement can go on above the new one', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const old = await connect(Alice, Bob, 'Bob', 'Alice');
  await Alice.send(old, 'before the leak');
  await waitFor(async () => (await texts(Bob, old)).length === 1);
  const { chatId: fresh, keyText } = await Alice.newContact({ title: 'Bob', replaces: old });
  const info = Bob.inspectKey(keyText);
  assert.equal(info.replaces.chatId, old);
  const res = await Bob.addContact({ keyText, acceptReplace: true });
  assert.equal(res.chatId, fresh);
  const a = await Bob.archiveChat(info.replaces.chatId);
  await Bob.attachArchive(fresh, a.id);
  const archived = await Bob.archiveMessages((await Bob.chatArchive(fresh)).id);
  assert.deepEqual(archived.filter((m) => m.type === 'text').map((m) => [m.text, m.author.name]), [['before the leak', 'Alice']]);
});

/** Bob sends a file; resolves its message on `to`'s device. */
async function sendFile(Bob, to, chatId, name, data) {
  const { fileId } = await Bob.sendFile(chatId, { data, name });
  assert.equal(await Bob.files.uploaded(fileId), 'done');
  let msg;
  await waitFor(async () => {
    msg = (await to.messages(chatId)).find((m) => m.type === 'file' && !m.pending && m.file.file === fileId);
    return !!msg;
  }, 5000, 'the file message');
  return msg;
}

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

test('an export with files is a ZIP of the files on this device; imported elsewhere, they come with it', async () => {
  const { people: { Alice, Bob, Carol } } = await world(['Alice', 'Bob', 'Carol']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const photo = new Uint8Array(2500000).map((_, i) => (i * 13) & 255); // three parts
  const got = await sendFile(Bob, Alice, chatId, 'photo.jpg', photo);
  const later = await sendFile(Bob, Alice, chatId, 'later.bin', new TextEncoder().encode('not downloaded'));
  assert.equal((await Alice.downloadFile(chatId, got.seq)).status, 'complete');
  assert.deepEqual(await Alice.exportSize(chatId), { files: 1, bytes: photo.length });
  // the sender has its own copy from the upload
  assert.deepEqual(await Bob.exportSize(chatId), { files: 2, bytes: photo.length + 14 });

  const plain = await Alice.exportChat(chatId);
  assert.ok(!JSON.parse(plain.text).messages.some((m) => m.file?.path), 'no path without files');
  const out = await Alice.exportChat(chatId, { files: true });
  assert.equal(out.name, 'Bob history.zip');
  const { entries } = await readZip(out.blob);
  assert.deepEqual(entries.map((e) => e.name), ['history.json', `files/${got.seq}-photo.jpg`]);
  const file = JSON.parse(await (await entryBlob(out.blob, entries[0])).text());
  const fm = file.messages.filter((m) => m.type === 'file');
  assert.deepEqual(fm.map((m) => [m.file.name, m.file.path]), [['photo.jpg', `files/${got.seq}-photo.jpg`], ['later.bin', undefined]]);

  const a = await Carol.importHistory(new File([out.blob], out.name));
  const msgs = (await Carol.archiveMessages(a.id, { limit: 1000 })).filter((m) => m.type === 'file');
  assert.equal(msgs.length, 2);
  assert.ok(msgs[0].file.key && !msgs[0].file.path, 'the file is in the archive, by its own key');
  assert.deepEqual(await Carol.readFile(msgs[0].file.key), photo);
  assert.equal(msgs[1].file.key, undefined, 'a file this device never had is not in the archive');
  assert.equal(later.file.name, msgs[1].file.name);
  // deleting the archive deletes its files
  await Carol.deleteArchive(a.id);
  assert.deepEqual((await Carol.files_.keys()).filter((k) => k.startsWith('archive/')), []);
});

test('a ZIP file is taken only from the entry its path names, with the size and CRC of the message', async () => {
  const { people: { Carol } } = await world(['Carol']);
  const enc = new TextEncoder();
  const file = (seq, name, size, path) => ({ seq, ts: seq, server_ts: seq, author: 'Bob', type: 'file', file: { name, mime: '', size, path } });
  const history = { format: 'freesia-history', version: 1, exported: 1, title: 'T', kind: 'direct', messages: [
    file(1, 'good', 4, 'files/good'), file(2, 'size', 5, 'files/size'), file(3, 'none', 4, 'files/none'),
    file(4, 'crc', 4, 'files/crc'), file(5, 'up', 4, '../../up'), file(6, 'twice', 4, 'files/twice'), file(7, 'nopath', 4),
  ] };
  const zip = await writeZip([
    { name: 'history.json', data: enc.encode(JSON.stringify(history)) },
    { name: 'files/good', data: enc.encode('good') },
    { name: 'files/size', data: enc.encode('size') },
    { name: 'files/crc', data: enc.encode('crcX') },
    { name: 'files/twice', data: enc.encode('one!') },
    { name: 'files/twice', data: enc.encode('two!') },
    { name: '../../up', data: enc.encode('up!!') },
  ]);
  // spoil the bytes of files/crc after its CRC was written
  const bytes = await bytesOf(zip);
  const at = bytes.findIndex((_, i) => bytes[i] === 0x63 && bytes[i + 1] === 0x72 && bytes[i + 2] === 0x63 && bytes[i + 3] === 0x58);
  bytes[at + 3] = 0x59;
  const a = await Carol.importHistory(new Blob([bytes]));
  const msgs = await Carol.archiveMessages(a.id);
  const has = Object.fromEntries(await Promise.all(msgs.map(async (m) => [m.file.name, m.file.key ? new TextDecoder().decode(await Carol.readFile(m.file.key)) : null])));
  // `path` is only looked up in the ZIP: "../../up" is the name of an entry, nothing more
  assert.deepEqual(has, { good: 'good', size: null, none: null, crc: null, up: 'up!!', twice: 'one!', nopath: null });
  assert.ok((await Carol.files_.keys()).every((k) => k.startsWith(`archive/${a.id}/`)));
  // no history.json, or not a history at all
  await assert.rejects(Carol.importHistory(await writeZip([{ name: 'other.json', data: enc.encode('{}') }])), { code: 'format' });
  await assert.rejects(Carol.importHistory(new Blob(['PK\x03\x04 broken'])), { code: 'format' });
  await assert.rejects(Carol.importHistory(new Blob(['not json'])), { code: 'format' });
});

test('a deleted chat becomes an archive with its files and leaves the chat list, on both sides', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'keep this');
  const got = await sendFile(Bob, Alice, chatId, 'a.txt', new TextEncoder().encode('file bytes'));
  assert.equal((await Alice.downloadFile(chatId, got.seq)).status, 'complete');
  const res = await Bob.deleteChat(chatId);
  assert.ok(res.archive, 'the one who deletes keeps the history');
  const mine = (await Bob.listArchives()).find((x) => x.id === res.archive);
  assert.equal(mine.deleted, true);
  assert.equal(mine.chat, chatId);
  assert.equal(Bob.getChat(chatId).archived, true);
  assert.equal(Bob.getChat(chatId).archive, res.archive);

  // the other side learns it from the server
  await waitFor(async () => (await Alice.listArchives()).length === 1, 5000, 'the archive on the other side');
  const [kept] = await Alice.listArchives();
  assert.equal(kept.title, 'Bob');
  await waitFor(() => Alice.getChat(chatId).archived, 3000, 'the chat is marked');
  const msgs = await Alice.archiveMessages(kept.id);
  assert.deepEqual(msgs.filter((m) => m.type === 'text').map((m) => m.text), ['keep this']);
  const f = msgs.find((m) => m.type === 'file');
  assert.equal(new TextDecoder().decode(await Alice.readFile(f.file.key)), 'file bytes');
  // the file moved: the chat's own copy is gone
  assert.equal(await Alice.files_.size(fileKey(got.file)), -1);
  // once only
  await Alice.archives.keepAllDeleted();
  assert.equal((await Alice.listArchives()).length, 1);
});

test('a chat deleted before this version is archived when the account loads; one with nothing shown gets none', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'old');
  await waitFor(async () => (await texts(Alice, chatId)).length === 1);
  const { chatId: empty } = await Alice.newContact({ title: 'Nobody' });
  for (const id of [chatId, empty]) {
    const rt = Alice.chats.get(id);
    rt.rec.state = 'deleted';
    await Alice.chats.save(rt);
  }
  await Alice.archives.keepAllDeleted();
  const list = await Alice.listArchives();
  assert.deepEqual(list.map((x) => x.chat), [chatId]);
  assert.equal(Alice.getChat(empty).archived, true);
  assert.equal(Alice.getChat(empty).archive, null);
});

test('an archive goes back above its chat when the chat comes back, unless another one is there', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const one = await Alice.importHistory(JSON.stringify({ format: 'freesia-history', version: 1, title: 'A', kind: 'direct', messages: [] }));
  const two = await Alice.importHistory(JSON.stringify({ format: 'freesia-history', version: 1, title: 'B', kind: 'direct', messages: [] }));
  await Alice.archives.chatBack(chatId, one.id);
  assert.equal((await Alice.chatArchive(chatId)).id, one.id);
  await Alice.archives.chatBack(chatId, two.id);
  assert.equal((await Alice.chatArchive(chatId)).id, one.id);
});

test('a ZIP entry serves only the first message that names it', async () => {
  const { people: { Carol } } = await world(['Carol']);
  const enc = new TextEncoder();
  const msg = (seq) => ({ seq, ts: seq, server_ts: seq, author: 'Bob', type: 'file', file: { name: 'same', mime: '', size: 4, path: 'files/same' } });
  const history = { format: 'freesia-history', version: 1, title: 'T', kind: 'direct', messages: [msg(1), msg(2), msg(3)] };
  const zip = await writeZip([{ name: 'history.json', data: enc.encode(JSON.stringify(history)) }, { name: 'files/same', data: enc.encode('data') }]);
  const a = await Carol.importHistory(zip);
  const msgs = await Carol.archiveMessages(a.id);
  assert.deepEqual(msgs.map((m) => !!m.file.key), [true, false, false]);
  assert.equal((await Carol.files_.keys()).length, 1);
});

test('deleting the archive of a deleted chat erases its messages too; a second keep makes no second archive', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.send(chatId, 'hello');
  await waitFor(async () => (await texts(Alice, chatId)).length === 1);
  const { archive } = await Alice.deleteChat(chatId);
  assert.ok(archive);
  // the app was closed after the archive was stored, before the chat record said so
  const rt = Alice.chats.get(chatId);
  delete rt.rec.archived;
  await Alice.chats.save(rt);
  await Alice.archives.keepAllDeleted();
  assert.equal((await Alice.listArchives()).length, 1);
  assert.equal(Alice.getChat(chatId).archive, archive);
  await Alice.deleteArchive(archive);
  assert.equal(Alice.getChat(chatId).archived, true);
  assert.equal(Alice.getChat(chatId).archive, null);
  assert.deepEqual(await texts(Alice, chatId), [], 'its messages went with it');
  assert.equal((await Alice.search('hello')).total, 0, 'search does not find them');
  assert.equal(Alice.getChat(chatId).preview, null);
  assert.deepEqual((await Alice.storage.msgAll(chatId)).map((m) => m.type), ['hello', 'hello'], 'only who joined is stored');
});

test('signing out while a deleted chat is being kept leaves nothing behind', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const got = await sendFile(Bob, Alice, chatId, 'a.bin', new Uint8Array(3000).fill(7));
  assert.equal((await Alice.downloadFile(chatId, got.seq)).status, 'complete');
  const rt = Alice.chats.get(chatId);
  rt.rec.state = 'deleted';
  await Alice.chats.save(rt);
  // hold the copy of the file until sign-out has begun
  let release;
  const held = new Promise((r) => { release = r; });
  const blob = Alice.files_.blob.bind(Alice.files_);
  Alice.files_.blob = async (k) => { await held; return blob(k); };
  const keeping = Alice.archives.keepDeleted(chatId).catch((e) => e);
  const out = Alice.signOut();
  release();
  await out;
  assert.equal((await keeping)?.code, 'closed');
  assert.deepEqual(await Alice.storage.archiveAll(), []);
  assert.deepEqual(await Alice.storage.chatAll(), []);
  assert.deepEqual(await Alice.files_.keys(), []);
});

test('signing out erases the archives', async () => {
  const { people: { Alice } } = await world(['Alice']);
  await Alice.importHistory(JSON.stringify({ format: 'freesia-history', version: 1, title: 'T', kind: 'direct', messages: [] }));
  assert.equal((await Alice.listArchives()).length, 1);
  await Alice.signOut();
  assert.deepEqual(await Alice.storage.archiveAll(), []);
});

test('a long file name in an export with files leaves the last part of its path at most 255 bytes', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const name = 'ä'.repeat(200) + '.pdf';
  await sendFile(Bob, Alice, chatId, name, new TextEncoder().encode('long name'));
  const out = await Bob.exportChat(chatId, { files: true }); // the sender has its copy
  const { entries } = await readZip(out.blob);
  const part = entries.map((e) => e.name).find((n) => n.startsWith('files/')).slice('files/'.length);
  assert.ok(new TextEncoder().encode(part).length <= 255, `${new TextEncoder().encode(part).length} bytes`);
  assert.ok(part.endsWith('.pdf'), part.slice(-8));
});
