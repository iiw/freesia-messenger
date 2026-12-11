#!/bin/sh
# Regenerate the test vectors, compare them with spec/test-vectors.json and
# appendix A of the draft, and check them with three other implementations.
# Needs python3 with requirements.txt, native libsodium, node after `npm ci`
# in this folder, and go.
set -e
cd "$(dirname "$0")"
SPEC=../../spec
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

python3 make_vectors.py "$OUT/vectors.json" "$OUT/appendix.md"
cmp "$OUT/vectors.json" "$SPEC/test-vectors.json"
echo "vectors.json: same as spec/test-vectors.json"
python3 sync_draft.py check "$OUT/appendix.md" "$SPEC/draft-buzanov-freesia.md"
python3 verify_libsodium.py "$OUT/vectors.json"
node verify_wrappers.cjs "$OUT/vectors.json"
(cd gocheck && go run . "$OUT/vectors.json")
