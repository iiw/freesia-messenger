# Freesia PWA

The browser client of Freesia: plain HTML, CSS and JavaScript modules, no build step and no third-party code except the vendored `libsodium-wrappers`, Oat and Phosphor icons. The decisions behind it are in [freesia-plan.md](../../freesia-plan.md), section 5; the protocol is [the draft](../../spec/draft-buzanov-freesia.md).

## Deploying

Copy this folder, as it is, to static hosting on an origin of its own: not the message server's, and not a site that runs other scripts (plan 5.7). Any static server works. The hosting must:

- serve HTTPS (service workers, the camera and the clipboard need a secure context);
- send `.mjs` and `.js` as `text/javascript` and `.webmanifest` as `application/manifest+json`;
- preferably send `Content-Security-Policy: frame-ancestors 'none'` as a header: the rest of the policy is in `index.html`, but browsers ignore `frame-ancestors` in a `<meta>` tag.

After changing any file, raise `VERSION` in `sw.js`: that is how installed copies learn about an update. They install it when the user taps "Update" in Settings.

Copy `sw.js` last, or switch from the old folder to the new one at once: an installed copy that sees the new `sw.js` caches every file it lists, and a file not copied yet would be cached as the old one. Behind a CDN, purge its cache before copying `sw.js`, since the worker bypasses only the browser's own cache. A version that does not start can still be replaced: its screen "Freesia could not start." offers "Update" (from version 143 on), so deploy a fixed version with a higher `VERSION`.

To go back to older files, deploy them with a `VERSION` higher than any deployed before. Do not go back below a version that raised `DB_VERSION` in `js/db.js` (version 138 raised it to 4): the older files cannot open the database the newer ones upgraded. From version 140 on, the app then shows "Update" and waits for a newer version; older ones only say that Freesia could not start.

## Layout

| Path | Contents |
|---|---|
| `index.html` | The page: Content Security Policy, styles, the entry module |
| `sw.js` | Service worker: the offline cache of every file (`SHELL`), updates on request, notifications for pushes |
| `manifest.webmanifest`, `icons/` | Installation |
| `css/app.css` | Freesia's styles on top of Oat, logical properties only |
| `js/` | The protocol core (`client.js` is its facade; see [js/README.md](js/README.md)) |
| `js/ui/` | Screens: `main.js` starts the app, `app.js` is the shell and back stack, one file per group of screens |
| `js/push.js` | Web Push: one service worker registration per server, `push` and `here` |
| `js/opfs.js`, `js/opfs-worker.js` | File storage in the origin private file system, through a worker |
| `js/qr/` | Our own QR encoder and decoder |
| `js/i18n.js`, `locales/` | Interface languages: the key is the English string |
| `vendor/` | `libsodium-wrappers`, Oat and the Phosphor icon sprite, each with its license and a README of local changes |
| `test/` | Tests run with Node |

Files download by themselves while the app is open: Settings → Storage → "Download files automatically" is on unless the user turns it off on this device. One file at a time, newest first, the history included; files removed with "Free space taken by files" in a chat, and files found missing or damaged, come back only with a tap on the file's round download tile, or with "Download all files" in the chat's menu, which fetches every file of that chat not on this device. A full device stops the automatic downloads until the app is opened again. The queue is `js/autodownload.js`; the page turns it off while it is hidden (`js/ui/main.js`).

Everything that comes from the network or another person (messages, names, titles, file names) goes into the page through `textContent` only: `js/ui/dom.js` builds elements without parsing markup. Such text gets `dir="auto"`, and a name inside a translated phrase is wrapped in Unicode isolates (`isolate()` in `js/ui/dom.js`), so that it keeps its own direction and does not reorder the phrase. Received files are shown only through `<img>`, `<video>` and `<audio>` with blob URLs, after their type is recognised from their first bytes, and otherwise only saved or shared.

The look is Oat's with Freesia's own colours, shapes and screens' rules in `css/app.css` (`@layer app`): a green accent from the logo, light green bubbles for the user's own messages, at least 4.5:1 contrast for every text in the light and the dark theme. In a chat, messages of one sender less than five minutes apart form a run, and a separator names each day ("Today", "Yesterday", a weekday, a date). The bar at the top and the message field at the bottom are translucent and reach the screen edges, clear of the notch and the home indicator. On a phone the chat menu opens as a sheet from the bottom, the actions that delete or leave last and in red.

Buttons in a chat are icons from the vendored Phosphor sprite: Attach (paperclip) and Send (a paper plane, dimmed but never disabled while the field is empty, since the iOS keyboard fix needs its press). A file shows a round tile that downloads it, a progress ring with "12 MB of 95.4 MB" while it downloads or uploads, and small Save and Share icons once it is on the device; a picture or video shows itself instead, and Save and Share are in the full-screen viewer. An audio file has the browser's own player under its name. The user's own messages carry their state after the time (a clock while sending, a check once stored, a warning with Discard when refused). The feed stays at its end while the user is there; away from it, a round "↓" button counts new messages, and the chat is marked read only on reaching the end. New messages come in with a short animation, which goes when the system asks for less motion.

The address-book button in the chat list's bar opens Contacts: every direct chat by name in the order of the interface language, hidden and deleted ones marked, with "Add contact" on top and a search by name. A tap opens the chat; a hidden one opens read only and comes back when its key is added again. "Rename contact" in a direct chat's menu changes the name the user gave the contact: it is kept in the account and reaches the user's other devices, never the other person.

Every action answers at once and calmly. A pressed button shrinks a little and a pressed row of a list darkens, also on an iPhone; a button whose action takes a moment shows a spinner in place of its label and ignores a second tap, so nothing is created or sent twice; Copy and Save say "Copied." or "Saved." on the button itself. Screens slide in from the side (the other way for Back, mirrored for right-to-left languages), and a chat appears with its messages already in place; Back returns to where the list was scrolled. Dialogs fade out and the chat menu slides down. In the chat list a row that moves glides to its place and a new unread count pops. A message opened from a search flashes once. "Connecting…" shows only when a connection has been gone for almost a second. When the system asks for less motion, nothing slides, fades or bounces: screens and dialogs change at once and the search highlight stays still for two seconds; spinners keep turning, slower.

## Testing

```sh
cd clients/freesia-pwa
node --test 'test/*.test.js'
```

The tests cover the core against the test vectors and a fake server, the QR code, the translations and the list of cached files. Integration tests run against a real server when `FREESIA_SERVER` and `FREESIA_INVITE` are set; `server/scripts/dev.sh` starts one and prints both:

```sh
server/scripts/dev.sh --env /tmp/freesia.env
```

To try the interface, serve the folder on `localhost` (a secure context without TLS), for example `python3 -m http.server 8090 --bind 127.0.0.1`, and create an account with the address and the invite code that `dev.sh` printed. A second user needs a second origin, such as `http://127.0.0.1:8090` next to `http://localhost:8090`.

## Translations

Each file in `locales/` maps English strings to their translations; strings with a number map to objects keyed by plural category. `test/i18n.test.js` fails on a missing, outdated or mismatched string, so a new string in the code needs a translation in every language.
