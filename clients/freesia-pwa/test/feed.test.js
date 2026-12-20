// The chat feed's keys (js/ui/message.js): a message keeps its place in the
// feed from the upload, through the queue, to its stored copy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedKey, aliasKey, planFeed, contentSig } from '../js/ui/message.js';

const own = { own: true, author: { status: 'own' }, shown: true };

test('a text keeps its key and its content from queued to stored', () => {
  const queued = { ...own, chatId: 'c', seq: null, id: 'm1', from: null, ts: 5, type: 'text', pending: true, failed: false, waiting: false, text: 'hi' };
  const stored = { ...own, chatId: 'c', seq: 7, id: 'm1', from: 'me', serverTs: 6, ts: 5, type: 'text', pending: false, text: 'hi',
    author: { status: 'own', contacts: [], name: 'Alice', confirmed: true } };
  assert.equal(feedKey(queued), feedKey(stored));
  assert.equal(contentSig(queued), contentSig(stored), 'only the state differs: patched in place');
  assert.notEqual(contentSig(stored), contentSig({ ...stored, text: 'other' }));
});

test('an upload, its queued message and the stored one are one item', () => {
  const file = { file: 'F', name: 'a.png', mime: 'image/png', size: 10, thumb: 'AAAA' };
  const upload = { ...own, seq: null, id: 'F', ts: 1, type: 'file', pending: true, file, upload: { done: 0, total: 1 } };
  const queued = { ...own, seq: null, id: 'm2', ts: 2, type: 'file', pending: true, file };
  const stored = { ...own, seq: 9, id: 'm2', ts: 2, type: 'file', pending: false, file: { ...file, first: 1, last: 1, skip: [], hash: 'h', download: null } };
  assert.equal(feedKey(upload), 'u:F');
  assert.equal(aliasKey(queued), 'u:F');
  assert.equal(aliasKey(stored), 'u:F');
  assert.equal(aliasKey(upload), null);
  assert.equal(contentSig(upload), contentSig(queued));
  assert.equal(contentSig(queued), contentSig(stored));
  // both in one page for a moment: the message replaces the upload
  assert.deepEqual(planFeed([upload, queued]).map((x) => x.key), ['m:m2']);
});

test('someone else\'s file has no alias, and a repeated key counts once', () => {
  const a = { seq: 1, id: 'x', own: false, type: 'file', file: { file: 'F' } };
  assert.equal(aliasKey(a), null);
  assert.deepEqual(planFeed([a, { ...a, seq: 2 }]).map((x) => x.key), ['m:x']);
  assert.equal(feedKey({ seq: 3 }), 's:3', 'a message without an id goes by its seq');
});
