# How fast a full scan search is, and when an index would pay

## Situation

Before changing how a client searches messages (`Chats.search` in `clients/freesia-pwa/js/chats.js`, `Engine.Search` in `clients/freesia-cli/internal/engine/history.go`), or when someone proposes a search index (trigrams, full-text) for a client.

## Essence

Both clients search by reading every message on the device and testing `toLocaleLowerCase().includes(query)` (plan 5.3: search runs on the device only). Measured on 2026-12-14 in the built-in browser pane (Chromium, Apple silicon Mac), a throwaway IndexedDB with 100 000 text messages of about 60 characters in 20 chats:

| Read | Matches | Time |
|---|---|---|
| `openCursor()` over the store, one message a step | 50 000 | 387 ms |
| `openCursor()` | 0 | 370 ms |
| `getAll()`, then a loop | 50 000 | 175 ms |
| `getAll()` | 0 | 179 ms |

The time is the reading, not the matching: it hardly depends on the number of matches. 3 000 messages (the author's test chat) take about 10 ms. Safari on an iPhone was not measured; expect it to be a few times slower.

The console client keeps every message in memory, so its scan costs little; an index there would not pay.

## Trigram index: what it would cost

- In IndexedDB the simplest form is a `multiEntry` index over a field holding the message's distinct trigrams (`createIndex('tri', 'tri', { multiEntry: true })`): the browser keeps it up to date, and a record and its index entries go together. A query takes the rarest of its trigrams (`count()` per trigram), reads those keys, and checks each message with `includes`.
- Size: about one index entry per character of text, each holding the trigram and the primary key `[chatId, seq]`, so several times the size of the text itself. On iPhone, Safari limits how much a site may store.
- Queries of one or two characters still need the scan.
- An index does not fix the order or the count of the results: those come from sorting every match. Before 2026-12-14 the PWA stopped at the first 200 matches in storage order (`[chatId, seq]`), so it showed the oldest messages of one chat and counted 200 when 3 000 matched.

## Decision

No trigram index for now (the author, 2026-12-14: «то есть поиск сейчас и так быстро работает без триграм? тогда надо починить 1 вариант»). The search still checks every text, but since PWA 138 it reads them from index keys, not whole messages (the author, 2026-12-18, on whole-history reads: «не только этот но и другие которые могут быть связаны с прочтением всей истории по всем чатам за раз»). The PWA.s search keeps the full scan, sorts every match newest first, returns the true count and 200 at a time (`after` goes on past the last message shown); the measurement says the scan is fast enough up to tens of thousands of messages. Cheaper steps come first: read in `getAll()` batches instead of a cursor (about twice as fast). Measure on an iPhone with a large chat ([bulk-messages](bulk-messages/README.md)) before adding an index.

## How to repeat the measurement

Start the `freesia-pwa` preview (`.claude/launch.json`), open `http://localhost:8090/` in the built-in browser pane, and in the page create a database of a different name (for example `search-bench-tmp`) with a `messages` store keyed `['chatId', 'seq']`. Fill it in transactions of 10 000 `put`s, time a cursor scan and a `getAll()`, then `indexedDB.deleteDatabase` it. Never touch the app's own database.

## Pictures make a scan heavy, not messages

A picture message holds its thumbnail twice (`json` and `file.thumb`, up to about 44 KB of base64 each), so a scan of a chat's history reads about 80 KB per picture. In Chrome on a Mac (2026-12-18), `getAll()` over one chat of 2 000 such messages took 240–290 ms and about 160 MB of strings each time. An IndexedDB index on `['chatId', 'type']` found its one `invite` in 0.3 ms. The page was a scratch HTML file served on `127.0.0.1` with its own database `bench`, deleted afterwards. Whatever runs on every showing of a screen must not read whole histories: review 16 found the chat list's `pendingInvitations()` doing so (`msgAll` of every direct chat).

Since PWA 138 (database version 4) search reads texts and file names from the keys of the indexes `byText` `[chatId, text]` and `byFileName` `[chatId, file.name]` with `openKeyCursor`, which reads no message, and then only the messages that match. The cost of the scan now grows with the text, not with the pictures. The indexes hold every text a second time.

## Source

The author's question «можно ли строить индекс для поиска по триграммам прямо в обоих клиентах?», after search showed only 200 results, 2026-12-14.
