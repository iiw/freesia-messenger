# Freesia: repository layout

Freesia is a monorepo. Each component lives in its own folder with its own stack and build.

```
landing/            project landing page
clients/            all clients of the Freesia protocol, one folder each
  freesia-pwa/      PWA client
  freesia-desktop/  desktop client (planned)
  freesia-cli/      console client
server/             Freesia server and its Docker Compose deployment
tools/              developer tools: vectors/ makes and checks the test vectors (added after the first tag); interop/ checks that the clients work with each other; spec-page/ makes the web page of the specification; emoji/ makes the PWA's list of emoji
spec/               the protocol specification (an Internet-Draft) and its test vectors: all an independent implementation needs
docs/               project documentation: architecture of our server, repository layout, related projects, research
freesia-plan.md     implementation plan: protocol, server, client, admin API
README.md           project overview and philosophy
CLAUDE.md           instructions for Claude Code, including the self-review rules
knowledge/          knowledge base written by Claude Code during work; INDEX.md is its index
LICENSE             MIT license for the whole repository
```

| Folder | Contents | Stack |
|---|---|---|
| `landing/` | Project landing page: static pages in the PWA's 19 languages (the main page, the clients, the author's contacts), the language picked from the browser's. See its [README](../landing/README.md) | Next.js (static export) |
| `clients/freesia-pwa/` | Messenger PWA client. Served from static hosting, separately from the server (see [architecture.md](architecture.md), section 1) | Plain JS, HTML, CSS; Oat components vendored into the folder |
| `clients/freesia-desktop/` | Desktop client (planned) | Not chosen yet |
| `clients/freesia-cli/` | Console client, a full client next to the PWA. Its first version is built in plan stage 3 to test the protocol, the full version in stage 12 | Go |
| `spec/` | The protocol specification, an Internet-Draft: source `draft-buzanov-freesia.md` and its renderings `draft-buzanov-freesia.txt` and `draft-buzanov-freesia.html`; the test vectors `test-vectors.json`. The only normative description of the protocol, and all an independent implementation needs | Markdown (kramdown-rfc), JSON |
| `docs/` | Project documentation: the architecture of our server, the repository layout, related projects; `images/` holds the project logo used by the README; `research/` holds studies made before a feature is designed, each in its own folder with a README (`research/avatars/`: avatars drawn from the chat key, with prototypes; `research/desktop/`: options for the desktop client's stack) | Markdown, PNG, JS prototypes |
| `server/` | Everything server-side from the [Freesia plan](../freesia-plan.md): message server, admin API. A Modulith monolith; its internals are described in [architecture.md](architecture.md). Anyone can host a server from here with Docker Compose | Go, PostgreSQL, Docker Compose |
| `tools/vectors/` | The generator of the test vectors and three independent checkers, with `check.sh` that reruns them all. Added in the commit after the tag `draft-buzanov-freesia-00`, since the first commit holds documents only | Python, Node.js, Go |
| `tools/interop/` | A check that the console client and the PWA's protocol core work with each other through a real server: direct chat, files both ways, a group, replies, quotes and reactions | Shell, Node.js |
| `tools/emoji/` | Makes `clients/freesia-pwa/vendor/unicode-emoji/emoji.js` from Unicode's emoji-test.txt | Node.js |
| `tools/spec-page/` | Makes the web page of the specification, <https://iiw.github.io/freesia-messenger/>, from its committed HTML rendering. The workflow `.github/workflows/spec-page.yml` publishes it to GitHub Pages | Python, CSS |
| `knowledge/` | Knowledge base that Claude Code keeps while working on the project: one file per piece of knowledge, indexed in `INDEX.md` (rules in [CLAUDE.md](../CLAUDE.md)). Public like the rest of the repository: no secrets or personal data | Markdown |

Every new client gets its own folder under `clients/` and is self-contained: it shares no code with other clients or with the server, and the PWA folder is deployed as is. All clients speak the same protocol, specified in [draft-buzanov-freesia.md](../spec/draft-buzanov-freesia.md), and must pass the same test vectors ([test-vectors.json](../spec/test-vectors.json), appendix A of the draft).

## Rendering the specification

The draft is written in Markdown for [kramdown-rfc](https://github.com/cabo/kramdown-rfc) and rendered with [xml2rfc](https://github.com/ietf-tools/xml2rfc). After every change to `draft-buzanov-freesia.md`, render it again and commit the `.txt` and `.html` files together with the source:

```
cd spec
kramdown-rfc draft-buzanov-freesia.md > draft-buzanov-freesia.xml
xml2rfc --text --html draft-buzanov-freesia.xml
rm draft-buzanov-freesia.xml
```

The rendering must finish without warnings. The intermediate `.xml` file is not kept: it can always be made again from the source, and it is what gets uploaded when the draft is submitted to the IETF Datatracker.

A push to `main` that changes `spec/` also publishes the new `.html` as the web page <https://iiw.github.io/freesia-messenger/> (see [tools/spec-page](../tools/spec-page/README.md)).
