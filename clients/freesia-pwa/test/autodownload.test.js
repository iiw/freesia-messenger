// Automatic downloads (js/autodownload.js): on and off, newest first,
// files whose space was freed, missing and damaged files, a full device,
// and a download the user starts while the same file downloads.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, closeAllClients, gatedWebSocket, copyStorage } from './helpers.js';
import { MemoryFileStore, fileKey, filePart } from '../js/files.js';
import { seal } from '../js/crypto.js';
import { b64u, unb64u } from '../js/json.js';
import { realClock } from '../js/wire.js';

afterEach(closeAllClients);

async function world(opts = {}) {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const { WebSocket, gate } = gatedWebSocket(srv);
  const Alice = await newClient(WebSocket, opts.alice || {});
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Bob = await newClient(srv.WebSocket);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const { chatId, keyText } = await Alice.newContact({ title: 'Bob', via: 'scan' });
  await Bob.addContact({ keyText, title: 'Alice', via: 'scan' });
  await waitFor(() => Alice.getChat(chatId).peerName !== null, 3000, 'hello arrives');
  return { srv, gate, Alice, Bob, chatId }; // gate.down = true: Alice cannot connect again
}

/** Bob sends files; resolves the messages of these files on `to`'s device, in order. */
async function sendFiles(Bob, to, chatId, names) {
  const ids = [];
  for (const name of names) {
    const { fileId } = await Bob.sendFile(chatId, { data: new TextEncoder().encode('bytes of ' + name), name });
    assert.equal(await Bob.files.uploaded(fileId), 'done');
    ids.push(fileId);
  }
  let msgs;
  await waitFor(async () => {
    const all = (await to.messages(chatId)).filter((m) => m.type === 'file' && !m.pending);
    msgs = ids.map((id) => all.find((m) => m.file.file === id));
    return msgs.every(Boolean);
  }, 5000, 'file messages');
  return msgs;
}

/** Counts the gets of the chat's files box that reach the server. */
function countGets(srv, client, chatId) {
  const fk = client.chats.get(chatId).filesKeys;
  const counter = { n: 0 };
  srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'get' && h.box === fk.idText) counter.n++; };
  return counter;
}

const status = async (c, chatId, seq) => (await c.messages(chatId)).find((m) => m.seq === seq).file.download?.status ?? null;

test('off by default in the core; on, every file is downloaded, newest first', async () => {
  const { Alice, Bob, chatId } = await world();
  const msgs = await sendFiles(Bob, Alice, chatId, ['a.txt', 'b.txt', 'c.txt']);
  await Alice.auto.idle();
  for (const m of msgs) assert.equal(m.file.download, null, 'nothing is downloaded while off');
  const order = [];
  Alice.on('transfer', (e) => { if (e.dir === 'down' && e.finished) order.push(e.seq); });
  Alice.setAutoDownload(true);
  await waitFor(() => order.length === 3, 5000, 'three downloads');
  assert.deepEqual(order, msgs.map((m) => m.seq).reverse(), 'newest first');
  for (const m of msgs) {
    assert.equal(await status(Alice, chatId, m.seq), 'complete');
    assert.equal(new TextDecoder().decode(await Alice.readFile(fileKey(m.file))), 'bytes of ' + m.file.name);
  }
  // a new file is downloaded as it arrives
  const [d] = await sendFiles(Bob, Alice, chatId, ['d.txt']);
  await waitFor(async () => (await status(Alice, chatId, d.seq)) === 'complete', 5000, 'the new file');
});

test('a new device downloads the files of the history; turning off starts no new download', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  await sendFiles(Bob, Alice, chatId, ['one', 'two']);
  const Alice2 = await newClient(srv.WebSocket);
  Alice2.setAutoDownload(true); // before signing in: applies once the account is there
  await Alice2.signIn(Alice.accountKeyText());
  await waitFor(async () => {
    const files = Alice2.listChats().length ? (await Alice2.messages(chatId)).filter((m) => m.type === 'file') : [];
    return files.length === 2 && files.every((m) => m.file.download?.status === 'complete');
  }, 5000, 'history files downloaded');
  Alice2.setAutoDownload(false);
  await Alice2.auto.idle();
  const gets = countGets(srv, Alice2, chatId);
  const [three] = await sendFiles(Bob, Alice2, chatId, ['three']);
  // the new file reached the automatic downloads, which keep it for later
  await waitFor(() => Alice2.auto.queue.some((q) => q.seq === three.seq), 3000, 'queued');
  await Alice2.auto.idle();
  assert.equal(gets.n, 0, 'no download while off');
  assert.equal(await status(Alice2, chatId, three.seq), null);
});

