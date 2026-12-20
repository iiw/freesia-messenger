package e2e

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/platform"
)

// behindServe puts the gateway behind platform.Serve, as cmd/freesia does,
// where setup uses httptest's listener.
func behindServe(t *testing.T, e *env) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	cfg := &platform.Config{TLSMode: "off", Listen: addr, TrustedProxy: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
	go func() { done <- platform.Serve(ctx, cfg, e.pool, e.gw, slog.New(slog.DiscardHandler)) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	for i := 0; ; i++ {
		c, err := net.Dial("tcp", addr)
		if err == nil {
			c.Close()
			break
		}
		if i == 200 {
			t.Fatalf("no listener: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	e.url = "ws://" + addr + secretPath
}

// TestRecordsLikeAnswers stores records that hold net/http's own error
// answer, the one the listener filters, at every offset: whichever bytes a
// write to the socket starts with, the records arrive unchanged. With one
// of them changed, a chat would stop for every client that reads it.
func TestRecordsLikeAnswers(t *testing.T) {
	e := setup(t, gateway.Options{})
	behindServe(t, e)
	code := e.newCode(t, nil, nil)
	s := newSecret()
	w := dial(t, e)
	w.answer(w.put(s, record(10), map[string]any{"invite": code}))
	live := dial(t, e)
	n := live.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1, "live": true})
	live.answer(n)

	text := []byte("HTTP/1.1 200\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n")
	recs := make([][]byte, len(text))
	for i := range recs {
		recs[i] = append([]byte{1}, bytes.Repeat(text, 40000/len(text))[i:]...)
		if m := w.answer(w.put(s, recs[i], nil)); m["t"] != "ok" {
			t.Fatal(m)
		}
	}
	check := func(c *client, how string) {
		for i := range recs {
			if m := c.next(); m["t"] != "rec" || !bytes.Equal(m["record"].([]byte), recs[i]) {
				t.Fatalf("%s: record %d arrived changed", how, i)
			}
		}
	}
	check(live, "live")
	c := dial(t, e)
	n = c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1})
	if m := c.next(); m["t"] != "hi" {
		t.Fatal(m)
	}
	check(c, "get")
	if m := c.answer(n); m["t"] != "end" {
		t.Fatal(m)
	}
}

// slowListener accepts connections that take rate bytes per second from
// the server, as a slow link does once the system's buffers are full. (A
// slow proxy does not do: on loopback those buffers take megabytes.)
type slowListener struct {
	net.Listener
	rate int
}

type slowConn struct {
	net.Conn
	rate int
}

func (l slowListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	return slowConn{c, l.rate}, err
}

func (c slowConn) Write(p []byte) (int, error) {
	done := 0
	for b := range slices.Chunk(p, c.rate/20) {
		n, err := c.Conn.Write(b)
		done += n
		if err != nil {
			return done, err
		}
		time.Sleep(time.Duration(n) * time.Second / time.Duration(c.rate))
	}
	return done, nil
}

// TestLongFrameOnSlowLink reads a record that takes longer to arrive than
// the writer's timeout, over a link that takes every fragment well within
// it: the timeout counts from the last fragment taken (review 16: below
// about 17 KB/s a 1 MiB record was cut after a minute, at every try).
func TestLongFrameOnSlowLink(t *testing.T) {
	e := setup(t, gateway.Options{WriteTimeout: 2 * time.Second})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	w := dial(t, e)
	if m := w.answer(w.put(s, record(1<<20), map[string]any{"invite": code})); m["t"] != "ok" {
		t.Fatal(m)
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: e.gw}
	go srv.Serve(slowListener{l, 200 << 10}) // about 5 s for the record, 0.16 s a fragment
	t.Cleanup(func() { srv.Close() })
	e.url = "ws://" + l.Addr().String() + secretPath
	c := dial(t, e)
	began := time.Now()
	c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "limit": 1})
	for {
		m, rec, err := c.read(30 * time.Second)
		if err != nil {
			t.Fatalf("no record, the connection ended after %.1f s: %v", time.Since(began).Seconds(), err)
		}
		if m["t"] == "rec" {
			if len(rec) != 1<<20 || time.Since(began) < 3*time.Second {
				t.Fatalf("%d bytes after %v: the link was not slower than the timeout", len(rec), time.Since(began))
			}
			return
		}
	}
}

// TestPingsOnSlowLink reads a message that takes longer to arrive than the
// WebSocket library lets a Ping wait for its turn (5 seconds), while Pings
// are due all the time: the connection stays open, since the client
// answers every one of them (draft, section "Keepalive and Reconnection").
func TestPingsOnSlowLink(t *testing.T) {
	e := setup(t, gateway.Options{PingInterval: 200 * time.Millisecond})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	w := dial(t, e)
	const n = 1
	for range n {
		if m := w.answer(w.put(s, record(1<<20), map[string]any{"invite": code})); m["t"] != "ok" {
			t.Fatal(m)
		}
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: e.gw}
	go srv.Serve(slowListener{l, 150 << 10})
	t.Cleanup(func() { srv.Close() })
	e.url = "ws://" + l.Addr().String() + secretPath
	c := dial(t, e)
	c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})
	for got := 0; got < n; {
		m, _, err := c.read(20 * time.Second)
		if err != nil {
			t.Fatalf("after %d of %d records: %v", got, n, err)
		}
		if m["t"] == "rec" {
			got++
		}
	}
}

