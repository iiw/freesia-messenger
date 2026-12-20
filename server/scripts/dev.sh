#!/bin/sh
# Starts a throwaway Freesia server for development and client tests:
# a temporary PostgreSQL cluster, the server with TLS off on a free
# loopback port, push off, and one invite code. Prints
#
#   FREESIA_SERVER=ws://127.0.0.1:<port>/<secret path>
#   FREESIA_INVITE=<code>
#   FREESIA_ADMIN_URL=http://127.0.0.1:<port>
#   FREESIA_ADMIN_TOKEN=<token>
#
# (also written to the file given with --env FILE), then stays in the
# foreground until it is interrupted, and removes everything on exit.
# Needs Go and the PostgreSQL server binaries (initdb, pg_ctl); set
# PG_BIN if they are not on PATH.
set -eu
# PostgreSQL refuses to start on macOS without a valid locale.
export LC_ALL=C

ENV_FILE=""
if [ "${1:-}" = "--env" ]; then ENV_FILE="$2"; fi

HERE=$(cd "$(dirname "$0")/.." && pwd)
PG_BIN=${PG_BIN:-$(dirname "$(command -v initdb || command -v pg_ctl || echo /usr/lib/postgresql/bin/initdb)")}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/freesia-dev.XXXXXX")

free_port() {
	python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}
rand() { python3 -c 'import secrets; print(secrets.token_urlsafe('"$1"'))'; }

PGPORT=$(free_port)
PORT=$(free_port)
ADMIN_PORT=$(free_port)
SERVER_PID=""

cleanup() {
	[ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
	"$PG_BIN/pg_ctl" -D "$WORK/pg" -m immediate stop >/dev/null 2>&1 || true
	rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

"$PG_BIN/initdb" -D "$WORK/pg" -U freesia --auth=trust -E UTF8 --locale=C >/dev/null
"$PG_BIN/pg_ctl" -D "$WORK/pg" -l "$WORK/pg.log" -o "-p $PGPORT -c unix_socket_directories='' -c listen_addresses=127.0.0.1 -c fsync=off" start >/dev/null
"$PG_BIN/psql" -h 127.0.0.1 -p "$PGPORT" -U freesia -d postgres -qc "CREATE DATABASE freesia" >/dev/null

(cd "$HERE" && go build -o "$WORK/freesia" ./cmd/freesia)

SECRET_PATH="/$(rand 18)"
TOKEN=$(rand 32)
export FREESIA_DATABASE_URL="postgres://freesia@127.0.0.1:$PGPORT/freesia?sslmode=disable"
export FREESIA_SECRET_PATH="$SECRET_PATH"
export FREESIA_TLS=off
export FREESIA_LISTEN="127.0.0.1:$PORT"
export FREESIA_PUSH="${FREESIA_PUSH:-off}"
export FREESIA_ADMIN_LISTEN="127.0.0.1:$ADMIN_PORT"
export FREESIA_ADMIN_TOKEN="$TOKEN"
# Client test runs open many connections from one address: without
# higher limits a second run within a minute gets HTTP 429. Each can
# still be set from outside, for example to test the limits themselves.
export FREESIA_LIMIT_CONNECTIONS_PER_MINUTE="${FREESIA_LIMIT_CONNECTIONS_PER_MINUTE:-6000}"
export FREESIA_LIMIT_CONNECTIONS_BURST="${FREESIA_LIMIT_CONNECTIONS_BURST:-3000}"
export FREESIA_LIMIT_FAILURES_PER_MINUTE="${FREESIA_LIMIT_FAILURES_PER_MINUTE:-1000}"
export FREESIA_LIMIT_FAILURES_BURST="${FREESIA_LIMIT_FAILURES_BURST:-2000}"
"$WORK/freesia" serve 2>"$WORK/server.log" &
SERVER_PID=$!

i=0
until "$WORK/freesia" stats >/dev/null 2>&1; do
	i=$((i + 1))
	if [ $i -gt 100 ] || ! kill -0 "$SERVER_PID" 2>/dev/null; then
		cat "$WORK/server.log" >&2
		echo "dev.sh: the server did not start" >&2
		exit 1
	fi
	sleep 0.1
done
CODE=$("$WORK/freesia" invite create --note dev --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["code"])')

OUT="FREESIA_SERVER=ws://127.0.0.1:$PORT$SECRET_PATH
FREESIA_INVITE=$CODE
FREESIA_ADMIN_URL=http://127.0.0.1:$ADMIN_PORT
FREESIA_ADMIN_TOKEN=$TOKEN"
echo "$OUT"
[ -n "$ENV_FILE" ] && echo "$OUT" >"$ENV_FILE"
wait "$SERVER_PID"
