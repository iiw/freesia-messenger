// The account blob (draft "Blob"): checking it and its chat entries,
// applying changes, comparing two blobs and writing them in the draft's
// member order. Pure functions: no storage, no network.

import {
  parseObject, stringify, ordered, clone, obj, isObject, isUint, isString, isBool, member, unb64u, isB64u,
} from './json.js';
import { isValidAddress } from './keys.js';

const BLOB_ORDER = ['v', 'rev', 'name', 'invite', 'chats', 'moved'];
const ENTRY_ORDER = ['secret', 'server', 'me', 'title', 'kind', 'via', 'created', 'gen',
  'owner', 'self', 'left', 'replaces'];
/** 2^53-1: no client writes it, and finding it means the master secret leaked. */
export const MAX_REV = Number.MAX_SAFE_INTEGER;

/** A blob with the top-level members of draft "Blob", or null. */
export function validBlob(o) {
  if (!isObject(o)) return null;
  if (member(o, 'v') !== 1) return null;
  const rev = member(o, 'rev');
  if (!isUint(rev)) return null;
  if (!isString(member(o, 'name')) || !isString(member(o, 'invite'))) return null;
  if (!Array.isArray(member(o, 'chats'))) return null;
  if (Object.hasOwn(o, 'moved') && !isBool(o.moved)) return null;
  return o;
}

/**
 * Checks a chat entry (draft "Blob"). Returns a plain description {secret (bytes),
 * secretText, server, me, title, kind, via, created, gen, owner, self, left,
 * replaces} or null for an entry this client cannot use (it is kept in the
 * blob all the same). Entries of an unknown kind are returned with
 * `unknownKind: true` and are not shown.
 */
export function readEntry(e) {
  if (!isObject(e)) return null;
  const secret = unb64u(member(e, 'secret'), 32);
  if (!secret) return null;
  const server = member(e, 'server');
  if (!isString(server) || !isValidAddress(server)) return null;
  const kind = member(e, 'kind');
  if (!isString(kind)) return null;
  if (kind !== 'direct' && kind !== 'group') return { unknownKind: true, secretText: e.secret, kind };
  if (!isB64u(member(e, 'me'), 16)) return null;
  if (!isString(member(e, 'title'))) return null;
  if (!isUint(member(e, 'created')) || !isUint(member(e, 'gen'))) return null;
  const out = {
    secret, secretText: e.secret, server, me: e.me, title: e.title, kind,
    created: e.created, gen: e.gen, left: false,
  };
  if (Object.hasOwn(e, 'left')) { if (!isBool(e.left)) return null; out.left = e.left; }
  if (kind === 'direct') {
    if (!isString(member(e, 'via'))) return null;
    out.via = e.via === 'scan' ? 'scan' : 'text'; // an unknown value reads as text
    if (Object.hasOwn(e, 'replaces')) {
      if (!isB64u(e.replaces, 32)) return null;
      out.replaces = e.replaces;
    }
  } else {
    if (!isB64u(member(e, 'self'), 32)) return null;
    out.self = e.self;
    if (Object.hasOwn(e, 'owner')) {
      if (!isB64u(e.owner, 32)) return null;
      out.owner = e.owner;
    }
  }
  return out;
}

/** Index of the first entry with this secret text, or -1. */
function findEntry(blob, secretText) {
  return blob.chats.findIndex((e) => isObject(e) && member(e, 'secret') === secretText);
}

/**
 * Applies one change to a blob (in place). Returns true if the blob
 * changed. Changes are plain objects, so they can be stored:
 *   {op:'add', entry}         add a chat entry, or reuse the listed one and remove `left`
 *   {op:'patch', secret, set, unset}  change members of the entry with that secret
 *   {op:'restore', entry}     add an entry back, unchanged, if its secret is missing
 *   {op:'set', entry}         put the entry in place of the one with its secret, or add it
 *   {op:'profile', name, invite}
 * `entry` is the entry as JSON text.
 */
