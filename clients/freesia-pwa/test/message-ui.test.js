// Small pieces of the interface under the fake DOM: the feed's view of one
// message (js/ui/message.js), a chat's badge and the note on its key
// (js/ui/dom.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement } from './fake-dom.js';
import { world, closeAllClients } from './helpers.js';

installFakeDom();
FakeElement.prototype.replaceWith = function replaceWith(n) {
  const p = this.parentNode;
  if (p) { p.childNodes[p.childNodes.indexOf(this)] = n; n.parentNode = p; }
};
const { messageItem } = await import('../js/ui/message.js');
const { stateBadge, keyNote } = await import('../js/ui/dom.js');

test('a message from a newer version shows a note, unless it is quiet', () => {
  assert.equal(messageItem({}, { type: 'receipt', shown: false, placeholder: 'newer-version' }).el, null,
    'a quiet record of an unknown type is skipped (draft, "Reader Rules")');
  assert.equal(messageItem({}, { type: 'poll', shown: true, placeholder: 'newer-version' }).el.tagName, 'LI');
});

test('a contact without a name is not shown as one who has not joined', () => {
  const chat = { kind: 'direct', title: 'Friend' };
  assert.notEqual(stateBadge({ ...chat, peerName: null }), null);
  assert.equal(stateBadge({ ...chat, peerName: '' }), null);
  assert.equal(stateBadge({ ...chat, peerName: 'Bob' }), null);
});

test('the note on the key says how it was exchanged, and only once somebody has joined', () => {
  const chat = { kind: 'direct', title: 'Friend' };
  assert.equal(keyNote({ ...chat, via: 'scan', peerName: null }), null);
  assert.equal(keyNote({ ...chat, via: 'scan', peerName: '' }), 'Key exchanged in person.');
  assert.equal(keyNote({ ...chat, via: 'text', peerName: 'Bob' }), 'Key exchanged as text.');
  assert.equal(keyNote({ kind: 'group', via: null, peerName: null }), null);
});

test('a downloaded file is shown without reading it into memory', async () => {
  const { people: { Alice } } = await world(['Alice']);
  const asked = [];
  const size = 200e6;
  Alice.readFile = () => assert.fail('the whole file was read');
  Alice.fileStore.read = () => assert.fail('the store was read');
  Alice.fileStore.blob = async () => ({ size, slice: (from, to) => { asked.push([from, to]); return new Blob([new Uint8Array(to - from)]); } });
  const feed = { app: { client: Alice }, chatId: 'c', group: false, blobURL: () => 'blob:x', onTransfer() {}, refresh() {} };
  const { File } = globalThis;
  let parts;
  globalThis.File = class { constructor(p) { parts = p; } };
  try {
    const item = messageItem(feed, { seq: 1, id: 'm', ts: 1, type: 'file', own: false, shown: true, author: { status: 'peer', name: 'Bob' },
      file: { file: 'f', name: 'backup.zip', mime: 'application/zip', size, hash: 'h', download: { status: 'complete', key: 'k' } } });
    await item.loaded;
    assert.deepEqual(asked, [[0, 32]]);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].size, size);
  } finally {
    globalThis.File = File;
    closeAllClients();
  }
});
