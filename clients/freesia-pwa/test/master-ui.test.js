// Screens of the account key change (js/ui/master.js) under the fake DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './fake-dom.js';

installFakeDom();
const { stoppedScreen } = await import('../js/ui/master.js');

test('a stopped account with a new account box made from it shows the new key, not the stopped screen', () => {
  const left = [];
  const app = { leave: (name) => { left.push(name); return null; } };
  // "Make a new account box" leaves the account stopped until the user has
  // saved the new key: the stopped screen must hand over to the key
  const client = {
    masterChange: () => ({ reason: 'recreate', phase: 'save', keyText: 'k' }),
    accountState: () => ({ stopped: 'gone' }),
  };
  assert.equal(stoppedScreen({ ...app, client }), null);
  assert.deepEqual(left, ['newKey']);
});

test('a device in the middle of its own change whose key was changed on another device is told so', () => {
  const left = [];
  const app = { leave: (name) => { left.push(name); return null; } };
  // a leak change waits for its new key to be saved when another device's
  // change moves the account: the new key here will be thrown away
  const client = {
    masterChange: () => ({ reason: 'leak', phase: 'save', keyText: 'k' }),
    accountState: () => ({ stopped: 'moved' }),
  };
  const screen = stoppedScreen({ ...app, client, header: () => null });
  assert.deepEqual(left, []);
  assert.ok(screen, 'the stopped screen is shown');
});
