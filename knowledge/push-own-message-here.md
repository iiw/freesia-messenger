# A push for one's own message: `here` was never sent on the open connection

## Situation

A device gets "New message" for a message the user just sent, or any push while the app is open and visible (author's iPhone, Home Screen app, test stand, 2026-12-12). The server skips only endpoints named in `here` by a connection still open (draft "Push Notifications" → "Server"), so the open connection did not send `here`.

## Essence

Up to PWA `VERSION` 15, `js/push.js` sent `here` only at the moment a connection turned `open`, and only if at that moment the app was visible, notifications were allowed and the server's subscription already existed. A connection that became eligible later never sent it. Four paths, all reproduced in `clients/freesia-pwa/test/push.test.js`:

1. Going to the background drops the connections (`client.pause()`), and they reconnect at once (backoff 0.5–1 s), still in the background, without `here`. Back on screen, that connection stays open without `here`.
2. Notifications turned on (Settings) while a connection is open.
3. Push started after sign-in or account creation, when the connection is already open (the `open` event was missed).
4. The first chat on a server made while connected: no subscription at `open` time.

Also, `client.here()` went through `BoxManager._request`, which queues a request for the next connection and resends it after a loss, so a lost `here` could land on a background connection and silence the pushes the user needs.

Server side was checked by reading (`gateway.setOnline`/`forget`/`isOnline`, `push.pushRecord` evaluating `online(endpoint)` in the worker): correct. There is no server test that a push is skipped for an online endpoint, because `push.Service` has no hook to replace its HTTP client and its dialer refuses non-public addresses.

## Solution

`js/push.js` keeps `{here}` per open connection (`conns`, replaced on every `open` status) and calls `_here(server)` whenever eligibility can change: on `open` (after `sync()`), on `visibilitychange` to visible, and at the end of every `_sync()`. `_here` sends once per connection. `BoxManager.here()` sends only on the connection open now: never queued, never resent.

## How to verify

`node --test test/push.test.js` (stubs `document`, `window`, `Notification`, `navigator.serviceWorker` for Node; `FakeServer` takes `vapid`). The fake `navigator.serviceWorker` must be an `EventTarget` (`Object.assign(new EventTarget(), {...})`): `js/push.js` listens for the worker's `push-renewed` message, and a plain object without `addEventListener` made the whole suite hang without an error (2026-12-14); run the suite with `--test-timeout=60000` so a hang shows as a failure. On a phone: open the app, switch away for a few seconds and back, send a message: no notification.

## Pitfalls

- `Push.supported()` checks `'Notification' in window`: a Node stub of `window` must carry `Notification`, or `start()` does nothing and every test times out.
- The draft allows `here` later than right after `hi` ("after a connection is accepted while the user can see new messages arrive"; at most once per connection, never first), so this needed no draft change.

## Source

Bug report from the author's iPhone, 2026-12-12; fix in `js/push.js`, `js/box.js`, `js/client.js`.
