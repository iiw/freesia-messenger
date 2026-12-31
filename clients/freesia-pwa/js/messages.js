// Message formats (draft "Messages", "File Message", "Invitations",
// "Members, Name and Leaving", "Replies, Quotes and Reactions"): which types a chat allows, the checks of
// their members, building a message in the draft's member order, and what
// a stored message keeps and shows.

import { obj, isObject, isUint, isString, isBool, isB64u, member, parseObject, unb64u, utf8 } from './json.js';
import { isValidAddress } from './keys.js';

/** Message types and where they are allowed. */
const DIRECT_TYPES = new Set(['hello', 'text', 'file', 'invite', 'reply', 'quote', 'reaction']);
const GROUP_TYPES = new Set(['hello', 'text', 'file', 'meta', 'leave', 'reply', 'quote', 'reaction']);
const KNOWN_TYPES = new Set([...DIRECT_TYPES, ...GROUP_TYPES]);
/** Types shown in the feed; the others change the chat's state only. A reaction is shown on its original, see isShown(). */
export const SHOWN_TYPES = new Set(['text', 'file', 'invite', 'reply', 'quote']);
/** Types that refer to an earlier message with a copy of it (`original`). */
export const ANSWER_TYPES = ['reply', 'quote', 'reaction'];
/** Types a reply, a quote or a reaction can refer to. */
export const ANSWERABLE = new Set(['text', 'file', 'reply', 'quote']);
/** The longest text of a reaction, in bytes of UTF-8. */
export const MAX_REACTION = 64;

export const FILE_ORDER = ['file', 'name', 'mime', 'size', 'first', 'last', 'skip', 'hash', 'thumb'];
export const INVITE_ORDER = ['secret', 'server', 'title', 'replaces', 'exclude'];

/** The longest title of a contact or name of a person, in UTF-16 code units (the interface's `maxlength`). */
export const MAX_TITLE = 64;
/** The longest title the interface offers for a new or renamed group, as the console client. */
export const MAX_GROUP_TITLE = 100;

/**
 * The longest message text, in characters (code points), sent or kept. Longer
 * texts of others are cut where they are stored: each text is a key of
 * the search index (IndexedDB), and a key of megabytes may not be taken
 * by every browser. The draft sets no limit; the console client keeps the
 * same one.
 */
export const MAX_TEXT = 32768;

/**
 * The longest file name and media type kept of another client's file
 * message, in characters: the name is a key of the search index, as a
 * text is. 255 is the longest name most file systems take.
 */
export const MAX_FILE_NAME = 255;
export const MAX_MIME = 255;

/** The first `limit` characters (code points) of s; a lone surrogate counts as one. */
export function cutChars(s, limit) {
  s = String(s ?? '');
  if (s.length <= limit) return s;
  let i = 0;
  for (let n = 0; n < limit && i < s.length; n++) i += s.codePointAt(i) > 0xffff ? 2 : 1;
  return s.slice(0, i);
}

/** The first `limit` UTF-16 code units of a title, no character cut in two. */
export function cutTitle(title, limit) {
  const s = String(title ?? '').slice(0, limit);
  return /[\ud800-\udbff]$/.test(s) ? s.slice(0, -1) : s;
}

/** A plain object with the members of `src` named in `order`, in that order. */
export function pick(src, order) {
  const o = {};
  for (const k of order) if (src[k] !== undefined) o[k] = src[k];
  return o;
}

/** Checks the common members of a message; returns it or null. */
export function validMessage(m) {
  if (!isObject(m)) return null;
  if (!isB64u(member(m, 'id'), 16) || !isUint(member(m, 'ts')) || !isB64u(member(m, 'from'), 16)) return null;
  if (!isString(member(m, 'type'))) return null;
  if (Object.hasOwn(m, 'quiet') && !isBool(m.quiet)) return null;
  return m;
}

export function isKnownType(type) { return KNOWN_TYPES.has(type); }

