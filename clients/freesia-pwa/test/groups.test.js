// Checking authorship tags: bindings, forgeries, contested senders and the
// member rules (draft "Checking Tags" and "Members, Name and Leaving").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupState, makeAuth, whomToTag, skeleton, lookAlikes } from '../js/groups.js';
import { parseInvite, validFileMessage } from '../js/messages.js';
import { authKey, random } from '../js/crypto.js';
import { b64u, stringify, obj, utf8, parse } from '../js/json.js';

const G = random(32); // the group's messages box id

// The reader is "me". Contacts of the reader: Bob and Carol, each with the
// secret of their direct chat with the reader.
const S = { bob: random(32), carol: random(32), other: random(32) };
const selfSecret = random(32);
const key = (s) => authKey(s, G);
const F = { me: b64u(random(16)), bob: b64u(random(16)), carol: b64u(random(16)), dave: b64u(random(16)), x: b64u(random(16)) };

function message(from, type, body, tagSecrets) {
  const m = obj({ id: b64u(random(16)), ts: 1, from, type, ...body });
  const text = stringify(m);
  const M = utf8(text);
  return { M, auth: makeAuth(M, from, tagSecrets.map(key)), msg: parse(text), type, from };
}

function checker() {
  const st = new GroupState();
  const contacts = [{ id: 'bob', key: key(S.bob) }, { id: 'carol', key: key(S.carol) }];
  const check = (m, contiguous = true, valid = true) => st.check({
    from: m.from, M: m.M, auth: m.auth, me: F.me, selfKey: key(selfSecret), contacts,
    type: m.type, valid, msg: m.msg, contiguous,
  });
  return { st, check };
}

test('rule 1: a message under the user own from without a valid self tag is a forgery', () => {
  const { st, check } = checker();
  assert.equal(check(message(F.me, 'hello', { name: 'Me' }, [selfSecret])).status, 'own');
  assert.ok(st.isMember(F.me));
  // Bob, who knows the group secret, writes as the user and tags it for the user
  const forged = check(message(F.me, 'leave', {}, [S.bob]));
  assert.equal(forged.status, 'own-forgery');
  assert.deepEqual(forged.named, ['bob']);
  assert.equal(forged.applies, false);
  assert.ok(st.isMember(F.me), 'a forgery changes nothing');
});

test('the user own message confirms no contact: the user wrote those tags', () => {
  const { st, check } = checker();
  // the user's hello tags every contact, as the draft asks
  assert.equal(check(message(F.me, 'hello', { name: 'Me' }, [selfSecret, S.bob, S.carol])).status, 'own');
  assert.deepEqual(st.confirmedContacts(), []);
  // Bob's own message confirms Bob
  check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob]));
  assert.deepEqual(st.confirmedContacts(), ['bob']);
  // a forgery under the user's from was written by the contact: it confirms them
  check(message(F.me, 'text', { text: 'x' }, [S.carol]));
  assert.deepEqual(st.confirmedContacts().sort(), ['bob', 'carol']);
});

test('rules 2 and 3: an untagged message is not confirmed; a tagged first hello binds firmly', () => {
  const { st, check } = checker();
  assert.equal(check(message(F.dave, 'hello', { name: 'Dave' }, [])).status, 'unconfirmed');
  assert.equal(st.members.get(F.dave).name, 'Dave', 'an unconfirmed hello still names the member');
  const r = check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob, S.other]));
  assert.equal(r.status, 'contact');
  assert.deepEqual(r.writers, ['bob']);
  assert.equal(st.bindings.get(F.bob).firm, true);
  assert.deepEqual(st.confirmedContacts(), ['bob']);
  assert.equal(check(message(F.bob, 'text', { text: 'hi' }, [S.bob])).status, 'contact');
  // the same contact's message without its tag: bound, but not confirmed
  assert.equal(check(message(F.bob, 'text', { text: 'x' }, [])).status, 'unconfirmed');
});

test('a binding is firm only for a first, valid hello with every earlier record received', () => {
  const { st, check } = checker();
  check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob]), false);
  assert.equal(st.bindings.get(F.bob).firm, false, 'earlier records missing');
  const b = checker();
  b.check(message(F.carol, 'text', { text: 'first' }, []));
  b.check(message(F.carol, 'hello', { name: 'Carol' }, [S.carol]));
  assert.equal(b.st.bindings.get(F.carol).firm, false, 'not the first message of the sender');
});

test('rule 4: a contact writing as another member is a forgery that names the contact', () => {
  const { st, check } = checker();
  check(message(F.carol, 'hello', { name: 'Carol' }, [S.carol]));
  check(message(F.dave, 'hello', { name: 'Dave' }, []));
  // Carol writes under Dave's from (Dave is not a contact of the reader)
  const r = check(message(F.dave, 'text', { text: 'I am Dave' }, [S.carol]));
  assert.equal(r.status, 'forgery');
  assert.deepEqual(r.named, ['carol']);
  // and a hello as Dave from Carol renames nobody
  check(message(F.dave, 'hello', { name: 'Evil' }, [S.carol]));
  assert.equal(st.members.get(F.dave).name, 'Dave');
});

