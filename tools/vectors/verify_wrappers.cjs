// Check vectors.json against libsodium-wrappers (the library the PWA uses).
// Usage: npm ci && node verify_wrappers.cjs VECTORS_JSON
const fs = require('fs');
const path = require('path');
const sodium = require('libsodium-wrappers');
// The package's "exports" hide its package.json, so read the file itself.
const pkg = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'node_modules', 'libsodium-wrappers', 'package.json'), 'utf8'));

(async () => {
  await sodium.ready;
  const V = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const H = (h) => sodium.from_hex(h);
  const X = (b) => sodium.to_hex(b);
  const enc = new TextEncoder();
  const derive = (s, p) => sodium.crypto_generichash(32, enc.encode('freesia/v1/' + p), s);
  const b64u = (b) => sodium.to_base64(b, sodium.base64_variants.URLSAFE_NO_PADDING);
  let n = 0;
  const eq = (a, b, what) => { if (a !== b) throw new Error(what + ': ' + a + ' != ' + b); n++; };

  for (const d of V.derivation) {
    const s = H(d.secret);
    if (d.box_id) {
      eq(X(derive(s, 'id')), d.box_id, d.name + ' id');
      eq(X(derive(s, 'token')), d.token, d.name + ' token');
      eq(X(derive(s, 'key')), d.key, d.name + ' key');
      eq(X(sodium.crypto_generichash(32, derive(s, 'token'))), d.token_hash, d.name + ' token hash');
    }
    if (d.files_secret) eq(X(derive(s, 'files')), d.files_secret, d.name + ' files');
    if (d.replaces) eq(X(derive(s, 'replaces')), d.replaces, d.name + ' replaces');
    if (d.owner_token) {
      eq(X(derive(s, 'token')), d.owner_token, 'owner token');
      eq(X(sodium.crypto_generichash(32, H(d.owner_token))), d.owner_token_hash, 'owner hash');
    }
  }
  for (const p of V.padding) eq(X(sodium.pad(H(p.input), 256)), p.padded, 'pad ' + p.input_length);
  for (const r of V.records) {
    const s = H(r.secret);
    const ad = new Uint8Array([1, ...derive(s, 'id')]);
    const key = derive(s, 'key');
    const nonce = H(r.nonce);
    const pt = H(r.plaintext);
    if (r.json !== undefined) eq(X(sodium.pad(enc.encode(r.json), 256)), r.plaintext, r.name + ' padded');
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, ad, null, nonce, key);
    const rec = new Uint8Array([1, ...nonce, ...ct]);
    eq(X(rec), r.record, r.name);
    const back = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, rec.slice(25), ad, nonce, key);
    eq(X(back), r.plaintext, r.name + ' open');
    if (r.json !== undefined) {
      const un = sodium.unpad(back, 256);
      eq(new TextDecoder().decode(un), r.json, r.name + ' unpad');
    }
  }
  eq(X(sodium.crypto_generichash(32, H(V.file_message.data))), V.file_message.hash, 'file hash');
  const a = V.authorship;
  eq('auth/' + b64u(H(a.group_box_id)), a.purpose, 'purpose');
  for (const t of a.tags) {
    const ak = derive(H(t.secret), a.purpose);
    eq(X(ak), t.auth_key, t.name + ' auth_key');
    const sender = JSON.parse(a.msg).from;
    eq(X(derive(ak, 'tag/' + sender).slice(0, 8)), t.tag_id, t.name + ' tag_id');
    eq(X(sodium.crypto_generichash(16, enc.encode(a.msg), ak)), t.tag, t.name + ' tag');
    eq(b64u(H(t.tag_id)), t.tag_id_b64u, 'tag id b64u');
  }
  // the wrapper in the group record carries exactly these tags
  const w = JSON.parse(V.records.find((r) => r.name.startsWith('group')).json);
  eq(w.msg, a.msg, 'wrapper msg');
  for (const t of a.tags) eq(w.auth[t.tag_id_b64u], t.tag_b64u, 'wrapper tag ' + t.name);
  const b64 = (v) => { try { const r = sodium.from_base64(v, sodium.base64_variants.URLSAFE_NO_PADDING); return r.length === 16 ? X(r) : null; } catch (e) { return null; } };
  // replies, quotes and reactions: what the draft calls valid
  const has = (o, k) => Object.hasOwn(o, k);
  const str = (o, k) => typeof o[k] === 'string';
  const int = (o, k) => Number.isSafeInteger(o[k]) && o[k] >= 0;
  const valid = (m) => {
    const o = m.original;
    if (!str(m, 'text') || typeof o !== 'object' || o === null || !int(o, 'ts')) return false;
    if (!str(o, 'from') || b64(o.from) === null) return false;
    const ofFile = has(o, 'name') || has(o, 'size');
    if (ofFile ? has(o, 'text') || !str(o, 'name') || !int(o, 'size') : !str(o, 'text')) return false;
    if (m.type === 'quote') return !ofFile && str(m, 'fragment') && m.fragment !== '' && o.text.includes(m.fragment);
    if (m.type !== 'reaction') return m.type === 'reply';
    const length = enc.encode(m.text).length;
    return typeof m.on === 'boolean' && length >= 1 && length <= 64;
  };
  for (const t of ['reply', 'quote', 'reaction']) {
    const m = JSON.parse(V.replies[t]);
    eq(m.type, t, t);
    eq(valid(m), true, t + ' valid');
    eq(JSON.stringify(m), V.replies[t], t + ' serialised');
  }
  for (const x of V.replies.valid) eq(valid(JSON.parse(x.json)), true, 'valid: ' + x.reason);
  for (const x of V.replies.invalid) eq(valid(JSON.parse(x.json)), false, 'invalid: ' + x.reason);
  // the reactions that stand after the history
  const copy = (m) => JSON.stringify(m.type === 'file' ? [m.from, m.ts, null, m.name, m.size] : [m.from, m.ts, m.text]);
  const same = (o) => JSON.stringify(has(o, 'text') ? [o.from, o.ts, o.text] : [o.from, o.ts, null, o.name, o.size]);
  const past = V.replies.history.map((x) => JSON.parse(x));
  const stand = new Map();
  past.forEach((m, i) => {
    if (m.type !== 'reaction') return;
    eq(valid(m), true, 'history ' + (i + 1));
    const key = m.from + ' ' + m.text + ' ' + same(m.original);
    stand.delete(key);
    const at = past.slice(0, i).findIndex((e) => e.type !== 'reaction' && copy(e) === same(m.original));
    if (m.on) stand.set(key, JSON.stringify({ seq: at < 0 ? null : at + 1, from: m.from, text: m.text }));
  });
  eq([...stand.values()].sort().join(), V.replies.standing.map((x) => JSON.stringify(x)).sort().join(), 'standing reactions');
  // each copy in the conversation matches the message it was made from
  const talk = [V.records[0].json, V.replies.reply, V.replies.quote, V.replies.reaction].map((x) => JSON.parse(x));
  for (let i = 1; i < talk.length; i++) {
    for (const k of ['from', 'ts', 'text']) eq(talk[i].original[k], talk[i - 1][k], `${talk[i].type} copies ${k}`);
  }
  for (const f of V.frames) {
    const hb = enc.encode(f.header);
    const frame = new Uint8Array([hb.length >> 8, hb.length & 255, ...hb, ...H(f.record)]);
    eq(X(frame), f.frame, f.name);
  }
  const unpadOk = (u) => { try { sodium.unpad(u, 256); return u.length % 256 === 0; } catch (e) { return false; } };
  for (const pv of V.padding_invalid) eq(unpadOk(H(pv.padded)), false, 'bad padding ' + pv.reason);
  eq(b64(V.base64url_invalid.valid), V.base64url_invalid.valid_bytes, 'b64 valid');
  for (const x of V.base64url_invalid.invalid) eq(b64(x.value), null, 'b64 ' + x.reason);
  for (const ic of V.invite_codes) eq(X(sodium.crypto_generichash(32, enc.encode(ic.normalized))), ic.code_hash, 'invite');
  console.log(`libsodium-wrappers ${pkg.version}: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