test('files whose space was freed are not downloaded again automatically; Download brings one back', async () => {
  const { Alice, Bob, chatId } = await world();
  Alice.setAutoDownload(true);
  const [m] = await sendFiles(Bob, Alice, chatId, ['kept.txt']);
  await waitFor(async () => (await status(Alice, chatId, m.seq)) === 'complete', 5000, 'downloaded');
  await Alice.freeFileSpace(chatId);
  assert.equal(await status(Alice, chatId, m.seq), 'freed');
  assert.equal(await Alice.files_.size(fileKey(m.file)), -1);
  // off and on again reads every message again
  Alice.setAutoDownload(false);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(await status(Alice, chatId, m.seq), 'freed');
  assert.equal(await Alice.files_.size(fileKey(m.file)), -1, 'not downloaded again');
  assert.equal((await Alice.downloadFile(chatId, m.seq)).status, 'complete');
  assert.equal(await status(Alice, chatId, m.seq), 'complete');
});

test('a missing or damaged file is not tried again automatically', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  const [bad, gone] = await sendFiles(Bob, Alice, chatId, ['bad.bin', 'gone.bin']);
  // replace the part of bad.bin with other bytes under its file id
  const fk = Bob.chats.get(chatId).filesKeys;
  const box = srv.boxes.get(fk.idText);
  box.records.find((x) => x.seq === bad.file.first).bytes = seal(fk, filePart(unb64u(bad.file.file, 16), 0, new Uint8Array(3)));
  // and drop the part of gone.bin
  box.records = box.records.filter((x) => x.seq !== gone.file.first);
  Alice.setAutoDownload(true);
  await waitFor(async () => (await status(Alice, chatId, gone.seq)) !== null && (await status(Alice, chatId, bad.seq)) !== null, 5000, 'both tried');
  await Alice.auto.idle();
  assert.equal(await status(Alice, chatId, bad.seq), 'damaged');
  assert.equal(await status(Alice, chatId, gone.seq), 'missing');
  const gets = countGets(srv, Alice, chatId);
  Alice.setAutoDownload(false);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(gets.n, 0, 'not tried again');
});

