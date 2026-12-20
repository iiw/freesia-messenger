# coder/websocket: a read deadline drops the connection

## Situation

A Go server or test on `github.com/coder/websocket` (v1.8.16 in `server/go.mod`) reads with a context that has a deadline (`context.WithTimeout`, `ctx` with a timer) to enforce a timeout, for example the server's 10-second wait for the first request. Symptom: when the deadline fires, the peer sees EOF or an abnormal closure (1006) instead of the close code the code sends afterwards; in a test that expects 1008 the read returns `EOF`.

## Essence

When the context of `Conn.Read` is cancelled, the library closes the whole connection at once (`conn.go`, `setupReadTimeout`: `context.AfterFunc(ctx, func() { c.clearReadTimeout(); c.close() })`, which closes the socket without a close frame; observed here: the peer got EOF, not the close frame sent afterwards). Anything written after that never arrives, and a later `Close(code, reason)` has no effect. A read context is not a timeout for "this one read": it is the lifetime of the connection.

## Solution

- Server: never put a deadline on a read context. Arm a timer instead and close explicitly when it fires, once:
  ```go
  var once sync.Once
  timer := time.AfterFunc(10*time.Second, func() { once.Do(func() { c.ws.Close(websocket.StatusPolicyViolation, "") }) })
  defer timer.Stop()
  ```
  See `server/internal/gateway/conn.go`, `run`.
- Test clients: read in one background goroutine with the connection's long-lived context and deliver frames over a channel; wait on the channel with `select` and `time.After`. See the test client in `server/internal/e2e/e2e_test.go`.

## How to verify

`TestSilentServer` in `server/internal/e2e` waits more than the first-request timeout and expects a close with status 1008 and an empty reason; it fails with `EOF` if a read deadline sneaks back in.

## Source

Server implementation, 2026-12-11.

## The same symptom: `Close` in a goroutine, then `CloseNow`

A second way to lose the close code: calling `ws.Close(code, reason)` in a new goroutine and then `ws.CloseNow()` in the connection's cleanup. `CloseNow` almost always wins, so the peer sees EOF or a reset instead of 1008/1009 (the server's test failed 80 of 80 runs). Close synchronously from the reader goroutine before cleanup runs; only a close that must not block the writer (1013 on send-queue overflow) may stay in a goroutine. Test: `TestCloseAfterHi` in `server/internal/e2e`. (Server refactoring, 2026-12-12.)

## Closing connections on server shutdown

- `http.Server.Shutdown` does not close connections that were taken over for WebSocket: they outlive it. The server tracks its connections and closes them itself (`gateway.Gateway.Shutdown`, called from `cmd/freesia` with a 5 s deadline).
- Calling `Close` from another goroutine while the connection's reader is still blocked in a read is safe: `Close` writes the close frame before it waits for the peer's. The lost-close-code race above happens only when `CloseNow` runs first.

Source: server refactoring after the code review, 2026-12-12 (`TestShutdown` in `server/internal/e2e`).

## `Ping` fails after 5 seconds while a large message is being written

`Conn.Ping` (and the library's own answer to a Ping) waits at most 5 seconds for the write lock, whatever context it is given (`write.go`, `writeControl`). A writer holds that lock for a whole frame, so on a slow link a 1 MB message makes `Ping` return an error on a healthy connection. An error from `Ping` is therefore no proof that the peer is gone: look at whether the caller's own context has ended, and try again if it has not.

Measured on 2026-12-15 with the server at `2e47232`, a 20 MB download read at 500 kbit/s: 0 of 20 parts arrived in 527 s, with 11 lost connections. At 1 Mbit/s there were none. Retrying `Ping` alone is not enough for the clients, which ask for 4 parts of 1 MB in one `get` and keep nothing before its `end`: at 50 kB/s the first try was still cut after 81 s.

To measure, put a TCP proxy that limits the rate between the client and the server, and limit the right direction: a limit on server-to-client traffic says nothing about uploads. An in-process test without the limit never shows this, and neither does one whose client reads slowly: loopback buffers take megabytes and the server's writes end at once. `TestPingsOnSlowLink` (`server/internal/e2e/link_test.go`) therefore slows the writes of the server's own connections down.

After the fixes of 2026-12-15 (messages in fragments of 32 KiB, a Ping tried again, the Ping interval of the draft, one part per `get` after a slow answer), a 6 MB file arrived at the first try at 50 kB/s (about 2 minutes) and at 20 kB/s (302 s). With only the server fixed, the console client still lost every try at 20 kB/s.

## A Ping into a full socket buffer closes the connection after 5 seconds

Trying `Ping` again covers only the wait for the library's write lock. Once the Ping holds the lock and its bytes wait for room in the socket's buffer, the 5 seconds close the connection for good (`setupWriteTimeout`). The system takes nothing more until a good part of a full buffer is empty, which lasts longer than 5 s at 32 kB/s. Fragments do not help: the Ping itself is what waits.

Measured on 2026-12-17: one answer of 4 MB read at 256 kbit/s (131 s) was cut in 4 of 9 tries, each time with the server's log saying `failed to write control frame opPing: use of closed network connection` exactly 5.0 s after the Ping began. Three reads out of four can succeed, so one good run proves nothing: run eight at once. After the fix 8 of 8 arrived.

The fix (`flowing()` in `server/internal/gateway/conn.go`): no Ping while an answer is being written, or within an interval after a write had to wait. Nothing is lost by it, since the writer gives up by itself on a client that takes nothing for a minute. `TestNoPingIntoAFullBuffer` has a connection on which a short write right after a long one waits for 6 s.

The writer's own minute must count from the last fragment the client took, not from the start of the message (`Options.WriteTimeout`, reset after each 32 KiB in `conn.write`). With one `context.WithTimeout` around the whole message, a 1 MiB record could not arrive below about 17.5 KB/s (a mobile plan throttled to 128 kbit/s): it was cut at 60 s at every try (review 16; `TestLongFrameOnSlowLink`, 2 s timeout at 200 KB/s).

## The upload direction: a peer's Pong cannot pass a frame it is still sending

The writer's "a minute without progress" rule (server `e819315`) covers what the server sends. A client that sends one long frame (a `put` of a 1 MiB file part) can answer a Ping only after the frame, so the server's Ping every 30 s with a 60 s wait for the Pong cut every upload longer than about 90 s: below about 11.6 KB/s a 1 MiB part never arrived, and each retry was cut the same way. The console client is worse: coder/websocket's `Conn.Write` sends the whole record as one frame, and the library gives its own Pong 5 s to get the write lock, so it closed its own connection 5 s after a Ping that arrived mid-upload (`failed to write control frame opPong: failed to acquire lock: context deadline exceeded`): every 1 MiB put below about 30 KB/s.

How to verify: send a 1 MiB `put` as one frame at 8 KB/s from a raw client against a throwaway server (`server/scripts/dev.sh`): the connection ends with EOF at 90 s. The same rate in 32 KiB fragments with Pongs between them is stored. Reproductions of the seventeenth review: scratchpad `r17/server/repro/upload` (raw) and `uploadlib` (coder/websocket), 2026-12-18.

Way out: count the reader's progress like the writer's (skip Pings while a frame arrives and progressed within the interval), and send long records in fragments (`Conn.Writer` and chunks).

Decided by the author (2026-12-18), not fixed: «мне не нужна передача файлов на скорости ниже этой» (about 93 kbit/s), and the console client stays as it is. A fix would need the server, the PWA and the draft: the PWA's own probe (a `get` after 30 s of silence, lost 45 s later) cuts its upload at about 75 s, as the draft's Keepalive section says. Do not report it again as a finding.

