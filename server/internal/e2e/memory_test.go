package e2e

import (
	"cmp"
	"context"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/platform"
)

// idle waits until the connections hold no frames.
func idle(t *testing.T, e *env) {
	t.Helper()
	for range 200 {
		if e.gw.Queued() == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("%d bytes are still counted with nothing queued", e.gw.Queued())
}

// fill makes a box of n records of 1 MiB.
func fill(t *testing.T, w *client, code string, n int) secret {
	t.Helper()
	s := newSecret()
	for range n {
		if m := w.answer(w.put(s, record(1<<20), map[string]any{"invite": code})); m["t"] != "ok" {
			t.Fatal(m)
		}
	}
	return s
}

// TestMemoryOfAllConnections opens connections that ask for records, or
// send long frames without their end, and do nothing more: together they
// hold no more than the limit of the server, and the others go on.
func TestMemoryOfAllConnections(t *testing.T) {
	const limit = 12 << 20
	for _, how := range []string{"unread answers", "unfinished frames"} {
		t.Run(how, func(t *testing.T) {
			e := setup(t, gateway.Options{MaxQueued: limit})
			code := e.newCode(t, nil, nil)
			w := dial(t, e)
			s := fill(t, w, code, 8)
			hogs := make([]*client, 30)
			for i := range hogs {
				c := dialUnread(t, e)
				hogs[i] = c
				get := map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])}
				if how == "unread answers" {
					for range 20 {
						c.request(get)
					}
					continue
				}
				c.request(get)
				go func() { // the server may take its time to read it
					if f, err := c.ws.Writer(context.Background(), websocket.MessageBinary); err == nil {
						f.Write(make([]byte, 1<<20)) // and no end
					}
				}()
			}
			// what arrives before the first of them are closed comes on top
			time.Sleep(time.Second)
			most := 0
			for range 700 { // longer than a connection waits for room
				most = max(most, e.gw.Queued())
				time.Sleep(10 * time.Millisecond)
			}
			// with a record that a connection being closed still holds
			if most > limit+2<<20 || most < limit/4 {
				t.Errorf("the connections held %d bytes, with a limit of %d", most, limit)
			}
			t.Logf("held %d MiB at most", most>>20)
			c := dial(t, e)
			if m := c.answer(c.put(newSecret(), record(1<<20), map[string]any{"invite": code})); m["t"] != "ok" {
				t.Errorf("another client: %v", m)
			}
			closed := 0
			for _, h := range hogs {
				if how == "unread answers" {
					h.readAll()
				} else {
					h.ws.CloseNow()
				}
			}
			if how == "unread answers" {
				for _, h := range hogs {
					for ends := 0; ends < 20; {
						m, _, err := h.read(10 * time.Second)
						if err != nil {
							if s := websocket.CloseStatus(err); s != websocket.StatusTryAgainLater && s != -1 {
								t.Errorf("closed with %v", err)
							}
							closed++
							break
						}
						if m["t"] == "end" {
							ends++
						}
					}
				}
				if closed == len(hogs) {
					t.Error("no connection was served to the end")
				}
			}
			idle(t, e)
		})
	}
}

// TestManyShortFrames: frames too short to wait for room, sent without
// their end, stay within the limit too: connections are closed at it.
func TestManyShortFrames(t *testing.T) {
	const limit = 5 << 20
	e := setup(t, gateway.Options{MaxQueued: limit})
	s := fill(t, dial(t, e), e.newCode(t, nil, nil), 1)
	var hogs []*client
	for range 250 {
		c := dialUnread(t, e)
		c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1})
		if f, err := c.ws.Writer(context.Background(), websocket.MessageBinary); err == nil {
			f.Write(make([]byte, 50<<10)) // and no end
		}
		hogs = append(hogs, c)
	}
	time.Sleep(500 * time.Millisecond)
	if n := e.gw.Queued(); n > limit || n < limit/2 {
		t.Errorf("the connections hold %d bytes, with a limit of %d", n, limit)
	}
	// the operator sees it: one line for many closes, not one per connection
	if n := strings.Count(e.logs.String(), "connections closed to bound memory"); n != 1 {
		t.Errorf("%d log lines about closes, want 1:\n%s", n, e.logs.String())
	}
	for _, h := range hogs {
		h.ws.CloseNow()
	}
	idle(t, e)
}

