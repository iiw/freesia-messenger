// Replies, quotes and reactions (draft "Replies, Quotes and Reactions") in
// the core: the vectors of the specification, finding the original, the
// reactions that stand, the send queue, what counts as unread, messages an
// older version stored, archives and history files.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Client } from '../js/client.js';
import { H, sealText } from '../js/crypto.js';
import { MemoryStorage } from '../js/db.js';
import { parseHistory } from '../js/archives.js';
import { emojiGroups, qualify } from '../js/emoji.js';
import { b64u, parseObject, stringify, utf8 } from '../js/json.js';
import { parseKey } from '../js/keys.js';
import { buildMessage, copyOf, holdsFragment, MAX_TEXT, messageFields, parseOriginal, validBody, validMessage } from '../js/messages.js';
import { closeAllClients, connect, copyStorage, gatedWebSocket, killAfter, newClient, slowStorage, waitFor, world } from './helpers.js';

after(closeAllClients);

const V = JSON.parse(readFileSync(new URL('../../../spec/test-vectors.json', import.meta.url), 'utf8')).replies;
const id16 = () => randomBytes(16).toString('base64url');
const THUMB = '\u{1F44D}';
const HEART = '❤️';
const PARTY = '\u{1F389}';

/** Two people with a direct chat. */
async function pair(opts) {
  const w = await world(['Alice', 'Bob'], opts);
  const { Alice, Bob } = w.people;
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  return { ...w, Alice, Bob, chatId };
}

/** Puts message texts (JSON) into a direct chat's box as they are, as another client of `c`'s user would. */
async function put(c, chatId, ...jsons) {
  const rt = c.chats.get(chatId);
  for (const json of jsons) {
    const r = await c.boxes.put(rt.box, sealText(rt.keys, json));
    assert.ok(r.ok, JSON.stringify(r));
  }
}

const all = (c, chatId) => c.messages(chatId, { limit: 1000 });
const byText = async (c, chatId, text) => (await all(c, chatId)).find((m) => m.text === text && m.type !== 'reaction');
/** The reactions on the message with `text`, as "emoji name" of others and "emoji me". */
const on = async (c, chatId, text) => ((await byText(c, chatId, text))?.reactions || []).map((r) => `${r.emoji} ${r.own ? 'me' : r.author.name}`).join(', ');
/** Waits until everything `from` sent is stored and `to` has read it. */
async function settled(from, to, chatId) {
  await from.chats.flushed(chatId);
  const { boxes } = to;
  await boxes.sync(to.chats.get(chatId).box);
  await boxes.settle(to.chats.get(chatId).box);
}

// ---- the format ----------------------------------------------------------

test('vectors: the three types are written as the specification has them, and read', () => {
  for (const type of ['reply', 'quote', 'reaction']) {
    const m = parseObject(V[type]);
    const { id, ts, from, type: t, ...body } = m;
    assert.equal(stringify(buildMessage(id, ts, from, t, body)), V[type]);
    for (const group of [false, true]) assert.ok(validBody(m, group), type);
  }
});

test('vectors: valid and invalid answers', () => {
  for (const { json, reason } of V.valid) {
    const m = validMessage(parseObject(json));
    assert.ok(m && validBody(m, false) && validBody(m, true), reason);
    assert.ok(messageFields(m).original, reason);
  }
  assert.ok(V.invalid.length >= 20);
  for (const { json, reason } of V.invalid) {
    const m = validMessage(parseObject(json));
    assert.ok(!m || (!validBody(m, false) && !validBody(m, true)), reason);
  }
});

test('vectors: the reactions that stand after a history', async () => {
  const { Alice, Bob, chatId } = await pair();
  await put(Bob, chatId, ...V.history);
  await settled(Bob, Alice, chatId);
  const msgs = await all(Alice, chatId);
  // the numbers of the vector count from the history's first message
  const first = msgs.find((m) => m.id === parseObject(V.history[0]).id).seq - 1;
  const inHistory = new Set(V.history.map((x) => parseObject(x).id));
  const standing = msgs.flatMap((m) => (m.reactions || []).map((r) => ({
    // a reaction whose message is not there is held by a reaction
    seq: m.type === 'reaction' ? null : m.seq - first, from: r.from, text: r.emoji,
  })));
  const sorted = (list) => list.map((x) => JSON.stringify([x.seq, x.from, x.text])).sort();
  assert.ok(msgs.filter((m) => inHistory.has(m.id)).length > 2);
  assert.deepEqual(sorted(standing), sorted(V.standing));
});

test('a fragment is looked for in linear time', () => {
  assert.ok(holdsFragment('aabaaab', 'aaab'));
  assert.ok(holdsFragment('abc', 'abc'));
  assert.ok(!holdsFragment('abc', ''));
  assert.ok(!holdsFragment('abc', 'abcd'));
  assert.ok(!holdsFragment('aaaaab', 'aab '));
  const text = `${'a'.repeat(300000)}b`.repeat(2);
  const start = performance.now();
  assert.ok(!holdsFragment(text, `${'a'.repeat(150000)}ba${'b'.repeat(10)}`));
  assert.ok(performance.now() - start < 2000);
});

test('exactly one emoji, in its fully-qualified form', () => {
  assert.equal(qualify('❤'), HEART);
  assert.equal(qualify('1⃣'), '1️⃣');
  assert.equal(qualify('\u{1F44D}\u{1F3FD}'), '\u{1F44D}\u{1F3FD}');
  for (const s of ['', 'ok', '1', THUMB + THUMB, `${THUMB} `, '️', '\u{1F3FD}', '\u{1F1FA}']) assert.equal(qualify(s), null, s);
  const list = emojiGroups().flat(2);
  assert.equal(list.length, 3963);
  assert.equal(new Set(list).size, list.length);
  assert.ok(list.every((e) => qualify(e) === e && utf8(e).length <= 64));
});

// ---- sending and receiving --------------------------------------------

test('a reply, a quote and a reply to a file reach the other person with the message they answer', async () => {
  const { Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'Dinner at 7. Shall I buy bread?');
  await Alice.sendFile(chatId, { data: new Uint8Array([1, 2, 3]), name: 'menu.txt', mime: 'text/plain' });
  await waitFor(async () => (await all(Bob, chatId)).some((m) => m.type === 'file'), 5000, 'the file');
  const dinner = await byText(Bob, chatId, 'Dinner at 7. Shall I buy bread?');
  const file = (await all(Bob, chatId)).find((m) => m.type === 'file');
  await Bob.answer(chatId, dinner.id, 'see you');
  await Bob.answer(chatId, dinner.id, 'yes, please', { fragment: 'Shall I buy bread?' });
  await Bob.answer(chatId, file.id, 'looks good');
  await settled(Bob, Alice, chatId);
  const reply = await byText(Alice, chatId, 'see you');
  assert.equal(reply.type, 'reply');
  assert.ok(reply.shown);
  assert.deepEqual(reply.original, { seq: dinner.seq, from: dinner.from, own: true, name: null, ts: dinner.ts, text: dinner.text });
  const quote = await byText(Alice, chatId, 'yes, please');
  assert.equal(quote.fragment, 'Shall I buy bread?');
  assert.equal(quote.original.seq, dinner.seq);
  assert.deepEqual((await byText(Alice, chatId, 'looks good')).original.file, { name: 'menu.txt', size: 3 });
  // the reader's own name for the author: Bob calls her Alice
  assert.equal((await byText(Bob, chatId, 'see you')).original.name, 'Alice');
  assert.equal(Alice.getChat(chatId).preview.text, 'looks good');
  assert.equal(Alice.getChat(chatId).unread, 3);
  // an answer to an answer carries its text only
  await Alice.answer(chatId, reply.id, 'at eight?');
  await settled(Alice, Bob, chatId);
  assert.deepEqual((await byText(Bob, chatId, 'at eight?')).original, { seq: reply.seq, from: reply.from, own: true, name: null, ts: reply.ts, text: 'see you' });
});

