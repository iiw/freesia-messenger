// Sending files when things go wrong (plan section 8 "Files", draft
// "Sending a File"): a connection lost or a client restarted in the middle
// of a file, two files sent at once into one chat, and the invite quota
// used up in the middle of a file. The receiver always ends with the
// sender's bytes, or with no file message at all.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, connect, newClient, waitFor, texts, closeAllClients, copyStorage, killAfter } from './helpers.js';
import { H, open, seal } from '../js/crypto.js';
import { b64u, unb64u } from '../js/json.js';
import { MemoryFileStore, PART_SIZE, fileKey, filePart, parseFilePart } from '../js/files.js';

afterEach(closeAllClients);

const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };

function bytes(size, salt) {
  const d = new Uint8Array(size);
  for (let i = 0; i < size; i++) d[i] = (i * 131 + salt * 7 + (i >> 13)) & 255;
  return d;
}

async function fileMessages(c, chatId, n) {
  let got;
  await waitFor(async () => (got = (await c.messages(chatId)).filter((m) => m.type === 'file' && !m.pending)).length >= n,
    10000, `${n} file messages`);
  return got;
}

/** Downloads a file message and checks it against the bytes sent. */
async function receivedIntact(c, chatId, msg, data) {
  assert.equal(msg.file.size, data.length);
  assert.equal(msg.file.hash, b64u(H(data, 32)), 'the message carries the hash of the bytes sent');
  const r = await c.downloadFile(chatId, msg.seq);
  assert.equal(r.status, 'complete');
  const back = await c.readFile(r.key);
  assert.equal(b64u(H(back, 32)), b64u(H(data, 32)), 'the received bytes hash as the sent ones');
  assert.ok(Buffer.from(back).equals(Buffer.from(data)));
}

/** The part numbers of a file stored in the files box, in seq order. */
function storedParts(srv, filesKeys, fileIdText) {
  return srv.boxes.get(filesKeys.idText).records.map((r) => parseFilePart(open(filesKeys, r.bytes)))
    .filter((p) => p && b64u(p.fileId) === fileIdText).map((p) => p.number);
}

test('a connection lost in the middle of a file: the part is sent again and the file arrives whole', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Bob.chats.get(chatId).filesKeys;
  const data = bytes(2 * PART_SIZE + 777, 1);
  let puts = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    // the second part is lost with the connection, before the server stores it
    if (h.t === 'put' && h.box === fk.idText && ++puts === 2) { srv.dropAll(); return 'drop'; }
  };
  const { fileId } = await Bob.sendFile(chatId, { data, name: 'lost.bin' });
  assert.equal(await Bob.files.uploaded(fileId), 'done');
  assert.ok(puts >= 4, 'the lost part was sent again');
  assert.deepEqual(storedParts(srv, fk, fileId), [0, 1, 2], 'each part stored once');
  const [msg] = await fileMessages(Alice, chatId, 1);
  assert.deepEqual(msg.file.skip, []);
  await receivedIntact(Alice, chatId, msg, data);
});

test('a client restarted in the middle of a file goes on from the parts it sent', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Bob.chats.get(chatId).filesKeys;
  const data = bytes(3 * PART_SIZE + 4242, 2);
  let puts = 0;
  let held = false;
  srv.hooks.beforeRequest = (conn, h) => {
    // the third part is never answered: the app is closed while it waits
    if (h.t === 'put' && h.box === fk.idText && ++puts === 3) { held = true; return 'drop'; }
  };
  const { fileId } = await Bob.sendFile(chatId, { data, name: 'restart.bin' });
  await waitFor(() => held, 5000, 'the third part is sent');
  Bob.close();
  // what the app had stored when it was closed: two parts acknowledged
  const kept = await Bob.storage.transferGet(fileId);
  assert.deepEqual(kept.parts.map((p) => p.part), [0, 1]);
  srv.hooks.beforeRequest = null;
  assert.deepEqual(storedParts(srv, fk, fileId), [0, 1]);
  const Bob2 = await newClient(srv.WebSocket, { storage: Bob.storage, fileStore: Bob.files_, ...FAST });
  assert.ok(Bob2.signedIn);
  await waitFor(async () => await Bob2.files.uploaded(fileId) === 'done' && !(await Bob2.storage.transferGet(fileId)), 5000, 'the upload ends');
  // parts 0 and 1 were not sent again
  assert.deepEqual(storedParts(srv, fk, fileId), [0, 1, 2, 3]);
  const [msg] = await fileMessages(Alice, chatId, 1);
  assert.equal(msg.file.last - msg.file.first, 3);
  assert.deepEqual(msg.file.skip, []);
  await receivedIntact(Alice, chatId, msg, data);
  // the sender keeps its own copy under the final name, and nothing else
  assert.deepEqual((await Bob2.files_.keys()).filter((k) => k.includes(fileId)), [fileKey(msg.file)]);
});

