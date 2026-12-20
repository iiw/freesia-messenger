package e2e

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/push"
	"github.com/iiw/freesia-messenger/server/internal/testdb"
)

// dbProxy stands between the server and PostgreSQL, so that a test can
// take the database away and give it back.
type dbProxy struct {
	ln     net.Listener
	target string

	mu    sync.Mutex
	down  bool
	conns map[net.Conn]struct{}

	// cutOnCommit closes the connection that sends a COMMIT right after
	// forwarding it: the commit happens, its answer is lost.
	cutOnCommit atomic.Bool
	// beforeCommit is called once, before the next COMMIT is forwarded.
	beforeCommit atomic.Pointer[func()]
}

func newDBProxy(t *testing.T, target string) *dbProxy {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &dbProxy{ln: ln, target: target, conns: map[net.Conn]struct{}{}}
	t.Cleanup(func() {
		ln.Close()
		p.setDown(true)
	})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go p.serve(c)
		}
	}()
	return p
}

func (p *dbProxy) track(cs ...net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.down {
		for _, c := range cs {
			c.Close()
		}
		return false
	}
	for _, c := range cs {
		p.conns[c] = struct{}{}
	}
	return true
}

func (p *dbProxy) serve(c net.Conn) {
	if !p.track(c) {
		return
	}
	s, err := net.Dial("tcp", p.target)
	if err != nil {
		c.Close()
		return
	}
	if !p.track(s) {
		c.Close()
		return
	}
	end := func() {
		c.Close()
		s.Close()
	}
	go func() {
		io.Copy(c, s)
		end()
	}()
	buf := make([]byte, 64<<10)
	for {
		n, err := c.Read(buf)
		if n > 0 {
			if bytes.Contains(buf[:n], []byte("commit\x00")) {
				if f := p.beforeCommit.Swap(nil); f != nil {
					(*f)()
				}
			}
			if _, werr := s.Write(buf[:n]); werr != nil {
				break
			}
			if p.cutOnCommit.Load() && bytes.Contains(buf[:n], []byte("commit\x00")) {
				p.cutOnCommit.Store(false)
				c.Close()                          // the answer cannot reach the server
				time.Sleep(200 * time.Millisecond) // PostgreSQL commits meanwhile
				break
			}
		}
		if err != nil {
			break
		}
	}
	end()
}

// setDown closes every connection through the proxy and, while down,
// every new one as soon as it is accepted.
func (p *dbProxy) setDown(down bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.down = down
	if down {
		for c := range p.conns {
			c.Close()
		}
		clear(p.conns)
	}
}

// setupBehindProxy is setup with the server's database behind a dbProxy.
func setupBehindProxy(t *testing.T) (*env, *dbProxy) {
	t.Helper()
	u, err := url.Parse(testdb.URL(t))
	if err != nil || u.Host == "" {
		t.Skip("FREESIA_TEST_DATABASE_URL is not a postgres:// URL with a host")
	}
	p := newDBProxy(t, u.Host)
	u.Host = p.ln.Addr().String()
	return startAt(t, u.String(), gateway.Options{}, push.Options{}), p
}

// silent checks that nothing arrives on c for d: no frame and no close.
func silent(t *testing.T, c *client, d time.Duration) {
	t.Helper()
	if m, _, err := c.read(d); err != errTimeout {
		t.Fatalf("expected silence, got %v %v", m, err)
	}
}

// answerWithin is answer with a longer wait: after the database comes
// back, a request waits up to 5 s for its next try.
func (c *client) answerWithin(n int64, d time.Duration) map[string]any {
	c.t.Helper()
	for {
		m, _, err := c.read(d)
		if err != nil {
			c.t.Fatalf("waiting for the answer to %d: %v", n, err)
		}
		if m["t"] != "hi" && num(m["n"]) == n {
			return m
		}
		if m["t"] != "hi" {
			c.t.Fatalf("unexpected frame %v while waiting for %d", m, n)
		}
	}
}

