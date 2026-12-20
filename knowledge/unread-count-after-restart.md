# Unread counts: what was wrong and how to reproduce it

## Situation

Messages that came while the PWA was closed showed no unread count in the chat list (author, Safari web app on a Mac, 2026-12-15). Counts worked only for messages that arrived while connected, so tests with the app open showed nothing wrong.

## Essence

- Until version 101 `js/chats.js` counted a message only if `rt.box.synced`, which is false on every new connection until the catch-up read ends. Everything read while catching up was skipped. The rule was meant to keep the history on a new device from counting as unread.
- "Caught up on this connection" and "read once on this device" are different things. The second one is `caughtUp` in the chat's record, kept across restarts.
- Read state is local: the protocol has none. An own message from another device (not in this device's send queue) clears the count.

- Until version 122 a record that IndexedDB stored while reporting a failure was dropped as a duplicate on the next try: the message was in the feed, but not in the count, and no `message` event came. `rt.unsure` in `js/chats.js` now makes such a record be processed again and written over. Test: `test/not-stored.test.js`, "a message stored although the storage reported a failure…".
- Hypothesis, not proven: this is why a group showed 1 after two messages on the author's iPhone (2026-12-16, version 121; the first message came while the phone was locked, and the author had not opened the group). The same sequence in the core tests, with and without a restart, counts right.

## Settled: no syncing of read positions

The author asked whether the server could keep a timestamp of the last message read, and after the options (plaintext on the server: against the draft; an encrypted `read` number in the blob's chat entry: allowed, at a cost) decided on 2026-12-15: "we keep the current implementation: different clients show their unread counts separately, without syncing on the server". Recorded in `freesia-plan.md`, section 9. Do not propose it again.

## How to reproduce and verify

`test/e2e.test.js`, "messages that came while the app was closed or offline count as unread…": a client goes offline (`gatedWebSocket`: `gate.down = true; client.pause()`), the other side sends, the client returns; then `close()` and a new client on the same `storage` and `files_`.

## Pitfalls

- The first answer to the report was wrong: it called the behaviour intended (a chat open on screen marks its messages read) from reading `js/ui/feed.js` alone. The line that raises the count was not read, and no test was run. Before calling a report intended behaviour, reproduce it.
- A Safari web app keeps its process (the dot in the Dock) after its window is closed, but `lsof -nP -iTCP:<port>` showed no connection, and the author's recording shows the page loading anew at the chat list.
- For a check by hand, the client must already run the new version before the messages are sent: an old version takes them in without counting, and the new one cannot tell afterwards.

## Source

The author's report and recording, 2026-12-15; PWA version 101. The author confirmed the fix in the Safari web app the same day: the count showed 8 after eight messages sent while its window was closed.