// TestLiveRecordsNobodyReads: subscribers that read nothing fill the
// memory with live records. They are closed soon, so that a client that
// writes does not wait for them again and again.
func TestLiveRecordsNobodyReads(t *testing.T) {
	const limit = 12 << 20
	e := setup(t, gateway.Options{MaxQueued: limit})
	code := e.newCode(t, nil, nil)
	w := dial(t, e)
	boxes := make([]secret, 12)
	hogs := make([]*client, len(boxes))
	for i := range boxes {
		boxes[i] = fill(t, w, code, 1)
		hogs[i] = dialUnread(t, e)
		hogs[i].request(map[string]any{"t": "get", "box": b64(boxes[i].id[:]), "token": b64(boxes[i].token[:]), "after": 1, "live": true})
	}
	time.Sleep(300 * time.Millisecond)
	most, began := 0, time.Now()
	for range 4 {
		for _, s := range boxes {
			if m := w.answerWithin(w.put(s, record(1<<20), nil), 60*time.Second); m["t"] != "ok" {
				t.Fatal(m)
			}
			most = max(most, e.gw.Queued())
		}
	}
	if d := time.Since(began); d > 50*time.Second {
		t.Errorf("%d records took %v", 4*len(boxes), d)
	}
	// with a record that a connection being closed still holds
	if most > limit+2<<20 || most < limit/4 {
		t.Errorf("the connections held %d bytes, with a limit of %d", most, limit)
	}
	for _, h := range hogs {
		h.ws.CloseNow()
	}
	idle(t, e)
}

// TestTightMemoryLosesNothing: with a limit that a few connections reach,
// clients that read slowly, reconnect when closed and continue from their
// cursors get every record.
func TestTightMemoryLosesNothing(t *testing.T) {
	e := setup(t, gateway.Options{MaxQueued: 5 << 20})
	code := e.newCode(t, nil, nil)
	const records = 12
	s := fill(t, dial(t, e), code, records)
	var wg sync.WaitGroup
	var opened atomic.Int32
	for range 12 {
		wg.Go(func() {
			after, again := int64(0), 0
			for after < records {
				if again++; again > 60 {
					t.Errorf("stopped at record %d", after)
					return
				}
				time.Sleep(time.Duration(rand.IntN(20*again)) * time.Millisecond) // as the clients' delays grow
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				ws, _, err := websocket.Dial(ctx, e.url, nil)
				cancel()
				if err != nil {
					t.Error(err)
					return
				}
				opened.Add(1)
				ws.SetReadLimit(4 << 20)
				c := &client{t: t, ws: ws, v: true, frames: make(chan inMsg)}
				c.readAll()
				req := map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true}
				if after > 0 {
					req["after"] = after
				}
				c.request(req)
				for after < records {
					time.Sleep(time.Duration(rand.IntN(20)) * time.Millisecond)
					m, _, err := c.read(10 * time.Second)
					if err != nil {
						break
					}
					switch m["t"] {
					case "rec":
						if seq := num(m["seq"]); seq != after+1 {
							t.Errorf("record %d after %d", seq, after)
						}
						after++
					case "end":
						if m["more"] == true {
							c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": after})
						}
					}
				}
				ws.CloseNow()
				go func() { // let the reader of the test end
					for range c.frames {
					}
				}()
			}
		})
	}
	wg.Wait()
	// they wait for each other instead of being closed
	if n := opened.Load(); n > 20 {
		t.Errorf("12 clients connected %d times", n)
	}
	idle(t, e)
}

// pacedConn lets so many bytes a second through in one direction (0: all).
type pacedConn struct {
	net.Conn
	up, down int
}

func (c pacedConn) Write(p []byte) (int, error) {
	if c.up == 0 {
		return c.Conn.Write(p)
	}
	n := 0
	for len(p) > 0 {
		k := min(len(p), c.up/50)
		m, err := c.Conn.Write(p[:k])
		if n += m; err != nil {
			return n, err
		}
		p = p[k:]
		time.Sleep(20 * time.Millisecond)
	}
	return n, nil
}

func (c pacedConn) Read(p []byte) (int, error) {
	if c.down == 0 {
		return c.Conn.Read(p)
	}
	n, err := c.Conn.Read(p[:min(len(p), c.down/50)])
	time.Sleep(time.Duration(n) * time.Second / time.Duration(c.down))
	return n, err
}

