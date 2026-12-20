# Making commit-versus-event races deterministic in server tests

## Situation

A server test must show what happens when a module's event (`platform.Bus`) arrives late, for example a new record's event arriving after a `get` with `live` has already answered `end`. Running the race many times rarely hits the window.

## Essence

`platform.Bus` runs handlers in the order they subscribed. A handler that the test subscribes before the module under test (gateway) runs first, so if it blocks, the event reaches the module only when the test lets it go.

## Solution

In the test's setup, subscribe a handler to the event before constructing the gateway; let it wait on a channel the test controls for the one event it wants to delay. Commit the record, do the request whose answer must not include the record twice, then release the channel and check what the client received.

## Source

`TestNothingAtOrBelowHeadAfterEnd` in `server/internal/e2e/e2e_test.go` (server refactoring, 2026-12-12).

## Related: a database outage and a lost COMMIT in e2e tests

`server/internal/e2e/outage_test.go` puts a test-controlled TCP proxy (`dbProxy`) between the pgx pool and PostgreSQL. Closing the proxy makes the database unreachable; reopening it brings it back. A proxy that closes the pgx side right after forwarding the bytes `commit\x00` reproduces a lost COMMIT deterministically; closing after a sleep lets the answer through. pgx facts behind `server/internal/platform/outage.go`: `pgconn.SafeToRetry(err)` means the statement was never sent; a broken connection inside a transaction before COMMIT is safe to retry (PostgreSQL rolls the transaction back), at COMMIT the outcome is unknown; `*pgconn.ConnectError` cannot be built with an inner error outside pgconn, so classification tests use a type with a `SafeToRetry() bool` method.

Running `tools/interop/run.sh`, the CLI integration tests and the PWA integration tests back to back against one `scripts/dev.sh` server can use up its per-IP limits (HTTP 429, "the server cannot be reached"): run the PWA first or wait about a minute.