test('what cannot be answered, quoted or put is refused', async () => {
  const { Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'Hello');
  await settled(Alice, Bob, chatId);
  const hello = await byText(Bob, chatId, 'Hello');
  const code = (c) => (e) => e.code === c;
  await assert.rejects(Bob.answer(chatId, hello.id, ''), code('empty'));
  await assert.rejects(Bob.answer(chatId, hello.id, 'x', { fragment: 'hello' }), code('fragment'));
  await assert.rejects(Bob.answer(chatId, hello.id, 'x', { fragment: '' }), code('fragment'));
  await assert.rejects(Bob.answer(chatId, id16(), 'x'), code('noanswer'));
  await assert.rejects(Bob.answer(chatId, (await all(Bob, chatId)).find((m) => m.type === 'hello').id, 'x'), code('noanswer'));
  await assert.rejects(Bob.react(chatId, hello.id, 'ok'), code('notemoji'));
  await assert.rejects(Bob.react(chatId, hello.id, THUMB + THUMB), code('notemoji'));
  // a message whose copy no record has room for
  await put(Alice, chatId, stringify(buildMessage(id16(), Date.now(), Alice.chats.get(chatId).rec.me, 'text', { text: 'x'.repeat(1048150) })));
  await settled(Alice, Bob, chatId);
  const long = (await all(Bob, chatId)).at(-1);
  assert.equal(long.text.length, MAX_TEXT);
  await assert.rejects(Bob.answer(chatId, long.id, 'x'), code('copylong'));
  await assert.rejects(Bob.react(chatId, long.id, THUMB), code('copylong'));
  assert.equal((await Bob.db.outboxAll()).length, 0);
});

test('the copy is made from the message as written, not from the text cut for the search', async () => {
  const { Alice, Bob, chatId } = await pair();
  const rec = Alice.chats.get(chatId).rec;
  // two messages of one time whose first 32768 characters are the same
  const texts = ['1', '2'].map((end) => `${'y'.repeat(MAX_TEXT)} end ${end}`);
  await put(Alice, chatId, ...texts.map((text) => stringify(buildMessage(id16(), 1764750000000, rec.me, 'text', { text }))));
  await settled(Alice, Bob, chatId);
  const second = (await all(Bob, chatId)).at(-1);
  await Bob.react(chatId, second.id, THUMB);
  await Bob.answer(chatId, second.id, 'the end', { fragment: 'end 2' });
  await settled(Bob, Alice, chatId);
  const stored = await Alice.db.msgById(chatId, (await byText(Alice, chatId, 'the end')).id);
  assert.equal(parseOriginal(parseObject(stored.json)).text, texts[1]);
  assert.equal(stored.original.text.length, MAX_TEXT);
  assert.equal(stored.target, second.seq);
  assert.equal((await Alice.message(chatId, second.seq)).reactions.length, 1);
  assert.equal((await Alice.message(chatId, second.seq - 1)).reactions, undefined);
});

test('of several messages with one copy the earliest is the original, and never a later one', async () => {
  const { Alice, Bob, chatId } = await pair();
  const { me } = Alice.chats.get(chatId).rec;
  const text = (id) => stringify(buildMessage(id, 1764750000000, me, 'text', { text: 'same' }));
  const original = { from: me, ts: 1764750000000, text: 'same' };
  const react = (emoji) => stringify(buildMessage(id16(), 1764750000001, me, 'reaction', { quiet: true, text: emoji, on: true, original }));
  // the reaction before the message it names: it is on nothing in the chat
  await put(Alice, chatId, react(HEART), text(id16()), text(id16()), react(THUMB));
  await settled(Alice, Bob, chatId);
  const msgs = (await all(Bob, chatId)).slice(-4);
  assert.deepEqual(msgs.map((m) => (m.reactions || []).map((r) => r.emoji).join()), [HEART, THUMB, '', '']);
  assert.deepEqual(msgs.map((m) => m.shown), [true, true, true, false]);
  assert.equal(msgs[0].original.seq, null);
  // the user picks the later one: the reaction goes to the earliest
  await Bob.react(chatId, msgs[2].id, PARTY);
  assert.deepEqual((await Bob.message(chatId, msgs[1].seq)).reactions.map((r) => r.emoji), [THUMB, PARTY]);
});

test('reactions: put, put twice, taken back, several of one person, in another form', async () => {
  const { Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'news');
  await settled(Alice, Bob, chatId);
  const { id } = await byText(Bob, chatId, 'news');
  assert.ok(await Bob.react(chatId, id, THUMB));
  assert.equal(await on(Bob, chatId, 'news'), `${THUMB} me`, 'shown while it is being sent');
  // two taps at once send one
  const both = await Promise.all([Bob.react(chatId, id, '❤'), Bob.react(chatId, id, HEART)]);
  assert.equal(both.filter(Boolean).length, 1);
  await settled(Bob, Alice, chatId);
  assert.equal(await on(Alice, chatId, 'news'), `${THUMB} Bob, ${HEART} Bob`);
  const reactions = (await all(Alice, chatId)).filter((m) => m.type === 'reaction');
  assert.equal(reactions.length, 2);
  assert.ok(reactions.every((m) => !m.shown));
  assert.equal(await Bob.react(chatId, id, THUMB), null, 'it stands already');
  assert.ok(await Bob.react(chatId, id, THUMB, false));
  assert.equal(await Bob.react(chatId, id, THUMB, false), null, 'taken back already');
  await settled(Bob, Alice, chatId);
  assert.equal(await on(Alice, chatId, 'news'), `${HEART} Bob`);
  assert.equal(await on(Bob, chatId, 'news'), `${HEART} me`);
  // put by another client of Bob in a form that is not the full one: there already, and taken back in that form
  const { rec } = Bob.chats.get(chatId);
  const news = await byText(Bob, chatId, 'news');
  const original = { from: news.from, ts: news.ts, text: 'news' };
  await put(Bob, chatId, stringify(buildMessage(id16(), Date.now(), rec.me, 'reaction', { quiet: true, text: '✂', on: true, original })));
  await settled(Bob, Bob, chatId);
  assert.equal(await Bob.react(chatId, id, '✂️'), null);
  assert.ok(await Bob.react(chatId, id, '✂️', false));
  // one that this version does not know can only be taken back
  await put(Bob, chatId, stringify(buildMessage(id16(), Date.now(), rec.me, 'reaction', { quiet: true, text: 'new!', on: true, original })));
  await settled(Bob, Bob, chatId);
  assert.ok(await Bob.react(chatId, id, 'new!', false));
  await settled(Bob, Alice, chatId);
  assert.equal(await on(Alice, chatId, 'news'), `${HEART} Bob`);
});