// dialPaced connects over a slow link.
func dialPaced(t *testing.T, e *env, up, down int) *client {
	t.Helper()
	tr := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		c.(*net.TCPConn).SetReadBuffer(16 << 10)
		return pacedConn{c, up, down}, nil
	}}
	ws, _, err := websocket.Dial(context.Background(), e.url, &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}})
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(4 << 20)
	t.Cleanup(func() { ws.CloseNow() })
	c := &client{t: t, ws: ws, v: true, frames: make(chan inMsg, 10000)}
	c.readAll()
	return c
}

func getReq(s secret, after int64) map[string]any {
	return map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": after, "limit": 1000}
}

// trickle sends a long frame so slowly that it has not ended when the
// test does, but never stops for long.
func trickle(c *client, every time.Duration, stop <-chan struct{}) {
	f, err := c.ws.Writer(context.Background(), websocket.MessageBinary)
	if err != nil {
		return
	}
	f.Write(make([]byte, 100<<10))
	for {
		select {
		case <-stop:
			return
		case <-time.After(every):
		}
		if _, err := f.Write(make([]byte, 33<<10)); err != nil {
			return
		}
	}
}

// TestSlowClientsStay: a client on a slow link that never stops is not
// closed when others wait for room.
func TestSlowClientsStay(t *testing.T) {
	setupFull := func(t *testing.T) (*env, string, secret) {
		e := setup(t, gateway.Options{MaxQueued: 12 << 20})
		code := e.newCode(t, nil, nil)
		return e, code, fill(t, dial(t, e), code, 1)
	}
	t.Run("uploads", func(t *testing.T) {
		e, code, s := setupFull(t)
		var wg sync.WaitGroup
		for range 14 {
			c := dialPaced(t, e, 75<<10, 0)
			c.answer(c.request(getReq(s, 1)))
			wg.Go(func() {
				c.put(newSecret(), record(1<<20), map[string]any{"invite": code}) // 14 seconds
				if m, _, err := c.read(50 * time.Second); err != nil || m["t"] != "ok" {
					t.Errorf("an upload: %v %v", m, err)
				}
			})
		}
		wg.Wait()
		idle(t, e)
	})
	t.Run("downloads", func(t *testing.T) {
		e, code, large := setupFull(t)
		w, small := dial(t, e), newSecret()
		for range 300 {
			w.answer(w.put(small, record(3300), map[string]any{"invite": code}))
		}
		var wg sync.WaitGroup
		for i := range 14 {
			s := large
			if i < 4 {
				s = small
			}
			c := dialPaced(t, e, 0, 100<<10)
			for range 3 {
				c.request(getReq(s, 0))
			}
			wg.Go(func() {
				for ends := 0; ends < 3; {
					m, _, err := c.read(50 * time.Second)
					if err != nil {
						t.Errorf("client %d after %d answers: %v", i, ends, err)
						return
					}
					if m["t"] == "end" {
						ends++
					}
				}
			})
		}
		wg.Wait()
		idle(t, e)
	})
}

// TestFewKeepNobodyWaiting: connections that fill the memory and send just
// enough not to count as stopped do not hold up a client that asks for
// nothing large, and hold up a large record for a limited time.
func TestFewKeepNobodyWaiting(t *testing.T) {
	const limit = 12 << 20
	e := setup(t, gateway.Options{MaxQueued: limit})
	code := e.newCode(t, nil, nil)
	s := fill(t, dial(t, e), code, 1)
	stop := make(chan struct{})
	defer close(stop)
	for range 20 {
		h := dial(t, e)
		h.answer(h.request(getReq(s, 1)))
		go trickle(h, 5*time.Second, stop)
	}
	time.Sleep(7 * time.Second)
	if n := e.gw.Queued(); n < limit*3/4 {
		t.Fatalf("the memory is not full: %d bytes", n)
	}
	c := dial(t, e)
	began := time.Now()
	c.answer(c.request(getReq(s, 1)))
	if d := time.Since(began); d > 2*time.Second {
		t.Errorf("a get with nothing new took %v", d)
	}
	n := c.request(getReq(s, 0))
	if m, _, err := c.read(40 * time.Second); err != nil || m["t"] != "rec" {
		t.Fatalf("a large record: %v %v after %v", m, err, time.Since(began))
	}
	c.answer(n)
	if n := e.gw.Queued(); n > limit+2<<20 {
		t.Errorf("the connections hold %d bytes", n)
	}
}

