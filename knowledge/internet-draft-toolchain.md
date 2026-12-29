# Rendering the Internet-Draft: kramdown-rfc and xml2rfc

## Situation

Editing `spec/draft-buzanov-freesia.md` and rendering it to `.txt` and `.html`. The commands are in `docs/repo_organisation.md`; this note covers installing the tools on the author's Mac and the errors that come up.

## Solution

xml2rfc comes from Homebrew (`brew install xml2rfc`, 3.35.0). kramdown-rfc is not there (checked 2026-12-17); it is a Ruby gem. The system Ruby of macOS is 2.6.10, and current versions of some of its dependencies need Ruby 2.7 or 3.2, so two are pinned first. It is installed on the author's Mac in a folder of its own, not in a scratchpad, whose files are cleaned up after some days:

```
export GEM_HOME="$HOME/.local/share/kramdown-rfc"
/usr/bin/gem install --no-document connection_pool -v 2.5.5
/usr/bin/gem install --no-document json_pure -v 2.7.6
/usr/bin/gem install --no-document kramdown-rfc -v 1.7.43
```

Rendering, in `spec/`:

```
export GEM_HOME="$HOME/.local/share/kramdown-rfc"
export KRAMDOWN_REFCACHEDIR="$GEM_HOME/refcache"     # references fetched from bib.ietf.org
$GEM_HOME/bin/kramdown-rfc draft-buzanov-freesia.md > draft-buzanov-freesia.xml
xml2rfc --text --html draft-buzanov-freesia.xml && rm draft-buzanov-freesia.xml
```

## How to verify

- kramdown-rfc and xml2rfc print no warnings.
- Besides the edited places, `git diff` of the `.txt` shows only the date and the expiry date, which the rendering sets to today and six months later. Anything else means that an earlier change was committed without rendering: on 2026-12-17 a whole paragraph of section 10.2 was found missing from the `.txt` and `.html` that way.
- `awk 'length > 72' draft-buzanov-freesia.txt` prints nothing.

## Pitfalls

- **`requires stand_alone mode`**: a custom anchor for a reference, such as `XCHACHA: I-D.irtf-cfrg-xchacha`, needs `stand_alone: yes` in the front matter.
- **`normative reference RFC2119 is both inline and in YAML header`**: `{::boilerplate bcp14-tagged}` adds RFC 2119 and RFC 8174 itself, so they are not listed in `normative:`.
- **`JSON isn't: unexpected token`**: kramdown-rfc parses every `~~~ json` block as JSON. A figure wrapped inside a string value (a long base64url secret) is no longer valid JSON. Use a plain `~~~` block for it.
- **`Duplicate xsd:ID attribute anchor="versions"`**: kramdown makes an anchor from every heading, so the heading "Versions" got the anchor `versions` and clashed with an explicit `{#versions}` elsewhere. Give explicit anchors names that no heading produces.
- **`Figure too wide, reducing indentation`**: xml2rfc indents figures by 3 columns on a 72-column page, so figure lines must stay within 69 characters.
- **`Expected a valid submissionType`**: set `submissiontype: IETF` in the front matter.
- **`Unused reference`**: every listed reference must be cited in the text.

- **A permission ("MAY leave out …") can switch off a rule elsewhere.** Before adding one, search the draft for every rule that names the thing left out. Leaving out Pings would have ended the push message the server owes after closing a connection "because it did not answer a Ping"; the sentence needed a bound and what counts instead.

## Styling the HTML for a web page

- xml2rfc ends every HTML page's styles with `<link href="rfc-local.css">`. A file of that name beside the page restyles it without touching the rendering; `tools/spec-page/` uses this for the GitHub Pages copy.
- The built-in styles load three fonts from `static.ietf.org`, so every reader's browser contacts that site. `tools/spec-page/build.py` removes them from the published page; the committed `.html` still has them.
- `#toc` has a white background and grey bars of its own at under 1024 px: a dark theme must reset `#toc`, `#toc h2` and `th`, not only `body`. The list opens through a click on `#toc h2`, which toggles the class `active` on `#toc`; its parts sit in `#toc > section`, so flex or grid goes on that section.

## Source

Writing the draft, 2026-12-10.
