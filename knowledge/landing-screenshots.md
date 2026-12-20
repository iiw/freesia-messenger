# Screenshots of the PWA and a console session for the landing page

## Situation

The landing page (`landing/public/shots/`, `landing/lib/terminal.js`) needs new pictures of the PWA or a new console transcript: the interface changed, a new screen is shown, or the copy needs another example. Not for testing the PWA (see [pwa-browser-testing.md](pwa-browser-testing.md)).

## Solution

1. A throwaway server: `sh server/scripts/dev.sh --env <scratch>/dev.env` in the background. The env file it writes holds `FREESIA_SERVER` and `FREESIA_INVITE`; one invite serves any number of accounts.
2. The PWA (launch config `freesia-pwa`, port 8090) on a clean origin of its own: `http://demo.localhost:8090` (any `*.localhost` name is a new origin with empty storage). A second account, for the "Save your key" screen, takes another one (`demo2.localhost`).
3. The other people are console clients with their own homes: `freesia-cli --home <scratch>/sam create --server "$FREESIA_SERVER" --invite "$FREESIA_INVITE" --name Sam`, `contact new --title Anna > k.txt`, `send`, `file send`. Feed a key to the PWA from the page instead of a camera: `const { running } = await import('/js/ui/main.js'); const c = running.app.client; await c.chats.addContact({ keyText, title: 'Sam', via: 'scan' })` (`via: 'scan'` shows "Key exchanged in person.").
4. A group shows each member under the name that member announced, plus "(contact title)" when it differs. Set the console account's name (`freesia-cli name Sam`) before it joins, or the group reads "Mia (Sam)". A rename leaves an event line in the feed: recreate the group rather than rename it. Address a group by its id prefix, not its title, when two chats share the title.
5. Avatars are drawn from the chat key (direct chats) or the member id (groups), so a name cannot choose its face; if a face does not fit the name, change the name, not the key.
6. Shoot in the browser pane: `resize_window` 390×844 with `colorScheme` light or dark, wait about 2 s after any theme switch or screen change (a shot taken sooner catches the fade), then `computer zoom region [0,0,780,1688] scale 1`. The tool saves a 780×1688 PNG under the session's `tool-results/`; copy it out by the path it prints.
7. To WebP at 540 px wide (2× of the 270 px it is shown at) with PIL (`features.check('webp')` is true on this Mac): `im.resize((540, round(h*540/w)), Image.LANCZOS).save(p, 'WEBP', quality=80, method=6)`. A phone screen is 18 to 30 KB; text stays sharp. The page loads only its theme's pictures (`<picture>` with a `prefers-color-scheme: dark` source) and those lazily.
8. The console transcript is copied from real output; only the server address and invite become `"$SERVER"` and `"$INVITE"`. Keep stderr lines (the warnings) in it: they show what the client tells the user.

## Pitfalls

- Two screenshots are used twice: the hero shows `list` in the reader's theme with `direct` in the other theme behind it, and `landing/scripts/card.html` draws the link preview picture `public/og.jpg` from `list-light.webp` and `direct-dark.webp`. After replacing either, make the card again (`landing/README.md`, "The link's picture").
- A screenshot keeps the app's bugs: the chat-code shot showed a warning without padding until 2026-12-20. After a fix in a screen the landing shows (`key`, `qr`, `direct`, `group`, `list`), take its pictures again. A shot needs no other person: a new account and "Add contact" → a title → "Create chat" → "Show code" give the `qr` screen; switch `colorScheme` while the dialog is open (it closes after 60 s) to get both themes from one code.
- `history.back()` from page JavaScript left the PWA stuck between two screens; press its own Back button (find "Back", click the ref) or reload `/`.
- The browser pane allows a limited number of tabs: reuse an old tab rather than open one.
- Messages from the console appear in the PWA as unread; open the chat once and go back so the list shows only the counts you want.

## Source

Landing page rework, 2026-12-19: the author asked for PWA screenshots and console examples ("PWA screenshots and examples of console commands need to be added").