test('a full device stops automatic downloads for the session with one warning', async () => {
  const store = new MemoryFileStore();
  let writes = 0;
  const full = new Proxy(store, {
    get(target, prop) {
      if (prop === 'write') {
        return async () => {
          writes++;
          const e = new Error('quota');
          e.name = 'QuotaExceededError';
          throw e;
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const { Alice, Bob, chatId } = await world({ alice: { fileStore: full } });
  const [a] = await sendFiles(Bob, Alice, chatId, ['a.bin', 'b.bin']);
  Alice.setAutoDownload(true);
  await waitFor(() => Alice.events.some((e) => e.code === 'storage-full'), 5000, 'warning');
  await Alice.auto.idle();
  assert.equal(writes, 1, 'stopped after the first failed write');
  // new files, and turning it on again, do not start it again
  await sendFiles(Bob, Alice, chatId, ['c.bin']);
  await Alice.auto.idle();
  Alice.setAutoDownload(false);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(writes, 1);
  assert.equal(Alice.events.filter((e) => e.code === 'storage-full').length, 1, 'one warning');
  assert.equal(await status(Alice, chatId, a.seq), null, 'a full device records no status');
  assert.equal(await Alice.files_.size(fileKey(a.file)), -1, 'no partial file is left');
});

/** A file store on a device with `free` bytes. */
class Disk extends MemoryFileStore {
  constructor(free) { super(); this.free = free; }
  async write(key, offset, bytes) {
    let used = 0;
    for (const [k, f] of this.files) if (k !== key) used += f.length;
    if (used + offset + bytes.length > this.free) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    return super.write(key, offset, bytes);
  }
}

/** Bob sends files of these sizes; resolves their messages on Alice's device. */
async function sendSizes(Bob, to, chatId, sizes) {
  const out = [];
  for (const size of sizes) {
    const { fileId } = await Bob.sendFile(chatId, { data: new Uint8Array(size).fill(7), name: `${size}.bin` });
    await waitFor(async () => {
      const m = (await to.messages(chatId)).find((x) => x.file?.file === fileId && !x.pending);
      return m && out.push(m);
    }, 10000, 'file message');
  }
  return out;
}

test('a file that does not fit holds up no smaller one, and is not downloaded again at every start', { timeout: 30000 }, async () => {
  const disk = new Disk(3.5e6);
  let late = 0;
  const clock = { ...realClock, now: () => Date.now() + late };
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk, clock } });
  // oldest first; the film does not fit, and only half of the 3 MB that
  // were free when it failed may go to the others
  const [first, second, third, film] = await sendSizes(Bob, Alice, chatId, [1200, 900000, 800000, 5e6]);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(Alice.events.filter((e) => e.code === 'storage-full').length, 1, 'the user is told once');
  const states = async (c) => Promise.all([first, second, third, film].map((m) => status(c, chatId, m.seq)));
  assert.deepEqual(await states(Alice), ['complete', null, 'complete', null], 'room is left for messages');
  assert.equal(await disk.size(fileKey(film.file)), -1, 'no partial file is left');

  // the next starts of the app
  let client = Alice;
  const restart = async () => {
    client.close();
    client = await newClient(srv.WebSocket, { fileStore: disk, clock, storage: copyStorage(client.storage) });
    const gets = countGets(srv, client, chatId);
    client.setAutoDownload(true);
    await client.auto.idle();
    return gets.n;
  };
  assert.equal(await restart(), 0, 'nothing of the film, and the room is not counted anew');
  assert.equal(await restart(), 0, 'nothing is downloaded in vain');
  assert.ok(!client.events.some((e) => e.code === 'storage-full'));

  // a day later there may be room
  late += 25 * 3600 * 1000;
  disk.free = 20e6;
  assert.ok(await restart() > 0);
  assert.deepEqual(await states(client), ['complete', 'complete', 'complete', 'complete']);
});

test('after the user frees space, the next start tries a file that did not fit again', { timeout: 30000 }, async () => {
  const disk = new Disk(2.5e6);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  const [film] = await sendSizes(Bob, Alice, chatId, [4e6]);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.ok(await Alice.db.kvGet('auto-room'), 'kept for the next start');
  await Alice.freeFileSpace(chatId); // marks the film freed too
  const [next] = await sendSizes(Bob, Alice, chatId, [3e6]);
  await Alice.auto.idle();
  assert.equal(await status(Alice, chatId, next.seq), null);
  disk.free = 20e6;
  Alice.close();
  const again = await newClient(srv.WebSocket, { fileStore: disk, storage: copyStorage(Alice.storage) });
  again.setAutoDownload(true);
  await again.auto.idle();
  assert.equal(await status(again, chatId, next.seq), 'complete');
  assert.equal(await status(again, chatId, film.seq), 'freed');
});

test('a part far into a file that claims to be huge does not count as a full device', { timeout: 30000 }, async () => {
  const { Alice, Bob, chatId } = await world({ alice: { fileStore: new Disk(50e6) } });
  const [old] = await sendFiles(Bob, Alice, chatId, ['old.txt']);
  const id = new Uint8Array(16).fill(9);
  const rt = Bob.chats.get(chatId);
  const r = await Bob.boxes.put({ keys: rt.filesKeys, server: rt.rec.server }, seal(rt.filesKeys, filePart(id, 900000, new Uint8Array(1000000))));
  await Bob.chats.sendFileMessage(chatId, { file: b64u(id), name: 'huge', mime: '', size: 1e12, first: r.seq, last: r.seq, skip: [], hash: b64u(new Uint8Array(32)) });
  await waitFor(async () => (await Alice.messages(chatId)).some((m) => m.file?.name === 'huge' && !m.pending), 5000, 'arrives');
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.ok(!Alice.events.some((e) => e.code === 'storage-full'));
  assert.equal(await status(Alice, chatId, old.seq), 'complete', 'the others are downloaded');
});

test('the room found is shared by all later starts of the app', { timeout: 30000 }, async () => {
  const disk = new Disk(10e6);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  await sendSizes(Bob, Alice, chatId, [...Array(12).fill(1000000), 11e6]);
  const used = () => [...disk.files.values()].reduce((a, f) => a + f.length, 0);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  const first = used();
  let c = Alice;
  const seen = [first];
  for (let i = 0; i < 2; i++) {
    c.close();
    c = await newClient(srv.WebSocket, { fileStore: disk, storage: copyStorage(c.storage) });
    c.setAutoDownload(true);
    await c.auto.idle();
    seen.push(used());
  }
  assert.ok(used() <= 5e6, `half of the 10 MB was to stay free, used ${used()}`);
});

test('an own file is marked as here although it is larger than the room, which it leaves as it was', { timeout: 30000 }, async () => {
  const disk = new Disk(4e6);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  await sendSizes(Bob, Alice, chatId, [6e6]);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  disk.free = 100e6; // the user removed other apps
  const { room } = Alice.auto;
  const { fileId } = await Alice.sendFile(chatId, { data: new Uint8Array(3e6).fill(1), name: 'mine' });
  const mine = async (c) => (await c.messages(chatId)).find((m) => m.file?.file === fileId && !m.pending);
  const m = await waitFor(() => mine(Alice), 5000, 'sent');
  await Alice.auto.idle();
  assert.equal(await disk.size(fileKey(m.file)), 3e6, 'the copy is on this device');
  Alice.close();
  const c = await newClient(srv.WebSocket, { fileStore: disk, storage: copyStorage(Alice.storage) });
  c.setAutoDownload(true);
  await c.auto.idle();
  assert.equal(c.auto.room, room);
  assert.equal((await mine(c)).file.download?.status, 'complete');
});

test('space that another transfer takes for a moment is not remembered', { timeout: 30000 }, async () => {
  const disk = new Disk(20e6);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  const [big, photo] = await sendSizes(Bob, Alice, chatId, [30e6, 2.5e6]);
  // the film is marked as freed, so that only the tap takes it
  const m = await Alice.db.msgGet(chatId, big.seq);
  m.download = { status: 'freed', key: null };
  await Alice.db.msgPut(m);
  // the film has written 18 parts when the automatic download of the photo writes its second one
  const write = disk.write.bind(disk);
  let parts = 0, reached, go;
  const at18 = new Promise((r) => { reached = r; });
  const failed = new Promise((r) => { go = r; });
  const photoFull = new Promise((r) => { disk.photoFull = r; });
  disk.write = async (key, off, bytes) => {
    if (key === fileKey(big.file)) {
      if (++parts === 19) { reached(); await photoFull; }
      return write(key, off, bytes);
    }
    try { return await write(key, off, bytes); } catch (e) { disk.photoFull(); throw e; }
  };
  const tap = Alice.downloadFile(chatId, big.seq).catch((e) => e.name);
  await at18;
  Alice.setAutoDownload(true);
  assert.equal(await tap, 'QuotaExceededError');
  await Alice.auto.idle();
  Alice.close();
  const c = await newClient(srv.WebSocket, { fileStore: disk, storage: copyStorage(Alice.storage) });
  c.setAutoDownload(true);
  await c.auto.idle();
  assert.equal(await status(c, chatId, photo.seq), 'complete', 'a 2.5 MB photo on a device with 20 MB free');
});

test('a file that fills IndexedDB is not downloaded again at every start either', { timeout: 30000 }, async () => {
  const disk = new Disk(1e9);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  const [old, big] = await sendSizes(Bob, Alice, chatId, [1200, 12e6]);
  const brk = (c) => {
    const put = c.storage.transferPut;
    c.storage.transferPut = async function (t) {
      if (t.dir === 'down' && t.lens.length > 8) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      return put.call(this, t);
    };
  };
  brk(Alice);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  let c = Alice;
  const gets = [];
  for (let i = 0; i < 2; i++) {
    c.close();
    c = await newClient(srv.WebSocket, { fileStore: disk, storage: copyStorage(c.storage) });
    brk(c);
    const n = countGets(srv, c, chatId);
    c.setAutoDownload(true);
    await c.auto.idle();
    gets.push(n.n);
  }
  assert.deepEqual(gets, [0, 0]);
  assert.equal(await status(c, chatId, old.seq), 'complete');
});

/** The next start of `c`'s app. */
const again = (srv, c, disk) => { c.close(); return newClient(srv.WebSocket, { fileStore: disk, storage: copyStorage(c.storage) }); };

test('a tap on a file that the automatic queue is passing over downloads it', { timeout: 30000 }, async () => {
  const disk = new Disk(4e6);
  const { Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  await sendSizes(Bob, Alice, chatId, [6e6]);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  disk.free = 100e6;
  const size = disk.size.bind(disk);
  let tap;
  disk.size = async (key) => {
    // the user taps Download of the new message at this moment
    tap ??= Alice.messages(chatId).then((l) => Alice.downloadFile(chatId, l.at(-1).seq));
    await new Promise((r) => setTimeout(r, 20));
    return size(key);
  };
  const [m] = await sendSizes(Bob, Alice, chatId, [3e6]);
  // (earlier versions do not look at it: then the tap comes now)
  await waitFor(() => tap !== undefined, 1000, 'the look').catch(() => {});
  tap ??= Alice.downloadFile(chatId, m.seq);
  const r = await tap;
  assert.equal(r?.status, 'complete', `the tap got ${JSON.stringify(r)}`);
  assert.ok(m);
});

test('two transfers that fill the device together leave no small room behind', { timeout: 30000 }, async () => {
  const disk = new Disk(20e6);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  const [big, photo] = await sendSizes(Bob, Alice, chatId, [30e6, 2.5e6]);
  const m = await Alice.db.msgGet(chatId, big.seq);
  m.download = { status: 'freed', key: null };
  await Alice.db.msgPut(m);
  const write = disk.write.bind(disk), del = disk.delete.bind(disk);
  let parts = 0, reached, full, tap, failedPhoto = false;
  const at18 = new Promise((r) => { reached = r; });
  const photoFull = new Promise((r) => { full = r; });
  disk.write = async (key, off, bytes) => {
    if (key === fileKey(big.file)) { if (++parts === 19) { reached(); await photoFull; } return write(key, off, bytes); }
    try { return await write(key, off, bytes); } catch (e) { failedPhoto = true; full(); throw e; }
  };
  // deleting the photo's parts takes as long as the film needs to fail too
  disk.delete = async (key) => { if (failedPhoto && key === fileKey(photo.file)) { failedPhoto = false; await tap; } return del(key); };
  tap = Alice.downloadFile(chatId, big.seq).catch((e) => e.name);
  await at18;
  Alice.setAutoDownload(true);
  assert.equal(await tap, 'QuotaExceededError');
  await Alice.auto.idle();
  const c = await again(srv, Alice, disk);
  c.setAutoDownload(true);
  await c.auto.idle();
  assert.equal(await status(c, chatId, photo.seq), 'complete');
});

test('a file being copied to be sent takes space for a moment only', { timeout: 30000 }, async () => {
  const disk = new Disk(10e6);
  const { srv, Alice, Bob, chatId } = await world({ alice: { fileStore: disk } });
  const [photo] = await sendSizes(Bob, Alice, chatId, [2.5e6]);
  let go;
  const copied = new Promise((r) => { go = r; });
  const imp = disk.import.bind(disk);
  disk.import = async (key, src) => { await imp(key, src); await copied; throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); };
  const send = Alice.sendFile(chatId, { data: new Uint8Array(8e6), name: 'film' }).catch((e) => e.name);
  await waitFor(() => [...disk.files.keys()].some((k) => k.startsWith('out/')), 3000, 'the copy');
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  go();
  assert.equal(await send, 'QuotaExceededError');
  const c = await again(srv, Alice, disk);
  c.setAutoDownload(true);
  await c.auto.idle();
  assert.equal(await status(c, chatId, photo.seq), 'complete');
});

test('a Download tap while the same file downloads automatically does not download it twice', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  const [m] = await sendFiles(Bob, Alice, chatId, ['once.bin']);
  const fk = Alice.chats.get(chatId).filesKeys;
  // hold the first get of the files box until the tap
  let gets = 0;
  let held = null;
  srv.hooks.beforeRequest = (conn, h, record) => {
    if (h.t !== 'get' || h.box !== fk.idText) return undefined;
    gets++;
    if (gets > 1) return undefined;
    held = () => srv._handle(conn, h, record);
    return 'drop';
  };
  Alice.setAutoDownload(true);
  await waitFor(() => held, 5000, 'the automatic download asks for the file');
  // the tap has read its message, so it finds the running download
  // in the same turn (download() does not wait between the two)
  let read = false;
  const msgGet = Alice.db.msgGet.bind(Alice.db);
  Alice.db.msgGet = async (...args) => {
    const r = await msgGet(...args);
    read = true;
    return r;
  };
  const tap = Alice.downloadFile(chatId, m.seq);
  await waitFor(() => read, 3000, 'the tap reads its message');
  held();
  const r = await tap;
  await Alice.auto.idle();
  assert.equal(r.status, 'complete');
  assert.equal(gets, 1, 'one download');
  assert.equal(await status(Alice, chatId, m.seq), 'complete');
});

test('a lost connection is not recorded as a missing file', async () => {
  const { srv, Alice, Bob, chatId } = await world({ alice: { timing: { backoffMin: 5, backoffMax: 20 } } });
  const [m] = await sendFiles(Bob, Alice, chatId, ['later.bin']);
  const fk = Alice.chats.get(chatId).filesKeys;
  let drops = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'get' && h.box === fk.idText && drops < 4) {
      drops++;
      srv.dropAll();
      return 'drop';
    }
    return undefined;
  };
  await assert.rejects(Alice.downloadFile(chatId, m.seq), (e) => e.code === 'lost');
  assert.equal(await status(Alice, chatId, m.seq), null, 'no status: it can be downloaded later');
  srv.hooks.beforeRequest = null;
  assert.equal((await Alice.downloadFile(chatId, m.seq)).status, 'complete');
});

