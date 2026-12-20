import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { world, newClient, connect, gatedWebSocket, waitFor, texts, closeAllClients } from './helpers.js';
import { FakeServer, randomInvite } from './fake-server.js';

afterEach(closeAllClients);

// Only a box's own server may speak for it. Any other server the user has a
// chat on can name the box too: its operator may be a member of the group.
test('another server cannot end a chat, hide a message or have the files deleted', async () => {
  const { srv, invite, people } = await world(['Alice']);
  const otherInvite = randomInvite();
  const other = new FakeServer({ invites: [otherInvite], url: 'ws://127.0.0.1:8/otherpath' });
  const { WebSocket } = gatedWebSocket([srv, other]);
  const victim = await newClient(WebSocket);
  await victim.createAccount({ server: srv.url, invite, name: 'Victim' });
  const mallory = await newClient(WebSocket);
  await mallory.createAccount({ server: other.url, invite: otherInvite, name: 'Mallory' });
  await connect(mallory, victim, 'Victim', 'Mallory');
  // the owner: their client deletes the files box of a deleted group
  const { chatId: g } = await victim.createGroup('Team');
  await people.Alice.addContact({ keyText: await victim.groupKeyText(g) });
  await people.Alice.sendFile(g, { data: new Uint8Array(1000), name: 'a.bin', mime: '' });
  await waitFor(() => people.Alice.members(g).members.length === 2);
  await waitFor(() => victim.boxes.boxes.get(g).cursor === srv.boxes.get(g).head && srv.boxes.get(g).head > 2);
  const boxes = srv.boxes.size;
  const account = victim.account.keys.idText;

  // Processed in order on the connection; the answer to a request sent
  // after them shows that they were.
  const conns = [...other.conns];
  assert.ok(conns.length >= 2);
  for (const c of conns) {
    other._sendBinary(c, { t: 'rec', box: g, seq: srv.boxes.get(g).head + 1, ts: Date.now() }, new Uint8Array(300));
    other._sendText(c, { t: 'gone', box: g });
    other._sendText(c, { t: 'gone', box: account });
  }
  const direct = victim.listChats().find((c) => c.server === other.url);
  await mallory.send(mallory.listChats()[0].id, 'after the events');
  await waitFor(async () => (await texts(victim, direct.id)).includes('after the events'));

  assert.ok(!victim.getChat(g).deleted, 'the group is still there');
  await people.Alice.send(g, 'meet at eight');
  await people.Alice.send(g, 'second');
  await waitFor(async () => (await texts(victim, g)).includes('second'));
  assert.deepEqual((await texts(victim, g)).filter((t) => t === 'meet at eight' || t === 'second'), ['meet at eight', 'second']);
  assert.equal(srv.boxes.size, boxes, 'the files box is still there');
  assert.ok(victim.signedIn);

  // the box's own server is still believed
  for (const c of srv.conns) srv._sendText(c, { t: 'gone', box: g });
  await waitFor(() => victim.getChat(g).deleted);
});