// TestDatabaseOutage checks that while PostgreSQL cannot be reached the
// server answers nothing and closes nothing, keeps answering Pings, and
// answers every waiting request, in order, once it is back.
func TestDatabaseOutage(t *testing.T) {
	e, p := setupBehindProxy(t)
	code := e.newCode(t, nil, nil)
	s := newSecret()
	a := dial(t, e)
	if m := a.answer(a.put(s, record(10), map[string]any{"invite": code})); m["t"] != "ok" {
		t.Fatalf("put: %v", m)
	}

	p.setDown(true)
	get := a.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1})
	rec := record(20)
	put := a.put(s, rec, nil)

	type result struct {
		status int
		err    error
	}
	adminDone := make(chan result, 1)
	go func() {
		req, _ := http.NewRequest("GET", e.admin.URL+"/admin/v1/stats", nil)
		req.Header.Set("Authorization", "Bearer "+string(bytes.Repeat([]byte("t"), 40)))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			adminDone <- result{err: err}
			return
		}
		resp.Body.Close()
		adminDone <- result{status: resp.StatusCode}
	}()

	silent(t, a, 3*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	if err := a.ws.Ping(ctx); err != nil {
		t.Fatalf("no Pong while the database is down: %v", err)
	}
	cancel()
	select {
	case r := <-adminDone:
		t.Fatalf("the admin API answered while the database is down: %+v", r)
	default:
	}

	p.setDown(false)
	if m := a.answerWithin(get, 10*time.Second); m["t"] != "end" || num(m["head"]) != 1 {
		t.Fatalf("get after the outage: %v", m)
	}
	if m := a.answerWithin(put, 10*time.Second); m["t"] != "ok" || num(m["seq"]) != 2 {
		t.Fatalf("put after the outage: %v", m)
	}
	select {
	case r := <-adminDone:
		if r.err != nil || r.status != http.StatusOK {
			t.Fatalf("admin after the outage: %+v", r)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the admin API did not answer after the outage")
	}
}

// TestFirstRequestDuringOutage checks that a first request made while
// PostgreSQL cannot be reached is neither refused nor timed out: it gets
// hi and its answer once the database is back.
func TestFirstRequestDuringOutage(t *testing.T) {
	e, p := setupBehindProxy(t)
	code := e.newCode(t, nil, nil)

	p.setDown(true)
	c := dial(t, e)
	s := newSecret()
	n := c.put(s, record(10), map[string]any{"invite": code})
	// The first-request timeout is 2 s in these tests.
	silent(t, c, 3*time.Second)

	p.setDown(false)
	m, _, err := c.read(10 * time.Second)
	if err != nil || m["t"] != "hi" {
		t.Fatalf("expected hi after the outage, got %v %v", m, err)
	}
	if m := c.answer(n); m["t"] != "ok" || num(m["seq"]) != 1 {
		t.Fatalf("put: %v", m)
	}
}

// TestLostCommit checks that when the connection to PostgreSQL breaks
// after a put's COMMIT was sent, the server drops the WebSocket without
// a close frame, and that the client then finds its record stored
// (draft, section "Keepalive and Reconnection").
func TestLostCommit(t *testing.T) {
	e, p := setupBehindProxy(t)
	code := e.newCode(t, nil, nil)
	s := newSecret()
	a := dial(t, e)
	a.answer(a.put(s, record(10), map[string]any{"invite": code}))

	p.cutOnCommit.Store(true)
	rec := record(30)
	a.put(s, rec, nil)
	_, _, err := a.read(5 * time.Second)
	if err == nil || err == errTimeout || websocket.CloseStatus(err) != -1 {
		t.Fatalf("expected the connection dropped without a close frame, got %v", err)
	}

	b := dial(t, e)
	b.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1})
	if m, got, err := b.read(5 * time.Second); err == nil && m["t"] == "hi" {
		m, got, err = b.read(5 * time.Second)
		if err != nil || m["t"] != "rec" || num(m["seq"]) != 2 || !bytes.Equal(got, rec) {
			t.Fatalf("expected the record stored by the lost commit, got %v %v", m, err)
		}
	} else {
		t.Fatalf("expected hi, got %v %v", m, err)
	}
}

