// Every vector of spec/test-vectors.json, computed with the client's modules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  H, derive, boxKeys, pad, unpad, seal, open, sealText, openPadded, authKey, tagId, tag, ownerToken,
  normaliseInvite, displayInvite, FileHash, filesSecret, replacesValue,
} from '../js/crypto.js';
import { hex, unhex, b64u, unb64u, utf8, parse, stringify, obj, fromUtf8 } from '../js/json.js';
import { encodeBinaryFrame, decodeBinaryFrame, requestHeader, PROTOCOL_VERSION } from '../js/wire.js';
import { blobText } from '../js/blob.js';
import { makeAuth, groupRecordText, lookupTag } from '../js/groups.js';
import { filePart, parseFilePart } from '../js/files.js';

const V = JSON.parse(readFileSync(fileURLToPath(new URL('../../../spec/test-vectors.json', import.meta.url)), 'utf8'));

test('derivation: box id, token, key, token hash, files secret, replaces, owner token', () => {
  for (const d of V.derivation) {
    const s = unhex(d.secret);
    if (d.box_id) {
      const k = boxKeys(s);
      assert.equal(hex(k.id), d.box_id, d.name + ' id');
      assert.equal(hex(k.token), d.token, d.name + ' token');
      assert.equal(hex(k.key), d.key, d.name + ' key');
      assert.equal(hex(H(k.token, 32, new Uint8Array(0))), d.token_hash, d.name + ' token hash');
    }
    if (d.files_secret) assert.equal(hex(filesSecret(s)), d.files_secret);
    if (d.replaces) assert.equal(hex(replacesValue(s)), d.replaces);
    if (d.owner_token) {
      assert.equal(hex(ownerToken(s)), d.owner_token);
      assert.equal(hex(H(ownerToken(s), 32)), d.owner_token_hash);
    }
  }
  // outlen is a parameter, not a truncation
  const s = unhex(V.derivation[0].secret);
  assert.notEqual(hex(H(utf8('x'), 32, s)), hex(H(utf8('x'), 64, s)).slice(0, 64));
  assert.equal(hex(derive(s, 'id')), V.derivation[0].box_id);
});

test('padding', () => {
  for (const p of V.padding) {
    const padded = pad(unhex(p.input));
    assert.equal(padded.length, p.padded_length);
    assert.equal(hex(padded), p.padded);
    assert.equal(hex(unpad(padded)), p.input);
  }
});

test('padding: invalid inputs are rejected', () => {
  assert.ok(V.padding_invalid.length >= 4);
  for (const pv of V.padding_invalid) assert.equal(unpad(unhex(pv.padded)), null, pv.reason);
  assert.equal(unpad(new Uint8Array(0)), null, 'empty');
});

test('records with fixed nonces: seal and open', () => {
  for (const r of V.records) {
    const keys = boxKeys(unhex(r.secret));
    const nonce = unhex(r.nonce);
    if (r.json !== undefined) {
      assert.equal(hex(pad(utf8(r.json))), r.plaintext, r.name + ' padded');
      const rec = sealText(keys, r.json, nonce);
      assert.equal(hex(rec), r.record, r.name);
      assert.equal(fromUtf8(openPadded(keys, rec)), r.json);
    }
    const rec = seal(keys, unhex(r.plaintext), nonce);
    assert.equal(rec.length, r.record_length);
    assert.equal(hex(rec), r.record, r.name);
    assert.equal(hex(open(keys, rec)), r.plaintext, r.name + ' open');
    // a record copied into another box fails to open
    const other = boxKeys(new Uint8Array(32).fill(7));
    assert.equal(open(other, rec), null);
    // a modified record fails to open
    const bad = rec.slice(); bad[bad.length - 1] ^= 1;
    assert.equal(open(keys, bad), null);
    // another first byte is discarded
    const marker = rec.slice(); marker[0] = 2;
    assert.equal(open(keys, marker), null);
  }
});

test('the JSON texts of the vectors are what the writers produce', () => {
  for (const r of V.records) {
    if (r.json === undefined) continue;
    const parsed = parse(r.json);
    if (r.name.startsWith('account')) assert.equal(blobText(parsed), r.json);
    else assert.equal(stringify(parsed), r.json);
  }
});

test('file part, placeholder and file hash', () => {
  const f = V.file_message;
  const data = unhex(f.data);
  assert.equal(hex(H(data, 32)), f.hash);
  const h = new FileHash();
  h.update(data.subarray(0, 5)); h.update(data.subarray(5));
  assert.equal(hex(h.final()), f.hash);
  const part = V.records.find((r) => r.name.includes('file part'));
  const placeholder = V.records.find((r) => r.name.includes('placeholder'));
  const fileId = unhex('303132333435363738393a3b3c3d3e3f');
  assert.equal(hex(filePart(fileId, 0, data)), part.plaintext);
  const p = parseFilePart(unhex(part.plaintext));
  assert.equal(p.number, 0);
  assert.equal(hex(p.data), f.data);
  assert.equal(parseFilePart(unhex(placeholder.plaintext)), null);
  assert.equal(placeholder.record_length, 41);
  assert.equal(hex(filePart(fileId, 258, new Uint8Array(0)).subarray(16, 20)), '00000102');
  const msg = parse(f.json);
  assert.equal(msg.hash, b64u(data.length ? H(data, 32) : null));
});

