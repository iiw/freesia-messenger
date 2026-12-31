// Replies, quotes and reactions on the screen, under the fake DOM: what a
// bubble shows of them (js/ui/answers.js, js/ui/message.js), the message
// being answered over the field (js/ui/composer.js), the choice of emoji
// (js/ui/emoji.js) and the part to quote (js/ui/messagemenu.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, FakeElement, FakeText } from './fake-dom.js';

installFakeDom();
globalThis.matchMedia = () => ({ matches: false });
Object.assign(FakeElement.prototype, { blur() {}, focus() { document.activeElement = this; }, isConnected: true });

const { shorten, reactionText, groupReactions, takesAnswer, takesReaction } = await import('../js/ui/answers.js');
const { messageItem, contentSig, viewOf } = await import('../js/ui/message.js');
const { composer } = await import('../js/ui/composer.js');
const { cellBeside, formsFor, pickEmoji, quickEmoji, usedEmoji } = await import('../js/ui/emoji.js');
const { messageTools, rawOffset } = await import('../js/ui/messagemenu.js');
const { emojiGroups } = await import('../js/emoji.js');

const all = (el) => el.childNodes.flatMap((n) => (n instanceof FakeElement ? [n, ...all(n)] : []));
const has = (el, cls) => all(el).filter((n) => (n.getAttribute('class') || '').split(' ').includes(cls));
const textOf = (el) => (el instanceof FakeText ? el.data : el.childNodes.map(textOf).join(''));
const shown = (el) => (el instanceof FakeText ? el.data : el.hidden ? '' : el.childNodes.map(shown).join(''));
const click = (el) => { for (const [k, f] of el.listeners) if (k === 'click') f({}); };

const feed = { app: { client: { getChat: () => ({ title: 'Bob', kind: 'direct' }), message: async () => null } }, chatId: 'c', group: false, writable: () => true, refresh() {}, onTransfer() {} };
const bob = { status: 'peer', name: 'Robert' };
const message = (more) => ({ chatId: 'c', seq: 5, id: 'm5', from: 'B', ts: 1000, own: false, pending: false, shown: true, author: bob, ...more });
const put = (emoji, more) => ({ emoji, from: 'B', own: false, third: false, author: bob, ...more });
const mine = (emoji) => put(emoji, { from: 'A', own: true, author: { status: 'own' } });

test('a text is shortened by characters as they are read, and a reaction that is no emoji stands in quotation marks', () => {
  assert.equal(shorten('abc', 3), 'abc');
  assert.equal(shorten('abcd', 3), 'abc…');
  assert.equal(shorten('👨‍👩‍👧👨‍👩‍👧', 1), '👨‍👩‍👧…');
  assert.ok(shorten('x'.repeat(1e6), 300).length <= 301);
  assert.equal(reactionText('❤'), '❤️', 'in its full form');
  assert.equal(reactionText('ok'), '“⁨ok⁩”');
  assert.equal(reactionText('sent by You to all'), '“⁨sent by You …⁩”');
});

test('reactions are grouped by emoji, two forms of one emoji together, the user\'s own form kept to take it back', () => {
  const g = groupReactions([put('👍'), put('❤️'), mine('❤'), put('👍', { from: 'C' })]);
  assert.deepEqual(g.map((x) => [x.key, x.emoji, x.own, x.list.length]), [['👍', '👍', false, 2], ['❤️', '❤', true, 2]]);
  assert.deepEqual(groupReactions(undefined), []);
});

test('what takes an answer and a reaction', () => {
  for (const type of ['text', 'file', 'reply', 'quote']) assert.ok(takesAnswer(message({ type })) && takesReaction(message({ type })), type);
  for (const m of [{ type: 'invite' }, { type: 'text', failed: true }, { type: 'text', archived: true }, { type: 'file', upload: {} }, { type: 'reaction' }]) {
    assert.ok(!takesAnswer(message(m)) && !takesReaction(message(m)), JSON.stringify(m));
  }
  // a reaction that stands for a message that is not in the chat
  assert.ok(takesReaction(message({ type: 'reaction', reactions: [put('👍')] })));
});