test('"Download all files" brings back freed files and leaves missing ones', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  const [kept, gone] = await sendFiles(Bob, Alice, chatId, ['kept.txt', 'gone.bin']);
  assert.equal((await Alice.downloadFile(chatId, kept.seq)).status, 'complete');
  await Alice.freeFileSpace(chatId);
  const box = srv.boxes.get(Bob.chats.get(chatId).filesKeys.idText);
  box.records = box.records.filter((x) => x.seq !== gone.file.first);
  assert.equal(await Alice.downloadAllFiles(chatId), 1);
  assert.equal(await status(Alice, chatId, kept.seq), 'complete');
  assert.equal(await status(Alice, chatId, gone.seq), 'missing');
  assert.equal(await Alice.downloadAllFiles(chatId), 0, 'nothing left to download');
});

test('a download goes on from the parts it has after a lost connection', async () => {
  const { srv, Alice, Bob, chatId } = await world({ alice: { timing: { backoffMin: 5, backoffMax: 20 } } });
  // six parts: gets of one, four and one part
  const data = new Uint8Array(5 * 1000000 + 123);
  for (let i = 0; i < data.length; i += 997) data[i] = i % 251;
  await Bob.sendFile(chatId, { data, name: 'big.bin' });
  let m;
  await waitFor(async () => (m = (await Alice.messages(chatId)).find((x) => x.type === 'file' && !x.pending)), 10000, 'file message');
  const fk = Alice.chats.get(chatId).filesKeys;
  const afters = [];
  let drops = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'get' || h.box !== fk.idText) return undefined;
    // from the third get on (the first five parts are written by then)
    // the connection drops until the download gives up
    if (afters.length >= 2 && drops < 4) {
      drops++;
      srv.dropAll();
      return 'drop';
    }
    afters.push(h.after);
    return undefined;
  };
  await assert.rejects(Alice.downloadFile(chatId, m.seq), (e) => e.code === 'lost');
  assert.equal(await status(Alice, chatId, m.seq), null);
  const firstAfters = afters.length;
  const res = await Alice.downloadFile(chatId, m.seq);
  assert.equal(res.status, 'complete');
  assert.deepEqual(await Alice.readFile(res.key), data);
  // the second download asked only for what came after the fifth part
  assert.equal(firstAfters, 2);
  assert.equal(afters[2], m.file.first + 4, 'went on after the parts it had');
  assert.equal(await Alice.db.transferGet(fileKey(m.file).replace('file/', 'down/')), undefined, 'no saved progress left');
});