// TestPongsWhileTight: a client that asks for many boxes at once while
// others use the memory is not taken for lost: the server goes on reading.
func TestPongsWhileTight(t *testing.T) {
	e := setup(t, gateway.Options{MaxQueued: 12 << 20, PingInterval: time.Second, PongTimeout: 5 * time.Second})
	code := e.newCode(t, nil, nil)
	s := fill(t, dial(t, e), code, 1)
	stop := make(chan struct{})
	defer close(stop)
	for range 7 {
		h := dial(t, e)
		h.answer(h.request(getReq(s, 1)))
		go trickle(h, 2*time.Second, stop)
	}
	time.Sleep(6 * time.Second)
	c := dialPaced(t, e, 0, 500<<10) // 2 seconds a record
	const gets = 4
	for range gets {
		c.request(getReq(s, 0))
	}
	for ends := 0; ends < gets; {
		m, _, err := c.read(20 * time.Second)
		if err != nil {
			t.Fatalf("after %d answers: %v", ends, err)
		}
		if m["t"] == "end" {
			ends++
		}
	}
}

// TestWaitingGetsHoldNothing: requests that wait for the database keep no
// room meanwhile; else a long outage would close their connections.
func TestWaitingGetsHoldNothing(t *testing.T) {
	e, p := setupBehindProxy(t)
	code := e.newCode(t, nil, nil)
	s := fill(t, dial(t, e), code, 1)
	conns := make([]*client, 10)
	gets := make([]int64, len(conns))
	for i := range conns {
		conns[i] = dial(t, e)
		conns[i].answer(conns[i].request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1}))
	}
	p.setDown(true)
	for i, c := range conns {
		gets[i] = c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})
	}
	time.Sleep(time.Second)
	least := e.gw.Queued()
	for range 100 {
		least = min(least, e.gw.Queued())
		time.Sleep(10 * time.Millisecond)
	}
	if least > 1<<20 {
		t.Errorf("%d waiting requests hold %d bytes", len(conns), least)
	}
	p.setDown(false)
	for i, c := range conns {
		if m, _, err := c.read(20 * time.Second); err != nil || m["t"] != "rec" {
			t.Fatalf("connection %d after the outage: %v %v", i, m, err)
		}
		c.answer(gets[i])
	}
	idle(t, e)
}

// TestSharedFramesCountOnce sends a large record to many subscribers: it
// is in memory once, and nobody is closed for it.
func TestSharedFramesCountOnce(t *testing.T) {
	e := setup(t, gateway.Options{MaxQueued: 6 << 20})
	code := e.newCode(t, nil, nil)
	w := dial(t, e)
	s := fill(t, w, code, 1)
	subs := make([]*client, 40)
	for i := range subs {
		subs[i] = dial(t, e)
		subs[i].answer(subs[i].request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1, "live": true}))
	}
	for seq := int64(2); seq < 12; seq++ {
		w.answer(w.put(s, record(1<<20), nil))
		for i, c := range subs {
			m, _, err := c.read(10 * time.Second)
			if err != nil || m["t"] != "rec" || num(m["seq"]) != seq {
				t.Fatalf("subscriber %d: %v %v", i, m["t"], err)
			}
		}
	}
	idle(t, e)
}

// connCost and subCost are what gateway/seats.go counts for a connection
// and a subscription.
const connCost, subCost = 96 << 10, 512

// dialFrom is dial for a client behind the trusted proxy at addr ip;
// status is the HTTP status of a refusal, 0 when it is open.
func dialFrom(t *testing.T, e *env, ip string) (*client, int) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, resp, err := websocket.Dial(ctx, e.url, &websocket.DialOptions{HTTPHeader: http.Header{"X-Forwarded-For": {ip}}})
	if err != nil {
		if resp == nil {
			t.Fatal(err)
		}
		return nil, resp.StatusCode
	}
	ws.SetReadLimit(4 << 20)
	t.Cleanup(func() { ws.CloseNow() })
	c := &client{t: t, ws: ws, v: true, frames: make(chan inMsg, 1000)}
	c.readAll()
	return c, 0
}

// closedWith waits for the close of a connection and returns its status.
func closedWith(t *testing.T, c *client) websocket.StatusCode {
	t.Helper()
	for {
		_, _, err := c.read(10 * time.Second)
		if err != nil {
			return websocket.CloseStatus(err)
		}
	}
}