// lumpyConn is a slow link as the system shows it: a full socket buffer
// takes nothing more until a good part of it is empty. Here a Ping (no other
// write is as short) right after anything else finds it full and waits for
// 6 seconds.
type lumpyConn struct {
	net.Conn
	last *atomic.Int64 // when the last other write ended, in ns
}

type lumpyListener struct{ net.Listener }

func (l lumpyListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	return lumpyConn{slowConn{c, 500 << 10}, new(atomic.Int64)}, err
}

func (c lumpyConn) Write(p []byte) (int, error) {
	if len(p) > 8 {
		defer func() { c.last.Store(time.Now().UnixNano()) }()
	} else if time.Since(time.Unix(0, c.last.Load())) < time.Second {
		time.Sleep(6 * time.Second)
	}
	return c.Conn.Write(p)
}

// TestNoPingIntoAFullBuffer reads a long answer over a link whose buffer is
// full all the time, and then live records one by one: a Ping sent during
// the answer or right after a record would wait there for longer than the
// library allows, and the library would close a connection that works.
// Afterwards the client is asked again whether it is there.
func TestNoPingIntoAFullBuffer(t *testing.T) {
	e := setup(t, gateway.Options{PingInterval: 1100 * time.Millisecond, PongTimeout: 500 * time.Millisecond})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	w := dial(t, e)
	const n = 3
	for range n {
		if m := w.answer(w.put(s, record(1<<20), map[string]any{"invite": code})); m["t"] != "ok" {
			t.Fatal(m)
		}
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: e.gw}
	go srv.Serve(lumpyListener{l})
	t.Cleanup(func() { srv.Close() })
	e.url = "ws://" + l.Addr().String() + secretPath
	var pings atomic.Int32
	ws, _, err := websocket.Dial(context.Background(), e.url, &websocket.DialOptions{
		OnPingReceived: func(context.Context, []byte) bool { return pings.Add(1) < 3 }, // then it falls silent
	})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	ws.SetReadLimit(-1)
	req, _ := json.Marshal(map[string]any{"t": "get", "v": 1, "n": 1, "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true})
	if err := ws.Write(context.Background(), websocket.MessageText, req); err != nil {
		t.Fatal(err)
	}
	for got := 0; got < n+2; got++ { // hi, the records, end
		if _, _, err := ws.Read(context.Background()); err != nil {
			t.Fatalf("after %d of %d frames: %v", got, n+2, err)
		}
	}
	for i := range 4 {
		if m := w.answer(w.put(s, record(1<<20), nil)); m["t"] != "ok" {
			t.Fatal(m)
		}
		if _, _, err := ws.Read(context.Background()); err != nil {
			t.Fatalf("live record %d: %v", i, err)
		}
		time.Sleep(time.Duration(300*i) * time.Millisecond) // the Pings fall on different moments
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("a client that stopped answering Pings stays connected: %v", err)
	}
	if pings.Load() < 3 {
		t.Fatalf("%d Pings after the answer", pings.Load())
	}
}

// TestSilentClientDropped checks that a connection whose client does not
// answer a Ping is closed.
func TestSilentClientDropped(t *testing.T) {
	e := setup(t, gateway.Options{PingInterval: 50 * time.Millisecond, PongTimeout: 300 * time.Millisecond})
	code := e.newCode(t, nil, nil)
	open := func(want int) {
		t.Helper()
		for i := 0; e.gw.Connections() != want; i++ {
			if i == 500 {
				t.Fatalf("%d connections open, want %d", e.gw.Connections(), want)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	a := dial(t, e)
	a.answer(a.put(newSecret(), record(10), map[string]any{"invite": code}))
	b := dialUnread(t, e) // a client that does not read sees no Ping
	b.put(newSecret(), record(10), map[string]any{"invite": code})
	open(2)
	open(1)
	if m := a.answer(a.put(newSecret(), record(10), map[string]any{"invite": code})); m["t"] != "ok" {
		t.Fatalf("the client that answers Pings: %v", m)
	}
}

// TestQueueCountsWholeFrames sends small records in frames with long
// headers while the server waits for the client to read its answers: the
// server stops reading at about maxQueuedBytes instead of keeping
// everything in memory.
func TestQueueCountsWholeFrames(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	w := dial(t, e)
	for range 9 {
		w.answer(w.put(s, record(1<<20), map[string]any{"invite": code}))
	}
	c := dialUnread(t, e)
	for range 6 { // more than a connection sends ahead of its client
		c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})
	}
	head, _ := json.Marshal(map[string]any{"t": "put", "n": 100, "box": b64(s.id[:]), "token": b64(s.token[:]), "x": strings.Repeat("x", 65000)})
	f := binary.BigEndian.AppendUint16(nil, uint16(len(head)))
	f = append(append(f, head...), 1)
	const most = 1000 // 65 MB; the socket's buffers hold a few more frames
	for i := range most {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := c.ws.Write(ctx, websocket.MessageBinary, f)
		cancel()
		if err != nil {
			t.Logf("the server stopped reading after %d frames", i)
			return
		}
	}
	t.Fatalf("the server took %d frames of 65 KB that it had not executed", most)
}