test('authorship tags', () => {
  const a = V.authorship;
  const G = unhex(a.group_box_id);
  assert.equal('auth/' + b64u(G), a.purpose);
  const msg = parse(a.msg);
  assert.equal('tag/' + msg.from, a.tag_purpose);
  const M = utf8(a.msg);
  const keys = [];
  for (const t of a.tags) {
    const ak = authKey(unhex(t.secret), G);
    assert.equal(hex(ak), t.auth_key, t.name);
    assert.equal(hex(tagId(ak, msg.from)), t.tag_id, t.name);
    assert.equal(b64u(tagId(ak, msg.from)), t.tag_id_b64u);
    assert.equal(hex(tag(ak, M)), t.tag, t.name);
    assert.equal(b64u(tag(ak, M)), t.tag_b64u);
    keys.push(ak);
  }
  // the group record of the vectors carries exactly these tags, in this order
  const auth = makeAuth(M, msg.from, keys);
  const rec = V.records.find((r) => r.name.startsWith('group'));
  assert.equal(groupRecordText(a.msg, auth), rec.json);
  for (const ak of keys) assert.equal(lookupTag(auth, ak, msg.from, M), 'valid');
  // another text or another group fails
  assert.equal(lookupTag(auth, keys[0], msg.from, utf8(a.msg.replace('Hello', 'Hallo'))), 'invalid');
  const otherGroup = authKey(unhex(a.tags[0].secret), new Uint8Array(32));
  assert.equal(lookupTag(auth, otherGroup, msg.from, M), 'absent');
});

test('binary frame', () => {
  for (const f of V.frames) {
    const header = parse(f.header);
    // the writer produces the same header from its members; the vector is of
    // a client of protocol version 1
    const built = requestHeader('put', header.n, { box: header.box, token: header.token }, true);
    assert.equal(built.v, PROTOCOL_VERSION);
    assert.equal(stringify({ ...built, v: header.v }), f.header);
    assert.equal(utf8(f.header).length, f.header_length);
    const frame = encodeBinaryFrame(f.header, unhex(f.record));
    assert.equal(hex(frame), f.frame);
    const back = decodeBinaryFrame(frame);
    assert.equal(stringify(back.header), f.header);
    assert.equal(hex(back.record), f.record);
  }
  assert.equal(decodeBinaryFrame(Uint8Array.of(0, 0, 1)), null, 'L = 0');
  assert.equal(decodeBinaryFrame(Uint8Array.of(0, 9, 0x7b, 0x7d)), null, 'L too large');
  assert.equal(decodeBinaryFrame(Uint8Array.of(0, 1)), null, 'too short');
  assert.equal(decodeBinaryFrame(Uint8Array.of(0, 2, 0x5b, 0x5d)), null, 'not an object');
});

test('invite code normalisation and hash', () => {
  for (const ic of V.invite_codes) {
    assert.equal(normaliseInvite(ic.entered), ic.normalized);
    assert.equal(hex(H(utf8(ic.normalized), 32)), ic.code_hash);
  }
  assert.equal(displayInvite('k7m2q 9xwtr-4hd8n-pb3vf'), 'K7M2Q-9XWTR-4HD8N-PB3VF');
  assert.equal(normaliseInvite('K7M2Q-9XWTR-4HD8N-PB3V'), null, '19 characters');
  assert.equal(normaliseInvite('K7M2Q-9XWTR-4HD8N-PB3VU'), null, 'U is not in the alphabet');
});

test('base64url: the valid value and every invalid one', () => {
  const b = V.base64url_invalid;
  assert.equal(hex(unb64u(b.valid, b.field_length)), b.valid_bytes);
  assert.equal(b64u(unhex(b.valid_bytes)), b.valid);
  for (const x of b.invalid) assert.equal(unb64u(x.value, b.field_length), null, x.reason);
});

test('message member order matches the vectors', () => {
  const m = parse(V.records[0].json);
  const built = obj({ id: m.id, ts: m.ts, from: m.from, type: m.type, text: m.text });
  assert.equal(stringify(built), V.records[0].json);
});

// The cipher itself against its specification (draft-irtf-cfrg-xchacha-03,
// appendix A.3.1), through the libsodium build the client loads: the first
// block of the ciphertext and the tag, as tools/vectors/make_vectors.py
// checks them.
test('XChaCha20-Poly1305: the vector of the cipher specification', async () => {
  const { default: sodium } = await import('../vendor/libsodium/libsodium-wrappers.mjs');
  await sodium.ready;
  const pt = unhex('4c616469657320616e642047656e746c656d656e206f662074686520636c6173'
    + '73206f66202739393a204966204920636f756c64206f6666657220796f75206f'
    + '6e6c79206f6e652074697020666f7220746865206675747572652c2073756e73'
    + '637265656e20776f756c642062652069742e');
  const ad = unhex('50515253c0c1c2c3c4c5c6c7');
  const key = unhex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
  const nonce = unhex('404142434445464748494a4b4c4d4e4f5051525354555657');
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, ad, null, nonce, key);
  assert.equal(hex(ct.subarray(0, 16)), 'bd6d179d3e83d43b9576579493c0e939');
  assert.equal(hex(ct.subarray(ct.length - 16)), 'c0875924c1c7987947deafd8780acf49');
  assert.deepEqual(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, ad, nonce, key), pt);
  ct[0] ^= 1;
  assert.throws(() => sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, ad, nonce, key));
});
