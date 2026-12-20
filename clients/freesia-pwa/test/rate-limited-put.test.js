// An honest server answers put with limit and retry for a few seconds (an
// outage of its database): the message is sent once it works again.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { waitFor, world, connect, closeAllClients, texts } from './helpers.js';
afterEach(closeAllClients);

test('a message refused with limit+retry for 3 s is sent once the server works again', async () => {
  const { srv, people: { A, B } } = await world(['A', 'B']);
  const chat = await connect(A, B, 'B', 'A');
  const warnings = [];
  A.on('warning', (w) => warnings.push(w.code + ': ' + w.message));
  const until = Date.now() + 3000;
  let refused = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'put' || h.box !== chat || Date.now() > until) return undefined;
    refused++;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: 100 });
    return 'drop';
  };
  await A.send(chat, 'during the outage');
  const ok = await waitFor(async () => (await texts(B, chat)).includes('during the outage'), 8000).then(() => true, () => false);
  assert.ok(ok);
});