test('two files sent at once into one chat both arrive intact', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Bob.chats.get(chatId).filesKeys;
  const a = bytes(2 * PART_SIZE + 100, 3);
  const b = bytes(3 * PART_SIZE + 5, 4);
  const [{ fileId: ia }, { fileId: ib }] = await Promise.all([
    Bob.sendFile(chatId, { data: a, name: 'a.bin' }),
    Bob.sendFile(chatId, { data: b, name: 'b.bin' }),
  ]);
  assert.deepEqual(await Promise.all([Bob.files.uploaded(ia), Bob.files.uploaded(ib)]), ['done', 'done']);
  const msgs = await fileMessages(Alice, chatId, 2);
  const ma = msgs.find((m) => m.file.file === ia);
  const mb = msgs.find((m) => m.file.file === ib);
  // the uploads ran at the same time: their parts are mixed in the files box
  assert.ok(ma.file.first < mb.file.last && mb.file.first < ma.file.last, 'the parts interleave');
  const seqOf = new Map(srv.boxes.get(fk.idText).records.map((r) => [r.seq, parseFilePart(open(fk, r.bytes))]));
  for (const m of [ma, mb]) {
    // the skip list names exactly the other file's records in between
    const between = [];
    for (let s = m.file.first + 1; s < m.file.last; s++) if (b64u(seqOf.get(s).fileId) !== m.file.file) between.push(s);
    assert.deepEqual(m.file.skip, between);
    assert.ok(between.length > 0);
  }
  await receivedIntact(Alice, chatId, ma, a);
  await receivedIntact(Alice, chatId, mb, b);
});

test('the invite quota used up in the middle of a file: the upload waits, no file message, then it completes', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Bob.chats.get(chatId).filesKeys;
  const data = bytes(2 * PART_SIZE + 31, 5);
  let full = true;
  let refused = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    // the quota of the chat creator's code is used up after the first part
    if (full && h.t === 'put' && h.box === fk.idText && srv.boxes.get(h.box).head >= 2) {
      refused++;
      srv._sendText(conn, { t: 'err', n: h.n, code: 'limit' });
      return 'drop';
    }
  };
  const warnings = [];
  Bob.on('warning', (w) => warnings.push(w));
  const { fileId } = await Bob.sendFile(chatId, { data, name: 'quota.bin' });
  assert.equal(await Bob.files.uploaded(fileId), 'waiting');
  assert.equal(refused, 1);
  // the user is told, and sees the file as waiting, one part of three sent
  assert.deepEqual(warnings.map((w) => [w.code, w.fileId]), [['upload-waiting', fileId]]);
  const [up] = await Bob.files.uploads(chatId);
  assert.deepEqual([up.id, up.pending, up.waiting, up.failed, up.upload], [fileId, true, true, false, { done: 1, total: 3 }]);
  // nothing shows a file at Alice: a text sent after the stall arrives, the file message does not
  await Bob.send(chatId, 'after the stall');
  await waitFor(async () => (await texts(Alice, chatId)).includes('after the stall'), 5000, 'the text');
  assert.deepEqual((await Alice.messages(chatId)).filter((m) => m.type === 'file'), []);
  assert.deepEqual((await Bob.messages(chatId)).filter((m) => m.type === 'file' && !m.pending), [], 'not stored as sent');
  // the owner frees space; after reconnecting the upload goes on
  full = false;
  Bob.pause();
  await waitFor(async () => await Bob.files.uploaded(fileId) === 'done' && !(await Bob.storage.transferGet(fileId)), 5000, 'the upload ends');
  assert.deepEqual(storedParts(srv, fk, fileId), [0, 1, 2]);
  const [msg] = await fileMessages(Alice, chatId, 1);
  await receivedIntact(Alice, chatId, msg, data);
});

test('a message with the file id of another one does not change that one\'s file on this device', async () => {
  const { people: { Alice, Bob, Mallory } } = await world(['Alice', 'Bob', 'Mallory']);
  const g = (await Alice.createGroup('G')).chatId;
  for (const p of [Bob, Mallory]) await p.addContact({ keyText: Alice.groupKeyText(g) });
  const real = bytes(5000, 1), forged = bytes(5000, 2);
  await Alice.sendFile(g, { data: real, name: 'contract.pdf' });
  const [m] = await fileMessages(Bob, g, 1);
  const { key } = await Bob.downloadFile(g, m.seq);
  // Mallory's client, changed, writes another file under the same id
  const rt = Mallory.chats.get(g);
  const put = await Mallory.boxes.put({ keys: rt.filesKeys, server: rt.rec.server },
    seal(rt.filesKeys, filePart(unb64u(m.file.file, 16), 0, forged)));
  await Mallory.chats.sendFileMessage(g, { file: m.file.file, name: 'x', mime: '', size: forged.length, first: put.seq, last: put.seq,
    skip: [], hash: b64u(H(forged, 32)) });
  const other = (await fileMessages(Bob, g, 2)).find((x) => x.seq !== m.seq);
  const got = await Bob.downloadFile(g, other.seq);
  assert.equal(got.status, 'complete');
  assert.deepEqual(await Bob.readFile(got.key), forged);
  assert.deepEqual(await Bob.readFile(key), real, 'the first message keeps its file');
  // and again, whichever is asked for last
  assert.equal((await Bob.downloadFile(g, m.seq)).key, key);
  assert.deepEqual(await Bob.readFile(key), real);
  // freeing the space takes both
  await Bob.freeFileSpace(g);
  assert.deepEqual(await Bob.files_.keys(), []);
});

