// "Create chat" while the server cannot be reached (review 12 and its
// check): once the creation answers `queued`, the screen leaves the form,
// so a second tap makes no second chat, and shows the key once the chat
// is made.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement } from './fake-dom.js';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, closeAllClients, gatedWebSocket } from './helpers.js';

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
const { App } = await import('../js/ui/app.js');
const { addContactScreen, shareKeyScreen } = await import('../js/ui/contacts.js');
const { newGroupScreen } = await import('../js/ui/groups.js');
after(closeAllClients);

const find = (node, pred) => {
  if (node instanceof FakeElement && pred(node)) return node;
  for (const c of node.childNodes) { const f = find(c, pred); if (f) return f; }
  return null;
};
const text = (n) => n.data ?? n.childNodes.map(text).join('');
const fire = (el, type) => { for (const [t, f] of el.listeners) if (t === type) f({ preventDefault() {}, currentTarget: el }); };

test('"Create chat" offline leaves the form for the key, shown once the chat is made', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } });
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');

  const a = new App(new FakeElement('main'), Alice);
  a.register('chats', () => new FakeElement('section'));
  a.register('addContact', addContactScreen);
  a.register('shareKey', shareKeyScreen);
  a.reset('chats');
  a.go('addContact');
  find(a.root, (e) => e.tagName === 'INPUT').value = 'Carol';
  fire(find(a.root, (e) => e.tagName === 'FORM'), 'submit');
  await waitFor(() => a.current.name === 'shareKey', 3000, 'the key screen');
  assert.match(text(a.root), /as soon as the server can be reached/);
  assert.equal(find(a.root, (e) => e.tagName === 'FORM'), null, 'no form to tap again');

  net.gate.down = false; Alice.online?.(); Alice.wake();
  await waitFor(() => /Show code/.test(text(a.root)), 5000, 'the key once the chat is made');
  assert.equal(a.current.name, 'shareKey');
  assert.equal(Alice.listChats().filter((c) => c.title === 'Carol').length, 1);
});

test('a chat the server refuses for good after `queued` leaves the key screen for the chat', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const orig = srv._handle.bind(srv);
  srv._handle = (conn, h, record) => {
    if (srv.failNew && h.t === 'put' && !srv.boxes.has(h.box) && h.invite !== undefined) return srv._sendText(conn, { t: 'err', n: h.n, code: 'toolarge' });
    return orig(conn, h, record);
  };
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } });
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
  const a = new App(new FakeElement('main'), Alice);
  a.register('chats', () => new FakeElement('section'));
  a.register('chat', () => new FakeElement('section'));
  a.register('addContact', addContactScreen);
  a.register('shareKey', shareKeyScreen);
  a.reset('chats');
  a.go('addContact');
  find(a.root, (e) => e.tagName === 'INPUT').value = 'Carol';
  fire(find(a.root, (e) => e.tagName === 'FORM'), 'submit');
  await waitFor(() => a.current.name === 'shareKey', 3000, 'the key screen');
  srv.failNew = true;
  net.gate.down = false; Alice.online?.(); Alice.wake();
  await waitFor(() => a.current.name === 'chat', 5000, 'the chat, not a key of boxes never made');
  const carol = Alice.listChats().find((c) => c.title === 'Carol');
  assert.throws(() => Alice.chatKeyText(carol.id), { code: 'deleted' });
});

// review 13: a key added and a group made offline answered nothing
test('a key added offline leaves the screen; a group made offline opens its chat', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const Alice = await newClient(net.WebSocket, { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } });
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Carol = await newClient(srv.WebSocket, { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } });
  await Carol.createAccount({ server: srv.url, invite, name: 'Carol' });
  const carol = await Carol.newContact({ title: 'Alice' });
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');

  const a = new App(new FakeElement('main'), Alice);
  a.register('chats', () => new FakeElement('section'));
  a.register('chat', () => new FakeElement('section'));
  a.register('addContact', addContactScreen);
  a.register('newGroup', newGroupScreen);
  a.reset('chats');
  a.go('addContact');
  const forms = [];
  (function all(n) { if (n instanceof FakeElement) { if (n.tagName === 'FORM') forms.push(n); n.childNodes.forEach(all); } })(a.root);
  const keyForm = forms[1];
  find(keyForm, (e) => e.tagName === 'INPUT').value = carol.keyText;
  fire(keyForm, 'submit');
  await waitFor(() => a.current.name === 'chats', 3000, 'back to the chats');

  a.go('newGroup');
  find(a.root, (e) => e.tagName === 'INPUT').value = 'Family';
  fire(find(a.root, (e) => e.tagName === 'FORM'), 'submit');
  await waitFor(() => a.current.name === 'chat', 3000, 'the waiting group');
  assert.ok(Alice.getChat(a.current.params.chatId).pending);

  net.gate.down = false; Alice.online?.(); Alice.wake();
  await waitFor(() => Alice.listChats().some((c) => c.id === carol.chatId), 5000, 'the key added once online');
  await waitFor(() => !Alice.getChat(a.current.params.chatId).pending, 5000, 'the group made');
});

test('an invitation joined after `queued` leaves the chat list once the group is joined (review 16 check)', async () => {
  // what the chat list needs besides the screens above
  FakeElement.prototype.insertBefore ??= function (node, ref) {
    node.remove?.();
    node.parentNode = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
    return node;
  };
  FakeElement.prototype.getBoundingClientRect ??= () => ({ top: 0, left: 0, width: 0, height: 0 });
  FakeElement.prototype.animate ??= () => ({ finished: Promise.resolve(), cancel() {} });
  globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 0);
  globalThis.cancelAnimationFrame ??= (n) => clearTimeout(n);
  const { chatsScreen } = await import('../js/ui/chats.js');
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const net = gatedWebSocket(srv, 'A');
  const T = { timing: { backoffMin: 5, backoffMax: 20, answerWait: 300 } };
  const Alice = await newClient(net.WebSocket, T);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Bob = await newClient(srv.WebSocket, T);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const ab = await Alice.newContact({ title: 'Bob' });
  await Bob.addContact({ keyText: ab.keyText, title: 'Alice' });
  await waitFor(() => Alice.getChat(ab.chatId).peerName, 3000, 'hello');
  const g = await Bob.createGroup('Bobs');
  await Bob.inviteToGroup(g.chatId, Bob.listChats().find((c) => c.kind === 'direct').id);
  await waitFor(async () => (await Alice.pendingInvitations()).length === 1, 3000, 'invited');

  const a = new App(new FakeElement('main'), Alice);
  a.register('chats', chatsScreen);
  a.register('chat', () => new FakeElement('section'));
  a.reset('chats');
  const card = () => find(a.root, (e) => e.attributes?.get?.('class') === 'invitation' || e.className === 'invitation');
  await waitFor(() => card(), 3000, 'the invitation shown');
  net.gate.down = true;
  srv.dropAll();
  await waitFor(() => Alice.status()[srv.url] !== 'open', 3000, 'offline');
  const join = find(card(), (e) => e.tagName === 'BUTTON' && text(e) === 'Join');
  fire(join, 'click');
  await new Promise((r) => setTimeout(r, 600)); // `queued`
  assert.ok(card(), 'still invited while offline');

  net.gate.down = false; Alice.online?.(); Alice.wake();
  await waitFor(() => Alice.listChats().some((c) => c.id === g.chatId && !c.pending), 5000, 'joined once online');
  await waitFor(() => !card(), 3000, 'the card leaves the list');
});
