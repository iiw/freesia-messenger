// A file that is being sent when its chat goes away: nothing of it stays
// on the device, and what is being sent to other chats is not touched.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, connect, newClient, waitFor, closeAllClients, copyStorage, gatedWebSocket } from './helpers.js';
import { PART_SIZE, fileKey } from '../js/files.js';

afterEach(closeAllClients);

const FAST = { timing: { backoffMin: 5, backoffMax: 20 } };
const data = new Uint8Array(2 * PART_SIZE + 5).fill(7);
const copies = (c) => [...c.files_.files.keys()];
const ups = async (c) => (await c.storage.transferAll()).filter((t) => t.dir === 'up');

/** Starts sending a file whose parts the server leaves unanswered. */
async function stuck(srv, c, chatId) {
  const box = c.chats.get(chatId).filesKeys.idText;
  let held = false;
  srv.hooks.beforeRequest = (conn, h) => { if (h.t === 'put' && h.box === box) { held = true; return 'drop'; } };
  const { fileId } = await c.sendFile(chatId, { data, name: 'secret.bin' });
  await waitFor(() => held);
  assert.deepEqual(copies(c), ['out/' + fileId]);
  return fileId;
}

async function nothingLeft(c, what) {
  await waitFor(async () => !copies(c).length && !(await ups(c)).length, 5000, what);
}

for (const who of ['the user', 'the other side']) {
  test(`a chat deleted by ${who} while a file is sent to it: its copy leaves the device`, async () => {
    const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
    const id = await connect(a, b, 'B', 'A');
    const fileId = await stuck(srv, a, id);
    await (who === 'the user' ? a : b).deleteChat(id);
    await waitFor(() => a.getChat(id).deleted);
    await nothingLeft(a, 'the copy to go');
    // the upload that waits for its answer ends without coming back
    srv.hooks = {};
    srv.dropAll();
    await a.files.uploaded(fileId);
    assert.deepEqual([copies(a), await ups(a)], [[], []]);
  });
}

test('a chat deleted in the last step of sending: the copy under its final name goes too', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  const write = a.files_.write.bind(a.files_);
  let deleted;
  a.files_.write = async (key, ...rest) => {
    await write(key, ...rest);
    if (key.startsWith('file/')) await (deleted ??= a.deleteChat(id));
  };
  const { fileId } = await a.sendFile(id, { data: new Uint8Array(9), name: 'secret.bin' });
  await a.files.uploaded(fileId);
  assert.ok(deleted, 'the moment was met');
  assert.deepEqual([copies(a), await ups(a), await a.storage.outboxAll()], [[], [], []]);
  assert.ok(srv);
});

test('a chat whose creation is cancelled with a file attached', async () => {
  const { srv, people: { a } } = await world(['a'], FAST);
  srv.down = true;
  srv.dropAll();
  a.newContact({ title: 'X', via: 'scan' }).catch(() => {});
  const { id } = await waitFor(() => a.listChats()[0]);
  await a.sendFile(id, { data, name: 'secret.bin' });
  await waitFor(async () => (await ups(a))[0]?.state === 'waiting');
  const cancelled = a.cancelPending(id);
  srv.down = false;
  await cancelled;
  await nothingLeft(a, 'the copy to go');
  assert.equal(a.events.filter((e) => e.e === 'error').length, 0);
});

test('what an earlier version left behind goes at the next start; a file for a chat that is there is sent, once', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  const fileId = await stuck(srv, a, id);
  a.close();
  const storage = copyStorage(a.storage);
  const t = await storage.transferGet(fileId);
  for (const [old, state] of [['lost', 'waiting'], ['gone', 'failed']]) {
    await storage.transferPut({ ...t, fileId: old, chatId: 'no such chat', key: 'out/' + old, state });
    await a.files_.write('out/' + old, 0, data);
    await a.files_.write(fileKey({ file: old, hash: t.hash }), 0, data); // stopped in the last step
  }
  srv.hooks = {};
  const again = await newClient(srv.WebSocket, { ...FAST, storage, fileStore: a.files_ });
  await waitFor(async () => (await b.messages(id)).some((m) => m.type === 'file'));
  await again.files.uploaded(fileId);
  await waitFor(async () => copies(again).length === 1 && !(await ups(again)).length);
  const sent = (await b.messages(id)).filter((m) => m.type === 'file');
  assert.equal(sent.length, 1);
  assert.deepEqual(copies(again), [fileKey(sent[0].file)]);
});