test('reactions on a message that is not in the chat are held by the first one', async () => {
  const { Alice, Bob, chatId } = await pair();
  const { me } = Alice.chats.get(chatId).rec;
  const bob = Bob.chats.get(chatId).rec.me;
  const original = { from: bob, ts: 5, text: 'long gone' };
  const react = (from, emoji, put_) => stringify(buildMessage(id16(), 6, from, 'reaction', { quiet: true, text: emoji, on: put_, original }));
  await put(Alice, chatId, react(me, THUMB, false), react(me, THUMB, true));
  await put(Bob, chatId, react(bob, HEART, true));
  await settled(Bob, Alice, chatId);
  await settled(Bob, Bob, chatId);
  const held = () => all(Bob, chatId).then((ms) => ms.filter((m) => m.type === 'reaction' && m.shown));
  let [host, ...rest] = await held();
  assert.equal(rest.length, 0);
  assert.deepEqual(host.reactions.map((r) => r.emoji), [THUMB, HEART]);
  assert.equal(host.original.text, 'long gone');
  assert.equal(host.original.own, true);
  // Bob takes his back there; then hers goes too, and nothing is shown
  await Bob.react(chatId, host.id, HEART, false);
  assert.deepEqual((await held())[0].reactions.map((r) => r.emoji), [THUMB]);
  await put(Alice, chatId, react(me, THUMB, false));
  await settled(Bob, Alice, chatId);
  await settled(Alice, Bob, chatId);
  assert.equal((await held()).length, 0);
  // put again: shown where it is new
  await put(Alice, chatId, react(me, PARTY, true));
  await settled(Alice, Bob, chatId);
  [host] = await held();
  assert.equal(host.seq, (await all(Bob, chatId)).at(-1).seq);
  // worked out anew from the whole chat, it is the same
  const before = JSON.stringify(await all(Bob, chatId));
  await Bob.chats._recheckDirect(Bob.chats.get(chatId));
  assert.equal(JSON.stringify(await all(Bob, chatId)), before);
});

test('unread: a reaction counts, also one taken back, and says which message it is on', async () => {
  const { Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'one');
  await settled(Alice, Bob, chatId);
  const one = await byText(Bob, chatId, 'one');
  await Alice.markRead(chatId);
  await Bob.react(chatId, one.id, THUMB);
  await Bob.react(chatId, one.id, HEART);
  await settled(Bob, Alice, chatId);
  let c = Alice.getChat(chatId);
  assert.equal(c.unread, 2);
  assert.deepEqual(c.preview, { type: 'reaction', text: HEART, on: true, of: 'one' });
  assert.deepEqual(c.reacted.map((r) => [r.seq, r.emoji, r.on]), [[one.seq, THUMB, true], [one.seq, HEART, true]]);
  await Bob.react(chatId, one.id, THUMB, false);
  await settled(Bob, Alice, chatId);
  c = Alice.getChat(chatId);
  assert.equal(c.unread, 3);
  assert.deepEqual(c.preview, { type: 'reaction', text: THUMB, on: false, of: 'one' });
  assert.deepEqual(c.reacted.map((r) => [r.emoji, r.on]), [[HEART, true], [THUMB, false]]);
  await Alice.markRead(chatId);
  c = Alice.getChat(chatId);
  assert.equal(c.unread, 0);
  assert.deepEqual(c.reacted, []);
  // the search looks into the text of an answer only, and finds no reaction
  await Bob.answer(chatId, one.id, 'two');
  await settled(Bob, Alice, chatId);
  for (const [q, n] of [['one', 1], ['two', 1], [THUMB, 0]]) assert.equal((await Alice.search(q)).total, n, q);
});

// ---- the send queue ------------------------------------------------------

test('an answer and a reaction to a message still in the queue go after it, or never', async () => {
  const w = await world(['Alice', 'Bob']);
  const { gate, WebSocket } = gatedWebSocket(w.srv);
  const { Bob } = w.people;
  const Alice = await newClient(WebSocket);
  await Alice.createAccount({ server: w.srv.url, invite: w.invite, name: 'Alice' });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  gate.down = true;
  Alice.pause();
  const id = await Alice.send(chatId, 'first');
  await Alice.answer(chatId, id, 'second', { fragment: 'fir' });
  await Alice.react(chatId, id, THUMB);
  const views = await all(Alice, chatId);
  const [first, second] = views.slice(-2);
  assert.equal(second.pending, true);
  assert.deepEqual([second.original.seq, second.original.id, second.original.own, second.fragment], [null, id, true, 'fir']);
  assert.equal(first.reactions[0].emoji, THUMB);
  assert.equal(views.filter((m) => m.type === 'reaction').length, 0, 'a queued reaction is no message of the feed');
  gate.down = false;
  Alice.wake();
  await settled(Alice, Bob, chatId);
  const got = await byText(Bob, chatId, 'second');
  assert.equal(got.original.seq, (await byText(Bob, chatId, 'first')).seq);
  assert.equal(await on(Bob, chatId, 'first'), `${THUMB} Alice`);

  // refused for good: what refers to it is not sent either
  gate.down = true;
  Alice.pause();
  const bad = await Alice.send(chatId, 'refused');
  const reply = await Alice.answer(chatId, bad, 'to a refused one');
  await Alice.react(chatId, bad, HEART);
  await Alice.send(chatId, 'afterwards');
  const errors = [];
  Alice.on('error', (e) => errors.push(e));
  const { record } = await Alice.db.outboxGet(bad);
  w.srv.hooks.beforeRequest = (conn, header, rec) => {
    if (header.t !== 'put' || Buffer.compare(rec, record)) return undefined;
    w.srv._sendText(conn, { t: 'err', n: header.n, code: 'denied' });
    return 'drop';
  };
  gate.down = false;
  Alice.wake();
  await waitFor(async () => (await byText(Bob, chatId, 'afterwards')), 5000, 'the last message');
  assert.equal(await byText(Bob, chatId, 'to a refused one'), undefined);
  const left = await Alice.db.outboxAll();
  assert.deepEqual(left.map((i) => [i.id, i.state, i.error]), [[bad, 'failed', 'denied'], [reply, 'failed', 'original']]);
  assert.deepEqual(errors.map((e) => !!e.reaction), [false, false, true]);
  await assert.rejects(Alice.answer(chatId, bad, 'x'), (e) => e.code === 'noanswer');
});

