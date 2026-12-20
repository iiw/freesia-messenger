// An honest server answers get with limit and retry for 3 s right after a
// reconnect (an outage of its database): the chat still gets new messages.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { waitFor, world, connect, closeAllClients, texts } from './helpers.js';
afterEach(closeAllClients);

test('a chat whose get was refused with limit+retry for 3 s after a reconnect gets new messages', async () => {
  const { srv, people: { A, B } } = await world(['A', 'B']);
  const chat = await connect(A, B, 'B', 'A');
  let until = 0;
  let refused = 0;
  srv.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'get' || h.box !== chat || Date.now() > until || conn.ws?.name === 'B') return undefined;
    if ((h.limit ?? 100) < 2) return undefined; // the first request / probes pass
    refused++;
    srv._sendText(conn, { t: 'err', n: h.n, code: 'limit', retry: 100 });
    return 'drop';
  };
  // only A's connections: drop them, refuse A's gets of the chat for 3 s
  until = Date.now() + 3000;
  for (const c of [...srv.conns]) if (c.ws && c.ws.client === undefined) {}
  srv.dropAll();
  await new Promise((r) => setTimeout(r, 3500));
  await B.send(chat, 'after the outage');
  const ok = await waitFor(async () => (await texts(A, chat)).includes('after the outage'), 8000).then(() => true, () => false);
  assert.ok(ok);
});
