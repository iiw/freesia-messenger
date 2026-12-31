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
// record, as `reactions`: [{from, emoji, seq, author?}] in the order they
// were put (`author`: the check of the reaction's authorship in a group),
// so a page of the feed needs no other read. A reaction whose original is
// not in the chat keeps them itself: the first one put is the *host* of all
// that carry the same copy (`copy` of a reaction, a hash of it). When the original comes
// later (a server may reorder records), later reactions go to it, and the
// one of the same sender and emoji leaves the host.

import { H } from './crypto.js';
import { b64u, parseObject, stringify, utf8 } from './json.js';
import { copyOf, counts, cutChars, MAX_FILE_NAME, MAX_TEXT, parseOriginal } from './messages.js';
import { messagesOf } from './db.js';

// The most reactions kept on one message, of all senders and of one: each
// new one writes the message's record again, so what a hostile member puts
// there must be bounded. The user's own do not count among the others', and
// have a limit of their own: in a direct chat the contact can write them too.
export const MAX_REACTIONS = 1000;
export const MAX_FROM_ONE = 50;

// How many messages with the texts looked up last are remembered (see
// Originals.find), a text itself counting as one more.
const KEPT = 20000;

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

/** The messages with one text (or file name) are remembered under this; a text may be long. */
const textKey = (member, value) => `${member}${value.length > 100 ? `# ${hash(value)}` : ` ${value}`}`;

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
    this.texts = new Map(); // textKey -> Map(key of the copy -> seq of the earliest message)
    this.kept = 0; // the entries of all of them, and the texts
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
    const at = textKey(member, value);
    let seqs = this.texts.get(at);
    if (!seqs) {
      seqs = new Map();
      await this.db.msgSame(this.chatId, member, value, (m) => this._note(seqs, m));
      this.texts.set(at, seqs);
      this.kept += seqs.size + 1;
      for (const [old, x] of this.texts) {
        if (this.kept <= KEPT || old === at) break;
        this.texts.delete(old);
        this.kept -= x.size + 1;
      }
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
    if (!this.texts.size) return;
    const value = m.type === 'file' ? m.file?.name : m.text;
    const seqs = value === undefined ? null : this.texts.get(textKey(m.type === 'file' ? 'name' : 'text', value));
    if (!seqs) return;
    const { size } = seqs;
    this._note(seqs, m);
    this.kept += seqs.size - size;
  }

  /** The number of the reaction that holds the reactions on a copy whose message is not in the chat, or null. */
  async host(copy) {
    if (!this.hosts) {
      const hosts = new Map();
      await this.db.msgOfType(this.chatId, 'reaction', (m) => { if (m.copy && m.reactions?.length) hosts.set(m.copy, m.seq); });
      this.hosts = hosts;
    }
    return this.hosts.get(copy) ?? null;
  }

  /** Notes on a new reply, quote or reaction which message it refers to. */
  async link(m) {
    const o = parseOriginal(parseObject(m.json));
    m.target = await this.find(o, m.seq);
    if (m.type === 'reaction') m.copy = copyHash(o);
  }

  /**
   * Puts the new reaction `m` on its message, or takes it back: changes
   * `m` when it is the host itself, else returns the changes of the
   * records it changes, [{seq, fields}], first the message it is on.
   * `me`: the user's `from`.
   */
  async react(m, me) {
    if (!counts(m)) return [];
    const of = async (seq) => (await this.db.msgGet(this.chatId, seq))?.reactions || [];
    const host = await this.host(m.copy);
    const seq = m.target ?? host;
    if (seq === null) {
      if (m.on) m.reactions = [entry(m)];
      return [];
    }
    const patches = [{ seq, fields: { reactions: withReaction(await of(seq), m, me) } }];
    if (host !== null && host !== seq) {
      const list = await of(host);
      const left = without(list, m);
      if (left.length < list.length) patches.push({ seq: host, fields: { reactions: left } });
    }
    return patches;
  }

  /** After react() was stored. */
  reacted(m, patches) {
    if (!this.hosts) return;
    if (m.reactions) this.hosts.set(m.copy, m.seq);
    for (const { seq, fields } of patches) {
      if (!fields.reactions.length && this.hosts.get(m.copy) === seq) this.hosts.delete(m.copy);
    }
  }
}

/** What stands on a message of a reaction put. */
function entry(m) {
  const e = { from: m.from, emoji: m.emoji, seq: m.seq };
  if (m.author) e.author = m.author;
  return e;
}

/** The reactions `list` on a message after the reaction m, which replaces the one of its sender with the same emoji. */
function withReaction(list, m, me) {
  const out = without(list, m);
  return m.on && hasRoom(out, (e) => e.from === m.from, (e) => e.from === me, m.from === me) ? [...out, entry(m)] : out;
}

/** The reactions `list` without the one of the sender of `m` with its emoji. */
const without = (list, m) => list.filter((e) => e.from !== m.from || e.emoji !== m.emoji);

/** Whether one more reaction of a sender fits into `list`: `same` and `mine` tell those of that sender and the user's own, `own` that it is the user's. */
export function hasRoom(list, same, mine, own) {
  const others = list.filter((e) => mine(e) === own);
  return others.length < MAX_REACTIONS && (own || others.filter(same).length < MAX_FROM_ONE);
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
    const host = this.hosts.get(m.copy) ?? null;
    let seq = m.target ?? host;
    if (seq === null) {
      if (!m.on) return;
      this.hosts.set(m.copy, seq = m.seq);
    }
    this.lists.set(seq, withReaction(this.lists.get(seq) || [], m, this.me));
    if (host === null) return;
    if (host !== seq) this.lists.set(host, without(this.lists.get(host), m));
    if (!this.lists.get(host).length) this.hosts.delete(m.copy);
  }

  /** The messages whose reactions differ from the stored ones: [seq, reactions]. */
  changes() {
    const seqs = new Set([...this.lists.keys(), ...this.before.keys()]);
    return [...seqs].map((seq) => [seq, this.lists.get(seq) || []])
      .filter(([seq, list]) => JSON.stringify(list) !== JSON.stringify(this.before.get(seq) || []));
  }
}
