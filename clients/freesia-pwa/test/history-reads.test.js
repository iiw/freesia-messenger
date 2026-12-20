// What runs often must not read whole histories (review 16): the chat list
// looked for invitations in every message of every direct chat, each time it
// was shown, and the automatic downloads read every message at each start.
// A picture's message holds its thumbnail twice, about 80 KB, so 2 000
// pictures were 160 MB of strings each time. MemoryStorage counts in
// `reads` the messages the indexed methods hand out, as IndexedDB reads
// them; msgAll and msgEach, which read a whole history, must not run.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { world, connect, closeAllClients } from './helpers.js';
import { messagePages } from '../js/db.js';

afterEach(closeAllClients);

const N = 300;

async function full() {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const from = (await Alice.storage.msgAll(chatId)).find((m) => !m.own).from;
  for (let i = 0; i < N; i++) {
    const thumb = randomBytes(3000).toString('base64url');
    const file = { file: randomBytes(16).toString('base64url'), name: `IMG_${i}.jpg`, mime: 'image/jpeg', size: 2e6, thumb };
    await Alice.storage.msgPut({ chatId, seq: 1000 + i, serverTs: 1e12 + i, id: randomBytes(16).toString('base64url'), from, ts: 1e12 + i,
      type: 'file', json: JSON.stringify({ type: 'file', ...file }), own: false, known: true, valid: true, quiet: false,
      contiguous: true, group: false, file, download: { status: 'complete', key: 'k' + i } });
  }
  const whole = [];
  for (const name of ['msgAll', 'msgEach']) {
    const f = Alice.storage[name].bind(Alice.storage);
    Alice.storage[name] = (...a) => { whole.push(name); return f(...a); };
  }
  Alice.storage.reads = 0;
  return { Alice, chatId, whole };
}

test('the chat list, the automatic downloads and search read no whole history', async () => {
  const { Alice, chatId, whole } = await full();
  assert.deepEqual(await Alice.pendingInvitations(), []);
  assert.equal(Alice.storage.reads, 0, 'invitations: only invite messages are read');
  assert.deepEqual(whole, [], 'invitations');
  Alice.setAutoDownload(true);
  await Alice.auto.idle();
  assert.equal(Alice.storage.reads, 0, 'automatic downloads: only files not downloaded yet are read');
  assert.deepEqual(whole, [], 'automatic downloads');
  const found = await Alice.search('img_29');
  assert.equal(found.total, 11); // IMG_29, IMG_290 to IMG_299
  assert.equal(Alice.storage.reads, 11, 'search: only the messages that match are read');
  assert.equal((await Alice.search('img_7', { chatId })).total, 11);
  assert.deepEqual(whole, [], 'search');
});

test('a history is gone through a page at a time', async () => {
  const { Alice, chatId } = await full();
  const sizes = [];
  let last = -1;
  for await (const page of messagePages(Alice.storage, chatId, 100)) {
    sizes.push(page.length);
    for (const m of page) { assert.ok(m.seq > last, 'by seq'); last = m.seq; }
  }
  assert.ok(sizes.length >= 3 && sizes.every((n) => n <= 100), `pages of ${sizes}`);
  assert.equal(sizes.reduce((a, b) => a + b), (await Alice.storage.msgAll(chatId)).length);
});
