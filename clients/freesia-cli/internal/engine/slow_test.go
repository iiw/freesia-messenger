package engine

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// getDialer counts its open connections and answers every get with get.
type getDialer struct {
	srv  *fakeserver.Server
	open int
	get  func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error)
}

type getConn struct {
	wire.Conn
	d      *getDialer
	closed bool
}

func (d *getDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	c, err := d.srv.Dial(ctx, s, w)
	d.open++
	return &getConn{Conn: c, d: d}, err
}

func (c *getConn) Close() {
	if !c.closed {
		c.closed = true
		c.d.open--
	}
	c.Conn.Close()
}

func (c *getConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	return c.d.get(c.Conn, ctx, r)
}

// An answer that takes longer than Timeout arrives: Timeout limits the
// time without any record, not the whole answer.
func TestAnswerLongerThanTimeout(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, bob.SendText(kb, "hello"))
	must(t, alice.Close())
	alice.Timeout = 100 * time.Millisecond
	alice.dialer = &getDialer{srv: srv, get: func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		if r.Quiet != alice.Timeout {
			t.Errorf("the time without a record is limited to %v", r.Quiet)
		}
		select {
		case <-ctx.Done():
			return nil, nil, wire.ErrLost
		case <-time.After(3 * alice.Timeout):
		}
		return c.Get(ctx, r)
	}}
	must(t, alice.Sync())
	if got := texts(alice, ka); !slices.Contains(got, "Bob: hello") {
		t.Errorf("messages %q", got)
	}
}

// A server that answers every get with an error leaves no connection open.
func TestNoConnectionLeftAfterAnError(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	must(t, alice.Close())
	d := &getDialer{srv: srv, get: func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		return nil, nil, &wire.ServerError{Code: "limit"}
	}}
	alice.dialer = d
	for range 3 {
		if alice.Sync() == nil {
			t.Error("sync reports success")
		}
		alice.retryAt = nil
	}
	if d.open != 0 {
		t.Errorf("%d connections are open", d.open)
	}
}