export function applyChange(blob, change) {
  switch (change.op) {
    case 'add': {
      const entry = parseObject(change.entry);
      if (!entry) return false;
      const i = findEntry(blob, entry.secret);
      if (i === -1) { blob.chats.push(ordered(entry, ENTRY_ORDER)); return true; }
      const cur = blob.chats[i];
      if (Object.hasOwn(cur, 'left')) {
        const e = clone(cur);
        delete e.left;
        blob.chats[i] = e;
        return true;
      }
      return false;
    }
    case 'restore': {
      const entry = parseObject(change.entry);
      if (!entry || findEntry(blob, entry.secret) !== -1) return false;
      blob.chats.push(entry);
      return true;
    }
    case 'patch': {
      const i = findEntry(blob, change.secret);
      if (i === -1) return false;
      const e = clone(blob.chats[i]);
      let changed = false;
      for (const [k, v] of Object.entries(change.set || {})) {
        if (e[k] !== v) { e[k] = v; changed = true; }
      }
      for (const k of change.unset || []) {
        if (Object.hasOwn(e, k)) { delete e[k]; changed = true; }
      }
      if (changed) blob.chats[i] = ordered(e, ENTRY_ORDER);
      return changed;
    }
    case 'set': {
      // the entry as another device left it: replaces the listed one, or is added
      const entry = parseObject(change.entry);
      if (!entry || !isString(member(entry, 'secret'))) return false;
      const i = findEntry(blob, entry.secret);
      if (i === -1) { blob.chats.push(entry); return true; }
      if (stringify(blob.chats[i]) === stringify(entry)) return false;
      blob.chats[i] = entry;
      return true;
    }
    case 'profile': {
      let changed = false;
      if (change.name !== undefined && blob.name !== change.name) { blob.name = change.name; changed = true; }
      if (change.invite !== undefined && blob.invite !== change.invite) { blob.invite = change.invite; changed = true; }
      return changed;
    }
    default:
      return false;
  }
}

/** The first entry per secret: Map(secret text -> entry object). */
function entryMap(blob) {
  const m = new Map();
  for (const e of blob?.chats || []) {
    if (isObject(e) && isString(member(e, 'secret')) && !m.has(e.secret)) m.set(e.secret, e);
  }
  return m;
}

/**
 * What changed from blob `a` to blob `b`, as changes to apply to another
 * blob (draft "Changing the Master Secret", step 4): added or changed
 * entries, `name`, `invite`.
 */
export function blobDiff(a, b) {
  const out = [];
  const before = entryMap(a);
  for (const [secret, e] of entryMap(b)) {
    const old = before.get(secret);
    if (!old || stringify(old) !== stringify(e)) out.push({ op: 'set', entry: stringify(e) });
  }
  const profile = { op: 'profile' };
  if (b.name !== a.name) profile.name = b.name;
  if (b.invite !== a.invite) profile.invite = b.invite;
  if (profile.name !== undefined || profile.invite !== undefined) out.push(profile);
  return out;
}

/**
 * Whether blob `next` continues the account of blob `prev`: it holds an
 * entry with the `secret` and `me` of an entry in `prev`.
 */
export function continuesFrom(prev, next) {
  const old = entryMap(prev);
  for (const [secret, e] of entryMap(next)) {
    const o = old.get(secret);
    if (o && isString(member(e, 'me')) && member(o, 'me') === e.me) return true;
  }
  return false;
}

/** Entries of `prev` (JSON texts) whose secret `next` does not list. */
export function missingEntries(prev, next) {
  const have = entryMap(next);
  return [...entryMap(prev)].filter(([s]) => !have.has(s)).map(([, e]) => stringify(e));
}

/** Serialises a blob with the members in the draft's order. */
export function blobText(blob) {
  const b = ordered(blob, BLOB_ORDER);
  b.chats = blob.chats.map((e) => (isObject(e) ? ordered(e, ENTRY_ORDER) : e));
  return stringify(b);
}

/** Builds a chat entry (JSON text) in the draft's member order. */
export function entryText(fields) {
  return stringify(obj({
    secret: fields.secret, server: fields.server, me: fields.me, title: fields.title,
    kind: fields.kind, via: fields.via, created: fields.created, gen: fields.gen,
    owner: fields.owner, self: fields.self, left: fields.left, replaces: fields.replaces,
  }));
}