test('a reply shows whose message it answers and what it says; the name is the reader\'s own for them', () => {
  const m = message({ type: 'reply', text: 'yes', original: { seq: 2, from: 'A', own: true, name: null, ts: 1, text: 'really?' } });
  const went = [];
  const { el } = messageItem({ ...feed, goTo: (o) => went.push(o) }, m);
  const [card] = has(el, 'original');
  assert.equal(shown(card), 'In reply to Youreally?');
  click(card);
  assert.deepEqual(went, [m.original]);
  const quote = messageItem(feed, message({ type: 'quote', text: 'yes', fragment: 'part', original: { seq: 2, from: 'B', own: false, name: 'Bob', ts: 1, text: 'the part of it' } }));
  assert.equal(shown(has(quote.el, 'original')[0]), 'Quoted from Bobpart');
  const file = messageItem(feed, message({ type: 'reply', text: 'nice', original: { seq: 2, from: 'Z', own: false, name: null, ts: 1, file: { name: 'a.jpg', size: 3 } } }));
  assert.equal(shown(has(file.el, 'original')[0]), 'In reply to Unknown a.jpg');
});

test('an answer to a message that is not in the chat says so; one that waited in the queue is patched in place', () => {
  const original = { seq: null, from: 'B', own: false, name: 'Bob', ts: 1, text: 'gone' };
  const { el } = messageItem(feed, message({ type: 'reply', text: 'yes', original }));
  assert.match(shown(el), /This message is not in the chat\./);
  const queued = message({ type: 'reply', own: true, pending: true, seq: null, text: 'yes', author: { status: 'own' }, original: { ...original, id: 'm4' } });
  const stored = { ...queued, pending: false, seq: 9, original: { ...original, seq: 8 } };
  assert.equal(contentSig({ ...queued, from: null }), contentSig(stored));
  const item = messageItem(feed, queued);
  item.update(stored);
  assert.doesNotMatch(shown(item.el), /not in the chat/);
  assert.equal(viewOf(item.el), stored);
});

test('the chips of a message change in place: counts, the user\'s own, a warning for an author who is not confirmed', () => {
  const first = message({ type: 'text', text: 'hi', reactions: [put('👍')] });
  const { el, update } = messageItem(feed, first);
  const [chip] = has(el, 'reaction');
  assert.equal(chip.getAttribute('aria-label'), '👍 ⁨Bob⁩', 'the user\'s own name for the contact');
  const next = { ...first, reactions: [put('👍'), mine('👍'), put('🎉', { from: 'C', third: true })] };
  assert.equal(contentSig(first), contentSig(next), 'the bubble is not built anew');
  update(next);
  const chips = has(el, 'reaction');
  assert.equal(chips[0], chip, 'the same button: it keeps the focus');
  assert.equal(shown(chip), '👍2');
  assert.ok(chip.classList.contains('own'));
  assert.equal(has(chips[1], 'ph').length, 1);
  assert.match(chips[1].getAttribute('aria-label'), /A third participant/);
  update({ ...first, reactions: undefined });
  assert.equal(has(el, 'reaction').length, 0);
  assert.equal(has(el, 'reactions').length, 0, 'no element without reactions');
});

test('a chip that says the same as before is not made anew: the feed would read it out again', () => {
  const m = message({ type: 'text', text: 'hi', reactions: [put('👍'), put('🎉')] });
  const item = messageItem(feed, m);
  const bar = has(item.el, 'reactions')[0];
  const was = [...bar.childNodes];
  const inside = was.map((x) => x.childNodes[0]);
  item.update({ ...m, reactions: [put('👍'), put('🎉')] });
  assert.ok(bar.childNodes.every((x, i) => x === was[i] && x.childNodes[0] === inside[i]));
  item.update({ ...m, reactions: [put('🎉'), mine('🎉'), put('❤️')] });
  assert.equal(bar.childNodes[0], was[1]);
  assert.match(textOf(bar), /^🎉2❤️$/);
});

test('the time of a text stands at the end of the row of its reactions, and in the text when there are none', () => {
  const item = messageItem(feed, message({ type: 'text', text: 'plan' }));
  const row = () => has(item.el, 'reactions')[0];
  const place = () => { const [time, ...more] = has(item.el, 'meta'); assert.equal(more.length, 0); return time.parentNode; };
  assert.equal(place().getAttribute('class'), 'text');
  item.update(message({ type: 'text', text: 'plan', reactions: [put('👍')] }));
  assert.equal(place(), row());
  // one more chip, one less: the time stays the last
  for (const list of [[put('👍'), mine('🎉')], [mine('🎉')]]) {
    item.update(message({ type: 'text', text: 'plan', reactions: list }));
    assert.equal(has(row(), 'reaction').length, list.length);
    assert.equal(row().childNodes.at(-1).getAttribute('class'), 'meta');
  }
  item.update(message({ type: 'text', text: 'plan' }));
  assert.equal(place().getAttribute('class'), 'text');
  assert.equal(row(), undefined);
});

