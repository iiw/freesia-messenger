// Helpers shared by the tests.

import { Client } from '../js/client.js';
import { MemoryStorage } from '../js/db.js';
import { MemoryFileStore } from '../js/files.js';
import { FakeServer, randomInvite } from './fake-server.js';

/** Waits until `cond()` is truthy (it may be async); fails after `ms`. */
export async function waitFor(cond, ms = 5000, what = 'condition') {
  const start = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const live = new Set();

/** Closes every client made by newClient (use in afterEach, so a failed test leaves no timers). */
export function closeAllClients() {
  for (const c of live) { try { c.close(); } catch { /* ignore */ } }
  live.clear();
}

/** A client with its own in-memory stores, connected through `WebSocket`. */
export async function newClient(WebSocket, extra = {}) {
  const storage = extra.storage || new MemoryStorage();
  const fileStore = extra.fileStore || new MemoryFileStore();
  const events = [];
  const c = await Client.open({ storage, fileStore, WebSocket, ...extra });
  for (const e of ['warning', 'error', 'account', 'invitation']) c.on(e, (d) => events.push({ e, ...d }));
  c.events = events;
  c.storage = storage;
  c.files_ = fileStore;
  live.add(c);
  return c;
}

/** Texts of the shown text messages of a chat. */
export async function texts(c, chatId) {
  return (await c.messages(chatId, { limit: 1000 })).filter((m) => m.type === 'text' && !m.pending).map((m) => m.text);
}

/**
 * People with accounts on one in-memory server: {srv, invite, people,
 * close}. `opts` go to every client (for example `timing`); `url` is the server's.
 */
export async function world(names, opts = {}, url = undefined) {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite], url });
  const people = {};
  for (const n of names) {
    people[n] = await newClient(srv.WebSocket, opts);
    await people[n].createAccount({ server: srv.url, invite, name: n });
  }
  const close = () => { for (const p of Object.values(people)) p.close(); };
  return { srv, invite, people, close };
}

/** A direct chat made by `a` and joined by `b` with the key as text; resolves once a has b's hello. */
export async function connect(a, b, aTitle, bTitle) {
  const { chatId, keyText } = await a.newContact({ title: aTitle, via: 'scan' });
  await b.addContact({ keyText, title: bTitle, via: 'scan' });
  await waitFor(() => a.getChat(chatId).peerName !== null, 3000, 'hello arrives');
  return chatId;
}

/**
 * A WebSocket class that reaches the in-memory servers by their URL,
 * with a switch that takes this one client offline: while `gate.down`,
 * every new connection fails as an unreachable server would. Take a
 * client offline with `gate.down = true; client.pause()`. Each socket
 * carries `name`, so a server hook can tell clients apart by
 * `conn.ws.name`.
 */
export function gatedWebSocket(servers, name = null) {
  const list = Array.isArray(servers) ? servers : [servers];
  const gate = { down: false };
  class GatedWebSocket {
    constructor(url) {
      const srv = list.find((s) => s.url === url) || list[0];
      // a URL no server answers: the fake server refuses it like a network failure
      const ws = new srv.WebSocket(gate.down ? 'ws://offline.invalid/' : url);
      ws.name = name;
      return ws;
    }
  }
  return { WebSocket: GatedWebSocket, gate };
}

const STORES = ['kv', 'chats', 'messages', 'byId', 'outbox', 'transfers', 'archives', 'archived'];
/** Makes every call of a storage take `ms` milliseconds, as IndexedDB's do. */
export function slowStorage(storage, ms) {
  for (const k of Object.getOwnPropertyNames(MemoryStorage.prototype)) {
    if (!/^(kv|chat|msg|outbox|transfer|archive|record)/.test(k)) continue;
    const call = storage[k].bind(storage);
    storage[k] = async (...args) => { await new Promise((r) => setTimeout(r, ms)); return call(...args); };
  }
  return storage;
}

const WRITES = ['kvSet', 'kvDel', 'chatPut', 'chatDel', 'msgPut', 'msgPatch', 'msgDel', 'recordPut', 'outboxPut', 'outboxDel', 'outboxFile', 'transferPut', 'transferDel',
  'archivePut', 'archiveSet', 'archiveDel'];

/** A copy of a MemoryStorage, as a restarted app finds it. */
export function copyStorage(storage) {
  const copy = new MemoryStorage();
  for (const k of STORES) copy[k] = structuredClone(storage[k]);
  return copy;
}

/**
 * Makes a MemoryStorage stop for good after `n` more writes, as if the app
 * were killed there: a later write never ends. What is written inside
 * another write (recordPut) counts as part of it. Returns {writes}, how
 * many were asked for so far: more than `n` means that it stopped.
 */
export function killAfter(storage, n) {
  const state = { writes: 0 };
  let inside = false;
  for (const name of WRITES) {
    const f = storage[name].bind(storage);
    storage[name] = async (...a) => {
      if (inside) return f(...a);
      if (++state.writes > n) return new Promise(() => {});
      inside = true;
      try { return await f(...a); } finally { inside = false; }
    };
  }
  return state;
}