test('an answer written before the app was closed goes after its message at the next start', async () => {
  const w = await world(['Bob']);
  const { gate, WebSocket } = gatedWebSocket(w.srv);
  const { Bob } = w.people;
  let Alice = await newClient(WebSocket);
  await Alice.createAccount({ server: w.srv.url, invite: w.invite, name: 'Alice' });
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  gate.down = true;
  Alice.pause();
  await Alice.answer(chatId, await Alice.send(chatId, 'first'), 'second');
  const storage = copyStorage(Alice.storage);
  Alice.close();
  gate.down = false;
  Alice = await newClient(WebSocket, { storage, fileStore: Alice.files_ });
  await waitFor(async () => (await byText(Bob, chatId, 'second'))?.original.seq, 5000, 'the answer, linked');
});

// ---- groups ---------------------------------------------------------------

test('in a group a forged reaction changes nothing, and an unconfirmed one is marked', async () => {
  const w = await world(['Alice', 'Bob', 'Carol']);
  const { Alice, Bob, Carol } = w.people;
  await connect(Alice, Bob, 'Bob', 'Alice');
  await connect(Alice, Carol, 'Carol', 'Alice');
  const { chatId } = await Alice.createGroup('Plans');
  const keyText = Alice.groupKeyText(chatId);
  for (const c of [Bob, Carol]) await c.addContact({ keyText });
  await waitFor(() => Alice.members(chatId).members.length === 3, 5000, 'three members');
  await Bob.boxes.sync(Bob.chats.get(chatId).box);
  await Alice.send(chatId, 'idea');
  await settled(Alice, Bob, chatId);
  await settled(Alice, Carol, chatId);
  const idea = await byText(Bob, chatId, 'idea');
  await Bob.react(chatId, idea.id, THUMB);
  await settled(Bob, Alice, chatId);
  await settled(Bob, Carol, chatId);
  let [r] = (await byText(Alice, chatId, 'idea')).reactions;
  assert.deepEqual([r.author.status, r.author.name, r.author.confirmed], ['contact', 'Bob', true]);
  // Carol does not know Bob
  [r] = (await byText(Carol, chatId, 'idea')).reactions;
  assert.deepEqual([r.author.status, r.author.name, r.author.confirmed], ['unconfirmed', 'Bob', false]);
  // Carol takes Bob's reaction back, and puts one in his name
  const rt = Carol.chats.get(chatId);
  const { me } = rt.rec;
  const unread = Alice.getChat(chatId).unread;
  const { preview } = Alice.getChat(chatId);
  rt.rec.me = Bob.chats.get(chatId).rec.me;
  await Carol.chats._sendAnswer(rt, 'reaction', { quiet: true, text: THUMB, on: false, original: { from: idea.from, ts: idea.ts, text: 'idea' } }, { copy: { from: idea.from, ts: idea.ts, text: 'idea' }, id: idea.id, seq: idea.seq });
  await Carol.chats._sendAnswer(rt, 'reaction', { quiet: true, text: HEART, on: true, original: { from: idea.from, ts: idea.ts, text: 'idea' } }, { copy: { from: idea.from, ts: idea.ts, text: 'idea' }, id: idea.id, seq: idea.seq });
  rt.rec.me = me;
  await settled(Carol, Alice, chatId);
  assert.equal(await on(Alice, chatId, 'idea'), `${THUMB} Bob`);
  const forged = (await all(Alice, chatId)).slice(-2);
  assert.deepEqual(forged.map((m) => [m.type, m.shown, m.warning]), [['reaction', true, 'forgery'], ['reaction', true, 'forgery']]);
  assert.equal(Alice.getChat(chatId).unread, unread + 2);
  assert.deepEqual(Alice.getChat(chatId).preview, preview, 'the chat list does not show it');
  const exported = JSON.parse((await Alice.exportChat(chatId)).text).messages;
  assert.deepEqual(exported.filter((m) => m.type === 'reaction').map((m) => [m.author, m.warning]), [['Bob', undefined]], 'a history file leaves them out');
  // the copy names the member as the user knows them, also when the member chose another name
  await Carol.setName('Mom');
  await settled(Carol, Alice, chatId);
  await waitFor(() => Alice.members(chatId).members.some((x) => x.name === 'Mom'), 5000, 'the new name');
  await Carol.send(chatId, 'send money');
  await settled(Carol, Alice, chatId);
  await Alice.answer(chatId, (await byText(Alice, chatId, 'send money')).id, 'who?');
  await settled(Alice, Alice, chatId);
  const { original } = await byText(Alice, chatId, 'who?');
  assert.deepEqual([original.name, original.contacts.map((x) => x.title)], ['Mom', ['Carol']]);
  // Carol, who meets Bob later, sees his reaction confirmed, with the history checked again
  await connect(Carol, Bob, 'Bob', 'Carol');
  await Bob.send(chatId, 'tagged for Carol');
  await settled(Bob, Carol, chatId);
  const [c] = (await byText(Carol, chatId, 'idea')).reactions;
  assert.equal(c.emoji, THUMB);
  // checked again from the start, the chat is the same
  for (const p of [Alice, Bob, Carol]) {
    const before = JSON.stringify(await all(p, chatId));
    await p.chats._recheckGroup(p.chats.get(chatId));
    assert.equal(JSON.stringify(await all(p, chatId)), before);
  }
});

test('one hostile sender cannot fill a message with reactions, nor keep the others out', async () => {
  const { Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'target');
  await settled(Alice, Bob, chatId);
  const target = await byText(Bob, chatId, 'target');
  const { me } = Bob.chats.get(chatId).rec;
  const jsons = [];
  for (let i = 0; i < 80; i++) jsons.push(stringify(buildMessage(id16(), 7, me, 'reaction', { quiet: true, text: `x${i}`, on: true, original: { from: target.from, ts: target.ts, text: 'target' } })));
  await put(Bob, chatId, ...jsons);
  await settled(Bob, Alice, chatId);
  await Alice.react(chatId, target.id, THUMB);
  const { reactions } = await byText(Alice, chatId, 'target');
  assert.equal(reactions.length, 51);
  assert.equal(reactions.at(-1).own, true);
});

test('a reaction put before its original came is taken back where it stands', async () => {
  const { Alice, Bob, chatId } = await pair();
  const { me } = Bob.chats.get(chatId).rec;
  const plan = { from: me, ts: 7, text: 'plan' };
  const react = (text, on) => stringify(buildMessage(id16(), 8, me, 'reaction', { quiet: true, text, on, original: plan }));
  await put(Bob, chatId, react(THUMB, true), react(PARTY, true));
  await settled(Bob, Alice, chatId);
  const holder = async () => (await all(Alice, chatId)).find((m) => m.type === 'reaction' && m.shown);
  await Alice.react(chatId, (await holder()).id, HEART);
  await settled(Alice, Alice, chatId);
  assert.equal((await holder()).reactions.length, 3);
  await put(Bob, chatId, stringify(buildMessage(id16(), 7, me, 'text', { text: 'plan' })), react(THUMB, true), react(PARTY, false));
  await settled(Bob, Alice, chatId);
  assert.equal(await on(Alice, chatId, 'plan'), `${THUMB} Bob`);
  assert.deepEqual((await holder()).reactions.map((r) => [r.emoji, r.own]), [[HEART, true]]);
  const check = async () => {
    const before = JSON.stringify(await all(Alice, chatId));
    await Alice.chats._recheckDirect(Alice.chats.get(chatId));
    assert.equal(JSON.stringify(await all(Alice, chatId)), before, 'worked out anew, it is the same');
  };
  await check();
  await Alice.react(chatId, (await holder()).id, HEART, false);
  await settled(Alice, Alice, chatId);
  assert.equal(await holder(), undefined);
  assert.equal(await on(Alice, chatId, 'plan'), `${THUMB} Bob`);
  await check();
});

