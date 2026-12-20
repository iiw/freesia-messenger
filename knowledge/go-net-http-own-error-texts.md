# net/http writes its own error answers below any handler

## Situation

The silent server (draft, "Silent Server") must not show traces of Go. A probe still gets Go's texts although every handler answers quietly:

- a request net/http cannot read (a broken request line, headers too large, an unsupported version) is answered with `400 Bad Request` and a plain-text body, before any handler runs;
- plain HTTP sent to a port served with `srv.ServeTLS` gets `Client sent an HTTP request to an HTTPS server.`

Check: `printf 'GARBAGE\r\n\r\n' | nc 127.0.0.1 PORT` and `curl -v http://HOST:443/`.

## Essence

Both answers are written by `net/http`'s connection code straight to the `net.Conn`, so no middleware sees them:

- the unreadable request: `"HTTP/1.1 " + status + "\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n" + text`, in **one** `Write` call (status is usually 400, sometimes 431 or 505);
- the HTTPS-port text is written only when the connection is a `*tls.Conn`, that is when net/http itself runs TLS (`ServeTLS`, `ListenAndServeTLS`).

## Solution

In `server/internal/platform/net.go`:

1. Run TLS yourself: a `quietListener` wraps the TCP listener, accepts, wraps the conn in `tls.Server(conn, cfg)`, then in a `quietConn`. Serve it with `srv.Serve(ln)`, not `ServeTLS`. net/http then never sees a `*tls.Conn` and does not send the HTTPS-port text (the TLS handshake fails on plain HTTP and the connection just closes).
2. `quietConn.Write` checks for a write that starts with `HTTP/1.1 ` and holds the `goErrorHeaders` string right after the status line. It writes a new status line built from the numeric code (`HTTP/1.1 %d %s` with `http.StatusText`) plus `Content-Length: 0` and `Connection: close` instead, and reports the whole `len(p)` as written.
3. Wrap the port-80 listener the same way (plain TCP, no TLS) for autocert's redirect server.

**Trade-off:** with a listener of your own, net/http no longer sets up HTTP/2 (`"h2"` is removed from `NextProtos`; it would be offered in ALPN but never served). The server is HTTP/1.1 only. That suits WebSocket clients, and the author accepted it.

## How to verify

`TestGoTextsHidden` in `server/internal/platform/tls_test.go` sends a broken request to each port and plain HTTP to the TLS port, and fails on any Go text. Without the `quietConn` wrap, all three texts show.

## Pitfalls

- Do not match on the body text: it differs per error and per Go version. The header block is stable.
- Do not keep net/http's status line as it is: for some errors it puts the text there too, `HTTP/1.1 400 Bad Request: missing required Host header` (also `malformed Host header`, `invalid header name`, `505 HTTP Version Not Supported: unsupported protocol version`; `server.go`, the `statusError` branch). A request without `Host` is a common probe. A test with only a broken header line (`no colon here`) gets the plain `400 Bad Request` and misses this; `TestGoTextsHidden` now also sends a request without `Host`, one with `Host: a b` and one with `HTTP/2.5`.
- Middleware, `http.Server.ErrorLog` and `ConnState` do not help: the write happens before or outside them.

## Source

PWA/server audit follow-up, item 7 ("the server shows Go's built-in error texts"), 2026-12-14, `server/internal/platform/net.go`. The status-line texts were found by a fresh review agent the same day; my own tests had used one kind of broken request only.