/** Whether a message of a known type is allowed in the chat and has valid members. */
export function validBody(m, group) {
  if (!(group ? GROUP_TYPES : DIRECT_TYPES).has(m.type)) return false;
  switch (m.type) {
    case 'hello': return isString(member(m, 'name'));
    case 'text': return isString(member(m, 'text'));
    case 'meta': return isString(member(m, 'title'));
    case 'leave': return true;
    case 'file': return validFileMessage(m) !== null;
    case 'invite': return parseInvite(m) !== null;
    case 'reply': return isString(member(m, 'text')) && parseOriginal(m) !== null;
    case 'quote': {
      const original = parseOriginal(m);
      const fragment = member(m, 'fragment');
      return isString(member(m, 'text')) && isString(fragment) && isString(original?.text) && holdsFragment(original.text, fragment);
    }
    case 'reaction': {
      const text = member(m, 'text');
      if (!isString(text) || !text || text.length > MAX_REACTION || utf8(text).length > MAX_REACTION) return false;
      return isBool(member(m, 'on')) && parseOriginal(m) !== null;
    }
    default: return false;
  }
}

/**
 * The copy of an earlier message that message `m` carries in `original`,
 * checked, its defined members only: {from, ts, text}, or {from, ts, name,
 * size} of a file; null if it is invalid.
 */
export function parseOriginal(m) {
  const o = member(m, 'original');
  if (!isObject(o)) return null;
  const [from, ts, text, name, size] = ['from', 'ts', 'text', 'name', 'size'].map((k) => member(o, k));
  if (!isB64u(from, 16) || !isUint(ts)) return null;
  if (name === undefined && size === undefined) return isString(text) ? { from, ts, text } : null;
  return text === undefined && isString(name) && isUint(size) ? { from, ts, name, size } : null;
}

/**
 * Whether a quote's fragment is not empty and occurs in `text`, in time
 * linear in both (Knuth, Morris and Pratt): String.includes took 12 s on
 * a hostile quote of 660,000 characters. Both are whole texts, without
 * half a surrogate pair, so comparing UTF-16 units compares characters.
 */
export function holdsFragment(text, fragment) {
  const n = fragment.length;
  if (!n || n > text.length) return false;
  // next[i]: the longest proper prefix of fragment[0..i] that is its suffix too
  const next = new Int32Array(n);
  for (let i = 1, k = 0; i < n; i++) {
    while (k > 0 && fragment.charCodeAt(i) !== fragment.charCodeAt(k)) k = next[k - 1];
    if (fragment.charCodeAt(i) === fragment.charCodeAt(k)) k++;
    next[i] = k;
  }
  for (let i = 0, k = 0; i < text.length; i++) {
    while (k > 0 && text.charCodeAt(i) !== fragment.charCodeAt(k)) k = next[k - 1];
    if (text.charCodeAt(i) === fragment.charCodeAt(k)) k++;
    if (k === n) return true;
  }
  return false;
}

/**
 * The copy of a stored message that an answer to it carries, made from the
 * message as it was written, not from the texts cut for the index; null
 * for a message that cannot be answered.
 */
export function copyOf(m) {
  if (!m.valid || !ANSWERABLE.has(m.type)) return null;
  const { from, ts } = m;
  if (m.type === 'file') {
    const name = m.file.name.length < MAX_FILE_NAME ? m.file.name : parseObject(m.json).name;
    return { from, ts, name, size: m.file.size };
  }
  return { from, ts, text: m.text.length < MAX_TEXT ? m.text : parseObject(m.json).text };
}

/** A copy as it is stored for showing: its text or name cut as a message's is. */
export function shortCopy({ from, ts, text, name, size }) {
  return name === undefined ? { from, ts, text: cutChars(text, MAX_TEXT) } : { from, ts, name: cutChars(name, MAX_FILE_NAME), size };
}

/** Builds a message object with the members in the draft's order. */
export function buildMessage(id, ts, from, type, body) {
  const m = obj({ id, ts, from, type });
  for (const k of Object.keys(body)) if (body[k] !== undefined) m[k] = body[k];
  return m;
}

