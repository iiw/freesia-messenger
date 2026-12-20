// Save in a Safari tab on iOS goes through the share sheet (Save to
// Files): a download left the file's blob URL in the tab, which came back
// as "WebKitBlobResource error 1" once Safari was closed (iOS Simulator,
// 2026-12-18). The Home Screen app and other systems keep the download.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement } from './fake-dom.js';

installFakeDom();
document.body = new FakeElement('body');
let standalone = false;
let shareAnswer;
const shared = [];
const clicked = [];
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_4 like Mac OS X)',
    platform: 'iPhone',
    maxTouchPoints: 5,
    canShare: ({ files }) => files.length > 0,
    share: async ({ files }) => { shared.push(files[0]); return shareAnswer(); },
  },
});
globalThis.matchMedia = (q) => ({ matches: q === '(display-mode: standalone)' && standalone });
globalThis.File ??= class File extends Blob { constructor(parts, name, o) { super(parts, o); this.name = name; } };
URL.createObjectURL = () => 'blob:x';
URL.revokeObjectURL = () => {};
FakeElement.prototype.click = function click() { clicked.push(this.attributes.get('download') ?? this.download); };

const { download } = await import('../js/ui/dom.js');

beforeEach(() => {
  standalone = false;
  shareAnswer = async () => {};
  shared.length = 0;
  clicked.length = 0;
});
const settle = () => new Promise(setImmediate);

test('in a Safari tab on iOS, Save opens the share sheet and leaves no download in the tab', async () => {
  download(new Uint8Array([1, 2, 3]), 'notes.txt', 'text/plain');
  await settle();
  assert.equal(shared.length, 1);
  assert.equal(shared[0].name, 'notes.txt');
  assert.equal(shared[0].type, 'text/plain');
  assert.deepEqual(clicked, []);
});

test('closing the share sheet saves nothing, and a refused share falls back to the download', async () => {
  shareAnswer = async () => { throw new DOMException('closed', 'AbortError'); };
  download(new Uint8Array([1]), 'a.bin');
  await settle();
  assert.deepEqual(clicked, []);
  // no tap left (an export built after an await): the download as before
  shareAnswer = async () => { throw new DOMException('no tap', 'NotAllowedError'); };
  download(new Uint8Array([1]), 'b.zip', 'application/zip');
  await settle();
  assert.deepEqual(clicked, ['b.zip']);
});

test('the Home Screen app downloads as before', async () => {
  standalone = true;
  download(new Uint8Array([1]), 'c.json', 'application/json');
  await settle();
  assert.equal(shared.length, 0);
  assert.deepEqual(clicked, ['c.json']);
});
