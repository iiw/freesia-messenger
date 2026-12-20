| File | Purpose |
|---|---|
| [wi.py](wi.py) | Runs JavaScript in a page of the iOS Simulator through its Web Inspector socket: `wi.py list`, `wi.py eval EXPR`, `wi.py console [seconds]` |
| [net.sh](net.sh) | `net.sh off` cuts the PWA's connections (each dials a closed port), `net.sh on` restores them |
| [paste.sh](paste.sh) | Puts a key from a file into the "Paste key" field of Add contact, as a paste would |
| [toasts.sh](toasts.sh) | `toasts.sh arm` records every toast and every client `warning`/`error` event; `toasts.sh read` prints them |

# Driving the PWA's page in the iOS Simulator from the shell

## Situation

You check the PWA in the iOS Simulator and need more than taps can show:
- what the core did (a stored record, `joinArgs`, a chat's state);
- a toast that a second toast hides at once;
- the app's connections cut without stopping the server for other clients;
- a long key entered without typing it key by key.

Safari's Web Inspector would do it, but it is a GUI that Claude cannot drive.

## Essence

The simulator exposes the Web Inspector protocol on a Unix socket (`webinspectord_sim.socket`, found with `lsof -U`, or `simctl getenv <udid> RWI_LISTEN_SOCKET`). `wi.py` speaks it: binary plists that carry `Runtime.evaluate`. It works for a page in Safari and for a Home Screen app.
- `WI_MATCH` (default `localhost:9444`) picks the page by part of its URL.
- `WI_N` picks one of several pages that match. The Home Screen app and a Safari tab of the same origin both match.

An expression may `await`. Its result is printed as JSON, and an error as `{'e': …}`. The PWA's state is reachable through:

```js
const {running} = await import('/js/ui/main.js');
const c = running.app.client;   // c.listChats(), c.status(), c.offline()
await c.db.chatAll();           // stored records (the storage field is `db`, not `storage`)
running.app.current?.name;      // the screen shown
```

## Solution

1. `attach` the simulator and open the app. Then check: `python3 wi.py eval "(async()=>(await caches.keys()).join(','))()"` shows `freesia-<VERSION>` of the running code. Fetching `/sw.js` shows only what the server has.
2. To watch an action: `./toasts.sh arm`, do the action with real taps, wait, then `./toasts.sh read`. A reload (Update, restart) drops the recorder: arm it again.
3. To test "offline": `./net.sh off`. `c.offline()` becomes true while other clients of the stand stay connected. `./net.sh on` reconnects, which also resumes pending work (`chats.resume()`).
4. To enter a key: `./paste.sh FILE`, then tap Add **once**. The script drops the field's focus. With the field still focused, the first tap on Add only blurs it and does nothing, which looks like a dead button.

Keys for tests come from the console client on the stand. For example, `contact new`, then `delete N --yes` gives a key whose box is gone. A key on a server that does not answer can be written by hand: `{"freesia":1,"kind":"chat","server":"wss://localhost:9/x","secret":<32 random bytes, base64url>}`.

## How to verify

`python3 wi.py list` prints the pages. `toasts.sh read` after an action prints `[kind, second, variant or code, text or cause, retried]` rows.

## Checking IndexedDB in Safari

`clients/freesia-pwa/test/browser.html` checks IDBStorage and the core in a real browser. Serve the repository root on a free local port (`python3 -I -m http.server 8091 --bind 127.0.0.1`), then open `http://localhost:8091/clients/freesia-pwa/test/browser.html` in the simulator with the simulator tool's `open_url`. Read the result from a screenshot: the page title is PASS or FAIL, and the last line counts the checks. `wi.py eval` with `WI_MATCH=localhost:8091` printed nothing for that Safari tab (2026-12-18, cause unknown). The same page in the built-in browser pane runs Chrome's IndexedDB.

To check a database upgrade on the stand, put data in first on the old version, update through Settings, then compare with `indexedDB.open('freesia')` (its `version` and the `messages` store's `indexNames`). Open the database without a version only: with one, a mistyped name creates an empty database.

## Pitfalls

- Send simulator taps one per call, each after a screenshot. A tap sent right after one that changes the screen lands on the old layout.
- `text` types key by key. Pressing Return within a few seconds submits a field that is still empty: the chat was created with no name.
- Two toasts in a row: the second replaces the first on screen. Only the recorder shows both.
- `wi.py eval` takes the first page whose URL holds `WI_MATCH`. With several Safari tabs of one site open (`wi.py list` shows them) that can be a tab in the background, where `requestAnimationFrame` never fires: an expression that awaits a frame prints `timeout` after a minute. Open the page with a query of its own (`http://localhost:8098/en/?s2`) and match on it (`WI_MATCH='en/?s2'`).
- This Mac's zsh has no `timeout` command ("command not found: timeout"): run `wi.py` plainly, it gives up by itself.

## Source

Built in the iOS checks of PWA 127 (scratchpad `r13/ios/`). Saved here on 2026-12-18 after the check of PWA 134 in the simulator. That check found that a key on a server that does not answer said `queued` and was then dropped unseen (fixed in 135).
