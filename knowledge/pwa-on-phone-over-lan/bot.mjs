// A test contact for the phone: the PWA's protocol core in Node. It makes a
// direct chat, writes its key as a QR code (contact.svg) and replies to
// every message after a delay, so the phone can be put in the background
// to see a push notification. Needs FREESIA_SERVER, FREESIA_INVITE and
// NODE_EXTRA_CA_CERTS (the local CA); OUT is the folder for the QR code.
import { writeFileSync } from 'node:fs';
const P = new URL('../../clients/freesia-pwa/js/', import.meta.url).href;
const { Client } = await import(P + 'client.js');
const { encodeQR } = await import(P + 'qr/encode.js');
const OUT = (process.env.OUT || '.') + '/'; // where contact.svg and contact.txt go
const DELAY = 8000;

const c = await Client.open({});
await c.createAccount({ server: process.env.FREESIA_SERVER, invite: process.env.FREESIA_INVITE, name: 'Test bot' });
const { chatId, keyText } = await c.newContact({ title: 'Phone', via: 'scan' });
const qr = encodeQR(new TextEncoder().encode(keyText));
const n = qr.size + 8;
let d = '';
for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.modules[y][x]) d += `M${x + 4} ${y + 4}h1v1h-1z`;
writeFileSync(OUT + 'contact.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="480" height="480" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>\n`);
writeFileSync(OUT + 'contact.txt', keyText + '\n');
console.log('ready', new Date().toISOString());

c.on('message', ({ chatId: id, message: m }) => {
  if (m.own || !(m.type === 'text' || m.type === 'file')) return;
  const what = m.type === 'file' ? `got your file "${m.file?.name}" (${m.file?.size} bytes)` : `echo: ${m.text}`;
  console.log('received', m.type, new Date().toISOString());
  setTimeout(() => c.send(id, what).catch((e) => console.log('send failed', e.code || e.message)), DELAY);
});
c.on('chats-changed', () => {
  const ch = c.getChat(chatId);
  if (ch.peerName && !globalThis.greeted) {
    globalThis.greeted = true;
    console.log('joined by', JSON.stringify(ch.peerName));
    c.send(chatId, `Hi ${ch.peerName}! I reply to every message after ${DELAY / 1000} seconds: put the app in the background to see a notification.`);
  }
});
