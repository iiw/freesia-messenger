// Two things the emulators found (2026-12-18): text typed in a chat is
// kept when the system Back key leaves it, and a file is shared with a
// type Chrome on Android accepts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement } from './fake-dom.js';

installFakeDom();
globalThis.matchMedia = () => ({ matches: false });
Object.assign(FakeElement.prototype, { blur() {}, focus() {}, isConnected: true });

const { composer } = await import('../js/ui/composer.js');
const { shareType } = await import('../js/ui/media.js');

test('a file is shared with the type of its bytes, else of its name, else as plain bytes', () => {
  assert.equal(shareType('notes.txt'), 'text/plain');
  assert.equal(shareType('Report.PDF'), 'application/pdf');
  assert.equal(shareType('song.mp3'), 'audio/mpeg');
  assert.equal(shareType('photo.bin', 'image/jpeg'), 'image/jpeg');
  assert.equal(shareType('clip.mov'), 'video/quicktime');
  // Chrome on Android refuses an .m4a as audio/mp4
  assert.equal(shareType('memo.m4a'), 'audio/x-m4a');
  assert.equal(shareType('archive.zip'), 'application/octet-stream');
  assert.equal(shareType('README'), 'application/octet-stream');
  assert.equal(shareType('.txt'), 'application/octet-stream');
  assert.equal(shareType('x.constructor'), 'application/octet-stream');
});

/** The little of App a composer uses; `run` stands for the client's send. */
function fakeApp(send) {
  const shown = [];
  return {
    drafts: new Map(),
    client: { send },
    run: (fn) => fn(),
    on() {},
    shown: (fn) => shown.push(fn),
    showNow: () => shown.splice(0).forEach((f) => f()),
  };
}
const chat = { id: 'c1', kind: 'direct' };
const type = (field, value) => {
  field.value = value;
  for (const [t, f] of field.listeners) if (t === 'input') f({});
};
const submit = async (el) => {
  for (const [t, f] of el.listeners) if (t === 'submit') await f({ preventDefault() {} });
  await new Promise(setImmediate);
};

test('text typed in a chat is there again when the chat opens again, in that chat only', () => {
  const app = fakeApp(async () => 'id');
  const first = composer(app, chat, () => {});
  type(first.field, 'not sent yet');
  // the chat's screen goes (Back), and comes again
  const again = composer(app, chat, () => {});
  assert.equal(again.field.value, 'not sent yet');
  // it counts as typed: Escape does not leave the chat (keys.js)
  assert.notEqual(again.field.value, again.field.defaultValue);
  assert.equal(composer(app, { id: 'c2', kind: 'direct' }, () => {}).field.value, '');
  type(again.field, '');
  assert.equal(composer(app, chat, () => {}).field.value, '');
  assert.equal(app.drafts.size, 0);
});

test('a sent text is no draft, and a text that could not be queued is one again', async () => {
  let ok = true;
  const app = fakeApp(async () => (ok ? 'id' : undefined));
  const c = composer(app, chat, () => {});
  type(c.field, 'hello');
  await submit(c.el);
  assert.equal(composer(app, chat, () => {}).field.value, '');
  ok = false;
  const d = composer(app, chat, () => {});
  type(d.field, 'again');
  await submit(d.el);
  assert.equal(d.field.value, 'again');
  assert.equal(composer(app, chat, () => {}).field.value, 'again');
});