// TestSeats: how many connections an address has open is not limited
// (review 12: the author removed the 1000 per address); the connections
// and their subscriptions share one budget. When it is full, a newcomer
// from an address that takes less makes room by closing, with 1013, the
// connection that takes most of the address that takes most; one from
// that address itself is refused with 429; a subscription within the
// 1000 the draft requires makes room even from its own address.
func TestSeats(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
	e := setup(t, gateway.Options{MaxSeats: 3*connCost + 100*subCost,
		Network: platform.Network{BehindProxy: true, Trusted: trusted},
		Limits:  gateway.Limits{ConnPerMinute: 100000, ConnBurst: 10000}})
	code := e.newCode(t, nil, nil)
	const x, y = "192.0.2.1", "198.51.100.1"
	x1, _ := dialFrom(t, e, x)
	x2, _ := dialFrom(t, e, x)
	boxes := make([]secret, 101)
	for i := range boxes {
		boxes[i] = newSecret()
		if m := x2.answer(x2.put(boxes[i], record(10), map[string]any{"invite": code})); m["t"] != "ok" {
			t.Fatal(m)
		}
	}
	live := func(c *client, s secret) map[string]any {
		return c.answer(c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1, "live": true}))
	}
	for _, s := range boxes[:100] {
		if m := live(x1, s); m["t"] != "end" {
			t.Fatal(m)
		}
	}
	y1, _ := dialFrom(t, e, y)
	if y1 == nil {
		t.Fatal("y1 refused")
	}
	// seated by its first request: until then it counts apart
	if m := y1.answer(y1.request(map[string]any{"t": "get", "box": b64(boxes[0].id[:]), "token": b64(boxes[0].token[:]), "after": 1})); m["t"] != "end" {
		t.Fatal(m)
	}
	if _, status := dialFrom(t, e, x); status != http.StatusTooManyRequests {
		t.Errorf("a third connection of the address that takes most: %d", status)
	}
	// a stranger with a wrong token closes nobody: room is made only for
	// a connection whose first request is accepted
	z, status := dialFrom(t, e, "203.0.113.7")
	if z == nil {
		t.Fatalf("a stranger: %d", status)
	}
	z.request(map[string]any{"t": "get", "box": b64(boxes[100].id[:]), "token": b64(make([]byte, 32)), "after": 1})
	if s := closedWith(t, z); s != websocket.StatusPolicyViolation {
		t.Errorf("the stranger closed with %v", s)
	}
	if m := x1.answer(x1.request(map[string]any{"t": "get", "box": b64(boxes[100].id[:]), "token": b64(boxes[100].token[:]), "after": 1})); m["t"] != "end" {
		t.Fatalf("x1 after the stranger: %v", m)
	}
	y2, status := dialFrom(t, e, y)
	if y2 == nil {
		t.Fatalf("a newcomer of the address that takes less: %d", status)
	}
	// a first request, so that y2 is closed later as one that got hi
	if m := y2.answer(y2.request(map[string]any{"t": "get", "box": b64(boxes[0].id[:]), "token": b64(boxes[0].token[:]), "after": 1})); m["t"] != "end" {
		t.Fatal(m)
	}
	if s := closedWith(t, x1); s != websocket.StatusTryAgainLater {
		t.Errorf("x1, the connection that takes most, closed with %v", s)
	}
	for i := 0; e.gw.Seated() != 3*connCost; i++ {
		if i == 200 {
			t.Fatalf("%d bytes seated, want 3 connections", e.gw.Seated())
		}
		time.Sleep(20 * time.Millisecond)
	}
	// y takes most now: y1's subscriptions within the 1000 close y2
	for i, s := range boxes {
		if m := live(y1, s); m["t"] != "end" {
			t.Fatalf("subscription %d: %v", i, m)
		}
	}
	if s := closedWith(t, y2); s != websocket.StatusTryAgainLater {
		t.Errorf("y2 closed with %v", s)
	}
	if !strings.Contains(e.logs.String(), "for_room_of_others=1") {
		t.Errorf("the log says %q", e.logs.String())
	}
	x2.ws.CloseNow()
	y1.ws.CloseNow()
	for i := 0; e.gw.Seated() != 0; i++ {
		if i == 200 {
			t.Fatalf("%d bytes still seated", e.gw.Seated())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestWaitingStrangers: connections that have sent no first request count
// apart, so strangers who only upgrade make no room be taken from honest
// users when an honest newcomer is accepted (review 13).
func TestWaitingStrangers(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
	e := setup(t, gateway.Options{MaxSeats: 3 * connCost,
		Network: platform.Network{BehindProxy: true, Trusted: trusted},
		Limits:  gateway.Limits{ConnPerMinute: 100000, ConnBurst: 10000}})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	first := func(c *client) {
		t.Helper()
		if m := c.answer(c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 1})); m["t"] != "end" {
			t.Fatal(m)
		}
	}
	x1, _ := dialFrom(t, e, "192.0.2.1")
	if m := x1.answer(x1.put(s, record(10), map[string]any{"invite": code})); m["t"] != "ok" {
		t.Fatal(m)
	}
	x2, _ := dialFrom(t, e, "192.0.2.1")
	first(x2)
	for i := range 4 {
		if z, status := dialFrom(t, e, fmt.Sprintf("203.0.113.%d", i+1)); z == nil {
			t.Fatalf("stranger %d: %d", i, status)
		}
	}
	y1, status := dialFrom(t, e, "198.51.100.1")
	if y1 == nil {
		t.Fatalf("y1: %d", status)
	}
	first(y1)
	first(x1)
	first(x2)
	if e.gw.Seated() != 7*connCost {
		t.Errorf("%d bytes counted, want 7 connections", e.gw.Seated())
	}
}

