// Groups: authorship tags, bindings, the member list and invitations
// (draft section "Groups").
//
// GroupState is the per-group state a receiving client builds from every
// record of the group, checked in order of `seq` with the user's current
// contacts. It is pure: no storage, no network. chats.js feeds it messages
// and keeps it; when the user's contacts change, chats.js replays the
// group's history into a fresh GroupState.

import { tagId, tag, equalCT } from './crypto.js';
import { b64u, unb64u, obj, stringify } from './json.js';
import { cutTitle, MAX_TITLE, MAX_GROUP_TITLE } from './messages.js';

// The state is stored again with every record, so what others can put into
// it has limits: a member with a changed client could otherwise make every
// other member's device write gigabytes. Far above any real group.
/** The most senders nobody confirmed that the state remembers. */
export const MAX_SENDERS = 1000;
/** The most senders one contact's tags may confirm. */
const MAX_FROMS = 100;

/** A short copy of a name that does not hold the long text it was cut from in memory. */
const short = (s, limit) => (s.length > limit ? [...cutTitle(s, limit)].join('') : s);

/**
 * Builds the `auth` object (draft "Authorship Tags") for message bytes M
 * with sender F from a list of auth keys (contacts first, the self key
 * last, as in the vectors).
 */
export function makeAuth(M, fromText, authKeys) {
  const auth = Object.create(null);
  for (const ak of authKeys) auth[b64u(tagId(ak, fromText))] = b64u(tag(ak, M));
  return auth;
}

/** The plaintext JSON of a group record (draft "Group Records"): {"msg": ..., "auth": {...}}. */
export function groupRecordText(msgText, auth) {
  return stringify(obj({ msg: msgText, auth }));
}

// tag_id depends only on the auth key and the sender: a check of a
// group's history computed it for every contact on every message, about
// 7 s of CPU for 100,000 messages and 100 contacts (review 18). Cached
// per key object (the chats keep one per group and contact), a bounded
// number of senders each.
const tagIds = new WeakMap();
const MAX_CACHED_SENDERS = 4096;

function tagIdText(ak, fromText) {
  let ids = tagIds.get(ak);
  if (!ids) tagIds.set(ak, ids = new Map());
  let id = ids.get(fromText);
  if (id === undefined) {
    if (ids.size >= MAX_CACHED_SENDERS) ids.clear();
    id = b64u(tagId(ak, fromText));
    ids.set(fromText, id);
  }
  return id;
}

/**
 * Looks up the tag for auth key `ak` in `auth`: 'absent', 'invalid' or
 * 'valid'. A value that is not 16 bytes of base64url is an invalid tag.
 */
export function lookupTag(auth, ak, fromText, M) {
  const id = tagIdText(ak, fromText);
  if (!Object.hasOwn(auth, id)) return 'absent';
  const v = unb64u(auth[id], 16);
  if (!v) return 'invalid';
  return equalCT(v, tag(ak, M)) ? 'valid' : 'invalid';
}

export class GroupState {
  constructor(data) {
    this.bindings = new Map(); // from -> {contacts:Set, firm, contested}
    this.members = new Map();  // from -> {member:boolean, name}
    this.seen = new Set();     // senders with a message already
    this.confirmed = new Set(); // contact ids confirmed as members
    this.tagFroms = new Map(); // contact id -> Set of senders its valid tags appeared on
    this.title = null;         // the group's name from the latest `meta` by a member
    if (data) this._load(data);
  }

  _load(d) {
    for (const [f, b] of Object.entries(d.bindings || {})) {
      this.bindings.set(f, { contacts: new Set(b.contacts), firm: !!b.firm, contested: !!b.contested });
    }
    for (const [f, m] of Object.entries(d.members || {})) {
      this.members.set(f, { member: !!m.member, name: m.name == null ? null : short(m.name, MAX_TITLE) });
    }
    this.seen = new Set(d.seen || []);
    this.confirmed = new Set(d.confirmed || []);
    for (const [c, fs] of Object.entries(d.tagFroms || {})) this.tagFroms.set(c, new Set(fs));
    this.title = d.title == null ? null : short(d.title, MAX_GROUP_TITLE);
  }