// TestLostCommitEvents checks that a write whose COMMIT answer was lost,
// but which was applied, still reaches the other subscribers: a record, a
// box deleted with del, the boxes of a deleted code (draft, sections
// "Subscriptions" and "Invite Codes").
func TestLostCommitEvents(t *testing.T) {
	e, p := setupBehindProxy(t)
	ctx := context.Background()
	inv, err := e.invites.Create(ctx, "test", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	a := dial(t, e)
	sub := dial(t, e)
	subscribe := func(s secret) {
		t.Helper()
		n := sub.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true})
		m := sub.next()
		if m["t"] == "hi" { // the answer to the connection's first request
			m = sub.next()
		}
		if m["t"] != "rec" {
			t.Fatalf("get: %v", m)
		}
		if m := sub.answer(n); m["t"] != "end" {
			t.Fatalf("get: %v", m)
		}
	}
	s := newSecret()
	a.answer(a.put(s, record(10), map[string]any{"invite": inv.Code}))
	subscribe(s)

	p.cutOnCommit.Store(true)
	rec := record(30)
	a.put(s, rec, nil)
	if m := sub.next(); m["t"] != "rec" || num(m["seq"]) != 2 || !bytes.Equal(m["record"].([]byte), rec) {
		t.Fatalf("the record of the lost commit: %v", m)
	}

	d := dial(t, e) // a's connection was dropped
	p.cutOnCommit.Store(true)
	d.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:])})
	if m := sub.next(); m["t"] != "gone" || m["box"] != b64(s.id[:]) {
		t.Fatalf("the del of the lost commit: %v", m)
	}

	s2 := newSecret()
	c := dial(t, e)
	c.answer(c.put(s2, record(10), map[string]any{"invite": inv.Code}))
	subscribe(s2)
	p.cutOnCommit.Store(true)
	if err := e.invites.Delete(ctx, inv.ID); err != nil {
		t.Fatal(err)
	}
	if m := sub.next(); m["t"] != "gone" || m["box"] != b64(s2.id[:]) {
		t.Fatalf("the code deletion of the lost commit: %v", m)
	}
}

// TestClientLeavesDuringCommit checks that a put and a del whose client
// disconnects while PostgreSQL commits them still reach the subscribers:
// someone who sends a message and closes the app at once.
func TestClientLeavesDuringCommit(t *testing.T) {
	e, p := setupBehindProxy(t)
	code := e.newCode(t, nil, nil)
	s := newSecret()
	sub := dial(t, e)
	sub.answer(sub.put(s, record(10), map[string]any{"invite": code}))
	if m := sub.answer(sub.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]),
		"after": 1, "live": true})); m["t"] != "end" {
		t.Fatal(m)
	}
	// leaving returns a client that is gone, and the server knows it,
	// when its next write is committed
	leaving := func() *client {
		c := dial(t, e)
		f := func() {
			c.ws.CloseNow()
			time.Sleep(300 * time.Millisecond)
		}
		p.beforeCommit.Store(&f)
		return c
	}
	rec := record(30)
	leaving().put(s, rec, nil)
	if m := sub.next(); m["t"] != "rec" || num(m["seq"]) != 2 || !bytes.Equal(m["record"].([]byte), rec) {
		t.Fatalf("the record of the client that left: %v", m)
	}
	leaving().request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:])})
	if m := sub.next(); m["t"] != "gone" || m["box"] != b64(s.id[:]) {
		t.Fatalf("the del of the client that left: %v", m)
	}
}
