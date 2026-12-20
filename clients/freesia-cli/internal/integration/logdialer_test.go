package integration

import (
	"context"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// logDialer logs failed requests, to see what the server refuses.
type logDialer struct{ t *testing.T }

type logConn struct {
	wire.Conn
	t *testing.T
}

func (d logDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	c, err := wire.WSDialer{}.Dial(ctx, server, wake)
	if err != nil {
		d.t.Logf("dial: %v", err)
		return nil, err
	}
	d.t.Logf("dial ok")
	return logConn{c, d.t}, nil
}

func (c logConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	f, err := c.Conn.Put(ctx, r)
	if err != nil {
		c.t.Logf("put %x invite=%q: %v", r.Box[:4], r.Invite, err)
	}
	return f, err
}

func (c logConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	recs, f, err := c.Conn.Get(ctx, r)
	if err != nil {
		c.t.Logf("get %x: %v", r.Box[:4], err)
	}
	return recs, f, err
}

func (c logConn) Del(ctx context.Context, r wire.DelReq) error {
	err := c.Conn.Del(ctx, r)
	if err != nil {
		c.t.Logf("del %x: %v", r.Box[:4], err)
	}
	return err
}
