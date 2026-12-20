# Outside reviews of the PWA's crypto.js: what is not a bug, and why

## Situation

Someone reads `clients/freesia-pwa/js/crypto.js` alone (an outside review, a linter, a model) and reports
"critical" problems: an unkeyed fallback in `H()`, reflection of authorship tags, `FileHash` double free,
domain separation, key commitment, replay, a public `nonce` argument, non-constant-time `unpad`. Open this
before changing the module or the draft because of such a list. A review on 2026-12-18 brought thirteen such
points; none was a bug in Freesia, and the code was left as it is.

## Essence

The module implements the draft's formulas literally; most points are about the protocol, which the draft
already settles, or about a misuse that no caller makes. Checked on 2026-12-18:

- **`H()` falls back to unkeyed BLAKE2b for a missing key.** Unkeyed `H` is part of the draft (file hashes,
  invite hashes). Every key passed to `derive`/`tag` comes from a validated 32- or 64-byte value: chat
  secrets from parsed keys, `self` from the blob, where `js/blob.js` refuses a group entry whose `self` is not
  32 bytes (`isB64u(member(e, 'self'), 32)`), and pending groups get `random(32)`. A guard that throws on a
  short key would be defence in depth only; in a receiving path it could stop a group instead.
- **Tag reflection (swap `from`).** `tag = H(M, 16, auth_key)` is over the exact message bytes, and every
  message has `from` (`validMessage` requires it): a changed `from` changes `M`.
- **`tag_id` is static and links contacts.** The draft says so in Privacy Considerations ("the moment a new
  one appears can show it") and in the section on tags: different ids for the two directions by design.
- **`tag_id` and `tag` share `auth_key`.** BLAKE2b puts the output length into its parameter block (32 vs 16),
  and `M` is a JSON object, never `freesia/v1/tag/…`.
- **No key commitment (Invisible Salamanders).** Each box has one key and the box id is in the AD; a record
  is opened only with its own box's key. Nothing in the protocol forwards ciphertexts as proof.
- **`seal` and `sealText` share the marker; `ownerToken` and box tokens share the label `token`.** As the
  draft defines them: a box holds one format (messages and account boxes padded, files box raw), and the
  owner secret is its own random value.
- **Replay and reordering at the record level.** Handled above it by the draft (sequence numbers, message
  ids, cursors, gap fills).
- **The `nonce` argument of `seal`.** Only the test vectors pass one (`grep -n "seal(" js` shows no other).
- **`unpad` is not constant time.** It runs only after the AEAD tag was verified, on the user's own data.
- **`seal` does not check `MAX_RECORD`.** Callers do: `chats.js` refuses a message record over it, and a
  file part is `PART_SIZE` (1,000,000 bytes) plus a small header.
- **`FileHash`.** In libsodium-wrappers a second `final()` throws "invalid usage"; the only user (`_hash` in
  `files.js`) calls `final()` once. A read error leaks one hash state (a few hundred bytes of WASM memory).
- **Invite codes have 100 bits; Unicode dashes are refused.** Codes only admit to a server; no key is
  derived from them. Their normalisation is the draft's, with test vectors and the same code in the
  console client: widening it on one client alone would make the clients differ.

## How to verify

`node -e` with `import('./js/crypto.js')` for `FileHash` (second `final()` throws); `grep -rn "derive(\|tag(\|seal(" js`
for the callers; the draft's sections on tags and Privacy Considerations.

## Source

The author pasted an outside review of `crypto.js` on 2026-12-18 with «исправь то что посчитаешь критичным»;
nothing was judged critical.
