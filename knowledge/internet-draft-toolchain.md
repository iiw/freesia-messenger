# Rendering the Internet-Draft: kramdown-rfc and xml2rfc

## Situation

Editing `spec/draft-buzanov-freesia.md` and rendering it to `.txt` and `.html`. The commands are in `docs/repo_organisation.md`; this note covers installing the tools on the author's Mac and the errors that come up.

## Solution

The system Ruby on the author's Mac is 2.6.10, and current versions of some kramdown-rfc dependencies need Ruby 2.7 or 3.2. Install the gems into a separate folder and pin two dependencies first:

```
export GEM_HOME=<dir>/gems GEM_PATH=<dir>/gems
gem install --no-document connection_pool -v 2.5.5
gem install --no-document json_pure -v 2.7.6
gem install --no-document kramdown-rfc        # 1.7.43 worked
python3 -m venv <dir>/idvenv && <dir>/idvenv/bin/pip install xml2rfc   # 3.35.0 worked
export KRAMDOWN_REFCACHEDIR=<dir>/refcache     # cache of references fetched from bib.ietf.org
<dir>/gems/bin/kramdown-rfc draft-buzanov-freesia.md > draft-buzanov-freesia.xml
<dir>/idvenv/bin/xml2rfc --text --html draft-buzanov-freesia.xml
```

## How to verify

- kramdown-rfc and xml2rfc print no warnings.
- `awk 'length > 72' draft-buzanov-freesia.txt` prints nothing.

## Pitfalls

- **`requires stand_alone mode`**: a custom anchor for a reference, such as `XCHACHA: I-D.irtf-cfrg-xchacha`, needs `stand_alone: yes` in the front matter.
- **`normative reference RFC2119 is both inline and in YAML header`**: `{::boilerplate bcp14-tagged}` adds RFC 2119 and RFC 8174 itself, so they are not listed in `normative:`.
- **`JSON isn't: unexpected token`**: kramdown-rfc parses every `~~~ json` block as JSON. A figure wrapped inside a string value (a long base64url secret) is no longer valid JSON. Use a plain `~~~` block for it.
- **`Duplicate xsd:ID attribute anchor="versions"`**: kramdown makes an anchor from every heading, so the heading "Versions" got the anchor `versions` and clashed with an explicit `{#versions}` elsewhere. Give explicit anchors names that no heading produces.
- **`Figure too wide, reducing indentation`**: xml2rfc indents figures by 3 columns on a 72-column page, so figure lines must stay within 69 characters.
- **`Expected a valid submissionType`**: set `submissiontype: IETF` in the front matter.
- **`Unused reference`**: every listed reference must be cited in the text.

## Source

Writing the draft, 2026-12-10.