test('many kinds of reactions show as a few chips and a number', () => {
  const { el } = messageItem(feed, message({ type: 'text', text: 'hi', reactions: emojiGroups()[0].slice(0, 40).map(([e]) => put(e)) }));
  const chips = has(el, 'reaction');
  assert.equal(chips.length, 13);
  assert.equal(chips.at(-1).textContent, '+28');
});

test('a reaction taken back since the user last looked is crossed out; put again, it is an ordinary one', () => {
  const m = message({ type: 'text', text: 'hi', reactions: [put('👍')] });
  const f = { ...feed, takenBack: () => [{ emoji: '🎉', from: 'B' }, { emoji: '👍', from: 'B' }] };
  const { el } = messageItem(f, m);
  assert.deepEqual(has(el, 'gone').map((x) => x.getAttribute('aria-label')), ['Reaction taken back: 🎉']);
});

test('in an archive: a message that is not there, and the archive\'s own names, also above a chat', () => {
  const archived = (more) => message({ archived: true, archive: 'a', n: 3, seq: null, id: null, from: null, ...more });
  const original = { seq: null, n: null, from: null, own: false, name: 'Ann', ts: 1, text: 'gone' };
  assert.match(shown(messageItem(feed, archived({ type: 'reply', text: 'yes', original })).el), /This message is not in the chat\./);
  assert.doesNotMatch(shown(messageItem(feed, archived({ type: 'reply', text: 'yes', original: { ...original, n: 0 } })).el), /not in the chat/);
  const by = (name) => put('👍', { from: null, author: { status: 'member', name, confirmed: true } });
  const { el } = messageItem(feed, archived({ type: 'text', text: 'hi', reactions: [by('Carol'), by('Dave')] }));
  assert.equal(has(el, 'reaction')[0].getAttribute('aria-label'), '👍 ⁨Carol⁩, ⁨Dave⁩');
});

test('a reaction of nobody\'s own: with the copy of its message when it stands, the warning alone when it changes nothing', () => {
  const original = { seq: null, from: 'B', own: false, name: 'Bob', ts: 1, text: 'gone' };
  const group = { ...feed, group: true };
  const holder = messageItem(group, message({ type: 'reaction', text: '👍', on: true, original, reactions: [put('👍')] }));
  assert.equal(has(holder.el, 'original').length, 1);
  assert.equal(has(holder.el, 'author').length, 0, 'several people may have put reactions on it');
  const forged = messageItem(feed, message({ type: 'reaction', text: '👍', on: false, original, warning: 'forgery', warningContacts: [{ title: 'Eve' }], author: { status: 'forgery', name: 'Eve' } }));
  assert.equal(textOf(forged.el), 'Forged: ⁨Eve⁩ wrote this in the name of another member.', 'nothing of the reaction itself');
  const contested = messageItem(group, message({ type: 'reaction', text: '👍', on: true, original, warning: 'contested', warningContacts: [{ title: 'Eve' }, { title: 'Bob' }], author: { status: 'contested', name: 'Mom' } }));
  assert.equal(textOf(has(contested.el, 'author')[0]).startsWith('Mom'), true, '"this member" is named');
  assert.equal(messageItem(feed, message({ type: 'reaction', shown: false, text: '👍', on: true, original })).el, null);
});

test('the skin tone of the picker: none, one for everybody in the picture, or all forms', () => {
  const people = emojiGroups()[1];
  const wave = people.find((f) => f[0] === '👋');
  assert.deepEqual(formsFor(wave, 0), ['👋']);
  assert.deepEqual(formsFor(wave, 3), ['👋🏽']);
  assert.deepEqual(formsFor(wave, 6), wave);
  for (const forms of people.filter((f) => f.length > 1)) {
    for (let tone = 1; tone <= 5; tone++) {
      const [e, ...rest] = formsFor(forms, tone);
      assert.equal(rest.length, 0);
      const tones = new Set(e.match(/[\u{1F3FB}-\u{1F3FF}]/gu));
      assert.deepEqual([...tones], [String.fromCodePoint(0x1F3FA + tone)], forms[0]);
    }
  }
  const smile = emojiGroups()[0][0];
  assert.deepEqual(formsFor(smile, 4), [smile[0]]);
});