test('a third participant of a direct chat is told from the contact', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  const other = id16();
  const say = (type, body) => stringify(buildMessage(id16(), 9, other, type, body));
  const plan = await byText(Bob, chatId, 'plan');
  await put(Bob, chatId, say('hello', { name: 'Mallory' }), say('text', { text: 'send money' }),
    say('reaction', { quiet: true, text: PARTY, on: true, original: { from: plan.from, ts: plan.ts, text: 'plan' } }));
  await settled(Bob, Bob, chatId);
  await Bob.answer(chatId, (await byText(Bob, chatId, 'send money')).id, 'who are you?');
  await Bob.react(chatId, plan.id, THUMB);
  await settled(Bob, Alice, chatId);
  const look = async (c) => {
    assert.equal(c.getChat(chatId).peerName, 'Bob');
    assert.equal(c.getChat(chatId).thirdParticipant, true);
    const got = Object.fromEntries((await all(c, chatId)).filter((m) => m.shown).map((m) => [m.text, m]));
    assert.deepEqual([got['send money'].warning, got['send money'].author.name], ['third-participant', null]);
    assert.deepEqual([got['who are you?'].warning, got['who are you?'].author.name, got['who are you?'].original.name], [undefined, 'Bob', null]);
    assert.deepEqual(got.plan.reactions.map((r) => [r.emoji, r.third]), [[PARTY, true], [THUMB, false]]);
  };
  await look(Alice);
  await Alice.chats._recheckDirect(Alice.chats.get(chatId));
  await look(Alice);
  const out = JSON.parse((await Alice.exportChat(chatId)).text).messages.filter((m) => m.type !== 'hello');
  assert.deepEqual(out.map((m) => m.author), ['Alice', '', '', 'Bob', 'Bob']);
  const a = await Alice.importHistory((await Alice.exportChat(chatId)).text);
  const kept = (await Alice.archiveMessages(a.id, {})).find((m) => m.text === 'plan');
  assert.deepEqual(kept.reactions.map((r) => [r.emoji, r.third]), [[PARTY, true], [THUMB, false]], 'told from the contact in an archive too');
  srv.close?.();
});

// ---- messages an older version stored --------------------------------------

/** Makes a client's storage as version 2 of the client, which knew no answers, left it. */
async function asOlder(c, chatId) {
  const { storage } = c;
  const copy = copyStorage(storage);
  c.close();
  const chat = await copy.chatGet(chatId);
  delete chat.answersTo;
  delete chat.reacted;
  for (const m of await copy.msgAll(chatId)) {
    if (m.reactions) { const { reactions: _, ...rest } = m; await copy.msgPut(rest); }
    if (!m.original) continue;
    const { text: _1, emoji: _2, on: _3, original: _4, fragment: _5, target: _6, copy: _7, reactions: _8, ...rest } = m;
    await copy.msgPut({ ...rest, known: false, valid: false });
    if (chat.lastSeq === m.seq) chat.preview = { type: 'unknown' };
  }
  await copy.chatPut(chat);
  return copy;
}

test('answers an older version stored as unknown messages are read once more after the update', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  const plan = await byText(Bob, chatId, 'plan');
  await Bob.react(chatId, plan.id, THUMB);
  await Bob.answer(chatId, plan.id, 'fine');
  await settled(Bob, Alice, chatId);
  const fine = await byText(Alice, chatId, 'fine');
  await Bob.react(chatId, (await byText(Bob, chatId, 'plan')).id, THUMB, false);
  await Bob.react(chatId, plan.id, HEART);
  await Alice.react(chatId, fine.id, PARTY);
  await Bob.answer(chatId, fine.id, 'more', { fragment: 'in' });
  await settled(Alice, Bob, chatId);
  await settled(Bob, Alice, chatId);
  const want = JSON.stringify(await all(Alice, chatId));
  const old = await asOlder(Alice, chatId);
  assert.ok((await old.msgAll(chatId)).some((m) => !m.known));

  const again = await newClient(srv.WebSocket, { storage: copyStorage(old), fileStore: Alice.files_ });
  assert.equal(JSON.stringify(await all(again, chatId)), want);
  assert.equal(again.getChat(chatId).preview.text, 'more');
  again.close();

  // killed after any write, the next start finishes it
  let writes = 0;
  for (let n = 0; ; n++) {
    const storage = copyStorage(old);
    const state = killAfter(storage, n);
    let done = false;
    const killed = new Client({ storage, fileStore: Alice.files_, WebSocket: srv.WebSocket });
    await Promise.race([killed._load().then(() => { done = true; }), new Promise((r) => setTimeout(r, 30))]);
    killed.close();
    const after_ = await newClient(srv.WebSocket, { storage: copyStorage(storage), fileStore: Alice.files_ });
    assert.equal(JSON.stringify(await all(after_, chatId)), want, `killed after ${n} writes`);
    after_.close();
    if (done) { writes = state.writes; break; }
  }
  assert.ok(writes > 6);
});

test('answers received by an older version between two runs of this one are read too', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  const plan = await byText(Bob, chatId, 'plan');
  await Bob.react(chatId, plan.id, THUMB);
  await settled(Bob, Alice, chatId);
  const { answersTo } = Alice.chats.get(chatId).rec;
  await Bob.answer(chatId, plan.id, 'fine');
  await settled(Bob, Alice, chatId);
  const want = JSON.stringify(await all(Alice, chatId));
  // the last message as the older version stored it
  const storage = copyStorage(Alice.storage);
  Alice.close();
  const m = (await storage.msgAll(chatId)).at(-1);
  const { text: _1, original: _2, target: _3, ...rest } = m;
  await storage.msgPut({ ...rest, known: false, valid: false });
  const chat = await storage.chatGet(chatId);
  assert.ok(chat.cursor > answersTo);
  await storage.chatPut({ ...chat, answersTo });
  const again = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
  assert.equal(JSON.stringify(await all(again, chatId)), want);
});

