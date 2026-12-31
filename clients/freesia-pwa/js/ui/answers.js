// What a message shows of other messages (draft "Replies, Quotes and
// Reactions"): the card of the message a reply or a quote refers to, the
// chips of the reactions on a message, and the sheet of who put them.
// Names, texts and emoji here are other people's: always text, isolated,
// and never in the form of the interface's own words.

import { h, icon, isolate, isolateList, userText, chatTitle } from './dom.js';
import { t, formatFullTime, formatSize } from '../i18n.js';
import { ANSWERABLE, qualify, sniffMedia, unb64u } from '../client.js';
import { modal } from './dialogs.js';
import { pop } from './motion.js';
import { graphemes, memberPicture, withHue } from './pictures.js';

// The most of a text that a card, a chip or a menu lays out (the whole
// text may have a million characters).
const CARD_TEXT = 300;
const CHIP_TEXT = 12;

// The most chips under a message, and the most names in the label of one;
// the sheet shows all.
const MAX_CHIPS = 12;
const MAX_NAMES = 3;

/** The first `max` characters of a text, as a reader counts them, with "…" when there are more. */
export function shorten(text, max) {
  // no character of a sane text is longer than this many code units
  const parts = graphemes(text.slice(0, max * 16));
  return parts.length > max ? `${parts.slice(0, max).join('')}…` : parts.join('');
}

/** The text of a reaction: an emoji as it is, anything else shortened and in quotation marks. */
export function reactionText(text) {
  return qualify(text) ?? `“${isolate(shorten(text, CHIP_TEXT))}”`;
}

/**
 * The reactions on a message by emoji, in the order the first of each was
 * put: [{key, emoji, own, list}]. Two forms of one emoji are one group;
 * `emoji` is the text the user's own reaction in it has, if any.
 */
export function groupReactions(reactions) {
  const groups = new Map();
  for (const e of reactions || []) {
    const key = qualify(e.emoji) ?? e.emoji;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, emoji: e.emoji, own: false, list: [] });
    if (e.own) { g.own = true; g.emoji = e.emoji; }
    g.list.push(e);
  }
  return [...groups.values()];
}

/** Whether a message of the feed can be answered: it is stored, or waits in the send queue. */
export function takesAnswer(m) {
  return !m.archived && !m.failed && !m.upload && !!m.id && ANSWERABLE.has(m.type);
}

/** Whether a message takes a reaction: also one that stands for a message which is not in the chat. */
export const takesReaction = (m) => takesAnswer(m) || (!m.archived && m.type === 'reaction' && !!m.reactions?.length);

/**
 * What stands after the name a member of a group chose, so that nobody
 * passes for another by it: the user's own names for the contacts this
 * member is, when they differ. '' for none.
 */
export function knownAs(name, contacts) {
  const titles = (contacts || []).map((c) => c.title).filter(Boolean);
  return titles.length && titles.join(', ') !== name ? ` (${isolateList(titles)})` : '';
}

/** Who put a reaction, by name. In a direct chat the user's own name for the contact; an archive shown there (no `from`) has its own names. */
function whoPut(feed, e) {
  if (e.own) return t('You');
  if (e.third) return t('A third participant');
  if (!feed.group && feed.chatId && e.from) {
    try { return chatTitle(feed.app.client.getChat(feed.chatId)); } catch { /* the chat is gone */ }
  }
  const name = e.author?.name || t('Unknown');
  const known = knownAs(name, e.author?.confirmed ? e.author.contacts : null);
  return known ? isolate(name) + known : name;
}

/** Whether a reaction's author is not confirmed, or is somebody who should not be in the chat. */
const doubtful = (e) => !e.own && (!!e.third || (!!e.author && e.author.status !== 'peer' && !e.author.confirmed));

/** The inside of a card: whose message it is and what it says (`fragment`: the part a quote is about). */
function cardBody(feed, o, fragment, thumb) {
  const name = userText('strong', o.own ? t('You') : o.name || t('Unknown'));
  if (o.from && !o.own) withHue(name, o.from);
  const who = h('span', { class: 'original-who' }, feed.group && !o.own ? memberPicture(feed.app.client, feed.chatId, o.from) : null, name,
    o.own ? null : h('span', { class: 'text-light' }, knownAs(o.name, o.contacts)));
  const said = fragment ?? o.text;
  const what = said !== undefined
    ? userText('span', shorten(said, CARD_TEXT), { class: fragment === undefined ? 'original-text' : 'original-text fragment' })
    : h('span', { class: 'original-text' }, icon('file'), ' ', userText('bdi', shorten(o.file?.name || t('file'), CARD_TEXT)));
  return [thumb, h('span', { class: 'original-main' }, who, what)];
}

