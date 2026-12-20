package integration

import (
	"context"
	"io"
	"net"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// cutDialer reaches the server through a local TCP relay, so that a test
// can break the connections the way a network does (a ws:// server only): no WebSocket close,
// the sockets just go away. With loseOK set, the next put is stored by
// the server and its ok is lost with the connection.
type cutDialer struct {
	ln     net.Listener
	target string
	mu     sync.Mutex
	conns  []net.Conn
	loseOK atomic.Bool
}

func newCutDialer(t *testing.T, server string) *cutDialer {
	u, err := url.Parse(server)
	must(t, err)
	if u.Scheme != "ws" {
		// through the relay the address no longer matches the certificate
		t.Skip("the relay needs a server reached over ws://")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	d := &cutDialer{ln: ln, target: u.Host}
	t.Cleanup(func() { ln.Close(); d.cut() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s, err := net.Dial("tcp", d.target)
			if err != nil {
				c.Close()
				continue
			}
			d.mu.Lock()
			d.conns = append(d.conns, c, s)
			d.mu.Unlock()
			go func() { io.Copy(s, c); s.Close() }()
			go func() { io.Copy(c, s); c.Close() }()
		}
	}()
	return d
}

// cut breaks every connection through the relay.
func (d *cutDialer) cut() {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, c := range d.conns {
		if tc, ok := c.(*net.TCPConn); ok {
			tc.SetLinger(0) // a reset, as a lost network gives
		}
		c.Close()
	}
	d.conns = nil
}

func (d *cutDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	u, err := url.Parse(server)
	if err != nil {
		return nil, err
	}
	u.Host = d.ln.Addr().String()
	c, err := wire.WSDialer{}.Dial(ctx, u.String(), wake)
	if err != nil {
		return nil, err
	}
	return cutConn{c, d}, nil
}

type cutConn struct {
	wire.Conn
	d *cutDialer
}

func (c cutConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	f, err := c.Conn.Put(ctx, r)
	if err == nil && c.d.loseOK.CompareAndSwap(true, false) {
		c.d.cut()
		return nil, wire.ErrLost
	}
	return f, err
}

func openVia(t *testing.T, home string, d wire.Dialer) *engine.Engine {
	t.Helper()
	st, err := engine.LoadState(home)
	must(t, err)
	e := engine.New(st, d)
	e.Timeout = 60 * time.Second
	e.Warn = func(m string) { t.Logf("warn: %s", m) }
	t.Cleanup(func() { e.Close() })
	return e
}

// records reads the messages box of chat key with a connection of its
// own and returns the records whose plaintext holds want.
func records(t *testing.T, server string, e *engine.Engine, key, want string) [][]byte {
	t.Helper()
	k := fcrypto.BoxKeys(e.Chat(key).Secret)
	c, err := wire.WSDialer{}.Dial(context.Background(), server, nil)
	must(t, err)
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	recs, _, err := c.Get(ctx, wire.GetReq{Box: k.ID, Token: k.Token})
	must(t, err)
	var out [][]byte
	for _, r := range recs {
		if pt, err := fcrypto.Open(k, r.Record); err == nil && strings.Contains(string(pt), want) {
			out = append(out, r.Record)
		}
	}
	return out
}

// putAgain stores record in the messages box of chat key once more, as
// a client whose ok was lost and that sent the record again would.
func putAgain(t *testing.T, server string, e *engine.Engine, key string, record []byte) {
	t.Helper()
	k := fcrypto.BoxKeys(e.Chat(key).Secret)
	c, err := wire.WSDialer{}.Dial(context.Background(), server, nil)
	must(t, err)
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err = c.Put(ctx, wire.PutReq{Box: k.ID, Token: k.Token, Record: record})
	must(t, err)
}

// A put whose ok was lost with a reset connection, a record stored twice
// and a connection reset while following a chat (plan, section 8,
// "Whole protocol"): every message is shown once on both clients.
func TestDroppedConnectionAndDuplicateRecord(t *testing.T) {
	server, invite := env(t)
	alice := newAccount(t, "Alice")
	d := newCutDialer(t, server)
	bob := openVia(t, t.TempDir(), d)
	must(t, bob.CreateAccount(server, invite, "Bob"))
	ka, kb := connect(t, alice, bob, "Bob")
	once := func(text string) {
		t.Helper()
		for _, c := range []struct {
			e   *engine.Engine
			key string
		}{{alice, ka}, {bob, kb}} {
			n := 0
			for _, s := range texts(c.e, c.key) {
				if strings.HasSuffix(s, text) {
					n++
				}
			}
			if n != 1 {
				t.Errorf("%q shown %d times: %q", text, n, texts(c.e, c.key))
			}
		}
	}

	// the ok of Bob's put is lost with the connection: he finds his
	// record when he reads the chat again, and does not send it twice
	d.loseOK.Store(true)
	if err := bob.SendText(kb, "ok lost"); err != nil {
		t.Logf("send: %v", err)
	}
	must(t, bob.Sync())
	if d.loseOK.Load() {
		t.Fatal("no put lost its ok")
	}
	if n := len(records(t, server, alice, ka, "ok lost")); n != 1 {
		t.Fatalf("the server holds the record %d times", n)
	}
	must(t, alice.Sync())
	once("ok lost")

	// the same record stored twice (a client that sent it again)
	must(t, bob.SendText(kb, "stored twice"))
	recs := records(t, server, alice, ka, "stored twice")
	putAgain(t, server, alice, ka, recs[0])
	if n := len(records(t, server, alice, ka, "stored twice")); n != 2 {
		t.Fatalf("the server holds the record %d times, want 2", n)
	}
	must(t, alice.Sync())
	must(t, bob.Sync())
	once("stored twice")

	// Bob's connection is reset while he follows the chat; Alice writes
	// meanwhile, and Bob reads it once he is connected again
	d.cut()
	must(t, alice.SendText(ka, "written during the drop"))
	must(t, bob.Sync())
	once("written during the drop")
}