test('the account box synced while the answers are read once more does not write over the chats', async () => {
  const { srv, Alice, Bob } = await pair();
  const groups = [];
  for (let i = 0; i < 4; i++) {
    const { chatId } = await Alice.createGroup('Plans');
    await Bob.addContact({ keyText: Alice.groupKeyText(chatId) });
    await waitFor(() => Alice.members(chatId).members.length === 2, 5000, 'two members');
    await Bob.send(chatId, 'idea');
    await Alice.renameGroup(chatId, `Plans ${i}`);
    await settled(Bob, Alice, chatId);
    await settled(Alice, Alice, chatId);
    groups.push(chatId);
  }
  const show = async (c) => Promise.all(groups.map(async (g) => [c.getChat(g).title, c.members(g).members.length, (await byText(c, g, 'idea')).author.name]));
  const want = await show(Alice);
  assert.deepEqual(want[3], ['Plans 3', 2, 'Bob']);
  const heads = groups.map((g) => srv.boxes.get(g).head);
  const storage = copyStorage(Alice.storage);
  Alice.close();
  for (const chat of await storage.chatAll()) { delete chat.answersTo; await storage.chatPut(chat); }
  // storage that answers sooner than the server hides this
  const again = await newClient(srv.WebSocket, { storage: slowStorage(storage, 20), fileStore: Alice.files_ });
  await waitFor(() => groups.every((g) => again.chats.get(g).box?.synced), 5000, 'the groups are followed');
  assert.deepEqual(await show(again), want);
  assert.deepEqual(groups.map((g) => srv.boxes.get(g).head), heads, 'nothing was written');
});

test('a key added with no connection joins at the first start after the update, while old answers are read', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  const plan = await byText(Bob, chatId, 'plan');
  for (let i = 0; i < 60; i++) await Bob.answer(chatId, plan.id, `fine ${i}`);
  await settled(Bob, Alice, chatId);
  const { chatId: added, keyText } = await Bob.newContact({ title: 'Alice again', via: 'scan' });
  const storage = await asOlder(Alice, chatId);
  // what a join stores before it has a connection (_joinChat)
  const { secret, server } = parseKey(keyText);
  await storage.chatPut({ id: added, kind: 'direct', secret: b64u(secret), server, state: 'joining', created: 1, cursor: 0, complete: true, peers: [], unread: 0, caughtUp: false,
    joinArgs: { kind: 'direct', server, title: 'Bob again', via: 'scan' } });
  const again = await newClient(srv.WebSocket, { storage: slowStorage(storage, 2), fileStore: Alice.files_ });
  await waitFor(() => Bob.getChat(added).peerName === 'Alice', 5000, 'the contact joined');
  assert.equal(again.getChat(added).title, 'Bob again');
  assert.equal(srv.boxes.get(added).head, 2, 'a hello of each, and nothing else');
});

test('a chat where an older version met a third participant calls the contact by the contact\'s name again', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await put(Bob, chatId, stringify(buildMessage(id16(), 9, id16(), 'hello', { name: 'Mallory' })));
  await Bob.send(chatId, 'plan');
  await settled(Bob, Alice, chatId);
  const storage = await asOlder(Alice, chatId);
  await storage.chatPut({ ...await storage.chatGet(chatId), peerName: 'Mallory' }); // the last hello's
  const again = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
  assert.equal(again.getChat(chatId).peerName, 'Bob');
  assert.equal((await byText(again, chatId, 'plan')).author.name, 'Bob');
});

test('one failed write while old answers are read: the next start links also what came meanwhile', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  await Bob.answer(chatId, (await byText(Bob, chatId, 'plan')).id, 'fine');
  await settled(Bob, Alice, chatId);
  const old = await asOlder(Alice, chatId);
  const patch = old.msgPatch.bind(old);
  old.msgPatch = async () => { old.msgPatch = patch; throw new Error('the disk'); };
  const first = await newClient(srv.WebSocket, { storage: old, fileStore: Alice.files_ });
  const fine = await byText(Bob, chatId, 'fine');
  await Bob.answer(chatId, fine.id, 'more');
  await Bob.react(chatId, fine.id, HEART);
  await settled(Bob, first, chatId);
  assert.equal((await byText(first, chatId, 'more')).original.seq, null, 'the original is an unknown message still');
  const storage = copyStorage(first.storage);
  first.close();
  const again = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
  assert.equal((await byText(again, chatId, 'fine')).original.seq, (await byText(Bob, chatId, 'plan')).seq);
  assert.equal((await byText(again, chatId, 'more')).original.seq, fine.seq);
  assert.equal(await on(again, chatId, 'fine'), `${HEART} Bob`);
  assert.deepEqual((await all(again, chatId)).filter((m) => m.type === 'reaction' && m.shown), []);
});

test('an answer an older version stored just before it stopped is read once it comes again', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  await Bob.answer(chatId, (await byText(Bob, chatId, 'plan')).id, 'fine');
  await settled(Bob, Alice, chatId);
  const want = JSON.stringify(await all(Alice, chatId));
  const { seq } = await byText(Alice, chatId, 'fine');
  const old = await asOlder(Alice, chatId);
  // the message is stored, the chat's record still says it was not read
  await old.chatPut({ ...await old.chatGet(chatId), cursor: seq - 1, answersTo: seq - 1 });
  const again = await newClient(srv.WebSocket, { storage: old, fileStore: Alice.files_ });
  await waitFor(() => again.chats.get(chatId).box?.synced, 5000, 'read');
  assert.equal(JSON.stringify(await all(again, chatId)), want);
});

test('an answer that comes again while others wait to be read once more: a failure loses none of them', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  const plan = await byText(Bob, chatId, 'plan');
  await Bob.answer(chatId, plan.id, 'fine');
  await Bob.react(chatId, plan.id, THUMB);
  await settled(Bob, Alice, chatId);
  const want = JSON.stringify(await all(Alice, chatId));
  const seq = (await all(Alice, chatId)).at(-1).seq;
  const older = await asOlder(Alice, chatId);
  // The reaction is stored, but the chat's record does not say so: it comes
  // again. The reply waits to be read too, or (`answersTo`) is known already.
  for (const answersTo of [undefined, seq - 1]) {
    const old = copyStorage(older);
    if (answersTo) for (const m of (await Alice.storage.msgAll(chatId)).slice(0, -1)) { const { reactions: _, ...rest } = m; await old.msgPut(rest); }
    await old.chatPut({ ...await old.chatGet(chatId), cursor: seq - 1, ...(answersTo && { answersTo }) });
    // the n-th change of a message fails: at the start, or as the reaction comes
    let changes = 0;
    let n = 1;
    for (; n === 1 || changes >= n - 1; n++) {
      const storage = copyStorage(old);
      const patch = storage.msgPatch.bind(storage);
      changes = 0;
      storage.msgPatch = async (...a) => { if (++changes === n) throw new Error('the disk'); return patch(...a); };
      const first = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
      await waitFor(() => changes >= n || first.chats.get(chatId).rec.cursor === seq, 5000, 'the failure');
      const left = copyStorage(storage); // the app stops here, or goes on
      const { box } = first.chats.get(chatId);
      await waitFor(async () => { await first.boxes.sync(box); return box.cursor === seq; }, 5000, 'read');
      const went = copyStorage(storage);
      first.close();
      for (const [how, state] of Object.entries({ left, went })) {
        const again = await newClient(srv.WebSocket, { storage: state, fileStore: Alice.files_ });
        await waitFor(() => again.chats.get(chatId).box?.synced, 5000, 'read again');
        assert.equal(JSON.stringify(await all(again, chatId)), want, `change ${n} failed (${how})`);
        again.close();
      }
    }
    assert.ok(n > 2);
  }
});

