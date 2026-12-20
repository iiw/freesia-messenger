#!/usr/bin/env python3
"""Moves top-level declarations between ES modules of js/ui and rewrites
the imports between js/ui modules from what each file uses.

usage: split.py UI_DIR PLAN.json
PLAN: {"moves": {"newfile.js": {"from": "src.js", "header": "// ...", "names": [...]}}}
A target that exists gets the units appended (no header); a new one gets
the header, the source's non-js/ui imports (pruned to what it uses) and
the units in the order of "names".
A unit is a top-level declaration with the comment lines right above it.
Then every js/ui/*.js file gets its './x.js' imports recomputed."""
import json, os, re, sys

UI, PLAN = sys.argv[1], json.load(open(sys.argv[2]))
START = re.compile(r'^(export\s+)?(async\s+)?(function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)')
COMMENT = re.compile(r'^\s*(//|/\*\*|/\*|\*|\*/)')


def units(text):
    lines = text.split('\n')
    starts = [i for i, l in enumerate(lines) if START.match(l)]
    # extend each start upward over the comment lines right above it
    tops = []
    for s in starts:
        i = s
        while i > 0 and COMMENT.match(lines[i - 1]) and lines[i - 1].strip():
            i -= 1
        tops.append(i)
    out = {}
    order = []
    for k, (top, s) in enumerate(zip(tops, starts)):
        end = tops[k + 1] if k + 1 < len(tops) else len(lines)
        body = lines[top:end]
        while body and not body[-1].strip():
            body.pop()
        name = START.match(lines[s]).group(4)
        assert name not in out, f'two units named {name}'
        out[name] = (top, end, '\n'.join(body))
        order.append(name)
    head_end = tops[0] if tops else len(lines)
    return lines, out, order, head_end


def strip_code(src):
    # comments and plain strings out, template literals kept
    src = re.sub(r'/\*.*?\*/', ' ', src, flags=re.S)
    src = re.sub(r'(?m)(^|[^:\\])//.*$', r'\1', src)
    src = re.sub(r"'(?:\\.|[^'\\\n])*'", "''", src)
    src = re.sub(r'"(?:\\.|[^"\\\n])*"', '""', src)
    return src


def used_names(src):
    code = strip_code(src)
    return set(re.findall(r'(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$])', code)) - {'import', 'from'}


def top_defs(src):
    return {m.group(4): bool(m.group(1)) for m in (START.match(l) for l in src.split('\n')) if m}


# 1. moves
files = {f: open(os.path.join(UI, f)).read() for f in os.listdir(UI) if f.endswith('.js')}
for new, spec in PLAN['moves'].items():
    src = spec['from']
    lines, us, order, head_end = units(files[src])
    taken = []
    for n in spec['names']:
        assert n in us, f'{n} not in {src}'
        taken.append(us[n])
    # remove from source (from the bottom up)
    keep = lines[:]
    for top, end, _ in sorted(taken, reverse=True):
        del keep[top:end]
    files[src] = re.sub(r'\n{3,}', '\n\n', '\n'.join(keep))
    body = '\n\n'.join(u[2] for u in taken)
    base = files.get(new)
    if base is None:
        # imports of the source file that are not js/ui ones come along (pruned later)
        imps = [l for l in lines[:head_end] if l.startswith('import ')]
        files[new] = spec['header'].rstrip() + '\n\n' + '\n'.join(imps) + '\n\n' + body + '\n'
    else:
        files[new] = base.rstrip() + '\n\n' + body + '\n'

# 2. exports: a top-level name used by another file that does not define it
defs = {f: top_defs(s) for f, s in files.items()}
uses = {f: used_names(s) for f, s in files.items()}
owner = {}
for f, d in defs.items():
    for n in d:
        owner.setdefault(n, []).append(f)
involved = set(PLAN['moves']) | {spec['from'] for spec in PLAN['moves'].values()}
for f, s in files.items():
    if f not in involved:
        continue
    for n in uses[f]:
        if n in defs[f]:
            continue
        if not any(o in involved for o in owner.get(n, [])):
            continue
        own = owner.get(n, [])
        if len(own) == 1:
            o = own[0]
            if not defs[o][n]:
                files[o] = re.sub(r'(?m)^((?:async\s+)?(?:function\*?|const|let|class)\s+' + re.escape(n) + r'(?![\w$]))', r'export \1', files[o], count=1)
                defs[o][n] = True
        elif len(own) > 1:
            print(f'AMBIGUOUS {n} used in {f}, defined in {own}', file=sys.stderr)

# 3. imports: a file imports a name from js/ui only if it imported it
# before, or the name moved in this run (or, for a new file, its source
# file had it), and it uses it
IMPORT = re.compile(r"^import \{([^}]*)\} from '([^']+)';\n?", re.M)
moved = set()
for spec in PLAN['moves'].values():
    moved |= set(spec['names'])
prev = {}
for f, s in files.items():
    prev[f] = [(m.group(2), [x.strip() for x in m.group(1).split(',') if x.strip()]) for m in IMPORT.finditer(s)]
src_of = {new: spec['from'] for new, spec in PLAN['moves'].items()}
for f in sorted(files):
    s = files[f]
    need = used_names(IMPORT.sub('', s))
    local = top_defs(s)
    cands = set(moved)
    for mod, names in prev[f]:
        if mod.startswith('./'):
            cands |= set(names)
    if f in src_of:
        src = src_of[f]
        cands |= set(defs.get(src, {}))
        for mod, names in prev.get(src, []):
            if mod.startswith('./'):
                cands |= set(names)
    want = {}
    anydecl = set(re.findall(r'(?<![\w$.])(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)', strip_code(IMPORT.sub('', s))))
    for n in cands:
        if n not in need or n in local or n in anydecl:
            continue
        own = [o for o in owner.get(n, []) if defs[o].get(n) and o != f]
        if len(own) == 1:
            want.setdefault('./' + own[0], set()).add(n)
        elif len(own) > 1:
            print(f'AMBIGUOUS import {n} in {f}: {own}', file=sys.stderr)
    out = []
    seen = set()
    for mod, names in prev[f]:
        if not mod.startswith('./'):
            names = [n for n in names if n.split(' as ')[-1].strip() in need]
        else:
            w = want.get(mod, set())
            names = [n for n in names if n in w] + sorted(w - set(names), key=lambda n: n.lower())
            seen.add(mod)
        if names:
            out.append(f"import {{ {', '.join(names)} }} from '{mod}';")
    for mod in sorted(set(want) - seen):
        out.append(f"import {{ {', '.join(sorted(want[mod], key=lambda n: n.lower()))} }} from '{mod}';")
    ms = list(IMPORT.finditer(s))
    if ms:
        a0, b0 = ms[0].start(), ms[-1].end()
        files[f] = s[:a0] + ('\n'.join(out) + '\n' if out else '') + s[b0:]
    elif out:
        m = re.match(r'((?://[^\n]*\n)+)\n?', s)
        pos = m.end() if m else 0
        files[f] = s[:pos] + '\n'.join(out) + '\n\n' + s[pos:]

for f, s in files.items():
    s = re.sub(r'\n{3,}', '\n\n', s)
    open(os.path.join(UI, f), 'w').write(s)
print('ok')
