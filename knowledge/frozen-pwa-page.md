# A frozen PWA page: finding the loop

## Situation

In the browser pane a click on a PWA button ends with "The page was still loading or busy", and then `screenshot`, `get_page_text` and `javascript_tool` time out (30–45 s). A hidden pane gives the same timeouts (see [pwa-browser-testing.md](pwa-browser-testing.md)), so first tell the two apart:

- Show the pane (`mcp__ccd_view__show_pane` "preview") and repeat the action. If the tools still time out right after the click, and a fresh tab of the same page works, the page is frozen: a synchronous loop, or an async loop that only awaits promises already resolved (microtasks never let the browser draw or answer).
- Look at what the action left in IndexedDB after a reload (for example, was the next step stored?). That shows where it stopped.

## Essence: the loop found on 2026-12-14

`Client.emit` walked the live `Set` of listeners. The "Make your chats anew" screen listens with `app.listen('chats-changed', () => app.render())`. `render()` runs the screen's cleanup (removes the listener) and renders it again (adds a new listener) **inside the same emit**. A `Set` iteration visits elements added during it, so the new listener ran, re-rendered and added another one, forever. Fix in `js/client.js`: iterate over `[...set]` and skip listeners no longer in the set (`test/client-events.test.js`).

Any screen that calls `app.render()` from an `app.listen` handler would hit this. Screens that redraw only a part of themselves do not.

## Solution: logs that survive the freeze

The console of a frozen tab is lost when the tab is closed. Write logs to `localStorage` instead (synchronous, shared by all tabs of the origin), capped so a loop cannot fill it:

```js
globalThis.DBG = (m) => {
  const a = JSON.parse(localStorage.getItem('dbg') || '[]');
  if (a.length < 300) { a.push(m); localStorage.setItem('dbg', JSON.stringify(a)); }
};
```

Call it from the suspect handler and from `App.show()` and `App.leave()` in `js/ui/app.js` (every screen switch). After the freeze, close the tab, open a new one with `preview_start`, and read `localStorage.getItem('dbg')`. A repeating pair like `show leak` / `leakScreen render` names the loop.

Getting the edited modules into the page (the service worker and the HTTP cache both serve old copies):

1. In the page: unregister every service worker registration and delete the `freesia-N` caches.
2. Then, with no worker in the way, `fetch(file, { cache: 'reload' })` for every edited file: this replaces the HTTP cache entry. A reload before the worker is gone goes through the worker and changes nothing.
3. Navigate again and check that the first log line appears.

Remove the logging afterwards (keep a copy of each file before adding it) and bump `VERSION` in `sw.js`.

## Pitfalls

- Reproducing needs fresh state each time. For the deleted-invite flow: create a code with the admin API, make a chat with it from the PWA, have a console account join, delete the code (`DELETE /admin/v1/invites/{id}`), then "Make a new account box" with another code.
- The Node tests of the client core passed with the same steps: the loop was in the UI layer only.

## Source

Browser check of the deleted-invite-code flow on the local stand, 2026-12-14; `js/client.js`, `js/ui/master.js`.
