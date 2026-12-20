// Markup and scripts in what other people write (message texts, their
// names, group titles, file names) reach the screen as plain text (plan
// section 8, "Client security"): through the client core and the feed's
// view of a message (js/ui/message.js) under the fake DOM, which throws
// on any markup sink.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement, FakeText } from './fake-dom.js';
import { world, connect, waitFor, closeAllClients } from './helpers.js';
import { MAX_TITLE, MAX_GROUP_TITLE } from '../js/client.js';
import { random } from '../js/crypto.js';
import { b64u } from '../js/json.js';

installFakeDom();
const { messageItem } = await import('../js/ui/message.js');

afterEach(closeAllClients);

const EVIL = '<img src=x onerror="alert(1)"><script>alert(2)</script><b>bold</b>';

/** Every element and text node under el. */
function walk(el, out = { elements: [], texts: [] }) {
  if (el instanceof FakeText) out.texts.push(el.data);
  if (el instanceof FakeElement) {
    out.elements.push(el);
    for (const c of el.childNodes) walk(c, out);
  }
  return out;
}

test('markup in texts, names, group titles and file names is shown as text', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  assert.ok((await Bob.setName(`Bob ${EVIL}`)).ok);
  const { chatId: g } = await Alice.createGroup(`Garden ${EVIL}`);
  await Alice.inviteToGroup(g, ab);
  await waitFor(async () => (await Bob.pendingInvitations()).length === 1, 3000, 'invitation');
  await Bob.acceptInvitation((await Bob.pendingInvitations())[0].id);
  await Bob.send(g, `text ${EVIL}`);
  await Bob.sendFile(g, { data: new Uint8Array([1, 2, 3]), name: `file ${EVIL}.txt`, mime: 'text/html' });
  let msgs;
  await waitFor(async () => {
    msgs = (await Alice.messages(g)).filter((m) => m.shown && !m.own && (m.type === 'text' || m.type === 'file'));
    return msgs.length === 2 && msgs.every((m) => m.author?.name?.includes('<script>'));
  }, 5000, 'Bob\'s messages with his name');
  const inv = (await Alice.messages(ab)).filter((m) => m.type === 'invite');
  assert.equal(inv.length, 1);

  const app = { client: Alice, run: (f) => f() };
  const feed = (chatId, group) => ({ app, chatId, group, onTransfer: () => () => {}, refresh() {} });
  const views = [
    ...msgs.map((m) => messageItem(feed(g, true), m).el),
    ...inv.map((m) => messageItem(feed(ab, false), m).el),
  ];
  const found = { elements: [], texts: [] };
  for (const v of views) walk(v, found);
  const { elements, texts } = found;
  const all = texts.join('\n');
  // each, whole, as text
  for (const shown of [`text ${EVIL}`, `Bob ${EVIL}`.slice(0, 64), `file ${EVIL}.txt`, `Garden ${EVIL}`]) {
    assert.ok(all.includes(shown), `not shown as text: ${shown.slice(0, 8)}`);
  }
  const tags = new Set(elements.map((e) => e.tagName));
  for (const bad of ['SCRIPT', 'IMG', 'B', 'IFRAME', 'OBJECT', 'EMBED']) assert.ok(!tags.has(bad), `a ${bad} element was built`);
  for (const e of elements) {
    for (const k of e.attributes.keys()) assert.ok(!/^on/i.test(k), `an ${k} attribute was set`);
  }
});

test('names, titles and addresses that others chose do not fill the account', async () => {
  const { srv, people: { Mallory, Bob } } = await world(['Mallory', 'Bob']);
  // a client that does not cut what it writes
  const name = '🌱'.repeat(200000);
  await Mallory.setName(name);
  const contact = await Mallory.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText: contact.keyText });
  assert.equal(Bob.getChat(contact.chatId).title, '🌱'.repeat(MAX_TITLE / 2));

  const { chatId: g } = await Mallory.createGroup('Garden');
  const title = 'x' + name; // the limit falls in the middle of a character
  const key = { ...JSON.parse(Mallory.groupKeyText(g)), title };
  await Bob.addContact({ keyText: JSON.stringify(key) });
  assert.equal(Bob.getChat(g).title.length, 'Garden'.length, 'the group\'s own title is shown');
  const entries = () => Bob.account.current.blob.chats;
  const entry = entries().find((c) => c.kind === 'group');
  assert.equal(entry.title, 'x' + '🌱'.repeat(MAX_GROUP_TITLE / 2 - 1));

  const far = JSON.stringify({ ...JSON.parse(contact.keyText), server: srv.url + 'a'.repeat(700000), secret: b64u(random(32)) });
  await assert.rejects(Bob.addContact({ keyText: far }), (e) => e.code === 'invalid');
  assert.equal(entries().length, 2);
  assert.ok((await Bob.setName('Robert')).ok, 'the account still takes changes');
});
