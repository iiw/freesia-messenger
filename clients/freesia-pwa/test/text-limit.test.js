// Message text is limited to 32768 characters (code points; review 17): a longer
// one is refused when sent, and one of another client is cut where it is
// stored, since each text is a key of the search index. The console client
// keeps the same limit.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, waitFor, closeAllClients } from './helpers.js';
import { MAX_TEXT, MAX_FILE_NAME, MAX_MIME } from '../js/messages.js';

after(closeAllClients);

test('a text over 32768 characters is refused, and one from another client is cut', async () => {
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const Alice = await newClient(srv.WebSocket);
  await Alice.createAccount({ server: srv.url, invite, name: 'Alice' });
  const Bob = await newClient(srv.WebSocket);
  await Bob.createAccount({ server: srv.url, invite, name: 'Bob' });
  const ab = await Alice.newContact({ title: 'Bob' });
  const ba = await Bob.addContact({ keyText: ab.keyText, title: 'Alice' });
  await waitFor(() => Alice.getChat(ab.chatId).peerName, 3000, 'hello');

  assert.equal(MAX_TEXT, 32768);
  await assert.rejects(Alice.send(ab.chatId, 'a'.repeat(MAX_TEXT + 1)), (e) => e.code === 'textlong');
  await assert.rejects(Alice.send(ab.chatId, '😀'.repeat(MAX_TEXT + 1)), (e) => e.code === 'textlong');
  await Alice.send(ab.chatId, '😀'.repeat(MAX_TEXT));
  // as another client may send it: past the check of send
  const long = 'b'.repeat(MAX_TEXT - 1) + '😀tail';
  await Bob.chats.enqueue(Bob.chats.get(ba.chatId), 'text', { text: long });
  await waitFor(async () => (await Alice.messages(ab.chatId)).filter((m) => m.type === 'text').length === 2, 5000, 'both texts');
  const texts = (await Alice.messages(ab.chatId)).filter((m) => m.type === 'text').map((m) => m.text);
  assert.equal(texts[0], '😀'.repeat(MAX_TEXT), 'an emoji counts as one character');
  assert.equal(texts[1], 'b'.repeat(MAX_TEXT - 1) + '😀', 'cut after 32768 characters, the emoji whole');

  // file names and media types of another client are cut as well: the
  // name is a key of the search index too
  await Bob.chats.enqueue(Bob.chats.get(ba.chatId), 'file', {
    file: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'n'.repeat(300000) + '.txt', mime: 'text/' + 'x'.repeat(300000),
    size: 3, first: 1, last: 1, skip: [], hash: 'A'.repeat(43),
  });
  await waitFor(async () => (await Alice.messages(ab.chatId)).some((m) => m.type === 'file'), 5000, 'the file message');
  const f = (await Alice.messages(ab.chatId)).find((m) => m.type === 'file').file;
  assert.equal(f.name, 'n'.repeat(MAX_FILE_NAME));
  assert.equal(f.mime, ('text/' + 'x'.repeat(MAX_FILE_NAME)).slice(0, MAX_MIME));
});
