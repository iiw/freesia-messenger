// Cryptographic building blocks of the draft: BLAKE2b, derivation,
// records (XChaCha20-Poly1305), padding and authorship tags.
//
// libsodium is loaded once with top-level await, so every function here is
// synchronous. All byte strings are Uint8Array.

import sodium from '../vendor/libsodium/libsodium-wrappers.mjs';
import { utf8, concat, b64u } from './json.js';

await sodium.ready;

const RECORD_MARKER = 0x01;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const MIN_RECORD = 1 + NONCE_BYTES + TAG_BYTES; // 41
export const MAX_RECORD = 1048576;
const PAD_BLOCK = 256;

/** n random bytes from the platform's secure generator. */
export function random(n) { return sodium.randombytes_buf(n); }

/** H(data, outlen, key): BLAKE2b with digest length outlen; key may be empty. */
export function H(data, outlen, key) {
  return sodium.crypto_generichash(outlen, data, key && key.length ? key : null);
}

/** derive(secret, purpose) = H(UTF-8("freesia/v1/" || purpose), 32, secret). */
export function derive(secret, purpose) {
  return H(utf8('freesia/v1/' + purpose), 32, secret);
}

/**
 * The values derived from a box secret. `idText` and `tokenText` are the
 * base64url forms that go on the wire. `key` never leaves the device.
 */
export function boxKeys(secret) {
  const id = derive(secret, 'id');
  const token = derive(secret, 'token');
  const key = derive(secret, 'key');
  return { id, token, key, idText: b64u(id), tokenText: b64u(token) };
}

/** The files secret of a chat: derive(chat secret, "files"). */
export function filesSecret(chatSecret) { return derive(chatSecret, 'files'); }

/** The owner token of a group: derive(owner secret, "token"). */
export function ownerToken(ownerSecret) { return derive(ownerSecret, 'token'); }

/** The `replaces` value naming the direct chat with secret S. */
export function replacesValue(chatSecret) { return derive(chatSecret, 'replaces'); }

// ---- padding ---------------------------------------------------------

/** ISO/IEC 7816-4 padding to a multiple of 256 that is greater than len(x). */
export function pad(x) {
  return sodium.pad(x, PAD_BLOCK);
}

/**
 * Reverses pad(). Returns null unless len(p) is a positive multiple of 256
 * and the last non-zero byte is 0x80 within the last 256 bytes. The length
 * check is ours: sodium_unpad does not make it.
 */
export function unpad(p) {
  if (!(p instanceof Uint8Array) || p.length === 0 || p.length % PAD_BLOCK !== 0) return null;
  let k = p.length - 1;
  const stop = p.length - PAD_BLOCK;
  while (k >= stop && p[k] === 0) k--;
  if (k < stop || p[k] !== 0x80) return null;
  return p.slice(0, k);
}

// ---- records ---------------------------------------------------------

/** Length of the record holding pad() of a plaintext of n bytes. */
export function recordLength(n) {
  return MIN_RECORD + (Math.floor(n / PAD_BLOCK) + 1) * PAD_BLOCK;
}

/**
 * record = 0x01 || nonce || Seal(key, nonce, 0x01 || box_id, plaintext).
 * `nonce` is random unless given (only the test vectors give one).
 */
export function seal(keys, plaintext, nonce) {
  const n = nonce || random(NONCE_BYTES);
  const ad = concat(Uint8Array.of(RECORD_MARKER), keys.id);
  const c = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, ad, null, n, keys.key);
  return concat(Uint8Array.of(RECORD_MARKER), n, c);
}

/** Opens a record of the box; returns the plaintext or null. */
export function open(keys, record) {
  if (!(record instanceof Uint8Array) || record.length < MIN_RECORD || record[0] !== RECORD_MARKER) return null;
  if (record.length > MAX_RECORD) return null;
  const ad = concat(Uint8Array.of(RECORD_MARKER), keys.id);
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, record.subarray(1 + NONCE_BYTES), ad, record.subarray(1, 1 + NONCE_BYTES), keys.key);
  } catch {
    return null;
  }
}

/** Seals pad(UTF-8(text)): the record of an account or messages box. */
export function sealText(keys, text, nonce) { return seal(keys, pad(utf8(text)), nonce); }

/** Opens a padded record and returns the unpadded bytes, or null. */
export function openPadded(keys, record) {
  const p = open(keys, record);
  return p === null ? null : unpad(p);
}

// ---- authorship tags -------------------------------------------------

/** auth_key = derive(S, "auth/" || b64u(G)) for group messages box id G. */
export function authKey(secret, groupBoxId) {
  return derive(secret, 'auth/' + b64u(groupBoxId));
}

/** tag_id = derive(auth_key, "tag/" || b64u(F))[0:8], F given as its b64u text. */
export function tagId(authKeyBytes, fromText) {
  return derive(authKeyBytes, 'tag/' + fromText).slice(0, 8);
}

/** tag = H(M, 16, auth_key) over the exact message bytes M. */
export function tag(authKeyBytes, messageBytes) {
  return H(messageBytes, 16, authKeyBytes);
}

/** Constant-time comparison of two byte strings of equal length. */
export function equalCT(a, b) {
  if (a.length !== b.length) return false;
  return sodium.memcmp(a, b);
}

// ---- streaming hash for files ------------------------------------------

/** Incremental H(file, 32, ""): update() with parts, then final(). */
export class FileHash {
  constructor() { this.state = sodium.crypto_generichash_init(null, 32); }
  update(bytes) { sodium.crypto_generichash_update(this.state, bytes); }
  final() { return sodium.crypto_generichash_final(this.state, 32); }
}

// ---- invite codes ----------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Normalises an invite code as the draft describes; returns the 20
 * characters, or null if the value matches no code.
 */
export function normaliseInvite(code) {
  if (typeof code !== 'string') return null;
  let s = code.replace(/[- \t\r\n]/g, '').replace(/[a-z]/g, (c) => c.toUpperCase());
  s = s.replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 20) return null;
  for (const c of s) if (!CROCKFORD.includes(c)) return null;
  return s;
}

/** The displayed form: the normalised code in groups of five with hyphens. */
export function displayInvite(code) {
  const s = normaliseInvite(code);
  if (s === null) return null;
  return s.match(/.{5}/g).join('-');
}