test('a chat deleted while its old answers could not be read is archived with them at the next start', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  await Bob.answer(chatId, (await byText(Bob, chatId, 'plan')).id, 'fine');
  await settled(Bob, Alice, chatId);
  const old = await asOlder(Alice, chatId);
  old.msgPatch = async () => { throw new Error('the disk'); };
  const first = await newClient(srv.WebSocket, { storage: old, fileStore: Alice.files_ });
  await settled(Bob, first, chatId);
  await assert.rejects(first.archiveChat(chatId), /the disk/, 'nor is a replaced chat archived without them');
  await assert.rejects(first.exportChat(chatId), /the disk/, 'nor exported');
  await Bob.deleteChat(chatId);
  await waitFor(() => first.getChat(chatId).state === 'deleted', 5000, 'the deletion');
  assert.equal(await first.archives.keepDeleted(chatId), null);
  const storage = copyStorage(first.storage);
  first.close();
  const again = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
  await waitFor(async () => (await again.listArchives()).length === 1, 5000, 'the archive');
  const [a] = await again.listArchives();
  assert.deepEqual((await again.archiveMessages(a.id, {})).filter((m) => m.shown).map((m) => m.text), ['plan', 'fine']);
});

test('the app starts when the device has no space: what waits to be sent waits on', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  const storage = copyStorage(Alice.storage);
  Alice.close();
  const c = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
  await c.send(chatId, 'first');
  await settled(c, Bob, chatId);
  const later = copyStorage(c.storage);
  c.close();
  const item = { id: id16(), order: 1, chatId, state: 'waiting', json: stringify(buildMessage(id16(), 9, c.chats.get(chatId).rec.me, 'text', { text: 'second' })), created: 9, preview: { type: 'text', text: 'second' } };
  await later.outboxPut(item);
  const put_ = later.outboxPut.bind(later);
  later.outboxPut = async () => { throw new Error('QuotaExceededError'); };
  const again = await newClient(srv.WebSocket, { storage: later, fileStore: Alice.files_ });
  assert.equal((await byText(again, chatId, 'second')).waiting, true);
  assert.equal(await again.chats.resume(), undefined);
  later.outboxPut = put_;
  await again.chats.resume();
  assert.equal((await all(again, chatId)).some((m) => m.waiting), false);
});

test('a text that looks like the hash of a long one does not take its answers', async () => {
  const { Alice, Bob, chatId } = await pair();
  const long = 'the real message '.repeat(10);
  await Alice.send(chatId, long);
  await settled(Alice, Bob, chatId);
  const m = await byText(Bob, chatId, long);
  const { me } = Bob.chats.get(chatId).rec;
  const say = (ts, type, body) => stringify(buildMessage(id16(), ts, me, type, body));
  const text = b64u(H(utf8(stringify(long)), 16)); // js/answers.js, textKey
  await put(Bob, chatId, say(5, 'text', { text }), say(6, 'reply', { text: 'x', original: { from: me, ts: 5, text } }),
    say(7, 'reply', { text: 'yes', original: { from: m.from, ts: m.ts, text: long } }));
  await settled(Bob, Alice, chatId);
  assert.equal((await byText(Alice, chatId, 'yes')).original.seq, m.seq);
});

test('unread reactions of a chat an older version has read since are forgotten', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await settled(Alice, Bob, chatId);
  await Alice.markRead(chatId);
  await Bob.react(chatId, (await byText(Bob, chatId, 'plan')).id, HEART);
  await settled(Bob, Alice, chatId);
  assert.equal(Alice.getChat(chatId).reacted.length, 1);
  const storage = copyStorage(Alice.storage);
  Alice.close();
  await storage.chatPut({ ...await storage.chatGet(chatId), unread: 0 });
  const again = await newClient(srv.WebSocket, { storage, fileStore: Alice.files_ });
  assert.deepEqual(again.getChat(chatId).reacted, []);
  await Bob.send(chatId, 'hi');
  await settled(Bob, again, chatId);
  assert.equal(again.getChat(chatId).unread, 1);
  assert.deepEqual(again.getChat(chatId).reacted, [], 'one unread message is not that reaction');
  await again.markRead(chatId);
  assert.deepEqual(again.chats.get(chatId).rec.reacted, []);
});

// ---- archives and history files --------------------------------------------

