# The client's version number

## Situation

Before the client code first goes to `main`, and whenever the PWA's update block (Settings → "Check for update") or `VERSION` in `clients/freesia-pwa/sw.js` is changed.

## Essence

The author's decisions (2026-12-12):

- The update block shows the client's version as a whole number and the protocol version next to it, as text, for example "Version 1 · protocol 1".
- The protocol version is shown only because the protocol itself carries it (the author, 2026-12-14: only if the protocol supports it). It does: the draft's "Version Negotiation" has the client state the highest version it implements in `v` of its first request and the server state its own in `hi`; both then use the lower one. In the PWA it is `PROTOCOL_VERSION` in `clients/freesia-pwa/js/wire.js` (2 since 2026-12-31), which is what the update block shows. The server's version (`hi.v`) is not shown; a server above the client's version already gives the `newer-version` warning that points to Check for update.
- The client code committed to `main` (the squashed commit of `feature/server-and-clients`) is client version 1; later versions are 2, 3 and so on (CLAUDE.md: versions are whole numbers).
- Where the numbers live (done 2026-12-20, at the author's request "the PWA should show the client version and the protocol version between the heading and the button … the CLI … and the server too, 1"):
  - PWA: `CLIENT_VERSION` in `clients/freesia-pwa/js/ui/settings.js`, shown under "App version" as two rows, "App 1" and "Protocol 1", with the number at the row's end (`.versions` in `css/app.css`). The first try, one grey line "Version 1 · protocol 1", the author found ugly ("looks ugly");
  - console client: `clientVersion` in `clients/freesia-cli/main.go`, `freesia-cli version` prints "freesia-cli 1, protocol 1";
  - server: `serverVersion` in `server/cmd/freesia/main.go`, `freesia version` prints "freesia 1, protocol 1" (the protocol's number is `gateway.Version`).
  The three are raised by hand with each release of that component; all three were 1 for the squash into `main`. The PWA is 2 since the audio player (2026-12-29, the author: "`CLIENT_VERSION` must be raised too, to 2") and 3 since replies, quotes and reactions (2026-12-31); each component has its own number: the server stays at 1, the console client is 2 since replies, quotes and reactions (2026-12-31). `VERSION` in `sw.js` says nothing about a release: a pull request with a feature raises both.
- Until then `VERSION` in `sw.js` was only a cache name raised on every change (it reached '87' on the branch by 2026-12-14); it must not be shown as the client's version.

## Source

The author: "Also add to the final plan showing the integer version of the client and the protocol in the update check block. The version committed to main will in the end be called version 1 of the client."
The author, 2026-12-14: "add to the branch's final plan showing not only the client version as text but the protocol version next to it", then "but only if the protocol supports it".