test('on a slow link a download asks for one part at a time', async () => {
  let late = 0;
  const { srv, Alice, Bob, chatId } = await world({ alice: { clock: { ...realClock, now: () => Date.now() + late } } });
  await Bob.sendFile(chatId, { data: new Uint8Array(6 * 1000000), name: 'big.bin' });
  let m;
  await waitFor(async () => (m = (await Alice.messages(chatId)).find((x) => x.type === 'file' && !x.pending)), 10000, 'file message');
  const fk = Alice.chats.get(chatId).filesKeys;
  const limits = [];
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'get' || h.box !== fk.idText) return undefined;
    limits.push(h.limit);
    if (limits.length <= 2) late += 20000; // these two answers take 20 seconds each
    return undefined;
  };
  assert.equal((await Alice.downloadFile(chatId, m.seq)).status, 'complete');
  assert.deepEqual(limits, [1, 1, 1, 4]);
});

test('a file whose server could not be reached is tried again later', async () => {
  const { srv, Alice, Bob, chatId } = await world({ alice: { timing: { backoffMin: 5, backoffMax: 20 } } });
  const [m] = await sendFiles(Bob, Alice, chatId, ['later.bin']);
  const fk = Alice.chats.get(chatId).filesKeys;
  // every get of the files box fails until the hook is removed
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t === 'get' && h.box === fk.idText) { srv.dropAll(); return 'drop'; }
    return undefined;
  };
  Alice.setAutoDownload(true);
  await waitFor(async () => Alice.auto.later.size > 0, 5000, 'skipped');
  assert.equal(await status(Alice, chatId, m.seq), null);
  assert.ok(!Alice.auto.failed.size, 'not given up');
  srv.hooks.beforeRequest = null;
  // the timer (or a reopened connection) brings it back
  await waitFor(async () => (await status(Alice, chatId, m.seq)) === 'complete', 20000, 'downloaded later');
});

