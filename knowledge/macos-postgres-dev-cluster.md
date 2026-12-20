# A throwaway PostgreSQL cluster on macOS

## Situation

Starting a temporary PostgreSQL (`initdb` plus `pg_ctl`) from a script or the Bash tool on macOS, as `server/scripts/dev.sh` does, or for the server's e2e tests. Errors seen:

- `initdb: error: invalid locale settings; check LANG and LC_* environment variables`;
- `pg_ctl`: `FATAL: postmaster became multithreaded during startup` with a hint about `LC_ALL`;
- the server fails to create its Unix socket because the path in a `mktemp -d` directory under `/private/tmp/...` is longer than 103 bytes.

## Solution

```sh
export LC_ALL=C                       # before both initdb and pg_ctl
initdb -D "$DIR/pg" -U freesia --auth=trust -E UTF8 --locale=C
pg_ctl -D "$DIR/pg" -l "$DIR/pg.log" \
  -o "-p $PORT -c unix_socket_directories='' -c listen_addresses=127.0.0.1 -c fsync=off" start
```

- `LC_ALL=C` must be exported in the environment of `pg_ctl` too, not only passed to `initdb`.
- Disable Unix sockets (`unix_socket_directories=''`) and connect over TCP on 127.0.0.1; this avoids the socket path limit.
- `fsync=off` is fine for a throwaway cluster and makes tests faster.
- macOS has no `timeout` command; use `curl -m` for HTTP probes, or a loop with a counter.

## How to verify

`server/scripts/dev.sh` prints `FREESIA_SERVER=...` and the e2e tests pass with `FREESIA_TEST_DATABASE_URL=postgres://freesia@127.0.0.1:<port>/freesia_test?sslmode=disable`.

## Source

Server implementation, 2026-12-11, PostgreSQL 17 from Homebrew.
