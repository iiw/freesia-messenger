# Running dev.sh in a container where you are root

## Situation

A cloud session or a container runs everything as root, and `server/scripts/dev.sh` is needed for the integration tests or `tools/interop/run.sh`. `initdb` refuses: "cannot be run as root".

## Solution

Run a copy of `server/` as `nobody`. The module cache under `/root` is not readable for it, so it needs a copy as well (about 22 MB):

```sh
D=/tmp/devsrv; mkdir -p $D
cp -r server $D/; cp -r "$(go env GOMODCACHE)" $D/mod; chown -R nobody $D
setpriv --reuid=65534 --regid=65534 --clear-groups env HOME=$D TMPDIR=$D PATH=$PATH \
  GOCACHE=$D/gocache GOMODCACHE=$D/mod PG_BIN=/usr/lib/postgresql/16/bin \
  sh $D/server/scripts/dev.sh --env $D/env      # stays in the foreground
```

Then `set -a; . /tmp/devsrv/env; set +a` and run the tests as usual, as root.

## How to verify

`$D/env` appears after about half a minute and holds `FREESIA_SERVER=ws://127.0.0.1:…`. Without the copy of the module cache the log ends with `could not create module cache: … permission denied`. `go test ./internal/integration` without the variables prints `ok` because it skips: look for `--- SKIP` with `-v`.

## Source

Version 2 of the console client, 2026-12-31.
