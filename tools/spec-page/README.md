# Web page of the specification

Makes <https://iiw.github.io/freesia-messenger/>: the protocol draft as a page that is easy to read in a browser, on a phone too, with a light and a dark theme.

| File | Purpose |
|---|---|
| [build.py](build.py) | Takes the committed rendering [spec/draft-buzanov-freesia.html](../../spec/draft-buzanov-freesia.html), adds a bar of links and our styles, and removes the fonts it loads from another site. The text of the draft stays as it is |
| [rfc-local.css](rfc-local.css) | The styles. xml2rfc puts a link to a file of this name into every page it makes, so that a site can add its own look |

The page also serves the draft's `.txt` and the test vectors. It makes no request to any other site.

## Trying it locally

```bash
python3 tools/spec-page/build.py /tmp/spec-page
python3 -m http.server 8097 --bind 127.0.0.1 --directory /tmp/spec-page
```

Then open <http://127.0.0.1:8097>.

## Publishing

The workflow [spec-page.yml](../../.github/workflows/spec-page.yml) builds the page and publishes it to GitHub Pages after every push to `main` that changes the specification or this folder. It can also be started by hand from the repository's "Actions" tab. It does not render the draft: do that first, as described in [docs/repo_organisation.md](../../docs/repo_organisation.md#rendering-the-specification), and commit the `.html`.

In a fork, set "Settings → Pages → Source" to "GitHub Actions" once.

`build.py` stops with an error if a new version of xml2rfc writes the parts it changes differently.
