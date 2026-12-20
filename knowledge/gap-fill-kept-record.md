# A record kept aside during a gap fill is processed even if it was deleted

## Situation

A client receives record n through a subscription while its cursor is below n - 1 (draft "Receiving", the gap bullet), keeps n aside and reads the gap with `get`. Before that `get`, the box owner deletes records up to n or beyond (`del` with `upto`). The `get` ends with `more: false` and a `head` at or above n, and holds no record n.

## Essence

The author reads the draft as already requiring this and sees no conflict (2026-12-12): the gap bullet says the client "processes them first", that is, the missing records and then the kept one, so **the kept record is always processed**. Do not propose a draft change for it. An implementation that applies the bullet "an `end` with `more` false raises the cursor to its `head`" before handling the kept record, and then ignores the kept record as "already received", is wrong; the Go console client did exactly that until 2026-12-12.

A `head` below n is impossible for an honest server in the same generation (the head never decreases); clients process the kept record in that case as well.

## Solution

- PWA, `clients/freesia-pwa/js/box.js`: `_fillGap` does not raise the cursor to the head; `_deliverLiveInner` processes the kept records above the cursor afterwards. When the gap could not be read (the connection was lost), the missing records are not deleted: the kept one stays in `box.aside`, and `_syncOnce` merges it into the answer of the next `get`.
- CLI, `clients/freesia-cli/internal/engine/engine.go`: `handleGet` takes the box's kept records and merges those up to the response's last record (or up to `head` once `more` is false) into the response, in order of `seq`, before raising the cursor.

## How to verify

- PWA: `node --test test/box.test.js`, test "a kept record deleted before the gap is read is still processed".
- CLI: `go test -run TestGapFill ./internal/engine/`; the last case fails on the old code with `after the kept record was deleted: [... "Alice: five"]`.

## Source

The author's answers, 2026-12-12: "I would choose 1" (process the record) and "I see no conflict, the record must be shown anyway" (no draft change).