  /** A plain, storable copy. */
  toJSON() {
    const bindings = {};
    for (const [f, b] of this.bindings) bindings[f] = { contacts: [...b.contacts], firm: b.firm, contested: b.contested };
    const members = {};
    for (const [f, m] of this.members) members[f] = { member: m.member, name: m.name };
    const tagFroms = {};
    for (const [c, s] of this.tagFroms) tagFroms[c] = [...s];
    return { bindings, members, seen: [...this.seen], confirmed: [...this.confirmed], tagFroms, title: this.title };
  }

  isMember(from) { return this.members.get(from)?.member === true; }

  /** Contacts bound to `from`. */
  boundTo(from) { return this.bindings.get(from)?.contacts || new Set(); }

  /** The sender a contact is bound to (other than `except`) whose sender is still a member. */
  _boundElsewhere(contactId, except) {
    for (const [f, b] of this.bindings) {
      if (f !== except && b.contacts.has(contactId) && this.isMember(f)) return f;
    }
    return null;
  }

  /**
   * Checks one message and updates the state (rules 1-4 of "Checking
   * Tags" and the member rules of "Members, Name and Leaving").
   *
   * input: {
   *   from: sender as base64url text, M: exact message bytes, auth: object,
   *   me: the user's own `from` here, selfKey: auth key of the self secret,
   *   contacts: [{id, key}] the user's contacts with their auth keys for this group,
   *   type, valid (a known type, valid and allowed in groups), msg (parsed),
   *   contiguous (a record of every earlier seq was received)
   * }
   * Returns {status, writers, named, applies}:
   *   status: 'own' | 'own-forgery' | 'contact' | 'unconfirmed' | 'forgery' | 'contested'
   *   writers: contact ids whose tags are valid (T)
   *   named: contact ids a warning names
   *   applies: whether the message may change members, names and title
   */
  check(input) {
    const { from: F, M, auth, me, selfKey, contacts, type, valid, msg, contiguous } = input;
    const T = [];
    for (const c of contacts) {
      const froms = this.tagFroms.get(c.id);
      if (froms && froms.size >= MAX_FROMS && !froms.has(F)) continue;
      if (lookupTag(auth, c.key, F, M) === 'valid') T.push(c.id);
    }
    // Beyond the limit a new sender is not remembered, so it does not become
    // a member; the user and confirmed contacts always are.
    const full = this.seen.size >= MAX_SENDERS;
    const first = !this.seen.has(F) && !full;
    const kept = this.seen.has(F) || !full || F === me || T.length > 0;
    if (kept) this.seen.add(F);
    // On the user's own message the contact tags were written by the user's
    // own devices: the user knows those keys too, so they confirm nobody.
    const ownValid = F === me && !!selfKey && lookupTag(auth, selfKey, F, M) === 'valid';
    for (const c of ownValid ? [] : T) {
      this.confirmed.add(c);
      if (!this.tagFroms.has(c)) this.tagFroms.set(c, new Set());
      this.tagFroms.get(c).add(F);
    }
    const boundBefore = new Set(this.boundTo(F));
    let result;

    if (F === me) {
      // Rule 1: the user's own `from`
      const ok = selfKey && lookupTag(auth, selfKey, F, M) === 'valid';
      result = ok
        ? { status: 'own', writers: T, named: [], applies: true }
        : { status: 'own-forgery', writers: T, named: T, applies: false };
    } else if (T.length === 0) {
      // Rule 2
      result = { status: 'unconfirmed', writers: [], named: [], applies: true };
    } else {
      const binding = this.bindings.get(F);
      const noneBound = !binding || binding.contacts.size === 0;
      const overlaps = T.some((c) => boundBefore.has(c));
      const elsewhere = T.some((c) => this._boundElsewhere(c, F) !== null);
      if ((noneBound || overlaps) && !elsewhere) {
        // Rule 3: bind F to every contact in T
        if (noneBound) {
          const firm = first && valid && type === 'hello' && contiguous === true;
          this.bindings.set(F, { contacts: new Set(T), firm, contested: binding?.contested || false });
        } else {
          for (const c of T) binding.contacts.add(c);
        }
        result = { status: 'contact', writers: T, named: [], applies: true };
      } else if (elsewhere || (binding && binding.firm)) {
        // Rule 4, forgery: contacts in T write in the name of another member
        result = { status: 'forgery', writers: T, named: T, applies: false };
      } else {
        // Rule 4, contested: F was provisionally bound to other contacts
        for (const c of T) binding.contacts.add(c);
        binding.contested = true;
        result = { status: 'contested', writers: T, named: [...binding.contacts], applies: false };
      }
    }

    const b = this.bindings.get(F);
    if (b && b.contested && result.status !== 'forgery' && result.status !== 'own-forgery') {
      // every message of a contested sender carries the warning and changes nothing
      result.contested = true;
      result.named = [...b.contacts];
      result.applies = false;
    }

    if (result.applies && valid && kept) {
      if (type === 'hello' || type === 'leave') {
        // a sender bound to contacts changes nothing without a valid tag of one of them
        const allowed = boundBefore.size === 0 || T.some((c) => boundBefore.has(c));
        if (allowed) {
          const prev = this.members.get(F);
          this.members.set(F, {
            member: type === 'hello',
            name: type === 'hello' ? short(msg.name, MAX_TITLE) : (prev ? prev.name : null),
          });
        }
      } else if (type === 'meta') {
        if (this.isMember(F)) this.title = short(msg.title, MAX_GROUP_TITLE);
      }
    }
    return result;
  }

