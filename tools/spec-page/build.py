#!/usr/bin/env python3
"""Build the web page of the protocol draft for GitHub Pages.

Usage: build.py <output folder>

Takes the committed rendering spec/draft-buzanov-freesia.html as it is and
changes only what surrounds the text: a bar of links on top, our style sheet,
and no requests to other sites. Needs only Python's standard library.
"""

import pathlib
import shutil
import sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SPEC = ROOT / "spec"
NAME = "draft-buzanov-freesia"
REPO = "https://github.com/iiw/freesia-messenger"

HEAD = """<meta name="color-scheme" content="light dark">
<meta name="description" content="The specification of Freesia, an end-to-end encrypted messaging protocol built only on symmetric cryptography.">
<link href="mark.svg" rel="icon" type="image/svg+xml">
"""

BAR = f"""<header class="site">
<a class="home" href="https://freesia-messenger.org"><img src="mark.svg" alt="" width="28" height="28">Freesia</a>
<nav aria-label="Other forms of this document">
<a href="{NAME}.txt">Text</a>
<a href="{REPO}/blob/main/spec/{NAME}.md">Markdown</a>
<a href="test-vectors.json">Test vectors</a>
<a href="{REPO}">GitHub</a>
</nav>
</header>
"""


def replace_once(page, old, new):
    """A new version of xml2rfc may write the page differently: stop then."""
    if page.count(old) != 1:
        sys.exit(f"build.py: expected exactly once, found {page.count(old)} times: {old!r}")
    return page.replace(old, new)


def build(out):
    page = (SPEC / f"{NAME}.html").read_text(encoding="utf-8")

    # xml2rfc loads its fonts from static.ietf.org: the reader's browser
    # should not tell another site that it opened this page
    for font, note in (("noto-sans", "Sans-serif"), ("noto-serif", "Serif (print)"), ("roboto-mono", "Monospace")):
        page = replace_once(page, f"@import url('https://static.ietf.org/fonts/{font}/import.css'); /* {note} */\n", "")
    # the .xml is not kept in the repository
    page = replace_once(page, f'<link href="{NAME}.xml" rel="alternate" type="application/rfc+xml">\n', "")

    style = '<link href="rfc-local.css" rel="stylesheet" type="text/css">\n'
    page = replace_once(page, style, HEAD + style)
    page = replace_once(page, '<body class="xml2rfc">\n', '<body class="xml2rfc">\n' + BAR)

    out.mkdir(parents=True, exist_ok=True)
    (out / "index.html").write_text(page, encoding="utf-8")
    for source in (
        HERE / "rfc-local.css",
        ROOT / "landing" / "public" / "mark.svg",
        SPEC / f"{NAME}.txt",
        SPEC / "test-vectors.json",
    ):
        shutil.copyfile(source, out / source.name)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    build(pathlib.Path(sys.argv[1]))