test('the parts kept by a download of a gone chat are dropped, those of a live chat kept', async () => {
  const { Alice, chatId } = await world();
  const keep = { fileId: 'down/AAAAAAAAAAAAAAAAAAAAAA', chatId, dir: 'down', after: 0, lens: [[0, 3]], total: 2 };
  const gone = { fileId: 'down/BBBBBBBBBBBBBBBBBBBBBB', chatId: 'no-such-chat', dir: 'down', after: 0, lens: [[0, 3]], total: 2 };
  for (const t of [keep, gone]) {
    await Alice.db.transferPut(t);
    await Alice.files_.write('file/' + t.fileId.slice(5), 0, new Uint8Array([1, 2, 3]));
  }
  await Alice.files.resume();
  assert.ok(await Alice.db.transferGet(keep.fileId), 'the live chat can go on with its download');
  assert.equal(await Alice.files_.size('file/AAAAAAAAAAAAAAAAAAAAAA'), 3);
  assert.equal(await Alice.db.transferGet(gone.fileId), undefined);
  assert.equal(await Alice.files_.size('file/BBBBBBBBBBBBBBBBBBBBBB'), -1, 'its partial file is deleted too');
  // a deleted chat's files box is gone: nothing to go on with
  await Alice.deleteChat(chatId);
  await Alice.files.resume();
  assert.equal(await Alice.db.transferGet(keep.fileId), undefined);
});

