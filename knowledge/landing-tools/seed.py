#!/usr/bin/env python3
"""seed.py <state.json>: after en.json got new strings, put them into every
other language's file at the place en.json has them, still in English, so a
translator replaces them in place and the diff shows additions only.

Run it again whenever en.json changes before the translators start or while
they work: a string that still holds an English text written by an earlier
run is refreshed, a translated string is left alone. <state.json> (keep it
outside the repository) remembers every English text ever written, so that an
old wording can never stay behind unnoticed: `npm run check` only finds a
phrase that equals the current English."""
import json, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parents[2] / 'landing' / 'messages'
state = pathlib.Path(sys.argv[1])


def leaves(o):
    if isinstance(o, dict):
        for v in o.values(): yield from leaves(v)
    elif isinstance(o, list):
        for v in o: yield from leaves(v)
    else:
        yield o


def shaped(en, own, stale):
    """own in en's shape and order; a missing or stale string takes English"""
    if isinstance(en, dict):
        return {k: shaped(v, own.get(k) if isinstance(own, dict) else None, stale) for k, v in en.items()}
    if isinstance(en, list):
        own = own if isinstance(own, list) else []
        return [shaped(v, own[i] if i < len(own) else None, stale) for i, v in enumerate(en)]
    return own if isinstance(own, str) and own.strip() and own not in stale else en


en = json.loads((ROOT / 'en.json').read_text(encoding='utf8'))
now = set(leaves(en))
seen = set(json.loads(state.read_text(encoding='utf8'))) if state.exists() else set()
for f in sorted(ROOT.glob('*.json')):
    if f.name == 'en.json': continue
    out = shaped(en, json.loads(f.read_text(encoding='utf8')), seen - now)
    f.write_text(json.dumps(out, indent=2, ensure_ascii=False) + '\n', encoding='utf8')
    # the check's rule: the same text of two words or more is a phrase left in English
    left = sum(1 for a, b in zip(leaves(en), leaves(out)) if a == b and ' ' in a.strip())
    print(f.stem, 'phrases still in English:', left)
state.write_text(json.dumps(sorted(seen | now), ensure_ascii=False, indent=1), encoding='utf8')
