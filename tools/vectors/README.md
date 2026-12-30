# Test vector tools

The generator of the Freesia test vectors and three independent checkers. The vectors are those in [spec/test-vectors.json](../../spec/test-vectors.json) and in appendix A of the [draft](../../spec/draft-buzanov-freesia.md). This folder came after the tag `draft-buzanov-freesia-00`: the first commit holds documents only.

| File | Purpose |
|---|---|
| [make_vectors.py](make_vectors.py) | The generator, written from the draft's text without libsodium: BLAKE2b from Python's `hashlib`, an HChaCha20 written by hand and the ChaCha20-Poly1305 of the `cryptography` package. Writes `vectors.json` and `appendix.md`, the text of appendix A |
| [verify_libsodium.py](verify_libsodium.py) | Checks the vectors with native libsodium through `ctypes` |
| [verify_wrappers.cjs](verify_wrappers.cjs) | Checks them with libsodium-wrappers, the library the PWA uses, and applies the draft's validity rules for replies, quotes and reactions |
| [gocheck/main.go](gocheck/main.go) | Checks them with Go's `golang.org/x/crypto` |
| [sync_draft.py](sync_draft.py) | Writes the generated appendix into the draft between the `GENERATED VECTORS` markers, or checks that it is there |
| [check.sh](check.sh) | Runs everything: generates the vectors in a temporary folder, compares them with `spec/test-vectors.json` and the draft, and runs the three checkers |
| [requirements.txt](requirements.txt), [package.json](package.json), [package-lock.json](package-lock.json), [gocheck/go.mod](gocheck/go.mod), [gocheck/go.sum](gocheck/go.sum) | Pinned dependencies |

## Requirements

- Python 3 and `pip install -r requirements.txt`.
- Native libsodium: `brew install libsodium` on macOS, `libsodium23` on Debian and Ubuntu. If it is not found by name, set `LIBSODIUM` to the library's path.
- Node.js, and `npm ci` in this folder.
- Go.

## Checking

```bash
./check.sh
```

Expected output for protocol version 2:

```
ok 297 79 41 1065 553 297 428
vectors.json: same as spec/test-vectors.json
appendix: same as in the draft
libsodium 1.0.22: 80 checks passed
libsodium-wrappers 0.8.4: 105 checks passed
Go x/crypto: 75 checks passed
```

The first line lists the lengths of the records the generator made: a text message, a file part, the files box placeholder, the blob, a group message, a reaction and a binary frame. Every length quoted in the draft's prose must match them.

## Changing the vectors

When the protocol changes:

1. Change `make_vectors.py` to follow the new text of the draft. Writing it from the text is itself a test of the draft.
2. Generate the vectors into `spec/` and the appendix into the draft:

   ```bash
   OUT=$(mktemp -d)
   python3 make_vectors.py ../../spec/test-vectors.json "$OUT/appendix.md"
   python3 sync_draft.py write "$OUT/appendix.md" ../../spec/draft-buzanov-freesia.md
   ```

3. If the draft defines something new, extend the checkers. A checker computes what the draft defines; it never reads a derived value from `vectors.json` and trusts it.
4. Run `./check.sh`, then render the draft again ([repository layout](../../docs/repo_organisation.md), "Rendering the specification").

The figures in the draft's body that show vector values (the text message, the reply, the quote, the reaction, the blob, the keys and the group record) are not generated: update them by hand.
