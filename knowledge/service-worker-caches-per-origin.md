# Service worker caches belong to the origin, not to a registration

## Situation

Before changing `clients/freesia-pwa/sw.js`, above all its `install` or `activate` handlers, or adding another service worker registration (the PWA registers one worker per server for push, under a scope like `./push/<id>/`).

## Essence

`caches` (CacheStorage) is shared by every page and every worker of the origin. A worker registered for a narrow scope (push) runs the same `sw.js`, so its `activate` handler, "delete every `freesia-*` cache but mine", deleted the app shell cache of the version the app was still running. The app then had no shell offline. The registrations update independently: a push worker of version N+1 can activate while the app's worker is still N.

## Solution

`sw.js` knows which worker it is: `const ROOT = new URL('./', self.location.href).href; const isApp = () => self.registration.scope === ROOT;`. Only the app's worker (scope = the app root) caches the shell on `install` and deletes old caches on `activate`. Push workers do neither. `notificationclick` opens `ROOT`, not the worker's scope.

## How to verify

`test/sw.test.js` loads `sw.js` in a `vm` context with a fake CacheStorage. It runs a push worker of a new version, then the app's worker, and checks which caches remain.

## A waiting worker activates by itself

"No `skipWaiting`" does not make a new version wait for "Update": the browser activates a waiting worker as soon as no page of its scope is open (Service Worker spec, "Try Activate"), and phones close the app's windows often. Since PWA 130 `sw.js` keeps the approved version in the cache `freesia-approved` (key `version`); an active worker that is not approved serves the approved version's shell (`servingCache()`), answers `{type:'state'}` with `pending: true`, and `{type:'update'}` approves it. A first install, or an approved shell that is gone, approves the version that is there. Its own code (the push handler) still runs before the approval.

To see it in the browser pane: let a new version wait (raise `VERSION`, `registration.update()`), navigate the only tab to `about:blank` (a page of the origin, `/sw.js` included, is a client and keeps the worker waiting), come back to `/`: `registration.waiting` is gone, `freesia-approved` still holds the old number, the app shows "A new version is ready", and Settings → Update approves and reloads.

## Source

PWA audit follow-up, bug 1, 2026-12-14. The self-activation: review round 12, 2026-12-18; the author: "fix the behaviour".
