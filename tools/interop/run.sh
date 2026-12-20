#!/bin/sh
# Checks that the Go console client and the PWA's protocol core work with
# each other through a real server. Needs Go and Node 22 or later.
#
#   server/scripts/dev.sh --env /tmp/freesia.env &      # in another shell
#   set -a; . /tmp/freesia.env; set +a
#   tools/interop/run.sh
set -eu
: "${FREESIA_SERVER:?set FREESIA_SERVER and FREESIA_INVITE, for example from server/scripts/dev.sh}"
: "${FREESIA_INVITE:?}"
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
go -C "$ROOT/clients/freesia-cli" build -o "$WORK/freesia-cli" .
FREESIA_CLI="$WORK/freesia-cli" WORK="$WORK" node "$ROOT/tools/interop/interop.mjs"