test('the sheet of emoji opens on all of them, the ones used last only a row above', async () => {
  const create = document.createElement;
  document.createElement = (tag) => Object.assign(create(tag), tag === 'canvas' ? { getContext: () => ({ measureText: () => ({ width: 20 }) }) } : {});
  document.body ??= new FakeElement('body');
  FakeElement.prototype.showModal = function () { this.open = true; };
  const openWith = async (used) => {
    pickEmoji({ client: { getLocal: async (k) => (k === 'emojiRecent' ? used : null) }, onLeave() {} });
    await new Promise((r) => setImmediate(r));
    return has(document.body.childNodes.at(-1), 'emoji-grid').map((g) => g.childNodes.map((b) => b.firstChild.data));
  };
  const smileys = emojiGroups()[0].length;
  assert.deepEqual((await openWith(null)).map((g) => g.length), [smileys]);
  const [last, first] = await openWith(['❤️']);
  assert.deepEqual(last, ['❤️']);
  assert.equal(first.length, smileys, 'in the list from the start');
  const [many] = await openWith(emojiGroups()[1].slice(0, 32).map(([e]) => e));
  assert.equal(many.length, 16, 'many used ones do not push the others out of view');
  document.createElement = create;
});

test('the arrows go up and down through the groups of emoji in their column', () => {
  const grids = ['abcde', 'f', 'ghijkl'].map((x) => [...x]); // three in a row: abc de / f / ghi jkl
  const walk = (g, i, down) => cellBeside(grids, g, i, 3, down);
  assert.equal(walk(0, 1, true), 'e');
  assert.equal(walk(0, 2, true), 'e', 'the last of a shorter row');
  assert.equal(walk(0, 4, true), 'f', 'on to the next group');
  assert.equal(walk(1, 0, true), 'g');
  assert.equal(walk(2, 5, true), undefined, 'the end');
  assert.equal(walk(2, 5, false), 'i');
  assert.equal(walk(2, 2, false), 'f', 'back into the group above');
  assert.equal(walk(1, 0, false), 'd', 'its last row');
  assert.equal(walk(0, 2, false), undefined, 'the top');
});

test('the emoji offered first are the ones used last', async () => {
  const kept = new Map([['emojiRecent', ['nonsense', 7, '🎉']]]);
  const client = { getLocal: async (k) => kept.get(k), setLocal: async (k, v) => { kept.set(k, v); } };
  assert.deepEqual(await quickEmoji(client), ['🎉', '👍', '❤️', '😂', '😮', '😢']);
  assert.deepEqual(await quickEmoji(client, ['😢', '🚀', 'no emoji']), ['😢', '🚀', '🎉', '👍', '❤️', '😂'], 'the user\'s own are always there to be taken back');
  await usedEmoji(client, '👍');
  await usedEmoji(client, '🥾');
  assert.deepEqual(kept.get('emojiRecent'), ['🥾', '👍', '🎉']);
  for (const [e] of emojiGroups()[0].slice(0, 50)) await usedEmoji(client, e);
  assert.equal(kept.get('emojiRecent').length, 32);
});

test('a part selected in a field is found in the text, whatever its line breaks', () => {
  const text = 'a\r\nb\rc\nd';
  const value = text.replace(/\r\n?/g, '\n'); // as the browser gives it back
  for (let i = 0; i <= value.length; i++) assert.equal(text.slice(0, rawOffset(text, i)).replace(/\r\n?/g, '\n'), value.slice(0, i));
  assert.equal(rawOffset(text, 99), text.length);
});