// TestSubscriptionsCount: subscriptions take memory too, about 420 bytes
// each; thousands of them on each of many connections would take the
// memory of a small server, though no frame waits. They share the budget
// of the connections (TestSeats): over it, a connection that has the 1000
// subscriptions the draft requires gets `limit` for another one, and
// nobody is closed for it. Each is given back once: when the box goes,
// when the get fails, when the connection closes.
func TestSubscriptionsCount(t *testing.T) {
	e := setup(t, gateway.Options{MaxSeats: 3*connCost + 2100*subCost})
	codes := []string{e.newCode(t, nil, nil), e.newCode(t, nil, nil)} // 1000 boxes each
	w := dial(t, e)
	boxes := make([]secret, 1100)
	for i := range boxes {
		boxes[i] = newSecret()
		if m := w.answer(w.put(boxes[i], record(10), map[string]any{"invite": codes[i%2]})); m["t"] != "ok" {
			t.Fatal(m)
		}
	}
	live := func(s secret, token [32]byte) map[string]any {
		return map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(token[:]), "after": 1, "live": true}
	}
	// the answers, by code: "end" or the code of err
	subscribe := func(c *client, bs []secret) map[string]int {
		got := map[string]int{}
		for _, s := range bs {
			m := c.answer(c.request(live(s, s.token)))
			code, _ := m["code"].(string)
			got[cmp.Or(code, m["t"].(string))]++
		}
		return got
	}
	a, b := dial(t, e), dial(t, e)
	if got := subscribe(a, boxes); got["end"] != len(boxes) {
		t.Fatalf("first connection: %v", got)
	}
	// 1100 + 1000 fill the budget; then nothing beyond the 1000 the draft requires
	if got := subscribe(b, boxes); got["end"] != 1000 || got["limit"] != 100 {
		t.Errorf("second connection: %v", got)
	}
	if n := e.gw.Subscribed(); n != 2100*512 {
		t.Errorf("2100 subscriptions are counted as %d bytes", n)
	}
	// a failed live get, and one asked again, change nothing
	var wrong [32]byte
	if m := w.answer(w.request(live(boxes[1050], wrong))); m["t"] != "err" || m["code"] == "limit" {
		t.Errorf("a wrong token: %v", m)
	}
	subscribe(b, boxes[:1])
	if n := e.gw.Subscribed(); n != 2100*512 {
		t.Errorf("after a failed get and a repeated one: %d bytes", n)
	}
	// a deleted box gives back the subscriptions of all three
	if m := w.answer(w.request(map[string]any{"t": "del", "box": b64(boxes[0].id[:]), "token": b64(boxes[0].token[:])})); m["t"] != "ok" {
		t.Fatal(m)
	}
	for _, x := range []*client{a, b} {
		if m := x.next(); m["t"] != "gone" {
			t.Fatalf("instead of gone: %v", m)
		}
	}
	if n := e.gw.Subscribed(); n != 2098*512 {
		t.Errorf("after gone: %d bytes, want %d", n, 2098*512)
	}
	if e.gw.Queued() != 0 {
		t.Errorf("%d bytes of frames counted for subscriptions", e.gw.Queued())
	}
	for _, x := range []*client{a, b} {
		x.ws.CloseNow()
	}
	for range 100 {
		if e.gw.Subscribed() == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if n := e.gw.Subscribed(); n != 0 {
		t.Errorf("%d bytes still counted after every connection closed", n)
	}
}