/** The members of a file message, checked; or null. */
export function validFileMessage(m) {
  const file = unb64u(member(m, 'file'), 16);
  if (!file) return null;
  const { name, mime, size, first, last, skip, hash } = m;
  if (!isString(name) || !isString(mime)) return null;
  if (!isUint(size) || !isUint(first) || !isUint(last)) return null;
  if (!Array.isArray(skip) || !skip.every(isUint)) return null;
  if (!isB64u(hash, 32)) return null;
  if (first > last) return null;
  const zeros = [size, first, last].filter((x) => x === 0).length;
  if (zeros !== 0 && zeros !== 3) return null;
  for (let i = 0; i < skip.length; i++) {
    if (!(skip[i] > first && skip[i] < last)) return null;
    if (i > 0 && !(skip[i] > skip[i - 1])) return null;
  }
  let thumb = null;
  if (Object.hasOwn(m, 'thumb')) {
    if (!isString(m.thumb)) return null;
    thumb = unb64u(m.thumb);
    if (!thumb || thumb.length > 32768) return null;
  }
  return { file: m.file, name, mime, size, first, last, skip: [...skip], hash: m.hash, thumb: thumb ? m.thumb : undefined };
}

/** The members of an `invite` message, checked; or null. */
export function parseInvite(m) {
  if (!isB64u(member(m, 'secret'), 32)) return null;
  if (!isString(member(m, 'server')) || !isValidAddress(m.server)) return null;
  if (!isString(member(m, 'title'))) return null;
  const out = { secret: m.secret, server: m.server, title: m.title };
  if (Object.hasOwn(m, 'replaces')) {
    if (!isB64u(m.replaces, 32)) return null;
    out.replaces = m.replaces;
  }
  if (Object.hasOwn(m, 'exclude')) {
    if (!Array.isArray(m.exclude) || !m.exclude.every((x) => isB64u(x, 16))) return null;
    out.exclude = [...m.exclude];
  }
  return out;
}

/** What a stored message keeps of a valid message `m`'s own members. */
export function messageFields(m) {
  switch (m.type) {
    case 'hello': return { name: m.name };
    case 'text': return { text: cutChars(m.text, MAX_TEXT) };
    case 'meta': return { title: m.title };
    case 'file': {
      const f = validFileMessage(m);
      return { file: { ...f, name: cutChars(f.name, MAX_FILE_NAME), mime: cutChars(f.mime, MAX_MIME) } };
    }
    case 'invite': return { invite: pick(parseInvite(m), INVITE_ORDER) };
    case 'reply': return { text: cutChars(m.text, MAX_TEXT), original: shortCopy(parseOriginal(m)) };
    case 'quote': return { text: cutChars(m.text, MAX_TEXT), original: shortCopy(parseOriginal(m)), fragment: cutChars(m.fragment, MAX_TEXT) };
    // not `text`: the index of the search would find it
    case 'reaction': return { emoji: m.text, on: m.on, original: shortCopy(parseOriginal(m)) };
    default: return {};
  }
}

/**
 * Whether a message's sender counts in its group: a forgery and a contested
 * sender change nothing (draft "Checking Tags"), so a reaction of theirs is
 * on no message and only its warning is shown.
 */
export function counts(msg) {
  const a = msg.author;
  return !a || !(a.contested || ['forgery', 'own-forgery', 'contested'].includes(a.status));
}

/**
 * Whether a stored message is shown in the feed (draft "Reader Rules" for
 * unknown types). A reaction shows by itself in two cases: it holds the
 * reactions on a message that is not in the chat (js/answers.js), or it
 * changes nothing and has a warning.
 */
export function isShown(msg) {
  if (!msg.known) return !msg.quiet;
  if (!msg.valid) return false;
  if (msg.type === 'reaction') return !!msg.reactions?.length || !counts(msg);
  return SHOWN_TYPES.has(msg.type);
}

/** Whether a received message is news: it counts as unread and moves its chat up. */
export const isNews = (msg) => isShown(msg) || (msg.valid && msg.type === 'reaction');

/** The chat list's preview of a stored message. */
export function previewOf(m) {
  if (['text', 'reply', 'quote'].includes(m.type)) return { type: 'text', text: m.text.slice(0, 200) };
  if (m.type === 'reaction') return { type: 'reaction', text: m.emoji, on: m.on, of: (m.original?.text ?? m.original?.name)?.slice(0, 200) };
  if (m.type === 'file') return { type: 'file', name: m.file?.name?.slice(0, 200) };
  if (m.type === 'invite') return { type: 'invite', title: m.invite?.title?.slice(0, 200) };
  if (!m.known) return { type: 'unknown' };
  return { type: m.type };
}