test('rule 4: a sender firmly bound to one contact and tagged by another is a forgery', () => {
  const { check } = checker();
  check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob]));
  const r = check(message(F.bob, 'text', { text: 'x' }, [S.carol]));
  assert.equal(r.status, 'forgery');
  assert.deepEqual(r.named, ['carol']);
});

test('rule 4: a provisional binding tagged by another contact becomes contested', () => {
  const { st, check } = checker();
  // Bob's first message is a text: the binding it makes is provisional
  check(message(F.x, 'text', { text: 'hi' }, [S.bob]));
  assert.equal(st.bindings.get(F.x).firm, false);
  const r = check(message(F.x, 'hello', { name: 'X' }, [S.carol]));
  assert.equal(r.status, 'contested');
  assert.deepEqual(r.named.sort(), ['bob', 'carol']);
  assert.equal(r.applies, false);
  assert.equal(st.isMember(F.x), false, 'the contested hello changes nothing');
  // from then on every message with that sender carries the warning
  const later = check(message(F.x, 'text', { text: 'later' }, [S.bob]));
  assert.equal(later.contested, true);
  assert.deepEqual(later.named.sort(), ['bob', 'carol']);
});

test('a contact bound to another sender who left can bind a new sender', () => {
  const { st, check } = checker();
  check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob]));
  check(message(F.bob, 'leave', {}, [S.bob]));
  assert.equal(st.isMember(F.bob), false);
  const r = check(message(F.x, 'hello', { name: 'Bob again' }, [S.bob]));
  assert.equal(r.status, 'contact');
});

test('hello and leave of a sender bound to contacts need a tag of one of them', () => {
  const { st, check } = checker();
  check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob]));
  // someone who is not the reader's contact writes `leave` as Bob
  const r = check(message(F.bob, 'leave', {}, []));
  assert.equal(r.status, 'unconfirmed');
  assert.ok(st.isMember(F.bob), 'the leave changed nothing');
  check(message(F.bob, 'hello', { name: 'Robert' }, [S.bob]));
  assert.equal(st.members.get(F.bob).name, 'Robert');
});

test('a tag copied to another text or made for another group does not confirm', () => {
  const { st, check } = checker();
  // the tag of Bob's real hello, moved onto another text under the same from
  const real = message(F.bob, 'hello', { name: 'Bob' }, [S.bob]);
  const other = message(F.bob, 'hello', { name: 'Robert' }, []);
  other.auth = real.auth;
  assert.equal(check(other).status, 'unconfirmed');
  // a tag Bob made for the same text in another group
  const elsewhere = random(32);
  const m = obj({ id: b64u(random(16)), ts: 1, from: F.bob, type: 'text', text: 'hi' });
  const M = utf8(stringify(m));
  const r = st.check({ from: F.bob, M, auth: makeAuth(M, F.bob, [authKey(S.bob, elsewhere)]), me: F.me, selfKey: key(selfSecret),
    contacts: [{ id: 'bob', key: key(S.bob) }], type: 'text', valid: true, msg: parse(stringify(m)), contiguous: true });
  assert.equal(r.status, 'unconfirmed');
  assert.deepEqual(st.confirmedContacts(), []);
  // the same tags in place confirm: the two refusals above are not for another reason
  assert.equal(check(real).status, 'contact');
  assert.deepEqual(st.confirmedContacts(), ['bob']);
});

test('meta renames the group only when its sender is a member', () => {
  const { st, check } = checker();
  check(message(F.dave, 'meta', { title: 'Nope' }, []));
  assert.equal(st.title, null);
  check(message(F.dave, 'hello', { name: 'Dave' }, []));
  check(message(F.dave, 'meta', { title: 'Family' }, []));
  assert.equal(st.title, 'Family');
});

test('an invalid tag value counts as an invalid tag and never makes the record invalid', () => {
  const { check } = checker();
  const m = message(F.bob, 'hello', { name: 'Bob' }, [S.bob]);
  for (const k of Object.keys(m.auth)) m.auth[k] = 'not base64!';
  m.auth.unrelated = 42;
  assert.equal(check(m).status, 'unconfirmed');
});

test('the state survives a round trip through storage', () => {
  const { st, check } = checker();
  check(message(F.bob, 'hello', { name: 'Bob' }, [S.bob]));
  check(message(F.x, 'text', { text: 'x' }, [S.carol]));
  const copy = new GroupState(JSON.parse(JSON.stringify(st.toJSON())));
  assert.deepEqual(copy.toJSON(), st.toJSON());
});