/** Puts the preview of a file message into a card, or hides its place. */
function showThumb(feed, el, text) {
  const bytes = text ? unb64u(text) : null;
  if (!bytes || sniffMedia(bytes) !== 'image/jpeg') return;
  el.replaceChildren(h('img', { src: feed.blobURL(bytes, 'image/jpeg'), alt: '', draggable: 'false' }));
  el.hidden = false;
}

/**
 * The card of the message `m` answers: {el, update(m)}. A press shows that
 * message in the feed, or, when it is not in this chat, the copy of it
 * that the answer carries.
 */
export function originalCard(feed, m) {
  let cur = m;
  const o = m.original;
  const thumb = h('span', { class: 'original-thumb', hidden: true });
  const missing = h('span', { class: 'original-missing' }, t('This message is not in the chat.'));
  const found = () => cur.original.seq !== null || cur.original.id !== undefined || (cur.original.n ?? null) !== null;
  const el = h('button', { type: 'button', class: 'original', onclick: async () => {
    // one that waited in the queue may have been given up since
    if (!found() || await feed.goTo?.(cur.original) === false) showCopy(feed, cur);
  } }, h('span', { class: 'sr-only' }, m.type === 'quote' ? t('Quoted from') : m.type === 'reply' ? t('In reply to') : t('Reactions to'), ' '),
  cardBody(feed, o, m.fragment, thumb), missing);
  const update = (next) => {
    cur = next;
    missing.hidden = found();
  };
  update(m);
  // the picture itself is only in the message, not in the copy
  if (o.file && o.seq !== null && feed.chatId) {
    feed.app.client.message(feed.chatId, o.seq).then((x) => showThumb(feed, thumb, x?.file?.thumb)).catch(() => {});
  }
  return { el, update };
}

/** The card of the message the user is answering, over the message field. */
export function answerCard(feed, answer) {
  const thumb = h('span', { class: 'original-thumb', hidden: true });
  const el = h('div', { class: 'original' }, cardBody(feed, answer.original, answer.fragment, thumb));
  showThumb(feed, thumb, answer.thumb);
  return el;
}

/** The whole copy of a message that is not in the chat. */
function showCopy(feed, m) {
  const o = m.original;
  return modal((close) => h('form', { class: 'vstack gap-4', onsubmit: (e) => { e.preventDefault(); close(); } },
    h('h3', { dir: 'auto' }, o.own ? t('You') : [o.name || t('Unknown'), knownAs(o.name, o.contacts)]),
    h('p', { class: 'text-light' }, t('This message is not in the chat. The answer to it carries this copy.')),
    o.file ? h('p', null, userText('bdi', o.file.name), ` (${formatSize(o.file.size)})`) : userText('p', o.text, { class: 'whole-copy' }),
    h('p', { class: 'text-light small', dir: 'auto' }, formatFullTime(o.ts)),
    h('footer', { class: 'hstack justify-end' }, h('button', { type: 'submit', 'data-variant': 'secondary' }, t('Close')))), feed.app);
}

/**
 * The chips of the reactions on a message: {el, update(m)}. A chip opens
 * the sheet of who put what. A reaction taken back since the user last
 * looked (feed.takenBack) is still there, crossed out, until the chat is
 * left: it counted as unread. The time of the message may stand at the
 * end of the row: `tail`, which the caller puts there and takes away.
 */
