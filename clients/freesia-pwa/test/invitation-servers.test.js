// Invitations to one group that name different servers: whoever knows the
// group's key can send one, and a group joined at the wrong server cannot
// be joined at the right one later.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, connect, waitFor, closeAllClients } from './helpers.js';
import { b64u } from '../js/json.js';

afterEach(closeAllClients);

const WRONG = 'wss://other.example/freesia';

/** Alice and Mallory know the group; both can write to Bob. */
async function setUp(url) {
  const { srv, people: { Alice, Mallory, Bob } } = await world(['Alice', 'Mallory', 'Bob'], {}, url);
  const ab = await connect(Alice, Bob, 'Bob', 'Alice');
  const mb = await connect(Mallory, Bob, 'Bob', 'Mallory');
  const { chatId: g } = await Alice.createGroup('Friends');
  const secret = b64u(Alice.chats.get(g).secret);
  const lie = (server = WRONG) => Mallory.chats.enqueue(Mallory.chats.get(mb), 'invite', { secret, server, title: 'Friends' });
  const pending = (n) => waitFor(async () => {
    const list = await Bob.pendingInvitations();
    return list.length === n && list;
  }, 3000, `${n} invitations`);
  const received = async (n) => waitFor(async () => (await Bob.storage.msgAll(mb)).filter((m) => m.type === 'invite').length === n);
  return { srv, Alice, Mallory, Bob, ab, mb, g, lie, pending, received };
}

test('each server has its own entry, and the user chooses', async () => {
  const { srv, Alice, Bob, ab, g, lie, pending } = await setUp();
  await Alice.inviteToGroup(g, ab);
  const [alone] = await pending(1);
  assert.equal(alone.differs, false);
  await lie();
  const list = await pending(2);
  assert.deepEqual(list.map((i) => [i.server, i.differs, i.ids.length, i.from[0].title]).sort(),
    [[srv.url, true, 1, 'Alice'], [WRONG, true, 1, 'Mallory']].sort());
  await Bob.acceptInvitation(list.find((i) => i.server === srv.url).id);
  assert.equal(Bob.chats.get(g).rec.server, srv.url);
  await pending(0);
});

test('declining one entry leaves the other', async () => {
  const { srv, Alice, Bob, ab, g, lie, pending } = await setUp();
  await Alice.inviteToGroup(g, ab);
  await lie();
  const list = await pending(2);
  for (const id of list.find((i) => i.server === WRONG).ids) await Bob.declineInvitation(id);
  const [left] = await pending(1);
  assert.deepEqual([left.server, left.differs], [srv.url, false]);
});

test('an invitation to a group the user left is listed only for the server the account has', async () => {
  const { srv, Alice, Bob, ab, g, lie, pending, received } = await setUp();
  await Alice.inviteToGroup(g, ab);
  await Bob.acceptInvitation((await pending(1))[0].id);
  await Bob.leave(g);
  await new Promise((r) => setTimeout(r, 5)); // the next invitation is later than the answer
  await lie();
  await received(1);
  assert.deepEqual(await Bob.pendingInvitations(), []);
  await Alice.inviteToGroup(g, ab);
  assert.equal((await pending(1))[0].server, srv.url);
});

test('the same server with and without its port is one entry', async () => {
  const { Alice, Bob, lie, received } = await setUp();
  await lie('wss://chat.example/f');
  await lie('wss://chat.example:443/f');
  await received(2);
  const list = await Bob.pendingInvitations();
  assert.deepEqual(list.map((i) => [i.ids.length, i.differs]), [[2, false]]);
  assert.ok(Alice);
});

test('a group left can be joined again from an invitation that spells the server with its port', async () => {
  const { Alice, Bob, ab, g, lie, pending, received } = await setUp('wss://chat.example/f');
  await Alice.inviteToGroup(g, ab);
  await Bob.acceptInvitation((await pending(1))[0].id);
  await Bob.leave(g);
  await new Promise((r) => setTimeout(r, 5)); // the next invitation is later than the answer
  await lie('wss://chat.example:443/f');
  await received(1);
  const [inv] = await pending(1);
  await Bob.acceptInvitation(inv.id);
  const entry = Bob.account.entryBySecret(b64u(Bob.chats.get(g).secret));
  assert.deepEqual([!!entry.left, entry.server], [false, 'wss://chat.example/f']);
  await waitFor(() => Alice.members(g).members.filter((m) => !m.left).length === 2);
});
