#!/usr/bin/env python3
"""Checks the imports of every js/ui module after a move: a name that some
module exports and this file uses but neither imports nor declares, an
import never used, and an imported name its module does not export.

usage: freecheck.py UI_DIR CORE_DIR   (clients/freesia-pwa/js/ui clients/freesia-pwa/js)
Crude, by regular expressions: object methods called open() and modules
loaded with import() show up as noise (see README.md)."""
import re, sys, os, glob
UI, CORE = sys.argv[1], sys.argv[2]
def strip(src):
    src = re.sub(r'/\*.*?\*/', ' ', src, flags=re.S)
    src = re.sub(r'(?m)(^|[^:\\])//.*$', r'\1', src)
    src = re.sub(r"'(?:\\.|[^'\\\n])*'", "''", src)
    src = re.sub(r'"(?:\\.|[^"\\\n])*"', '""', src)
    return src
exports = {}
for f in glob.glob(os.path.join(UI, '*.js')) + glob.glob(os.path.join(CORE, '*.js')):
    for n in re.findall(r'(?m)^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)', open(f).read()):
        exports.setdefault(n, []).append(os.path.basename(f))
    for grp in re.findall(r'(?m)^export\s*\{([^}]*)\}', open(f).read()):
        for n in grp.split(','):
            n = n.strip().split(' as ')[-1].strip()
            if n: exports.setdefault(n, []).append(os.path.basename(f))
bad = 0
for f in sorted(glob.glob(os.path.join(UI, '*.js'))):
    s = open(f).read()
    imported = set()
    for grp in re.findall(r"import\s*\{([^}]*)\}\s*from", s):
        imported |= {x.strip().split(' as ')[-1].strip() for x in grp.split(',') if x.strip()}
    imported |= set(re.findall(r"import\s+\*\s+as\s+(\w+)", s))
    code = strip(re.sub(r"(?m)^import[^;]*;", '', s))
    decl = set(re.findall(r'(?<![\w$.])(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)', code))
    # params and destructuring: crude, any identifier followed by = or , inside ( ) is not caught; accept noise
    used = set(re.findall(r'(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$])\s*(?=\()', code)) | set(re.findall(r'(?<![\w$.])([A-Z_][A-Z0-9_]{2,})(?![\w$])', code))
    for n in sorted(used):
        if n in exports and n not in imported and n not in decl:
            print(f'{os.path.basename(f)}: {n} (exported by {exports[n]}) used but not imported'); bad += 1
    for n in sorted(imported):
        if not re.search(r'(?<![\w$.])' + re.escape(n) + r'(?![\w$])', code):
            print(f'{os.path.basename(f)}: {n} imported but unused'); bad += 1
# every imported name exists in its module
for f in sorted(glob.glob(os.path.join(UI, '*.js'))):
    s = open(f).read()
    for grp, mod in re.findall(r"import\s*\{([^}]*)\}\s*from\s*'(\.[^']+)'", s):
        tgt = os.path.normpath(os.path.join(os.path.dirname(f), mod))
        if not os.path.exists(tgt):
            continue
        src = open(tgt).read()
        have = set(re.findall(r'(?m)^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)', src))
        for g in re.findall(r'(?m)^export\s*\{([^}]*)\}', src):
            have |= {x.strip().split(' as ')[-1].strip() for x in g.split(',') if x.strip()}
        for n in grp.split(','):
            n = n.strip().split(' as ')[0].strip()
            if n and n not in have:
                print(f'{os.path.basename(f)}: {n} is not exported by {mod}'); bad += 1
print('problems:', bad)
