# Freesia landing page

A small site about Freesia: the main page (its philosophy, what it gives you and what it does not), a page that lists the clients, and the author's contacts. Built with [Next.js](https://nextjs.org/) as a static export: every page is plain HTML made at build time, so nothing runs on a server and any static host or CDN can cache every page. The pages need no React in the browser, so `scripts/strip.mjs` removes Next.js's scripts from `out/` after the build: a page is one HTML file, one stylesheet and the pictures, with two inline scripts of a few lines (the language choice). The same step adds a Content-Security-Policy to every page: files of this site only, and no script but those two, allowed by their hashes.

## Languages

The site speaks the PWA's 19 languages (`lib/i18n.js` lists them in the PWA's order; Arabic and Urdu are right to left). Each language has its own pages (`/<code>/`, `/<code>/clients/` and `/<code>/contact/`), with their text in `messages/<code>.json`, shaped like `messages/en.json`. A string missing from a translation shows in English.

The language is picked automatically: `/` sends the reader to the first of the browser's languages that the site has, or to English, and to the language chosen by hand from the footer or the 404 page on a later visit (kept in `localStorage`). Without JavaScript, `/` lists the languages. Built with `SITE_URL` (below), every page names the others as `hreflang` alternates for search engines.

## Build and check

```
npm ci
npm run build    # writes out/ and strips the framework scripts
npm run check    # messages, pages, links and the policy of every language
```

For the copy that goes online, give the site's address: `SITE_URL=https://example.org npm run build`, then `SITE_URL=https://example.org npm run check`. With it every page names its canonical address, its Open Graph URL and picture (`public/og.jpg`, below) and the other languages as full URLs, which is the only form search engines take for `hreflang`; without it the pages name none rather than relative ones.

`npm run check` also fails when a translation still holds a phrase of `en.json` word for word (two words or more: a single word may be a name), and when a phrase an audit removed from a translation comes back (`AVOID` in `scripts/check.mjs`): add each new fault found by a reader there. In French it refuses a plain space before `: ; ! ?` and inside `« »`, where French takes a no-break space.

Look at the result with any static server, for example `python3 -m http.server 8098 --directory out`.

## What the page shows from the repository

Two things on the page are copies, the page counts the app's languages, and it links to files and README sections of the repository. `npm run check` compares all of them with the repository whenever `landing/` is inside it (a copy of `landing/` alone builds too, and the check then says that it compared nothing):

- `lib/vector.js` is the "direct chat text message" test vector of `spec/test-vectors.json` with its frame: the message "Hello" as a phone shows it and as the server gets it.
- `lib/facts.js` holds the sizes under "Why it is built this way": the algorithms and commands of the draft, the length of an account's secret, and the lines of Go in `server/` without tests, rounded down to a hundred. When the server grows past the next hundred, the check names the new number to put there. The captions under the numbers (`why.numbers` in `messages/`) are inflected for them, in Russian and Arabic above all: when a number changes, read them again.
- The languages of `lib/i18n.js` are the app's (`clients/freesia-pwa/locales/`), and the title that counts them ("19 languages") says their number in every language.
- Every link into the repository (`lib/links.js`) must lead to a file that is there, spelled as the repository spells it, and a link to a section (`#philosophy`) to a heading of that file. A renamed document or heading fails the check until the link follows it. The issues and the releases are GitHub's own pages and are only known by name. The specification's web page (`SPEC`, made by [tools/spec-page](../tools/spec-page/README.md)) is outside the repository's address: the check only sees that the buttons lead there.

The built pages must show these copies too: a check run on a build older than `lib/` fails and asks to build again.

The footer says that the page sets no cookies, loads nothing from other sites, and that the browser remembers only a language picked by hand. The check holds every page in `out/` to it, the ones it does not know as well: the page's policy, whole, with the hashes of its own scripts and nothing more; no picture, stylesheet, script or `preconnect` link to another address; no script that touches cookies or keeps anything in the browser but `freesia-lang` in `localStorage`; no cookie or `Link` header in `_headers`.

## The clients' page

`/<code>/clients/` lists the clients, a card for each: the web app, with a button to the project's own copy of it and a link to the instructions for hosting another, and the console client, with a link to its README. The main page's first button leads there; its second, "Get the server", leads to the repository's releases.

A card is an entry of `CLIENTS` in `app/[lang]/clients/page.jsx` (its icon, where the button leads, a second link if any) and the entry of `clients.items` in `messages/` at the same place (its title, the systems it runs on, two sentences, the labels). To add a client, add both, in every language, and an icon to `lib/icons.js` if none fits.

The web app's address is written once, as `WEB_APP` in `lib/links.js`. A label holds `{site}` where the page writes it ("Open {site}"), so a new address is one line. `npm run check` fails when a translation loses `{site}`, when the built page does not link to that address from the first card's button (which opens it in a new tab, as the author asked), when a page has another number of cards than `en.json`, and when a system's name is not spelled as in `en.json`. The names that stay as they are in every language are `NAMES` in `scripts/check.mjs` (iPhone, Android, macOS, Linux, Windows): a new one goes there too, or the check takes it for a word left in English. "Computers", a word, must be translated.

## The link's picture

`public/og.jpg` (1200×630) is what a chat or a feed shows for a link to the site. `scripts/card.html` draws it from the logo and two screenshots; to make it again, open that file in Chrome at 1200×630 and save the screen:

```
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
  --window-size=1200,630 --force-device-scale-factor=1 --screenshot=og.png "file://$PWD/scripts/card.html"
```

then save `og.png` as a JPEG of quality 88 over `public/og.jpg`. Its text is English on every page.

## Hosting

Serve `out/` from an origin of its own, never the PWA's: scripts of a page on the client's origin could reach the stored account key ([plan](../freesia-plan.md), section 5). Serve it at the root of that origin (the pages load their files from `/_next/`). Everything under `/_next/static/` has a content hash in its name and can be cached for a year (`Cache-Control: public, max-age=31536000, immutable`); the HTML pages can be cached too, for as long as a new version may take to appear. `public/_headers` (copied to `out/_headers`) sets this, and `frame-ancestors 'none'` with a few other security headers, on hosts that read that file, such as Cloudflare Pages and Netlify; elsewhere set the same headers in the server's configuration.

The clients' page links to the project's own copy of the web app (`WEB_APP` in `lib/links.js`), which lives on an origin of its own, apart from this site and from any message server.

## Dependencies

Only `next`, `react` and `react-dom`, pinned to exact versions. No fonts or scripts from other sites: the page uses the system's fonts and loads nothing from outside.
