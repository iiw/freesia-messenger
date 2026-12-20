// Records of a subscription kept aside while every gap fill fails are
// bounded like those waiting in the backlog.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, gatedWebSocket, waitFor, closeAllClients } from './helpers.js';
afterEach(closeAllClients);
const timing = { idleProbe: 300, probeTimeout: 450, backoffMin: 5, backoffMax: 50 };

test('records kept aside by failing gap fills', async () => {
  const i = randomInvite();
  const good = new FakeServer({ invites: [i], url: 'wss://good.example/a' });
  const evil = new FakeServer({ invites: [i], url: 'wss://evil.example/a' });
  const a = await newClient(gatedWebSocket([good, evil], 'A').WebSocket, { timing });
  const m = await newClient(gatedWebSocket([good, evil], 'M').WebSocket, { timing });
  await a.createAccount({ server: good.url, invite: i, name: 'A' });
  await m.createAccount({ server: evil.url, invite: i, name: 'M' });
  const { keyText, chatId } = await m.newContact({ title: 'A' });
  await a.addContact({ keyText, title: 'M' });
  await waitFor(() => m.getChat(chatId).peerName !== null, 3000, 'hello arrives');
  const boxes = a.chats.ctx.boxes;
  const box = boxes.boxes.get(chatId);
  await waitFor(() => boxes.isOpen(evil.url) && box.synced, 3000, 'open');
  let fills = 0;
  evil.hooks.beforeRequest = (conn, h) => {
    if (h.t !== 'get' || h.box !== chatId || conn.ws.name !== 'A' || h.live || (h.limit ?? 100) < 2) return undefined;
    fills++;
    evil._sendText(conn, { t: 'err', n: h.n, code: 'bad' }); // the gap cannot be read now
    return 'drop';
  };
  const conn = [...evil.conns].find((c) => c.accepted && c.ws.name === 'A');
  const big = new Uint8Array(1 << 20);
  const start = box.cursor + 2;
  for (let k = 0; k < 200; k++) {
    if (!evil.conns.has(conn)) break;
    evil._sendBinary(conn, { t: 'rec', box: chatId, seq: start + k, ts: 1 }, big);
    if (k % 20 === 19) await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 1500));
  let bytes = 0;
  for (const v of box.aside.values()) bytes += v.record.length;
  assert.ok(bytes <= 64 * 2 ** 20, `${bytes} bytes kept aside`);
});
