// Counts the invitation readings (msgOfType(chat, 'invite')) the chat list
// makes during one reconnection with N direct chats: (1) nothing new,
// (2) a new message in every chat while offline, so that the order of the
// list changes at each synced box. Review 17: a reading per changed order
// made N*N reads.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const imp = (p) => import(path.join(root, p));
const { installFakeDom, FakeElement } = await imp('test/fake-dom.js');
const { FakeServer, randomInvite } = await imp('test/fake-server.js');
const { newClient, waitFor, closeAllClients, gatedWebSocket } = await imp('test/helpers.js');

installFakeDom();
Object.assign(FakeElement.prototype, {
  removeEventListener() {}, removeAttribute(k) { this.attributes.delete(k); }, closest: () => null,
  showModal() { this.open = true; }, close() { this.open = false; }, isConnected: true, value: '',
});
globalThis.Element = FakeElement;
Object.assign(document, { visibilityState: 'visible', body: new FakeElement('body'),
  querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = () => ({ matches: false });
globalThis.window = { addEventListener() {}, removeEventListener() {}, scrollTo() {}, scrollY: 0, ot: { toast() {} }, matchMedia };
globalThis.history = { pushState() {}, back() {}, go() {} };
FakeElement.prototype.insertBefore ??= function (node, ref) {
  node.parentNode?.childNodes && (node.parentNode.childNodes = node.parentNode.childNodes.filter((x) => x !== node));
  node.parentNode = this;
  const i = ref ? this.childNodes.indexOf(ref) : -1;
  if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
  return node;
};
FakeElement.prototype.getBoundingClientRect ??= () => ({ top: 0, left: 0, width: 0, height: 0 });
FakeElement.prototype.animate ??= () => ({ finished: Promise.resolve(), cancel() {} });
globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 0);
globalThis.cancelAnimationFrame ??= (n) => clearTimeout(n);
const { App } = await imp('js/ui/app.js');
const { chatsScreen } = await imp('js/ui/chats.js');
after(closeAllClients);

const N = Number(process.env.N || 40);
const settle = () => new Promise((r) => setTimeout(r, 1500));

test(`invitation readings per reconnection, ${N} direct chats (${root})`, async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const T = { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } };
  const Alice = await newClient(net.WebSocket, T);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Bob = await newClient(srv.WebSocket, T);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const bobChats = [];
  for (let i = 0; i < N; i++) {
    const ab = await Alice.newContact({ title: 'B' + i });
    const ba = await Bob.addContact({ keyText: ab.keyText, title: 'A' + i });
    bobChats.push(ba.chatId);
  }
  await waitFor(() => Alice.listChats().filter((c) => c.peerName).length === N, 30000, 'hellos');

  const a = new App(new FakeElement('main'), Alice);
  a.register('chats', chatsScreen);
  a.register('chat', () => new FakeElement('section'));
  a.reset('chats');
  await settle();

  let reads = 0;
  const orig = Alice.storage.msgOfType.bind(Alice.storage);
  Alice.storage.msgOfType = (chatId, type) => { if (type === 'invite') reads++; return orig(chatId, type); };

  const reconnect = async (meanwhile) => {
    net.gate.down = true;
    srv.dropAll();
    await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
    await meanwhile?.();
    reads = 0;
    net.gate.down = false; Alice.online?.(); Alice.wake();
    await waitFor(() => Alice.status()[srv.url] === 'open', 5000, 'online');
    await settle();
    return reads;
  };

  const quiet = await reconnect();
  // newest message first in the chat synced last: the order changes at each box
  let k = 0;
  const busy = await reconnect(async () => {
    for (const id of [...bobChats].reverse()) await Bob.send(id, 'm' + k++);
    await waitFor(async () => true, 10);
    await new Promise((r) => setTimeout(r, 500));
  });
  await waitFor(() => Alice.listChats().filter((c) => c.preview?.text?.startsWith('m')).length === N, 20000, 'all messages');
  // online: live messages in 20 chats, each moving its chat to the top
  await settle();
  reads = 0;
  for (const id of bobChats.slice(0, 20)) await Bob.send(id, 'live' + k++);
  await waitFor(() => Alice.listChats().filter((c) => c.preview?.text?.startsWith('live')).length === 20, 20000, 'live messages');
  await settle();
  const live = reads;
  console.log(JSON.stringify({ root: path.basename(path.dirname(path.dirname(root))), N, quietReconnectReads: quiet, reconnectWithNewMessagesReads: busy,
    readingsQuiet: quiet / N, readingsBusy: busy / N, liveMessagesIn20ChatsReads: live }));
  assert.ok(quiet <= 3 * N, `a reconnection with nothing new read the invitations ${quiet / N} times`);
  assert.ok(busy <= 3 * N, `a reconnection with new messages read the invitations ${busy / N} times`);
});
