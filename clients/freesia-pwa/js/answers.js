// Replies, quotes and reactions (draft "Replies, Quotes and Reactions"):
// finding the message an answer refers to, and the reactions that stand.
//
// An answer names no id of its original, only a copy of it, so the
// original is looked up once, when the answer is stored: the earliest
// message of the chat with the same copy. Records are stored in the order
// of `seq`, so nothing that comes later changes the answer. Its number is
// kept in the answer's `target` (null: not in this chat).
//
// The reactions that stand on a message are kept in the message's own
// record, as `reactions`: [{from, emoji, seq, author?, third?}] in the
// order they were put (`author`: the check of the reaction's authorship in
// a group, `third`: from a third participant of a direct chat), so a page
// of the feed needs no other read. A reaction whose original is not in the
// chat keeps them itself: the first one put is the *host* of all that
// carry the same copy (`copy`, a hash of it).

import { H } from './crypto.js';
import { b64u, parseObject, stringify, utf8 } from './json.js';
import { copyOf, counts, cutChars, MAX_FILE_NAME, MAX_TEXT, parseOriginal } from './messages.js';
import { messagesOf } from './db.js';

// The most reactions kept on one message, of all senders and of one: each
// new one writes the message's record again, so what a hostile member puts
// there must be bounded. The user's own always fit.
const MAX_REACTIONS = 1000;
const MAX_FROM_ONE = 50;

// How many texts the originals found are remembered for (see findOriginal).
const TEXTS_KEPT = 32;

const hash = (value) => b64u(H(utf8(stringify(value)), 16));

/** Where a copy is looked up: the indexed member and its value, and a key that tells apart the copies with that value. */
function place(o) {
  const file = o.name !== undefined;
  const whole = file ? o.name : o.text;
  const value = cutChars(whole, file ? MAX_FILE_NAME : MAX_TEXT);
  // a cut text may stand for several: the whole one counts
  const rest = value.length < (file ? MAX_FILE_NAME : MAX_TEXT) ? '' : hash(whole);
  return { member: file ? 'name' : 'text', value, key: `${o.from} ${o.ts} ${file ? o.size : ''} ${rest}` };
}

/** Tells two copies apart: equal for copies that are the same in every member the draft defines. */
export const copyHash = (o) => hash([o.from, o.ts, o.text ?? null, o.name ?? null, o.size ?? null]);

/** The originals and hosts of one chat, looked up as its records are stored. */
export class Originals {
  constructor(db, chatId) {
    this.db = db;
    this.chatId = chatId;
    this.reset();
  }

  /** Forgets what was looked up (the stored messages changed, or a write failed). */
  reset() {
    this.texts = new Map(); // member and value -> Map(key of the copy -> seq of the earliest message)
    this.hosts = null; // hash of a copy -> seq of the reaction that holds the reactions on it
  }

  /**
   * The number of the earliest message before `before` whose copy would be
   * `o`, or null. The messages with one text are read once and remembered:
   * a thousand reactions on a thousand messages "ok" must not read a
   * million messages.
   */
  async find(o, before) {
    const { member, value, key } = place(o);
    const at = `${member} ${value}`;
    let seqs = this.texts.get(at);
    if (!seqs) {
      seqs = new Map();
      await this.db.msgSame(this.chatId, member, value, (m) => this._note(seqs, m));
      this.texts.set(at, seqs);
      if (this.texts.size > TEXTS_KEPT) this.texts.delete(this.texts.keys().next().value);
    }
    const seq = seqs.get(key);
    return seq !== undefined && seq < before ? seq : null;
  }

  _note(seqs, m) {
    const o = copyOf(m);
    if (!o) return;
    const { key } = place(o);
    if (!seqs.has(key)) seqs.set(key, m.seq);
  }

  /** A message was stored: a later answer may refer to it. */
  stored(m) {
    const value = m.type === 'file' ? m.file?.name : m.text;
    const seqs = value === undefined ? null : this.texts.get(`${m.type === 'file' ? 'name' : 'text'} ${value}`);
    if (seqs) this._note(seqs, m);
  }

  /** The number of the reaction that holds the reactions on a copy whose message is not in the chat, or null. */
  async host(copy) {
    if (!this.hosts) {
      this.hosts = new Map();
      for (const m of await this.db.msgOfType(this.chatId, 'reaction')) if (m.copy && m.reactions?.length) this.hosts.set(m.copy, m.seq);
    }
    return this.hosts.get(copy) ?? null;
  }

  /** Notes on a new reply, quote or reaction which message it refers to. */
  async link(m) {
    const o = parseOriginal(parseObject(m.json));
    m.target = await this.find(o, m.seq);
    if (m.type === 'reaction' && m.target === null) m.copy = copyHash(o);
  }

  /**
   * Puts the new reaction `m` on its message, or takes it back: changes
   * `m` when it is the host itself, else returns the change of the
   * message's record, {seq, fields}, or null for none. `me`: the user's
   * `from`, whose reactions always fit.
   */
  async react(m, me) {
    if (!counts(m)) return null;
    let seq = m.target;
    if (seq === null) {
      seq = await this.host(m.copy);
      if (seq === null) {
        if (m.on) m.reactions = [entry(m)];
        return null;
      }
    }
    const list = (await this.db.msgGet(this.chatId, seq))?.reactions || [];
    return { seq, fields: { reactions: withReaction(list, m, me) } };
  }

  /** After react() was stored. */
  reacted(m, patch) {
    if (!m.copy || !this.hosts) return;
    if (m.reactions) this.hosts.set(m.copy, m.seq);
    else if (patch && !patch.fields.reactions.length) this.hosts.delete(m.copy);
  }
}

/** What stands on a message of a reaction put. */
function entry(m) {
  const e = { from: m.from, emoji: m.emoji, seq: m.seq };
  if (m.author) e.author = m.author;
  if (m.third) e.third = true;
  return e;
}

/** The reactions `list` on a message after the reaction m, which replaces the one of its sender with the same emoji. */
function withReaction(list, m, me) {
  const out = list.filter((e) => e.from !== m.from || e.emoji !== m.emoji);
  if (!m.on) return out;
  const full = m.from !== me && (out.length >= MAX_REACTIONS || out.filter((e) => e.from === m.from).length >= MAX_FROM_ONE);
  return full ? out : [...out, entry(m)];
}

/**
 * Works out anew the reactions that stand in a chat, from its messages read
 * in the order of `seq` with add(), after whose authorship changed.
 */
export class Standing {
  constructor(me) {
    this.me = me;
    this.lists = new Map(); // seq of the message or host -> its reactions
    this.hosts = new Map(); // hash of a copy -> seq of its host
    this.before = new Map(); // seq -> its reactions as they are stored
  }

  add(m) {
    if (m.reactions) this.before.set(m.seq, m.reactions);
    if (m.type !== 'reaction' || !m.valid || !counts(m)) return;
    let seq = m.target ?? this.hosts.get(m.copy) ?? null;
    if (seq === null) {
      if (!m.on) return;
      this.hosts.set(m.copy, seq = m.seq);
    }
    const list = withReaction(this.lists.get(seq) || [], m, this.me);
    this.lists.set(seq, list);
    if (!list.length && m.target === null) this.hosts.delete(m.copy);
  }

  /** The messages whose reactions differ from the stored ones: [seq, reactions]. */
  changes() {
    const seqs = new Set([...this.lists.keys(), ...this.before.keys()]);
    return [...seqs].map((seq) => [seq, this.lists.get(seq) || []])
      .filter(([seq, list]) => JSON.stringify(list) !== JSON.stringify(this.before.get(seq) || []));
  }
}