export function reactionBar(feed, m, tail = null) {
  const el = h('div', { class: 'reactions', role: 'group', 'aria-label': t('Reactions'), hidden: true });
  const chips = new Map(); // key -> {el, n, doubt, label}
  const crossed = new Map(); // the text of a reaction taken back -> its element
  let cur = m;
  let first = true;
  const more = h('button', { type: 'button', class: 'reaction', onclick: () => reactionSheet(feed, cur) });
  const update = (next) => {
    cur = next;
    const groups = groupReactions(next.reactions);
    const shown = [];
    // the first ones; the user's own always, which they look for after a press
    const others = Math.max(0, MAX_CHIPS - groups.filter((g) => g.own).length);
    let i = 0;
    const kept = groups.filter((g) => g.own || i++ < others).slice(0, MAX_CHIPS);
    for (const g of kept) {
      let c = chips.get(g.key);
      if (!c) chips.set(g.key, c = { n: 0, el: h('button', { type: 'button', class: 'reaction', onclick: () => reactionSheet(feed, cur, g.key) }) });
      const n = g.list.length;
      const names = g.list.slice(0, MAX_NAMES).map((e) => isolate(whoPut(feed, e)));
      if (n > MAX_NAMES) names.push(`+${n - MAX_NAMES}`);
      const doubt = g.list.some(doubtful);
      if (doubt) names.push(t('author not confirmed'));
      const label = `${reactionText(g.key)} ${names.join(', ')}`;
      if (label !== c.label) {
        c.label = label;
        c.el.setAttribute('aria-label', label);
        c.el.setAttribute('title', label);
      }
      c.el.classList.toggle('own', g.own);
      // the feed is a live region: a chip made anew would be read out again
      if (n !== c.n || doubt !== c.doubt) {
        c.el.replaceChildren(h('span', { class: 'emoji' }, reactionText(g.key)), n > 1 ? h('span', { class: 'n' }, String(n)) : '', doubt ? icon('warning-circle') : '');
      }
      c.doubt = doubt;
      if (!first && n > c.n) pop(c.el);
      c.n = n;
      shown.push(c.el);
    }
    const keep = new Set(kept.map((g) => g.key));
    for (const key of chips.keys()) if (!keep.has(key)) chips.delete(key);
    if (groups.length > kept.length) {
      more.textContent = `+${groups.length - kept.length}`;
      more.setAttribute('aria-label', t('All reactions'));
      shown.push(more);
    }
    const gone = (feed.takenBack?.(next) || []).filter((x) => !next.reactions?.some((e) => e.from === x.from && e.emoji === x.emoji));
    for (const x of gone.slice(-MAX_CHIPS)) {
      const label = t('Reaction taken back: {emoji}', { emoji: reactionText(x.emoji) });
      const key = JSON.stringify([x.from, x.emoji]);
      if (!crossed.has(key)) crossed.set(key, h('span', { class: 'reaction gone', role: 'img', 'aria-label': label, title: label }, h('span', { class: 'emoji' }, reactionText(x.emoji))));
      shown.push(crossed.get(key));
    }
    // the chips that stay keep their elements; one that moves would lose the focus
    const focused = document.activeElement;
    for (const x of [...el.childNodes]) if (x !== tail && !shown.includes(x)) x.remove();
    shown.forEach((x, i) => { if (el.childNodes[i] !== x) el.insertBefore(x, el.childNodes[i] ?? null); });
    if (shown.includes(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
    el.hidden = !shown.length;
    first = false;
  };
  update(m);
  return { el, update };
}

/** The sheet of the reactions on message `m`: who put each, the ones of `key` first, and a button to put or take back. */
export function reactionSheet(feed, m, key) {
  const groups = groupReactions(m.reactions);
  if (key !== undefined) groups.sort((a, b) => (b.key === key) - (a.key === key));
  const can = !!feed.react && takesReaction(m) && !!feed.writable?.();
  return modal((close, dialog) => {
    dialog.classList.add('sheet');
    return h('div', { class: 'menu' },
      h('h3', null, t('Reactions')),
      h('div', { class: 'reaction-groups' }, groups.map((g) => {
        // what no emoji is can be taken back, not put
        const known = qualify(g.key) !== null;
        return h('section', null,
          h('div', { class: 'reaction-head' },
            h('span', { class: 'emoji' }, reactionText(g.key)),
            h('span', { class: 'text-light' }, String(g.list.length)),
            can && (g.own || known)
              ? h('button', { type: 'button', 'data-variant': 'secondary', 'aria-label': `${g.own ? t('Take back') : t('Add yours')} ${reactionText(g.key)}`, onclick: () => { close(); feed.react(m, g.emoji, !g.own); } }, g.own ? t('Take back') : t('Add yours'))
              : null),
          h('ul', null, g.list.map((e) => h('li', null,
            feed.group && !e.own ? memberPicture(feed.app.client, feed.chatId, e.from) : null,
            userText('span', whoPut(feed, e)),
            doubtful(e) && !e.third ? [' ', h('span', { class: 'badge', 'data-variant': 'warning' }, t('author not confirmed'))] : null))));
      })),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close')));
  }, feed.app);
}
