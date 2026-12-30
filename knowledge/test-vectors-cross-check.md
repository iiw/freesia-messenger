# Test vectors: how they are made and cross-checked

## Situation

The protocol changes, or a vector in `spec/test-vectors.json` or in appendix A of the draft is in doubt. Both come from one generator and must stay identical.

## Essence

The vectors are made by a generator written from the draft alone, with no libsodium: Python `hashlib.blake2b`, an HChaCha20 written by hand from draft-irtf-cfrg-xchacha, and the IETF ChaCha20-Poly1305 of the `cryptography` package. The output is then checked by three other implementations:

- native libsodium through `ctypes` (1.0.22 from Homebrew on the author's Mac): `crypto_generichash`, `crypto_aead_xchacha20poly1305_ietf_*`, `sodium_pad`;
- libsodium-wrappers 0.8.4 in Node, the library the PWA uses;
- Go `golang.org/x/crypto` 0.61.0: `blake2b.New(size, key)` and `chacha20poly1305.NewX`.

All of it lives in `tools/vectors/` (its README has the file table and the commands). That folder is not part of the first commit: see Pitfalls.

Fixed inputs tell one story: Alice (master secret 00..3f) has direct chats with Bob (secret 40..5f, her `me` 20..2f, his d0..df) and Carol (secret a0..bf, her `me` f0..ff) and owns the group Family (secret 60..7f, owner secret 80..9f, her `me` e0..ef, her `self` ff..e0, the 32 bytes counting down from ff). Nonce c0..d7, message `id` 10..1f, `file_id` 30..3f, `ts` 1764750000000, server `wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR`. The master secret 00..3f gives the same values as the early vectors in the plan; the early chat and authorship vectors (chat secret 00..1f) were replaced.

## Solution

1. Change `tools/vectors/make_vectors.py` to follow the current draft. Writing it from the text is itself a test of the draft.
2. If HChaCha20 or the AEAD is touched, check them against draft-irtf-cfrg-xchacha-03, section 2.2.1 (key 00..1f, nonce `000000090000004a0000000031415927`, output `82413b42…26d3ecdc`) and its appendix A.3.1 (tag `c0875924c1c7987947deafd8780acf49`).
3. Write `spec/test-vectors.json` and the appendix: `python3 make_vectors.py ../../spec/test-vectors.json "$OUT/appendix.md"`, then `python3 sync_draft.py write "$OUT/appendix.md" ../../spec/draft-buzanov-freesia.md`. The appendix sits between `<!-- BEGIN GENERATED VECTORS -->` and `<!-- END GENERATED VECTORS -->`.
4. Run `tools/vectors/check.sh`: it regenerates into a temporary folder, compares with `spec/` and the draft, and runs the three checkers. Then render the draft again.
5. Compare the record lengths the generator prints (`ok 297 79 41 1065 553 297 428` as of 2026-12-30: text, file part, placeholder, blob, group record, reaction, frame) with any length quoted in the prose.

## How to verify

`check.sh` ends with `libsodium 1.0.22: 80 checks passed`, `libsodium-wrappers 0.8.4: 130 checks passed` and `Go x/crypto: 75 checks passed` (counts as of 2026-12-30, protocol version 2), and prints no `cmp` difference.

## Pitfalls

- **No code in the first commit.** The author wants the first commit to hold documents only, so that anyone can fork it "without any code", and the tools to come in a later commit (decided 2026-12-10). The folder `tools/` already exists in the working tree, so the first commit must leave it out: `git add -- . ':!tools'`, commit, tag `draft-buzanov-freesia-00`, then `git add tools` and commit again.
- PyNaCl is not installed on the author's Mac, and `cryptography` has no XChaCha20, hence the hand-written HChaCha20.
- libsodium-wrappers 0.8.4 hides its `package.json` behind `exports`: `require('libsodium-wrappers/package.json')` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Read the file with `fs` instead.
- `ctypes.util.find_library("sodium")` may not search `/opt/homebrew/lib`; `verify_libsodium.py` falls back to that path, and `LIBSODIUM` overrides both.
- `sodium_unpad` does not check that the length is a multiple of the block size; the draft requires that check.
- An example of a wrong message must be wrong in one way only, and wrong for a reader with the likely mistake. "65 letters" did not catch a reader that counts characters instead of bytes; 17 emoji (68 bytes) do. Examples that share one `id` are dropped as duplicates when a test feeds them through a whole client, so it passes without testing anything: each has its own.
- Base64url strictness differs between libraries; the draft requires canonical values, and the last section of appendix A lists values every reader must reject. Go's `base64.RawURLEncoding` accepts non-zero trailing bits unless `.Strict()` is used. libsodium's `sodium_base642bin` called with a `b64_end` pointer stops at the first character outside the alphabet (`=`, `+`, a space) and still returns success; called with `b64_end = NULL` it fails, as does `from_base64` in libsodium-wrappers. None of them checks the decoded length: that is the caller's job.
- A checker must derive what the draft defines, not read it from the vector file. When the tag identifier became `derive(auth_key, "tag/" || b64u(from))`, the checkers were changed to take `from` out of the `msg` JSON themselves; reading a `tag_purpose` field from `vectors.json` would only test the generator against itself.
- Adding a member to a JSON object can push its padded plaintext over a 256-byte boundary: adding `rev` and `self` to the blob grew its record from 809 to 1065 bytes.
- Example values in the draft's figures are the vector values (the figures for the text message, blob, keys and group record), so changing a vector means updating those figures by hand. To check the blob figure, join its lines with whitespace stripped and compare with the `json` member of the `account blob` entry in `records` of `spec/test-vectors.json`; the figure starts at the line `~~~ json` followed by `{"v":1,"rev":1`. Adding `gen` to the chat entries (2026-12-10) left the blob record at 1065 bytes, so a changed vector does not always change a length.

## Source

Writing the draft and its vectors, 2026-12-10. The tools moved from a session scratchpad into `tools/vectors/` the same day, on the author's answer "yes, add them to the repository after the tag" (yes, add them to the repository after the tag).
