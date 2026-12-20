#!/bin/sh
# A copy of the built landing without its content policy, for page scripts
# that must fetch other pages. Usage: nocsp.sh <out folder> <copy folder>
set -e
rm -rf "$2"; mkdir -p "$2"; cp -R "$1"/. "$2"/
python3 - "$2" <<'PY'
import pathlib, re, sys
n = 0
for p in pathlib.Path(sys.argv[1]).rglob('*.html'):
    s = p.read_text(encoding='utf8')
    t, k = re.subn(r'<meta http-equiv="Content-Security-Policy"[^>]*>', '', s)
    if k:
        p.write_text(t, encoding='utf8'); n += 1
print('policy removed from', n, 'pages')
PY