test('the message being answered: sent with the text, back after a failure, closed by Escape, and kept with the draft', async () => {
  const sent = [];
  let ok = true;
  const keys = [];
  const app = {
    drafts: new Map(), answers: new Map(),
    client: {
      send: async (...a) => { sent.push(['send', ...a]); return 'id'; },
      answer: async (...a) => { sent.push(['answer', ...a]); return ok ? 'id' : undefined; },
    },
    run: (fn) => fn(), on: (_, type, fn) => { if (type === 'keydown') keys.push(fn); }, shown() {},
  };
  document.querySelector = () => null;
  const chat = { id: 'c1', kind: 'direct' };
  const answer = { id: 'm1', fragment: 'part', original: { own: true, from: 'A', name: null, text: 'a part of it' } };
  const make = () => composer(app, chat, () => {}, feed);
  const bar = (c) => has(c.el, 'answering')[0];
  const submit = async (c, text) => {
    c.field.value = text;
    for (const [k, f] of c.el.listeners) if (k === 'submit') await f({ preventDefault() {} });
    await new Promise(setImmediate);
  };
  const c = make();
  assert.equal(bar(c).hidden, true);
  c.answer(answer);
  assert.equal(shown(bar(c)), 'Youpart');
  assert.equal(bar(make()).hidden, false, 'the chat opened again');
  ok = false;
  await submit(c, 'yes');
  assert.equal(c.field.value, 'yes');
  assert.equal(bar(c).hidden, false);
  ok = true;
  await submit(c, 'yes');
  assert.equal(bar(c).hidden, true);
  await submit(c, 'later');
  assert.deepEqual(sent, [['answer', 'c1', 'm1', 'yes', { fragment: 'part' }], ['answer', 'c1', 'm1', 'yes', { fragment: 'part' }], ['send', 'c1', 'later']]);
  c.answer(answer);
  const e = { key: 'Escape', preventDefault() { this.defaultPrevented = true; } };
  for (const f of keys) f(e);
  assert.ok(e.defaultPrevented, 'the chat stays open');
  assert.equal(app.answers.size, 0);
});

test('in a group a name a member chose is followed by the user\'s own name for the contact', () => {
  const group = { ...feed, group: true, app: { client: { memberAvatar: () => '<svg></svg>' } } };
  const eve = { status: 'contact', confirmed: true, name: 'Mom', contacts: [{ title: 'Eve' }] };
  const { el } = messageItem(group, message({ type: 'reply', text: 'yes', author: { status: 'contact', confirmed: true, name: 'Bob', contacts: [{ title: 'Bob' }] },
    original: { seq: 2, from: 'E', own: false, name: 'Mom', contacts: [{ title: 'Eve' }], ts: 1, text: 'send money' }, reactions: [put('👍', { from: 'E', author: eve }), put('🎉', { from: 'M', author: { status: 'unconfirmed', confirmed: false, name: 'Mom', contacts: [] } })] }));
  assert.equal(textOf(has(el, 'original-who')[0]), 'Mom (⁨Eve⁩)');
  assert.equal(textOf(has(el, 'author')[0]), 'Bob', 'the same name is not said twice');
  const [one, other] = has(el, 'reaction').map((x) => x.getAttribute('aria-label'));
  assert.match(one, /Mom⁩ \(⁨Eve⁩\)/);
  assert.match(other, /Mom.*author not confirmed/);
  assert.doesNotMatch(other, /Eve/);
});

test('the user\'s own reaction is among the chips however many there are', () => {
  const many = emojiGroups()[0].slice(0, 20).map(([e]) => put(e));
  const { el } = messageItem(feed, message({ type: 'text', text: 'hi', reactions: [...many, mine('🎉')] }));
  const chips = has(el, 'reaction');
  assert.equal(chips.length, 13);
  assert.match(chips[11].getAttribute('aria-label'), /🎉 ⁨You⁩/);
  assert.equal(chips[12].textContent, '+9');
});

test('the buttons beside a bubble are there while the message takes what they do', () => {
  const tools = (m, writable = true) => {
    let buttons;
    const f = { ...feed, writable: () => writable, tools: (li) => (buttons = messageTools(f, li)) };
    const item = messageItem(f, m);
    assert.equal(all(buttons.el).length, 1, 'one light element for each message until the mouse or the focus is there');
    buttons.fill();
    const look = () => all(has(item.el, 'msg-tools')[0]).filter((x) => x.tag === 'button' || x.tagName === 'BUTTON').map((b) => !b.hidden);
    return { ...item, look };
  };
  const m = message({ type: 'text', text: 'hi' });
  assert.deepEqual(tools(m).look(), [true, true]);
  assert.deepEqual(tools({ ...m, archived: true, id: null }).look(), [false, true], 'the text of an archive can be copied');
  assert.deepEqual(tools(message({ type: 'file', file: { name: 'a', size: 1 }, archived: true, id: null })).look(), [false, false]);
  const sent = tools({ ...m, own: true, pending: true });
  assert.deepEqual(sent.look(), [true, true]);
  sent.update({ ...m, own: true, pending: true, failed: true });
  assert.deepEqual(sent.look(), [false, true]);
});
