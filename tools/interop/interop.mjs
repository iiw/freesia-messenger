// Interoperability of the two clients: the Go console client
// (clients/freesia-cli) and the PWA's protocol core (clients/freesia-pwa/js)
// talk through a real server: a direct chat, files both ways, a group,
// history files, a dropped connection, a duplicate record, replies, quotes
// and reactions, and a second device of each account in the other client.
// Run by run.sh; needs FREESIA_SERVER, FREESIA_INVITE, FREESIA_CLI (the
// built console client) and WORK (an empty directory).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
const { Client } = await import(new URL('../../clients/freesia-pwa/js/client.js', import.meta.url).href);
const { sealText, random } = await import(new URL('../../clients/freesia-pwa/js/crypto.js', import.meta.url).href);
const { stringify, obj, b64u } = await import(new URL('../../clients/freesia-pwa/js/json.js', import.meta.url).href);
const W = process.env.WORK;
const run = (input, args) => execFileSync(process.env.FREESIA_CLI, ['--home', `${W}/home`, ...args], { encoding: 'utf8', input });
const cli = (...args) => run(undefined, args);
const cliIn = (input, ...args) => run(input, args);
let failed = false;
const check = (ok, what) => { console.log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) failed = true; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout: ' + what); await sleep(200); }
}

cli('create', '--server', process.env.FREESIA_SERVER, '--invite', process.env.FREESIA_INVITE, '--name', 'Sam', '--key-out', `${W}/account.key`);
const c = await Client.open({});
await c.createAccount({ server: process.env.FREESIA_SERVER, invite: process.env.FREESIA_INVITE, name: 'Pat' });

// Direct chat: the PWA makes the key, the CLI joins.
const { chatId, keyText } = await c.newContact({ title: 'Sam' });
cliIn(keyText, 'contact', 'add', '--title', 'Pat', '--via', 'scan');
await until(() => c.getChat(chatId).peerName, 'hello from the CLI');
check(c.getChat(chatId).peerName === 'Sam', 'direct chat: the CLI joined a chat made by the PWA');

// File from the CLI to the PWA.
const data = randomBytes(2_500_000);
writeFileSync(`${W}/blob.bin`, data);
cli('file', 'send', 'Pat', `${W}/blob.bin`);
const fileMsg = await until(async () => (await c.messages(chatId)).find((m) => m.type === 'file'), 'file message');
const res = await c.downloadFile(chatId, fileMsg.seq);
const got = await c.readFile(res.key);
const same = createHash('sha256').update(got).digest('hex') === createHash('sha256').update(data).digest('hex');
check(res.status === 'complete' && same, 'file CLI -> PWA: 2500000 bytes in 3 parts, equal');

// File from the PWA to the CLI.
const data2 = randomBytes(1_200_001);
await c.sendFile(chatId, { data: data2, name: 'from-pwa.bin', mime: 'application/octet-stream' });
await until(async () => (await c.messages(chatId)).some((m) => m.type === 'file' && m.own && !m.pending), 'own file stored', 30000);
const read = cli('read', 'Pat', '--all');
const num = /#(\d+)[^\n]*from-pwa\.bin/.exec(read)?.[1];
cli('file', 'get', 'Pat', num, `${W}/got.bin`);
const same2 = Buffer.compare(readFileSync(`${W}/got.bin`), data2) === 0;
check(!!num && same2, 'file PWA -> CLI: 1200001 bytes, equal');

// Group made by the CLI, invitation through the direct chat.
cli('group', 'create', 'Interop group');
cli('group', 'invite', 'Interop group', 'Pat');
const inv = await until(async () => (await c.pendingInvitations())[0], 'invitation');
const { chatId: groupId } = await c.acceptInvitation(inv.id);
await c.send(groupId, 'hello group from the PWA');
await until(async () => !(await c.messages(groupId)).some((m) => m.pending), 'group message stored');
cli('send', 'Interop group', 'hello group from the CLI');
const gm = await until(async () => (await c.messages(groupId)).find((m) => m.text === 'hello group from the CLI'), 'group message');
check(gm.author.status === 'contact' && gm.author.confirmed && gm.author.name === 'Sam', 'group: the PWA confirms the CLI author through their direct chat');
const members = cli('group', 'members', 'Interop group');
check(/"Pat": member, your contact Pat/.test(members), 'group: the CLI confirms the PWA member');
const groupRead = cli('read', 'Interop group', '--all');
check(groupRead.includes('Pat: hello group from the PWA'), 'group: the CLI reads the PWA message');

// A group renamed by the CLI: the PWA shows the new title.
cli('group', 'rename', 'Interop group', 'Renamed by the CLI');
await until(() => c.getChat(groupId).title === 'Renamed by the CLI', 'meta from the CLI');
check(true, 'group: the PWA takes the title the CLI wrote');

