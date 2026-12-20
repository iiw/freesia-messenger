// An action that waits for a server must not move a user who went
// somewhere else meanwhile: the real App and its real screens over the
// fake DOM, with one call of the client held until the test lets it go on.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement } from './fake-dom.js';
import { world, connect, closeAllClients, waitFor } from './helpers.js';

installFakeDom();
Object.assign(FakeElement.prototype, {
  removeEventListener() {},
  removeAttribute(k) { this.attributes.delete(k); },
  closest: () => null,
  showModal() { this.open = true; },
  close() { this.open = false; fire(this, 'close'); },
  isConnected: true,
  value: '',
});
globalThis.Element = FakeElement;
Object.assign(document, {
  visibilityState: 'visible', body: new FakeElement('body'),
  querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
});
const pops = [];
const pop = () => setTimeout(() => pops.forEach((f) => f({})), 0);
globalThis.matchMedia = () => ({ matches: false });
globalThis.window = {
  addEventListener: (type, f) => { if (type === 'popstate') pops.push(f); },
  removeEventListener() {}, scrollTo() {}, scrollY: 0, ot: { toast() {} }, matchMedia,
};
globalThis.history = { pushState() {}, back: pop, go: pop };

const { App } = await import('../js/ui/app.js');
const { addContactScreen, shareKeyScreen } = await import('../js/ui/contacts.js');
const { newGroupScreen } = await import('../js/ui/groups.js');
const { accountNotices, restoreScreen } = await import('../js/ui/master.js');
const { chatMenu } = await import('../js/ui/chatmenu.js');

afterEach(closeAllClients);

function find(node, pred) {
  if (node instanceof FakeElement && pred(node)) return node;
  for (const c of node.childNodes) {
    const found = find(c, pred);
    if (found) return found;
  }
  return null;
}
const text = (n) => n.data ?? n.childNodes.map(text).join('');
const button = (root, label) => find(root, (e) => e.tagName === 'BUTTON' && text(e) === label);
const form = (root) => find(root, (e) => e.tagName === 'FORM');
function fire(el, type) {
  for (const [t, f] of el.listeners) if (t === type) f({ preventDefault() {}, currentTarget: el });
}
const dialog = () => document.body.childNodes.filter((n) => n.tagName === 'DIALOG').at(-1);

/** The app on its chat list; the chat screens are empty. */
function appOf(client) {
  const a = new App(new FakeElement('main'), client);
  for (const name of ['chats', 'chat', 'inviteMembers']) a.register(name, () => new FakeElement('section'));
  a.register('addContact', addContactScreen);
  a.register('shareKey', shareKeyScreen);
  a.register('newGroup', newGroupScreen);
  a.reset('chats');
  return a;
}

/** Holds the calls of client[method]; resolves `go()` once the call and what its screen does next are over. */
function hold(client, method) {
  const real = client[method].bind(client);
  let release, called;
  const gate = new Promise((r) => { release = r; });
  const ended = new Promise((r) => {
    client[method] = (...args) => { called = true; const p = gate.then(() => real(...args)); p.then(r, r); return p; };
  });
  return async () => {
    await waitFor(() => called, 2000, method);
    release();
    await ended;
    for (let i = 0; i < 3; i++) await new Promise(setImmediate);
  };
}

const CASES = [
  { name: 'Create chat', screen: 'addContact', method: 'newContact', next: 'shareKey' },
  { name: 'Create group', screen: 'newGroup', method: 'createGroup', next: 'inviteMembers' },
];
for (const c of CASES) {
  test(`"${c.name}" shows its next screen only to a user who waited`, async () => {
    const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
    const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
    const a = appOf(Alice);
    const start = () => {
      a.go(c.screen);
      const go = hold(Alice, c.method);
      const input = find(a.root, (e) => e.tagName === 'INPUT');
      input.value = 'Garden';
      fire(form(a.root), 'submit');
      return go;
    };

    let go = start();
    await go();
    assert.equal(a.current.name, c.next, 'the user waited');
    a.back();
    assert.equal(a.current.name, 'chats');

    go = start();
    a.back();
    await go();
    assert.equal(a.current.name, 'chats', 'the user went back');
    assert.equal(a.stack.length, 0);

    go = start();
    a.back();
    a.go('chat', { chatId });
    await go();
    assert.deepEqual(a.current, { name: 'chat', params: { chatId } }, 'the user opened another chat');
    a.back();
    assert.equal(a.current.name, 'chats');

    // the same screen again is another one: what is typed there stays
    go = start();
    a.back();
    a.go(c.screen);
    await go();
    assert.equal(a.current.name, c.screen);
    assert.equal(Alice.chats.rt.size, 5, 'each was made all the same');
  });
}

test('"Leave group" closes the group\'s screen and no other', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const a = appOf(Alice);
  for (const away of [false, true]) {
    const { chatId: g } = await Alice.createGroup('Garden');
    a.go('chat', { chatId: g });
    const go = hold(Alice, 'leave');
    const menu = chatMenu(a, Alice.getChat(g), () => {});
    fire(await waitFor(() => dialog() && button(dialog(), 'Leave group'), 2000, 'the menu'), 'click');
    await waitFor(() => dialog() && text(dialog()).includes('Leave group?') && form(dialog()), 2000, 'the question');
    fire(form(dialog()), 'submit');
    if (away) {
      a.back();
      a.go('chat', { chatId });
    }
    await go();
    await menu;
    assert.ok(Alice.getChat(g).left);
    if (away) assert.deepEqual(a.current, { name: 'chat', params: { chatId } });
    else assert.equal(a.current.name, 'chats');
  }
});

test('"Try again" of an unfinished key change leaves a user who went on alone', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const a = appOf(Alice);
  Alice.masterChange = () => ({ reason: 'leak', phase: 'close' });
  Alice.retryMasterChange = async () => ({ reason: 'leak', phase: 'close' });
  const go = hold(Alice, 'retryMasterChange');
  const b = find({ childNodes: accountNotices(a) }, (e) => e.tagName === 'BUTTON' && text(e) === 'Try again');
  fire(b, 'click');
  a.go('chat', { chatId });
  await go();
  assert.equal(a.current.name, 'chat', 'the user opened a chat');
});

test('"Add selected" of missing chats leaves a user who went on alone', async () => {
  const { people: { Alice, Bob } } = await world(['Alice', 'Bob']);
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const a = appOf(Alice);
  a.register('restore', restoreScreen);
  Alice.restoreOffer = () => [{ secret: 'x', kind: 'direct', title: 'Old', left: false }];
  Alice.restoreEntries = async () => ({ ok: true });
  a.go('restore');
  const box = find(a.root, (e) => e.tagName === 'INPUT');
  box.checked = true;
  const go = hold(Alice, 'restoreEntries');
  fire(form(a.root), 'submit');
  a.back(); // the browser's Back
  a.go('chat', { chatId });
  await go();
  assert.equal(a.current.name, 'chat');
});