test('all messages are read once; then only the chats that changed', async () => {
  const { Alice, Bob, chatId } = await world();
  const reads = { all: 0, chats: [] };
  const { msgToFetch } = Alice.db;
  Alice.db.msgToFetch = (id) => { if (id === undefined) reads.all++; else reads.chats.push(id); return msgToFetch.call(Alice.db, id); };
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(reads.all, 1, 'the first turn-on reads everything');
  Alice.setAutoDownload(false);
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(reads.all, 1, 'turning on again (the app back from the background) reads nothing');
  reads.chats.length = 0;
  Alice.emit('messages-changed', { chatId });
  await Alice.auto.idle();
  assert.equal(reads.all, 1);
  assert.ok(reads.chats.includes(chatId), 'the changed chat is read');
  // and a file of that chat found by the read is downloaded
  const [m] = await sendFiles(Bob, Alice, chatId, ['late.txt']);
  await Alice.auto.idle();
  assert.equal(await status(Alice, chatId, m.seq), 'complete');
});

test('freeing space keeps the files the server no longer has', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  const [old] = await sendFiles(Bob, Alice, chatId, ['old.txt']);
  assert.equal((await Alice.downloadFile(chatId, old.seq)).status, 'complete');
  await Bob.deleteServerFiles(chatId);
  const [fresh] = await sendFiles(Bob, Alice, chatId, ['new.txt']);
  assert.equal((await Alice.downloadFile(chatId, fresh.seq)).status, 'complete');
  assert.equal(await Alice.freeFileSpace(chatId), 1, 'one file kept');
  assert.equal(await status(Alice, chatId, old.seq), 'complete', 'the only copy stays');
  assert.equal(new TextDecoder().decode(await Alice.readFile(fileKey(old.file))), 'bytes of old.txt');
  assert.equal(await status(Alice, chatId, fresh.seq), 'freed');
  assert.equal(await Alice.files_.size(fileKey(fresh.file)), -1);
  // the whole files box is gone: nothing can be downloaded again
  assert.equal((await Alice.downloadFile(chatId, fresh.seq)).status, 'complete');
  srv.deleteBox(Alice.chats.get(chatId).filesKeys.idText);
  assert.equal(await Alice.freeAllFileSpace(), 2);
  assert.ok(await Alice.files_.size(fileKey(fresh.file)) > 0);
});