  /** Contact ids confirmed as members of the group. */
  confirmedContacts() { return [...this.confirmed]; }
}

/**
 * Whom to tag (draft "Whom to Tag"). Returns {ids, all}: the contact ids
 * (and ids of left, not replaced, direct chats) to tag, and whether the
 * message tags every contact.
 *   contacts: ids of the user's contacts
 *   leftChats: ids of direct chats marked left and not replaced
 *   confirmed: Set of contact ids confirmed as members of this group
 *   taggedAll: Set of contact ids that the user's last tag-everyone message covered
 */
export function whomToTag({ type, contacts, leftChats, confirmed, taggedAll }) {
  const everyone = type === 'hello' || type === 'leave' || contacts.some((c) => !taggedAll.has(c));
  const ids = everyone ? [...contacts] : contacts.filter((c) => confirmed.has(c));
  if (type === 'hello' || type === 'leave') for (const c of leftChats) if (!ids.includes(c)) ids.push(c);
  return { ids, all: everyone };
}

// ---- names that look alike ---------------------------------------------

// A small subset of the UTS #39 confusables: Latin look-alikes from
// Cyrillic and Greek, and digits. Not the full skeleton algorithm.
const CONFUSABLES = new Map(Object.entries({
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't',
  'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ї': 'i', 'ј': 'j', 'ԁ': 'd', 'ɡ': 'g', 'ԛ': 'q', 'ԝ': 'w',
  'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u',
  'χ': 'x', 'ω': 'w', '0': 'o', '1': 'l', 'i': 'l', '|': 'l', '5': 's', 'rn': 'm', 'vv': 'w',
}));

/**
 * An approximate skeleton for comparing names: removes default-ignorable
 * and bidirectional formatting characters, applies NFKD, drops combining
 * marks, lowers case and maps common confusables.
 */
export function skeleton(s) {
  let t = String(s).normalize('NFKD')
    .replace(/[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/g, '')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/rn/g, 'm').replace(/vv/g, 'w');
  let out = '';
  for (const ch of t) out += CONFUSABLES.get(ch) || ch;
  return out;
}

/** Pairs of names (with their keys) whose skeletons are equal. */
export function lookAlikes(named) {
  const by = new Map();
  for (const n of named) {
    if (!n.name) continue;
    const k = skeleton(n.name);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(n);
  }
  const out = [];
  for (const list of by.values()) if (list.length > 1) out.push(list);
  return out;
}