test('a copy named as before version 104 is still found, and freed', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const data = bytes(5000, 1);
  const { fileId } = await Bob.sendFile(chatId, { data, name: 'old.bin' });
  const [m] = await fileMessages(Bob, chatId, 1);
  await Bob.files.uploaded(fileId);
  await Bob.files_.delete(fileKey(m.file));
  await Bob.files_.write('file/' + fileId, 0, data);
  const gets = Bob.boxes.get.bind(Bob.boxes);
  Bob.boxes.get = () => assert.fail('nothing is downloaded');
  assert.deepEqual(await Bob.downloadFile(chatId, m.seq), { status: 'complete', size: data.length, key: 'file/' + fileId });
  Bob.boxes.get = gets;
  await Bob.freeFileSpace(chatId);
  assert.deepEqual(await Bob.files_.keys(), []);
});

test('killed at any write of an upload, the app sends the file once after a restart', async () => {
  for (let n = 0; ; n++) {
    assert.ok(n < 40, 'the upload ends');
    const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
    const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
    await waitFor(async () => (await Bob.storage.outboxAll()).length === 0);
    const data = bytes(PART_SIZE + 10, 5);
    const kill = killAfter(Bob.storage, n);
    const ended = await Promise.race([
      Bob.sendFile(chatId, { data, name: 'once.bin' }).then(({ fileId }) => Bob.files.uploaded(fileId))
        .then(() => waitFor(async () => kill.writes > n || !(await Bob.storage.outboxAll()).length)).then(() => kill.writes <= n),
      waitFor(() => kill.writes > n).then(() => new Promise((r) => setTimeout(r, 10))).then(() => false),
    ]);
    Bob.close();
    const store = new MemoryFileStore();
    store.files = new Map(Bob.files_.files);
    const again = await newClient(srv.WebSocket, { storage: copyStorage(Bob.storage), fileStore: store, ...FAST });
    if (n === 0) {
      // nothing was written about it yet: the file was never sent, and its copy goes
      await waitFor(async () => (await store.keys()).length === 0, 3000, 'the copy is deleted');
    } else {
      const [m] = await fileMessages(Alice, chatId, 1);
      await receivedIntact(Alice, chatId, m, data);
      await waitFor(async () => (await again.messages(chatId)).every((x) => !x.pending), 3000, `nothing waits after ${n} writes`);
      await again.files.resume();
      assert.equal((await fileMessages(Alice, chatId, 1)).length, 1, `sent once after ${n} writes`);
      assert.deepEqual((await store.keys()).filter((k) => k.startsWith('out/')), []);
    }
    closeAllClients();
    if (ended) return;
  }
});

test('a device with room for one copy of a file only sends it all the same', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const write = Bob.files_.write.bind(Bob.files_);
  Bob.files_.write = async (key, at, b) => {
    if (key.startsWith('file/') && at > 0) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    return write(key, at, b);
  };
  const data = bytes(PART_SIZE + 10, 5);
  await Bob.sendFile(chatId, { data, name: 'big.bin' });
  const [m] = await fileMessages(Alice, chatId, 1);
  await receivedIntact(Alice, chatId, m, data);
  await waitFor(async () => (await Bob.files_.keys()).length === 0, 3000, 'no half copy is left');
});

test('a file whose copy the browser cleared before it was sent fails', async () => {
  const { srv, people: { Alice, Bob } } = await world(['Alice', 'Bob'], FAST);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  srv.hooks.beforeRequest = (conn, h) => (h.t === 'put' ? 'drop' : undefined);
  const { fileId } = await Bob.sendFile(chatId, { data: bytes(100, 1), name: 'gone.bin' });
  Bob.close();
  srv.hooks.beforeRequest = null;
  const again = await newClient(srv.WebSocket, { storage: Bob.storage, ...FAST });
  await waitFor(async () => (await again.storage.transferGet(fileId))?.state === 'failed');
  assert.ok((await again.messages(chatId)).find((x) => x.id === fileId).failed);
});