test('a connection that opens while the chats are still read from storage costs no upload', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  const fileId = await stuck(srv, a, id);
  a.close();
  let asked = false;
  srv.hooks.beforeRequest = (conn) => { if (conn.ws.name === 'again') asked = true; };
  const storage = copyStorage(a.storage);
  const chatAll = storage.chatAll.bind(storage);
  let opened;
  const open = new Promise((r) => { opened = r; });
  let reads = 0;
  // resume() reads the list of transfers twice: to tidy up, and to go on
  const all = storage.transferAll.bind(storage);
  let lists = 0;
  let resumed = false;
  storage.transferAll = async () => {
    if (++lists === 2) setTimeout(() => { resumed = true; }, 20);
    return all();
  };
  storage.chatAll = async () => { reads++; await open; return chatAll(); };
  const starting = newClient(gatedWebSocket(srv, 'again').WebSocket, { ...FAST, storage, fileStore: a.files_ });
  await waitFor(() => reads > 0);
  try {
    // the account's connection is open and has resumed what waits
    await waitFor(() => asked);
    await waitFor(() => resumed);
    assert.ok((await storage.transferGet(fileId)), 'the upload is still there');
    assert.ok(a.files_.files.has('out/' + fileId), 'and its copy');
  } finally {
    opened(); // else the client never starts, and is never closed
    await starting;
  }
  const again = await starting;
  await waitFor(async () => (await b.messages(id)).some((m) => m.type === 'file'));
  await again.files.uploaded(fileId);
  assert.equal((await b.messages(id)).filter((m) => m.type === 'file').length, 1);
});

test('an upload that ends while others are resumed does not start again', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  const { fileId } = await a.sendFile(id, { data: new Uint8Array(10), name: 'a.bin' });
  const [t] = await ups(a);
  await a.files.uploaded(fileId);
  // resume() reads the list just before the upload ends
  const all = a.storage.transferAll.bind(a.storage);
  a.storage.transferAll = async () => [t];
  await a.files.resume();
  a.storage.transferAll = all;
  assert.deepEqual(await ups(a), []);
  assert.equal(a.files.running.size, 0);
  assert.ok(srv);
});

/** Sends a file of which only the message is not stored: the server answers its put with `code`, or not at all. */
async function queued(srv, c, id, code) {
  let met = false;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'put' || h.box !== id) return undefined;
    met = true;
    if (code) srv._sendText(conn, { t: 'err', n: h.n, code });
    return 'drop';
  };
  const { fileId } = await c.sendFile(id, { data: new Uint8Array(1000).fill(7), name: 'secret.bin' });
  await c.files.uploaded(fileId);
  const item = await waitFor(async () => met && (await c.storage.outboxAll())[0]);
  assert.equal(copies(c).length, 1);
  assert.ok(copies(c)[0].startsWith('file/' + fileId));
  return item;
}

test('a file uploaded whose message still waits: the copy goes when the user deletes the chat', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  await queued(srv, a, id, 'limit');
  await waitFor(async () => (await a.storage.outboxAll())[0].state === 'waiting');
  srv.hooks = {};
  await a.deleteChat(id);
  assert.deepEqual([copies(a), await a.storage.outboxAll()], [[], []]);
});

test('... when the other side deletes it while this device is offline', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  await queued(srv, a, id);
  a.close();
  srv.hooks = {};
  await b.deleteChat(id);
  const again = await newClient(srv.WebSocket, { ...FAST, storage: copyStorage(a.storage), fileStore: a.files_ });
  await waitFor(async () => again.getChat(id).deleted && !(await again.storage.outboxAll()).length);
  assert.deepEqual(copies(again), []);
});

test('... and when the user discards a message the server refused', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  const { id: msg } = await queued(srv, a, id, 'toobig');
  await waitFor(async () => (await a.storage.outboxAll())[0].state === 'failed');
  await a.discardQueued(msg);
  assert.deepEqual([copies(a), await a.storage.outboxAll()], [[], []]);
});

test('a copy stays when its message was stored after all, and only the answer was lost', async () => {
  const { srv, people: { a, b } } = await world(['a', 'b'], FAST);
  const id = await connect(a, b, 'B', 'A');
  const { fileId } = await a.sendFile(id, { data: new Uint8Array(9), name: 'a.bin' });
  await a.files.uploaded(fileId);
  await waitFor(async () => (await a.messages(id)).some((m) => m.type === 'file' && !m.pending));
  await a.chats._dropQueued({ id: 'x', chatId: id, preview: { type: 'file', file: { file: fileId } } });
  assert.equal(copies(a).length, 1);
  assert.ok(srv);
});

test('a creation the server refuses for good takes the attached file with it', async () => {
  const { srv, people: { a } } = await world(['a'], FAST);
  srv.down = true;
  srv.dropAll();
  a.newContact({ title: 'X', via: 'scan' }).catch(() => {});
  const { id } = await waitFor(() => a.listChats()[0]);
  await a.sendFile(id, { data, name: 'secret.bin' });
  await waitFor(async () => (await ups(a))[0]?.state === 'waiting');
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'put' || h.box !== id) return undefined;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'denied' });
    return 'drop';
  };
  srv.down = false;
  await nothingLeft(a, 'the copy to go');
});