test('whom to tag', () => {
  const confirmed = new Set(['b']);
  let r = whomToTag({ type: 'text', contacts: ['b', 'c'], leftChats: ['l'], confirmed, taggedAll: new Set(['b', 'c']) });
  assert.deepEqual(r, { ids: ['b'], all: false }, 'confirmed members only');
  r = whomToTag({ type: 'text', contacts: ['b', 'c', 'd'], leftChats: ['l'], confirmed, taggedAll: new Set(['b', 'c']) });
  assert.deepEqual(r, { ids: ['b', 'c', 'd'], all: true }, 'a new contact: everyone');
  r = whomToTag({ type: 'hello', contacts: ['b'], leftChats: ['l'], confirmed, taggedAll: new Set(['b']) });
  assert.deepEqual(r, { ids: ['b', 'l'], all: true }, 'hello: every contact and left chats');
});

test('names that look alike', () => {
  assert.equal(skeleton('Аlice'), skeleton('Alice'), 'Cyrillic A');
  assert.equal(skeleton('Al​ice'), skeleton('Alice'), 'zero width space');
  assert.equal(skeleton('‮Alice'), skeleton('Alice'), 'bidi override');
  assert.notEqual(skeleton('Alice'), skeleton('Alicia'));
  assert.equal(lookAlikes([{ name: 'Bob' }, { name: 'Bоb' }, { name: 'Carol' }]).length, 1);
});

test('invite and file message checks', () => {
  const s = b64u(random(32));
  assert.ok(parseInvite(parse(`{"secret":"${s}","server":"wss://e.org/x","title":"T"}`)));
  assert.equal(parseInvite(parse(`{"secret":"${s}","server":"http://e.org/x","title":"T"}`)), null);
  assert.equal(parseInvite(parse(`{"secret":"${s}","server":"wss://e.org/x","title":"T","exclude":["x"]}`)), null);
  const f = (o) => validFileMessage(parse(JSON.stringify({ file: b64u(random(16)), name: 'a', mime: '', hash: b64u(random(32)), ...o })));
  assert.ok(f({ size: 5, first: 2, last: 9, skip: [3, 4] }));
  assert.ok(f({ size: 0, first: 0, last: 0, skip: [] }));
  assert.equal(f({ size: 5, first: 9, last: 2, skip: [] }), null, 'first > last');
  assert.equal(f({ size: 5, first: 2, last: 9, skip: [4, 3] }), null, 'not increasing');
  assert.equal(f({ size: 5, first: 2, last: 9, skip: [2] }), null, 'not strictly between');
  assert.equal(f({ size: 0, first: 1, last: 1, skip: [] }), null, 'zeros mixed');
  assert.equal(f({ size: 5, first: 1, last: 1, skip: [], thumb: b64u(new Uint8Array(32769)) }), null, 'thumb too large');
});

test('others cannot make the stored state large', () => {
  const me = 'me';
  const state = new GroupState();
  const hello = (from, name, more = {}) => state.check({ from, M: utf8('x'), auth: {}, me, selfKey: null, contacts: [], type: 'hello', valid: true,
    msg: { name }, contiguous: true, ...more });
  for (let i = 0; i < 5000; i++) hello(`s${i}`, 'x'.repeat(1000));
  state.check({ from: 's1', M: utf8('x'), auth: {}, me, selfKey: null, contacts: [], type: 'meta', valid: true, msg: { title: 'y'.repeat(1e6) } });
  const size = JSON.stringify(state.toJSON()).length;
  assert.ok(size < 200000, `${size} bytes`);
  assert.equal(state.members.get('s0').name.length, 64);
  assert.equal(state.title.length, 100);
  // a member known before goes on changing, and a newcomer beyond the limit is only unconfirmed
  hello('s0', 'New name');
  assert.equal(state.members.get('s0').name, 'New name');
  const r = hello('late', 'Late');
  assert.equal(r.status, 'unconfirmed');
  assert.equal(state.isMember('late'), false);
  // the user and the contacts are always taken in
  const [self, anna] = [random(32), random(32)];
  const M = utf8('mine');
  const signed = (from, key) => state.check({ from, M, auth: makeAuth(M, from, [key]), me: b64u(new Uint8Array(16)), selfKey: self, contacts: [{ id: 'anna', key: anna }],
    type: 'hello', valid: true, msg: { name: from.slice(0, 4) }, contiguous: true });
  const mine = b64u(new Uint8Array(16));
  assert.equal(signed(mine, self).status, 'own');
  assert.ok(state.isMember(mine));
  const hers = b64u(random(16));
  assert.equal(signed(hers, anna).status, 'contact');
  assert.ok(state.isMember(hers));
  // a state stored by an earlier version is cut when it is read
  const old = new GroupState({ members: { a: { member: true, name: 'z'.repeat(5000) } }, title: 't'.repeat(5000) });
  assert.equal(old.members.get('a').name.length, 64);
  assert.equal(old.title.length, 100);
});