// History files: one format, read by both clients (docs/architecture.md,
// "History export file").
cli('export', 'Renamed by the CLI', `${W}/cli-history.json`);
const fromCli = await c.importHistory(readFileSync(`${W}/cli-history.json`, 'utf8'));
const archived = await c.archiveMessages(fromCli.id, { limit: 1000 });
const cliText = archived.find((m) => m.text === 'hello group from the CLI');
const pwaText = archived.find((m) => m.text === 'hello group from the PWA');
check(fromCli.kind === 'group' && cliText?.own === true && pwaText?.author.name === 'Pat' && pwaText.author.confirmed,
  'history CLI -> PWA: texts, authors and confirmation');
const { text } = await c.exportChat(chatId);
writeFileSync(`${W}/pwa-history.json`, text);
const imported = cli('import', `${W}/pwa-history.json`);
const n = /\b(\d+)\b/.exec(imported)?.[1];
const shown = cli('imported', n);
// the PWA's account, Pat, sent the file: look for it on the file message's own line
check(!!n && shown.split('\n').some((l) => l.includes('from-pwa.bin') && l.includes('Pat')),
  'history PWA -> CLI: the CLI lists the file message and its author');
cli('attach', 'Pat', n);
const withArchive = cli('read', 'Pat', '--all');
// the live chat has from-pwa.bin too: it must be between the markers
const inArchive = /--- archive:[^]*?--- end of archive ---/.exec(withArchive)?.[0] || '';
check(inArchive.includes('from-pwa.bin') && withArchive.indexOf('--- end of archive ---') < withArchive.lastIndexOf('from-pwa.bin'),
  'history PWA -> CLI: attached to a chat, printed above it');
// --- history with files, a ZIP, both ways ---
const zipOut = await c.exportChat(chatId, { files: true });
writeFileSync(`${W}/pwa-history.zip`, Buffer.from(await zipOut.blob.arrayBuffer()));
const zipImported = cli('import', `${W}/pwa-history.zip`);
const n2 = /\b(\d+)\b/.exec(zipImported)?.[1];
const zipShown = cli('imported', n2);
// the line of a file message ends with "(in the archive: PATH)" when the file came with it
const inZip = (name) => zipShown.split('\n').find((l) => l.includes(`"${name}"`))?.match(/\(in the archive: (.+)\)$/)?.[1];
const cliGot = inZip('blob.bin');
check(!!cliGot && Buffer.compare(readFileSync(cliGot), data) === 0 && !!inZip('from-pwa.bin')
  && Buffer.compare(readFileSync(inZip('from-pwa.bin')), data2) === 0,
  'history with files PWA -> CLI: the ZIP brings both files, equal');
cli('export', 'Pat', `${W}/cli-history.zip`, '--files');
const fromZip = await c.importHistory(new Blob([readFileSync(`${W}/cli-history.zip`)]));
const zipMsgs = (await c.archiveMessages(fromZip.id, { limit: 1000 })).filter((m) => m.type === 'file');
const pwaFile = zipMsgs.find((m) => m.file.name === 'from-pwa.bin');
check(!!pwaFile?.file.key && Buffer.compare(Buffer.from(await c.readFile(pwaFile.file.key)), data2) === 0,
  'history with files CLI -> PWA: the file the CLI downloaded comes with the ZIP, equal');

// A dropped connection: the PWA's connections close while the CLI writes,
// and the PWA reads the message once it is connected again.
c.boxes.dropAll();
cli('send', 'Pat', 'written while the PWA was away');
await until(async () => (await c.messages(chatId)).some((m) => m.text === 'written while the PWA was away'), 'the message after the reconnection');
check(true, 'dropped connection: the PWA reads what the CLI wrote meanwhile');

// A duplicate record: the same bytes stored twice (a put whose ok was
// lost, sent again) show as one message on both clients.
const rt = c.chats.get(chatId);
const dup = sealText(rt.keys, stringify(obj({ id: b64u(random(16)), ts: Date.now(), from: rt.rec.me, type: 'text', text: 'stored twice' })));
for (let i = 0; i < 2; i++) {
  const r = await c.boxes.put(rt.box, dup);
  if (!r.ok) throw new Error('put: ' + JSON.stringify(r));
}
const cliDup = cli('read', 'Pat', '--all');
await until(async () => (await c.messages(chatId)).some((m) => m.text === 'stored twice'), 'the duplicate on the PWA');
check(cliDup.split('stored twice').length === 2 && (await c.messages(chatId)).filter((m) => m.text === 'stored twice').length === 1,
  'duplicate record: one message on the CLI and on the PWA');