test('freeing space without a connection deletes nothing and says so', async () => {
  const far = { ...realClock, setTimeout: (fn, ms) => realClock.setTimeout(fn, ms === 10000 ? 30 : ms) };
  const { srv, gate, Alice, Bob, chatId } = await world({ alice: { clock: far, timing: { backoffMin: 5, backoffMax: 20 } } });
  const [m] = await sendFiles(Bob, Alice, chatId, ['a.txt']);
  assert.equal((await Alice.downloadFile(chatId, m.seq)).status, 'complete');
  gate.down = true;
  srv.dropAll();
  for (const free of [() => Alice.freeFileSpace(chatId), () => Alice.freeAllFileSpace()]) {
    await assert.rejects(free, (e) => ['unreachable', 'lost'].includes(e.code));
  }
  assert.equal(await status(Alice, chatId, m.seq), 'complete');
  assert.ok(await Alice.files_.size(fileKey(m.file)) > 0);
});

test('a file that arrives while space is being freed is downloaded afterwards', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  Alice.setAutoDownload(true);
  const [a] = await sendFiles(Bob, Alice, chatId, ['a.txt']);
  await waitFor(async () => (await status(Alice, chatId, a.seq)) === 'complete', 5000, 'downloaded');
  const fk = Alice.chats.get(chatId).filesKeys.idText;
  let held = null;
  srv.hooks.beforeRequest = (conn, h, record) => {
    if (h.t !== 'get' || h.box !== fk || held) return undefined;
    held = () => srv._handle(conn, h, record);
    return 'drop';
  };
  const freeing = Alice.freeFileSpace(chatId);
  await waitFor(() => held, 3000, 'the question to the files box');
  const [b] = await sendFiles(Bob, Alice, chatId, ['b.txt']);
  await waitFor(() => !Alice.auto.queue.some((q) => q.seq === b.seq), 3000, 'taken from the queue');
  held();
  assert.equal(await freeing, 0);
  await waitFor(async () => (await status(Alice, chatId, b.seq)) === 'complete', 5000, 'the new file');
  assert.equal(await status(Alice, chatId, a.seq), 'freed');
});

test('freeing space asks the server nothing when no file is on this device', async () => {
  const { srv, Alice, Bob, chatId } = await world();
  const [m] = await sendFiles(Bob, Alice, chatId, ['a.txt']);
  const gets = countGets(srv, Alice, chatId);
  assert.equal(await Alice.freeAllFileSpace(), 0);
  assert.equal(gets.n, 0);
  assert.equal(await status(Alice, chatId, m.seq), 'freed', 'it stays on the server only');
});
