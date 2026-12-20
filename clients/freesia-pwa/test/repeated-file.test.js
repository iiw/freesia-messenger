// A file message that repeats the file id and the hash of another one and
// lies about the rest: the good copy on this device must survive it.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, connect, waitFor, closeAllClients } from './helpers.js';
import { random } from '../js/crypto.js';
import { fileKey } from '../js/files.js';

afterEach(closeAllClients);

const fileMsgs = async (c, chatId) => (await c.messages(chatId)).filter((m) => m.type === 'file' && !m.pending);

/** Alice has sent a file to Mallory, who then deleted it from the server: Alice's copy is the only one. */
async function onlyCopy() {
  const { srv, people: { Alice, Mallory } } = await world(['Alice', 'Mallory']);
  const chat = await connect(Alice, Mallory, 'Mallory', 'Alice');
  await Alice.sendFile(chat, { data: random(1500000), name: 'photo.jpg', mime: 'image/jpeg' });
  const msg = await waitFor(async () => (await fileMsgs(Alice, chat))[0]);
  await waitFor(async () => (await fileMsgs(Mallory, chat))[0]);
  await Mallory.deleteServerFiles(chat);
  const { download, ...file } = msg.file;
  const intact = async (what) => {
    assert.equal(await Alice.files_.size(fileKey(file)), file.size, what);
    assert.equal((await Alice.downloadFile(chat, msg.seq)).status, 'complete', what);
  };
  return { srv, Alice, Mallory, chat, file, intact };
}

async function repeat(Mallory, Alice, chatId, body) {
  const n = (await fileMsgs(Alice, chatId)).length;
  await Mallory.chats.enqueue(Mallory.chats.get(chatId), 'file', body);
  await waitFor(async () => (await fileMsgs(Alice, chatId)).length === n + 1);
  return (await fileMsgs(Alice, chatId)).at(-1);
}

/** A group of Mallory's that Alice joined. */
async function groupOf(Mallory, Alice, chat) {
  const { chatId } = await Mallory.createGroup('G');
  await Mallory.inviteToGroup(chatId, chat);
  const inv = await waitFor(async () => (await Alice.pendingInvitations())[0]);
  await Alice.acceptInvitation(inv.id);
  return chatId;
}

for (const delta of [1, -1]) {
  test(`a message with the same file and another size (${delta}): opening it keeps the good copy`, async () => {
    const { Alice, Mallory, chat, file, intact } = await onlyCopy();
    const bad = await repeat(Mallory, Alice, chat, { ...file, size: file.size + delta });
    assert.equal((await Alice.downloadFile(chat, bad.seq)).status, 'damaged');
    await intact('after the lying message');
  });
}

test('the same from another chat, downloaded automatically', async () => {
  const { Alice, Mallory, chat, file, intact } = await onlyCopy();
  const g = await groupOf(Mallory, Alice, chat);
  Alice.setAutoDownload(true);
  await repeat(Mallory, Alice, g, { ...file, size: 1, first: 1, last: 1, skip: [] });
  await waitFor(async () => (await fileMsgs(Alice, g))[0].file.download?.status === 'damaged', 5000, 'the automatic download');
  await intact('after the automatic download');
});

test('a read error while the good copy is checked does not delete it', async () => {
  const { Alice, Mallory, chat, file, intact } = await onlyCopy();
  const bad = await repeat(Mallory, Alice, chat, { ...file, size: file.size + 1 });
  const { read } = Alice.files_;
  Alice.files_.read = async () => { throw new Error('read error'); };
  await assert.rejects(Alice.downloadFile(chat, bad.seq), /read error/);
  Alice.files_.read = read;
  await intact('after the read error');
});

test('freeing space keeps a file that messages disagree about', async () => {
  for (const same of [true, false]) {
    const { Alice, Mallory, chat, file, intact } = await onlyCopy();
    // a file that the server holds: its range makes the lie look true
    await Mallory.sendFile(chat, { data: random(10), name: 'x' });
    const held = (await waitFor(async () => {
      const list = await fileMsgs(Alice, chat);
      return list.length === 2 && list[1];
    })).file;
    await repeat(Mallory, Alice, chat, { ...file, first: held.first, last: held.last, skip: [], size: same ? file.size : file.size + 1 });
    assert.equal(await Alice.freeFileSpace(chat), 1, 'one file is kept');
    await intact(`the same size: ${same}`);
  }
});

test('freeing the space of one chat keeps a file that another chat names', async () => {
  const { Alice, Mallory, chat, file, intact } = await onlyCopy();
  const g = await groupOf(Mallory, Alice, chat);
  await Mallory.sendFile(g, { data: random(10), name: 'x' });
  const held = (await waitFor(async () => (await fileMsgs(Alice, g))[0])).file;
  await repeat(Mallory, Alice, g, { ...file, first: held.first, last: held.last, skip: [] });
  await Alice.freeFileSpace(g);
  await intact('the chat alone');
  await Alice.freeAllFileSpace();
  await intact('all chats');
});

test('a download goes on only from the parts of the same message', async () => {
  const { srv, people: { Alice, Mallory } } = await world(['Alice', 'Mallory'], { timing: { backoffMin: 5, backoffMax: 20 } });
  const chat = await connect(Alice, Mallory, 'Mallory', 'Alice');
  await Mallory.sendFile(chat, { data: random(2500000), name: 'film.bin' });
  const msg = await waitFor(async () => (await fileMsgs(Alice, chat))[0]);
  const { download, ...file } = msg.file;
  // another message of the same file left a part and went on past the others
  await Alice.storage.transferPut({ fileId: 'down/' + fileKey(file).slice(5), chatId: chat, dir: 'down', after: file.last, lens: [1000000, null, null], total: 3, from: chat + '/99' });
  await Alice.files_.write(fileKey(file), 0, new Uint8Array(1000000));
  assert.equal((await Alice.downloadFile(chat, msg.seq)).status, 'complete');
  assert.ok(srv);
});