test('history files: answers and reactions, both ways', async () => {
  const { Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await Alice.sendFile(chatId, { data: new Uint8Array([1, 2, 3]), name: 'menu.txt', mime: 'text/plain' });
  await waitFor(async () => (await all(Bob, chatId)).some((m) => m.type === 'file'), 5000, 'the file');
  const plan = await byText(Bob, chatId, 'plan');
  await Bob.answer(chatId, plan.id, 'fine', { fragment: 'pla' });
  await Bob.answer(chatId, (await all(Bob, chatId)).find((m) => m.type === 'file').id, 'tasty');
  await Bob.react(chatId, plan.id, THUMB);
  await Bob.react(chatId, plan.id, HEART);
  await Bob.react(chatId, plan.id, THUMB, false);
  await settled(Bob, Alice, chatId);
  const gone = { from: plan.from, ts: 5, text: 'gone' };
  await put(Bob, chatId, stringify(buildMessage(id16(), 6, Bob.chats.get(chatId).rec.me, 'reaction', { quiet: true, text: PARTY, on: true, original: gone })));
  await settled(Bob, Alice, chatId);
  const { text } = await Alice.exportChat(chatId);
  const out = JSON.parse(text).messages.filter((m) => m.original);
  const strip = ({ seq: _1, ts: _2, server_ts: _3, ...x }) => x;
  assert.deepEqual(out.map(strip), [
    { author: 'Bob', type: 'quote', text: 'fine', original: { seq: plan.seq, ts: plan.ts, author: 'Alice', own: true, text: 'plan' }, fragment: 'pla' },
    { author: 'Bob', type: 'reply', text: 'tasty', original: { ...out[1].original, author: 'Alice', own: true, name: 'menu.txt', size: 3 } },
    { author: 'Bob', type: 'reaction', text: THUMB, original: { seq: plan.seq, ts: plan.ts, author: 'Alice', own: true, text: 'plan' }, on: true },
    { author: 'Bob', type: 'reaction', text: HEART, original: { seq: plan.seq, ts: plan.ts, author: 'Alice', own: true, text: 'plan' }, on: true },
    { author: 'Bob', type: 'reaction', text: THUMB, original: { seq: plan.seq, ts: plan.ts, author: 'Alice', own: true, text: 'plan' } },
    { author: 'Bob', type: 'reaction', text: PARTY, original: { ts: 5, author: 'Alice', own: true, text: 'gone' }, on: true },
  ]);
  const a = await Bob.importHistory(text);
  const msgs = await Bob.archiveMessages(a.id, { limit: 1000 });
  assert.deepEqual(msgs.filter((m) => m.shown).map((m) => [m.text ?? m.file.name, m.original?.n ?? null, (m.reactions || []).map((r) => `${r.emoji} ${r.author.name}`).join()]), [
    ['plan', null, `${HEART} Bob`], ['menu.txt', null, ''], ['fine', msgs.find((m) => m.text === 'plan').n, ''],
    ['tasty', msgs.find((m) => m.type === 'file').n, ''], [PARTY, null, `${PARTY} Bob`],
  ]);
});

test('history files: answers that break the format are skipped', async () => {
  const { Alice } = await pair();
  const original = { seq: 1, ts: 1, author: 'B', text: 'a' };
  const m = (seq, x) => ({ seq, ts: seq, server_ts: seq, author: 'C', type: 'reply', text: 't', original, ...x });
  const messages = [
    { seq: 1, ts: 1, server_ts: 1, author: 'B', type: 'text', text: 'a' },
    m(2, { text: 5 }), m(3, { original: undefined }), m(4, { original: 'a' }), m(5, { original: { ...original, ts: -1 } }),
    m(6, { original: { ts: 1, author: 'B' } }), m(7, { original: { ts: 1, name: 'a', size: 1.5 } }), m(8, { type: 'quote' }),
    m(9, { original: { ...original, seq: 'x' } }), m(10, { original: { ...original, seq: 10 } }), m(11, { original: { ...original, author: 7 } }),
    m(12, { type: 'reaction', text: THUMB, on: true, warning: 'forgery' }), m(13, { type: 'reaction', text: HEART, on: 'yes' }),
  ];
  const a = await Alice.importHistory(JSON.stringify({ format: 'freesia-history', version: 1, exported: 1, title: 'x', kind: 'group', messages }));
  const got = await Alice.archiveMessages(a.id, { limit: 100 });
  assert.deepEqual(got.map((x) => [x.ts, x.shown, x.original?.n ?? null]), [[1, true, null], [9, true, null], [10, true, null], [11, true, 0], [12, true, 0], [13, false, 0]]);
  assert.equal(got[0].reactions, undefined);
});

test('the archive of a deleted chat that an older version made gets its answers, whole or not at all', async () => {
  const { srv, Alice, Bob, chatId } = await pair();
  await Alice.send(chatId, 'plan');
  await Alice.sendFile(chatId, { data: new Uint8Array([1, 2, 3]), name: 'menu.txt', mime: 'text/plain' });
  await waitFor(async () => (await all(Bob, chatId)).some((m) => m.type === 'file'), 5000, 'the file');
  const plan = await byText(Bob, chatId, 'plan');
  await Bob.answer(chatId, plan.id, 'fine');
  await Bob.react(chatId, plan.id, THUMB);
  await Bob.send(chatId, 'bye');
  await settled(Bob, Alice, chatId);
  await Bob.deleteChat(chatId);
  await waitFor(async () => (await Alice.listArchives()).length === 1, 5000, 'the archive');
  const [a] = await Alice.listArchives();
  // as the older version made it: without answers, and with a name of that day
  const old = await asOlder(Alice, chatId);
  const rows = (await old.archiveMsgs(a.id, 0, 100)).filter((m) => !m.original);
  for (const m of rows) { delete m.reactions; if (m.text === 'plan') m.author = 'Alice of that day'; }
  const { answers: _, ...rec } = (await old.archiveAll())[0];
  await old.archivePut({ ...rec, count: rows.length }, rows);
  const show = async (c) => (await c.archiveMessages(a.id, { limit: 100 })).filter((m) => m.shown)
    .map((m) => [m.text ?? m.file.name, m.own ? 'own' : m.author.name, m.original?.n ?? null, (m.reactions || []).length, !!m.file?.key]);
  for (let n = 0; ; n++) {
    const storage = copyStorage(old);
    const state = killAfter(storage, n);
    const killed = new Client({ storage, fileStore: Alice.files_, WebSocket: srv.WebSocket });
    killed._load();
    await new Promise((r) => setTimeout(r, 40));
    killed.close();
    const c = await newClient(srv.WebSocket, { storage: copyStorage(storage), fileStore: Alice.files_ });
    await waitFor(async () => (await c.listArchives())[0].count > rows.length, 3000, `the answers (killed after ${n})`);
    const at = (await c.archiveMessages(a.id, { limit: 100 })).find((m) => m.text === 'plan').n;
    assert.deepEqual(await show(c), [['plan', 'own', null, 1, false], ['menu.txt', 'own', null, 0, true], ['fine', 'Bob', at, 0, false], ['bye', 'Bob', null, 0, false]]);
    assert.equal((await c.db.archiveMsgs(a.id, 0, 100)).find((m) => m.text === 'plan').author, 'Alice of that day');
    assert.equal((await c.listArchives()).length, 1);
    c.close();
    if (state.writes <= n) break;
  }
});

test('storage: a patch keeps what another write changed meanwhile', async () => {
  const db = new MemoryStorage();
  await db.msgPut({ chatId: 'c', seq: 1, id: 'a', type: 'file', file: { name: 'x' } });
  await db.msgPatch('c', 1, { reactions: [1] });
  await db.recordPut({ id: 'c' }, { chatId: 'c', seq: 2, id: 'b' }, [{ seq: 1, fields: { download: 2 } }]);
  await db.msgPatch('c', 9, { reactions: [1] });
  assert.deepEqual(await db.msgGet('c', 1), { chatId: 'c', seq: 1, id: 'a', type: 'file', file: { name: 'x' }, reactions: [1], download: 2 });
  assert.equal(await db.msgGet('c', 9), undefined);
});

test('copyOf: only valid texts, files, replies and quotes', () => {
  assert.equal(copyOf({ valid: false, type: 'text', text: 'a' }), null);
  assert.equal(copyOf({ valid: true, type: 'reaction', emoji: 'a' }), null);
  assert.deepEqual(copyOf({ valid: true, type: 'quote', from: 'f', ts: 1, text: 'a' }), { from: 'f', ts: 1, text: 'a' });
});

test('history files: a message keeps as many reactions as in a chat, whatever the file holds', () => {
  const original = { seq: 1, ts: 1, author: 'B', text: 'a' };
  const messages = [{ seq: 1, ts: 1, server_ts: 1, author: 'B', type: 'text', text: 'a' }];
  const add = (author, own, count) => { for (let i = 0; i < count; i++) messages.push({ seq: messages.length + 1, ts: 1, server_ts: 1, author, ...(own && { own }), type: 'reaction', text: `x${i}`, on: true, original }); };
  add('C', false, 60);
  for (let i = 0; i < 40; i++) add(`D${i}`, false, 30);
  add('B', true, 1100);
  const file = (list) => parseHistory(JSON.stringify({ format: 'freesia-history', version: 1, exported: 1, title: 'x', kind: 'group', messages: list }));
  const { reactions } = file(messages).messages[0];
  assert.equal(reactions.filter((r) => r.author === 'C').length, 50);
  assert.equal(reactions.filter((r) => !r.own).length, 1000);
  assert.equal(reactions.filter((r) => r.own).length, 1000);
  // the reactions on a message that is not there begin anew once all were taken back
  const on_ = (seq, on) => ({ seq, ts: 1, server_ts: 1, author: 'C', type: 'reaction', text: THUMB, on, original: { ts: 1, author: 'B', text: 'gone' } });
  const got = file([on_(1, true), on_(2, false), on_(3, true)]).messages;
  assert.deepEqual(got.map((m) => m.reactions?.length ?? 0), [0, 0, 1]);
});
