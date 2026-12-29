# Live messages: the author's idea, deferred

## Situation

The author or someone else brings up messages that are never stored: relayed by the server between clients that are online at the same time and kept only in memory. On 2026-12-21 the author proposed it, heard the costs below and said: "understood, not now for the time being". It is not part of the protocol. Do not raise it again unprompted.

## Essence

The author's design: the server shows a contact whether you are connected; a live message goes client to client through the server as a relay, encrypted with the chat key, never written to a box; it is visible only while the client is active, kept in RAM; the send button works only when both sides have an open WebSocket.

It does not contradict the philosophy the way disappearing messages do (see [threat-model.md](threat-model.md)): it deletes nothing, it never stores, like a call.

## What a design must handle

- It needs a protocol change, small: one command "forward to the box's current live subscriptions except me, store nothing", checked with the box token like `put`, and one server frame without `seq`.
- Domain separation: records use `ad = 0x01 || box_id` with no `seq`. A live message sealed the same way could be stored by the server as a valid record. Use another marker (`0x02 || box_id`) or a key `derive(S, "live")`.
- Replay: nothing is stored, so clients cannot deduplicate; put a time and an `id` inside and drop stale ones.
- Presence by the server counts connections, including the user's own other devices, which the server must not tell apart. Presence as an encrypted live "I am here" with `me` tells clients who is online and teaches the server nothing; the server only answers how many connections a live message reached (0 means the other side left).
- Presence is a new leak to people: contacts, and in a group everyone holding the key, see when you are online.
- "Only in RAM" is not true on iOS: the app switcher snapshot of the screen is written to disk. Hide live messages on `visibilitychange`. A suspended PWA keeps its memory for an unpredictable time, so "until the chat is left or the app is hidden" is a clearer lifetime than "until the client closes".
- `here` already stops pushes while a device is connected, so live text never lands in a notification.

## Source

Conversation with the author, 2026-12-21, after the v1 release, while comparing Freesia with SimpleX. Nothing was implemented.