// Replies, quotes and reactions (draft, "Replies, Quotes and Reactions"),
// both ways: each client finds the original and the reactions that stand.
const line = (text, part) => text.split('\n').find((l) => l.includes(part)) || '';
const numberOf = (part) => /^#(\d+)/.exec(line(cli('read', 'Pat', '--all'), part))?.[1];
const settled = () => until(async () => !(await c.db.outboxAll()).length, 'an empty send queue');
const dinnerId = await c.send(chatId, 'Dinner at 7. "Bread"?\n\u{1F35E}');
await settled();
const dinner = numberOf('Dinner at 7.');
cli('send-reply', 'Pat', dinner, 'a reply from the CLI');
cli('send-quote', 'Pat', dinner, '--fragment', '"Bread"?', 'a quote from the CLI');
cli('send-reaction', 'Pat', dinner, '\u{1F44D}');
cli('send', 'Pat', 'after the answers');
await until(async () => (await c.messages(chatId)).some((m) => m.text === 'after the answers'), 'the message after the answers');
const seen = await c.messages(chatId);
const [reply, quote] = ['a reply from the CLI', 'a quote from the CLI'].map((x) => seen.find((m) => m.text === x));
check(reply?.type === 'reply' && reply.original.seq === Number(dinner) && quote?.type === 'quote' && quote.original.seq === Number(dinner) && quote.fragment === '"Bread"?',
  'answers CLI -> PWA: the PWA finds the original of a reply and of a quote');
const reactions = async () => JSON.stringify((await c.message(chatId, Number(dinner))).reactions?.map((r) => [r.emoji, r.own]));
check(await reactions() === '[["\u{1F44D}",false]]', 'answers CLI -> PWA: the reaction stands on the message');
await c.answer(chatId, dinnerId, 'a reply from the PWA');
await c.answer(chatId, dinnerId, 'a quote from the PWA', { fragment: 'at 7' });
await c.answer(chatId, reply.id, 'a reply to a reply');
await c.react(chatId, dinnerId, '\u2764'); // sent in its fully-qualified form
await c.react(chatId, dinnerId, '\u{1F389}');
await c.react(chatId, dinnerId, '\u{1F389}', false);
await settled();
const answers = cli('read', 'Pat', '--all');
check(line(answers, 'a reply from the PWA').includes(`in reply to #${dinner} Pat`)
  && line(answers, 'a quote from the PWA').includes(`quoting #${dinner} Pat "at 7"`)
  && line(answers, 'a reply to a reply').includes(`in reply to #${reply.seq} Sam`),
  'answers PWA -> CLI: the CLI finds the original of a reply and of a quote');
check(answers.includes('Dinner at 7. "Bread"?\n    \u{1F35E}\n  reactions: \u{1F44D} Sam (you); \u2764\uFE0F Pat\n'),
  'answers PWA -> CLI: the reactions of both stand under the message, without the one taken back');
cli('send-reaction', 'Pat', dinner, '\u{1F44D}', '--remove');
await until(async () => await reactions() === '[["\u2764\uFE0F",true]]', 'the reaction the CLI took back');
check(true, 'answers CLI -> PWA: a reaction taken back is gone');

// History files with answers, both ways.
cli('export', 'Pat', `${W}/cli-answers.json`);
const cliArchive = await c.archiveMessages((await c.importHistory(readFileSync(`${W}/cli-answers.json`, 'utf8'))).id, { limit: 1000 });
const inFile = (text) => cliArchive.find((m) => m.text === text);
check(cliArchive[inFile('a quote from the CLI')?.original.n]?.text.startsWith('Dinner') && cliArchive.find((m) => m.text?.startsWith('Dinner')).reactions?.length === 1,
  'history CLI -> PWA: a quote leads to its original, the reactions stand');
writeFileSync(`${W}/pwa-answers.json`, (await c.exportChat(chatId)).text);
const n3 = /\b(\d+)\b/.exec(cli('import', `${W}/pwa-answers.json`))?.[1];
const pwaFile2 = cli('imported', n3);
check(/in reply to #\d+ /.test(line(pwaFile2, 'a reply from the PWA')) && pwaFile2.includes(`Pat (you) put \u2764\uFE0F on #${dinner} `) && pwaFile2.includes('Sam took back \u{1F44D} from'),
  'history PWA -> CLI: a reply leads to its original, the reactions are told');

// A second device in the other client: the PWA signs in to the CLI's
// account, the CLI to the PWA's, and each finds the direct chat and its
// history from the other client's blob.
const c2 = await Client.open({});
await c2.signIn(readFileSync(`${W}/account.key`, 'utf8').trim());
const samChat = await until(() => c2.listChats().find((x) => x.id === chatId), 'the chat on the PWA device of Sam');
await until(async () => (await c2.messages(chatId)).some((m) => m.text === 'written while the PWA was away'), 'history on the PWA device of Sam');
check(samChat.title === 'Pat' && c2.profile().name === 'Sam', 'second device: the PWA signs in to the CLI\'s account and reads its chat');
const home2 = ['--home', `${W}/home2`];
execFileSync(process.env.FREESIA_CLI, [...home2, 'signin'], { encoding: 'utf8', input: c.accountKeyText() });
const patRead = execFileSync(process.env.FREESIA_CLI, [...home2, 'read', 'Sam', '--all'], { encoding: 'utf8' });
check(patRead.includes('written while the PWA was away') && patRead.includes('stored twice'),
  'second device: the CLI signs in to the PWA\'s account and reads its chat');
c2.close();

c.close();
process.exit(failed ? 1 : 0);
