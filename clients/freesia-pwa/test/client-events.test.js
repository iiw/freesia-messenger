// The client's event emitter (js/client.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../js/client.js';

const emitter = () => {
  const e = { listeners: new Map() };
  for (const m of ['on', 'off', 'emit']) e[m] = Client.prototype[m].bind(e);
  return e;
};

test('a listener that replaces itself while an event is emitted runs once, not forever', () => {
  const e = emitter();
  let runs = 0;
  // as a screen does when it renders again on an event: its listener goes, a new one comes
  const listen = () => {
    const off = e.on('chats-changed', () => {
      runs++;
      if (runs > 5) throw new Error('loops');
      off();
      listen();
    });
  };
  listen();
  e.emit('chats-changed', {});
  assert.equal(runs, 1);
  e.emit('chats-changed', {});
  assert.equal(runs, 2);
});

test('a listener removed by an earlier one during the same event is not called', () => {
  const e = emitter();
  const calls = [];
  let offB = null;
  e.on('x', () => { calls.push('a'); offB(); });
  offB = e.on('x', () => calls.push('b'));
  e.emit('x');
  assert.deepEqual(calls, ['a']);
});
