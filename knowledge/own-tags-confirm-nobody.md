# The user's own group messages confirm no contact

## Situation

Code that checks authorship tags in a group (draft "Checking Tags") and keeps the set of contacts "confirmed as members". Signs of the bug: every contact looks like a confirmed member as soon as the user writes in the group; every message the user sends carries a tag for every contact (which tells the members how many contacts the user has); the forwarding rule after a group recreation picks the wrong contacts.

## Essence

The draft says a contact is confirmed "once the client has received a message in the group with a valid tag of that contact". A tag key is known to both sides of the direct chat, so on the user's **own** message (sender is the user's `me`, self tag valid) the contact tags were written by the user's own devices, and they prove nothing about the contacts. Rule 1 judges such a message as the user's own; it must not confirm or bind anyone. A message under the user's `me` without a valid self tag is a forgery written by the contacts whose tags are valid: those contacts do know the group secret, so they may be confirmed.

Both clients had the bug, found on 2026-12-12: the Go client in `GroupView` (`clients/freesia-cli/internal/engine`), the PWA in `GroupState.check` (`clients/freesia-pwa/js/groups.js`).

## Solution

Collect T (contacts with valid tags) as usual, but add T to the confirmed set (and to the per-contact `from` history used by the forwarding rule) only when the message is not the user's own valid message:

```js
const ownValid = F === me && !!selfKey && lookupTag(auth, selfKey, F, M) === 'valid';
for (const c of ownValid ? [] : T) { this.confirmed.add(c); /* … */ }
```

## How to verify

- PWA: `node --test test/groups.test.js`, test "the user own message confirms no contact"; it fails on the old code.
- CLI: `go test ./internal/engine/`.
- `tools/interop/run.sh`: "the PWA confirms the CLI author" must pass. After the fix it failed once, because a fresh `freesia-cli send` sealed the group message before it had read the other member's `hello`; `SendText` now syncs before sealing a group message.

## Pitfalls

- After the fix a member's message written before they have read a new member's `hello` carries no tag for the newcomer, and the newcomer sees it as "author not confirmed". That is what the draft defines (tags go to confirmed contacts); the old bug hid it by tagging everyone. Tests that expect "contact" must wait until the sender lists the newcomer as a member (the PWA's `test/integration.test.js` waits for `alice.members(g)` to reach 3).

## Source

Master-key work on both clients, 2026-12-12; found by the console client agent, then checked in the PWA.
