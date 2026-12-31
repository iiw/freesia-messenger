// Browser check of the core: ES modules without a bundler, libsodium under
// the Content Security Policy, the test vectors, IDBStorage, OPFSFileStore,
// and two clients talking through the in-memory server. Results go to #out
// as text.

import { boxKeys, sealText, H } from '../js/crypto.js';
import { hex, unhex, utf8 } from '../js/json.js';
import { IDBStorage } from '../js/db.js';
import { Client } from '../js/client.js';
import { MemoryFileStore } from '../js/files.js';
import { OPFSFileStore } from '../js/opfs.js';
import { FakeServer, randomInvite } from './fake-server.js';

const out = document.getElementById('out');
const log = (s) => { out.textContent += s + '\n'; };
const results = { pass: 0, fail: 0 };
const check = (ok, what) => { ok ? results.pass++ : results.fail++; log((ok ? 'ok   ' : 'FAIL ') + what); };

async function waitFor(cond, ms = 5000) {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

try {
  const V = await (await fetch('../../../spec/test-vectors.json')).json();
  for (const d of V.derivation) if (d.box_id) check(hex(boxKeys(unhex(d.secret)).id) === d.box_id, 'derive ' + d.name);
  for (const r of V.records) {
    if (r.json === undefined) continue;
    check(hex(sealText(boxKeys(unhex(r.secret)), r.json, unhex(r.nonce))) === r.record, 'record ' + r.name);
  }
  check(hex(H(utf8(V.invite_codes[0].normalized), 32)) === V.invite_codes[0].code_hash, 'invite hash');

  const db = await IDBStorage.open('freesia-browser-check-' + Date.now());
  await db.msgPut({ chatId: 'c', seq: 2, id: 'x', text: 'b' });
  await db.recordPut({ id: 'c', unread: 1 }, { chatId: 'c', seq: 1, id: 'y', text: 'a', bytes: new Uint8Array([1, 2]) });
  check((await db.chatGet('c')).unread === 1, 'IndexedDB: recordPut writes the chat too');
  // both or neither: a chat that cannot be cloned stops the message too
  let refused = false;
  try { await db.recordPut({ id: 'c', unread: () => {} }, { chatId: 'c', seq: 9, id: 'z', text: 'z' }); } catch { refused = true; }
  check(refused && (await db.msgGet('c', 9)) === undefined, 'IndexedDB: recordPut writes both or neither');
  await db.recordPut({ id: 'c', unread: 2 }, { chatId: 'c', seq: 3, id: 'r' }, [{ seq: 1, fields: { mark: 1 } }, { seq: 2, fields: { mark: 2 } }]);
  check((await db.msgGet('c', 1)).mark === 1 && (await db.msgGet('c', 2)).mark === 2 && (await db.msgGet('c', 1)).text === 'a', 'IndexedDB: recordPut changes several messages');
  refused = false;
  try { await db.recordPut({ id: 'c', unread: 3 }, { chatId: 'c', seq: 4, id: 's' }, [{ seq: 1, fields: { mark: 3 } }, { seq: 2, fields: { mark: () => {} } }]); } catch { refused = true; }
  check(refused && (await db.msgGet('c', 1)).mark === 1 && !(await db.msgGet('c', 4)) && (await db.chatGet('c')).unread === 2, 'IndexedDB: recordPut changes all of them or none');
  await db.msgDel?.('c', 3);
  await db.transferPut({ fileId: 'f', key: 'out/f' });
  await db.outboxFile({ id: 'o', chatId: 'c' }, 'f');
  check((await db.outboxGet('o')).chatId === 'c' && (await db.transferGet('f')) === undefined, 'IndexedDB: the message of a file takes the place of its transfer');
  const list = await db.msgList('c', { limit: 10 });
  check(list.map((m) => m.text).join() === 'a,b', 'IndexedDB: messages in order');
  check((await db.msgList('c', { after: 1, limit: 10 })).map((m) => m.text).join() === 'b', 'IndexedDB: messages after a number');
  check((await db.msgById('c', 'y')).bytes[1] === 2, 'IndexedDB: index by id, Uint8Array kept');
  await db.clear();

  // the indexes of version 4 (review 16): what is read without whole histories
  const fileMsg = (chatId, seq, name, download) => ({ chatId, seq, id: 'f' + seq, type: 'file', file: { file: 'id' + seq, name }, ...(download && { download }) });
  await db.msgPut({ chatId: 'c', seq: 1, id: 'i1', type: 'invite', invite: { secret: 's' } });
  await db.msgPut({ chatId: 'c', seq: 2, id: 't2', type: 'text', text: 'Hello there' });
  await db.msgPut(fileMsg('c', 3, 'Photo.jpg'));
  await db.msgPut(fileMsg('d', 1, 'other.png'));
  await db.msgPut({ ...fileMsg('d', 2, 'same.png'), file: { file: 'id3', name: 'same.png' } });
  check((await db.msgOfType('c', 'invite')).map((m) => m.seq).join() === '1', 'IndexedDB: messages of a type');
  check((await db.msgToFetch()).length === 3 && (await db.msgToFetch('c')).map((m) => m.seq).join() === '3', 'IndexedDB: files to download');
  const done3 = await db.msgGet('c', 3);
  done3.download = { status: 'complete', key: 'k' };
  await db.msgPut(done3);
  check((await db.msgToFetch('c')).length === 0 && !('toFetch' in await db.msgGet('c', 3)), 'IndexedDB: a downloaded file leaves the index');
  check((await db.msgKeysByFile('id3')).map((k) => k.join(':')).sort().join() === 'c:3,d:2', 'IndexedDB: messages by file');
  const has = (q) => (x) => x.toLowerCase().includes(q);
  check((await db.msgSearch(undefined, has('photo'))).map((m) => m.seq).join() === '3', 'IndexedDB: search in file names');
  check((await db.msgSearch('c', has('there'))).map((m) => m.seq).join() === '2', 'IndexedDB: search in texts of a chat');
  check((await db.msgSearch('d', has('there'))).length === 0, 'IndexedDB: search of a chat stays in it');
  await db.close();

  // a database of version 3 gets the indexes, its files to download too
  const old = 'freesia-browser-check-v3-' + Date.now();
  await new Promise((resolve, reject) => {
    const o = indexedDB.open(old, 3);
    o.onupgradeneeded = () => {
      const d = o.result;
      for (const n of ['kv', 'outbox']) d.createObjectStore(n, n === 'outbox' ? { keyPath: 'id' } : undefined);
      d.createObjectStore('chats', { keyPath: 'id' });
      d.createObjectStore('transfers', { keyPath: 'fileId' });
      d.createObjectStore('archives', { keyPath: 'id' });
      d.createObjectStore('archiveMsgs');
      const m = d.createObjectStore('messages', { keyPath: ['chatId', 'seq'] });
      m.createIndex('byId', ['chatId', 'id'], { unique: false });
      m.put(fileMsg('c', 1, 'a.jpg'));
      m.put(fileMsg('c', 2, 'b.jpg', { status: 'freed', key: null }));
      m.put({ chatId: 'c', seq: 3, id: 'i3', type: 'invite', invite: {} });
    };
    o.onsuccess = () => { o.result.close(); resolve(); };
    o.onerror = () => reject(o.error);
  });
  const up = await IDBStorage.open(old);
  check((await up.msgToFetch()).map((m) => m.seq).join() === '1', 'IndexedDB: version 3 upgraded, files to download found');
  check((await up.msgOfType('c', 'invite')).length === 1, 'IndexedDB: version 3 upgraded, messages of a type found');
  await up.close();
  indexedDB.deleteDatabase(old);

  // a database of a newer version than this one (after a rollback of the
  // app): the open fails with VersionError, which main.js answers with
  // its Update screen (review 17)
  const newer = 'freesia-browser-newer-' + Date.now();
  await new Promise((resolve, reject) => {
    const r = indexedDB.open(newer, 99);
    r.onsuccess = () => { r.result.close(); resolve(); };
    r.onerror = () => reject(r.error);
  });
  let opened = null;
  try {
    await (await IDBStorage.open(newer)).close();
  } catch (e) {
    opened = e;
  }
  check(opened?.name === 'VersionError', 'IndexedDB: a newer database is refused with VersionError');
  indexedDB.deleteDatabase(newer);

  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const mk = async (name, fileStore) => {
    const c = await Client.open({ storage: await IDBStorage.open('freesia-check-' + name + Date.now()),
      fileStore, WebSocket: srv.WebSocket });
    await c.createAccount({ server: srv.url, invite, name });
    return c;
  };
  const alice = await mk('Alice', new OPFSFileStore());
  const bob = await mk('Bob', new MemoryFileStore());
  const { chatId, keyText } = await alice.newContact({ title: 'Bob' });
  await bob.addContact({ keyText, title: 'Alice' });
  await bob.send(chatId, 'hello from the browser');
  await waitFor(async () => (await alice.messages(chatId)).some((m) => m.text === 'hello from the browser'));
  check(true, 'two clients exchange a message over IndexedDB storage');
  // alice keeps files in this browser's own store (OPFS), bob in memory
  const sent = [];
  for (const [from, to, salt] of [[bob, alice, 7], [alice, bob, 11]]) {
    const data = new Uint8Array(1_500_000).map((_, i) => i * salt);
    const { fileId } = await from.sendFile(chatId, { data: new File([data], 'a.bin'), name: 'a.bin' });
    sent.push(fileId);
    let m;
    await waitFor(async () => (m = (await to.messages(chatId)).find((x) => x.type === 'file' && x.file.file === fileId)));
    const r = await to.downloadFile(chatId, m.seq);
    const back = await to.readFile(r.key);
    check(r.status === 'complete' && hex(H(back, 32)) === hex(H(data, 32)), `a file ${from === alice ? 'from' : 'into'} the file store of this browser`);
    const own = (await alice.fileStore.keys()).filter((k) => k.includes(fileId));
    check(own.length === 1 && own[0].startsWith('file/'), 'one copy of it is kept');
  }
  await alice.freeFileSpace(chatId);
  // the store belongs to the origin: an app opened there has files in it too
  check(!(await alice.fileStore.keys()).some((k) => sent.some((id) => k.includes(id))), 'the copies are deleted when space is freed');
  alice.close(); bob.close();
} catch (e) {
  check(false, 'exception: ' + (e && e.stack || e));
}
log(`\n${results.pass} passed, ${results.fail} failed`);
document.title = results.fail ? 'FAIL' : 'PASS';
