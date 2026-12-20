// Signing out while something still runs: nothing of the old account may
// reach the stores afterwards, or the next account on the device.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, connect, newClient, waitFor, closeAllClients } from './helpers.js';
import { Access, MemoryStorage } from '../js/db.js';
import { MemoryFileStore } from '../js/files.js';

afterEach(closeAllClients);

/** What is left in the stores of a device. */
async function left(dev) {
  const st = dev.storage;
  return {
    kv: [...st.kv.keys()], chats: (await st.chatAll()).length, outbox: (await st.outboxAll()).length,
    messages: [...st.messages.values()].reduce((n, m) => n + m.size, 0),
    transfers: (await st.transferAll()).length, files: await dev.files_.keys(),
  };
}
const NOTHING = { kv: [], chats: 0, outbox: 0, messages: 0, transfers: 0, files: [] };

/** Holds the calls of one method of a store: `held()` of them wait until `release()`. */
function hold(store, name) {
  const method = store[name].bind(store);
  let waiting = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  store[name] = async (...args) => { waiting++; await gate; return method(...args); };
  return { held: () => waiting, release: () => { store[name] = method; release(); } };
}

test('an access that ended neither reaches the store nor returns', async () => {
  const storage = new MemoryStorage();
  const access = new Access(storage);
  await access.store.kvSet('a', 1);
  const slow = hold(storage, 'kvSet');
  const running = access.store.kvSet('b', 2);
  let ended = false;
  const end = access.end().then(() => { ended = true; });
  let returned = false;
  access.store.kvSet('c', 3).then(() => { returned = true; });
  access.store.kvGet('a').then(() => { returned = true; });
  await storage.kvGet('a');
  assert.equal(ended, false, 'a call made before it is still running');
  slow.release();
  await Promise.all([running, end]);
  assert.equal(returned, false);
  assert.deepEqual([...storage.kv.keys()], ['a', 'b']);
});

/** Alice changes her account on the first device; resolves once another device of hers has the change. */
async function changeAccount(Alice, srv) {
  const other = await newClient(srv.WebSocket);
  await other.signIn(Alice.accountKeyText());
  await Alice.setName('Alice B');
  await waitFor(() => other.profile().name === 'Alice B', 5000, 'the change on another device');
  other.close();
}

/** Alice's second device, downloading a file of four parts, with the write of one part held. */
async function downloading() {
  const w = await world(['Alice', 'Bob']);
  const { Alice, Bob } = w.people;
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  await Bob.sendFile(chatId, { data: new Uint8Array(3_500_000).fill(7), name: 'private.bin' });
  const dev = await newClient(w.srv.WebSocket, { fileStore: new MemoryFileStore(), timing: { backoffMin: 5, backoffMax: 20 } });
  await dev.signIn(Alice.accountKeyText());
  let m;
  await waitFor(async () => {
    const chat = dev.listChats()[0];
    m = chat && (await dev.messages(chatId)).find((x) => x.type === 'file' && !x.pending);
    return m;
  }, 5000, 'the file message');
  // an ordinary reconnection: from then on a new connection follows every box live
  dev.pause();
  await waitFor(() => Object.values(dev.status())[0] === 'open', 5000, 'the connection again');
  const part = hold(dev.files_, 'write');
  dev.downloadFile(chatId, m.seq).catch(() => {});
  await waitFor(() => part.held(), 5000, 'a part being written');
  return { ...w, Alice, Bob, chatId, dev, part };
}

test('signing out during a download ends it: nothing is asked for or stored afterwards', async () => {
  const { srv, Alice, Bob, chatId, dev, part } = await downloading();
  const out = dev.signOut();
  part.release();
  await out;
  assert.deepEqual(await left(dev), NOTHING);
  const conns = srv.conns.size;
  await Bob.send(chatId, 'written after the sign-out');
  assert.equal(srv.conns.size, conns, 'no new connection');
  await changeAccount(Alice, srv);
  assert.deepEqual(await left(dev), NOTHING);
  const again = await newClient(srv.WebSocket, { storage: dev.storage, fileStore: dev.files_ });
  assert.equal(again.signedIn, false);
});

test('the next account on a device keeps its key when the last one signed out during a download', async () => {
  const { srv, invite, Alice, dev, part } = await downloading();
  const out = dev.signOut();
  part.release();
  await out;
  const { keyText } = await dev.createAccount({ server: srv.url, invite, name: 'Carol' });
  await changeAccount(Alice, srv);
  assert.deepEqual(dev.listChats(), []);
  const again = await newClient(srv.WebSocket, { storage: dev.storage, fileStore: dev.files_ });
  assert.equal(again.profile().name, 'Carol');
  assert.equal(again.accountKeyText(), keyText);
});

test('signing out while received records are being stored leaves none of them', async () => {
  const w = await world(['Alice', 'Bob']);
  const { Alice, Bob } = w.people;
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  for (let i = 0; i < 30; i++) await Bob.send(chatId, 'secret ' + i);
  const storage = new MemoryStorage();
  const record = hold(storage, 'recordPut');
  const dev = await newClient(w.srv.WebSocket, { storage });
  const signedIn = dev.signIn(Alice.accountKeyText());
  await waitFor(() => record.held(), 5000, 'a record being stored');
  await signedIn;
  const out = dev.signOut();
  record.release();
  await out;
  assert.deepEqual(await left(dev), NOTHING);
  // the old account's page of records had 100 turns of the loop to go on
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(await left(dev), NOTHING);
});
