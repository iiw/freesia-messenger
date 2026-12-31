# Histories of deleted chats that an older client kept without a message type

## Situation

When a client learns a new message type (replies, quotes and reactions in protocol version 2) and holds histories of deleted chats that its older version made without it; before writing this for the PWA (`js/archives.js`, plan section 7).

## Essence

The missing messages are still among the chat's records, so making the history again looks right, and it lost data in the console client's first version of it (2026-12-31, a blocker found in review). The view of a chat depends on today's state, not on that of the day the history was made:

- without the chat's entry in the account (an older blob restored, the offer after signing in not answered yet) a group's messages cannot be read at all: the new history was empty, and the old one with its files was deleted;
- a contact hidden or replaced since then no longer confirms anybody: a `forgery` warning disappeared from the history;
- a file that could not be read at that moment was left out, then deleted with the old history.

## Solution

Add, do not make again (`renewArchive` in `clients/freesia-cli/internal/engine/deleted.go`): read the kept history, insert only the missing messages by `seq`, carry every file over as it is, whatever its hash. Leave it alone without the chat's entry or when it cannot be read. Store the new number together with the old one in one write (`ChatState.Renewed`); deleting the old history is a step of its own that any later run can finish.

## How to verify

`TestOldArchive…` in `deleted_test.go`: each write fails once, the program ends there, and the next run must end in one whole history. Start from an old history that differs from what today's state would give (another name, a warning), or the test cannot tell adding from making again.

## Source

Version 2 of the console client, 2026-12-31.
