// The chat list asks who the contacts are with every message: that is
// worked out once per state of the account, and never shows an old one.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, newClient, waitFor, closeAllClients } from './helpers.js';

afterEach(closeAllClients);

test('the contacts are worked out once until the account changes, on every device', async () => {
  const { srv, people: { a } } = await world(['a']);
  const first = await a.newContact({ title: 'First', via: 'scan' });
  const d = await newClient(srv.WebSocket);
  await d.signIn(await a.accountKeyText());
  await waitFor(() => d.listChats().length === 1);
  const titles = (c) => c.contacts().map((x) => x.title).sort();
  const before = d.chats.directChats();
  d.listChats();
  assert.equal(d.chats.directChats(), before, 'nothing changed, nothing is worked out');

  // a new contact, another title, a replaced and a hidden one show at once
  const second = await a.newContact({ title: 'Second', via: 'scan' });
  assert.deepEqual(titles(a), ['First', 'Second']);
  await waitFor(() => titles(d).length === 2);
  await a.renameContact(first.chatId, 'Renamed');
  assert.deepEqual(titles(a), ['Renamed', 'Second']);
  await waitFor(() => titles(d).includes('Renamed'));
  await a.newContact({ title: 'New key', via: 'scan', replaces: second.chatId });
  for (const c of [a, d]) {
    await waitFor(() => c.listChats().length === 3 && c.getChat(second.chatId).replaced);
    assert.deepEqual(titles(c), ['New key', 'Renamed']);
    assert.equal(c.getChat(first.chatId).replaced, false);
  }
  await a.hide(first.chatId);
  for (const c of [a, d]) {
    await waitFor(() => c.getChat(first.chatId).left);
    assert.deepEqual(titles(c), ['New key']);
    assert.equal(c.getChat(first.chatId).replaced, false, 'hidden, not replaced');
  }
});
