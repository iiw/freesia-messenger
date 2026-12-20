package gateway

import (
	"context"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/gateway/internal/proto"
)

// request is a parsed client request. err is set when the request is
// invalid but has a valid n: it is answered with bad.
type request struct {
	size int // bytes held until it is executed: the whole frame, which record is a part of

	t    string
	n    int64
	err  error
	v    int64
	hasV bool

	box, token [32]byte
	expect     *int64
	invite     *string
	owner      *[32]byte
	record     []byte

	after int64
	limit int
	live  bool

	upto *int64

	endpoint string
	off      bool
}

// parse reads a frame into a request. A frame that cannot be answered,
// because it is not a JSON object, is malformed or has no valid n, gives
// a close status instead (draft, section "Protocol Errors").
func parse(f inFrame) (request, websocket.StatusCode) {
	var obj proto.Object
	var record []byte
	var err error
	if f.binary {
		h, rec, ok := proto.SplitBinary(f.data)
		if !ok {
			return request{}, websocket.StatusPolicyViolation
		}
		if obj, err = proto.ParseObject(h); err != nil {
			return request{}, websocket.StatusPolicyViolation
		}
		record = rec
	} else if obj, err = proto.ParseObject(f.data); err != nil {
		return request{}, websocket.StatusPolicyViolation
	}
	n, present, err := obj.Int("n")
	if !present || err != nil || n < 1 {
		return request{}, websocket.StatusPolicyViolation
	}
	r := request{n: n, size: f.held}
	r.v, r.hasV, err = obj.Int("v")
	if err != nil {
		r.hasV = false
	}
	t, present, err := obj.String("t")
	if !present || err != nil {
		r.err = proto.ErrInvalid
		return r, 0
	}
	r.t = t
	if f.binary != (t == "put") {
		r.err = proto.ErrInvalid
		return r, 0
	}
	r.err = r.fill(obj, record)
	return r, 0
}

func required32(obj proto.Object, name string, dst *[32]byte) error {
	v, present, err := obj.Bytes32(name)
	if err != nil {
		return err
	}
	if !present {
		return proto.ErrInvalid
	}
	*dst = v
	return nil
}

func optional32(obj proto.Object, name string) (*[32]byte, error) {
	v, present, err := obj.Bytes32(name)
	if err != nil || !present {
		return nil, err
	}
	return &v, nil
}

func optionalInt(obj proto.Object, name string, min int64) (*int64, error) {
	v, present, err := obj.Int(name)
	if err != nil || !present {
		return nil, err
	}
	if v < min {
		return nil, proto.ErrInvalid
	}
	return &v, nil
}

func (r *request) fill(obj proto.Object, record []byte) error {
	var err error
	switch r.t {
	case "put", "get", "del", "push":
		if err = required32(obj, "box", &r.box); err != nil {
			return err
		}
		if err = required32(obj, "token", &r.token); err != nil {
			return err
		}
	}
	switch r.t {
	case "put":
		r.record = record
		if r.expect, err = optionalInt(obj, "expect", 0); err != nil {
			return err
		}
		inv, present, err := obj.String("invite")
		if err != nil {
			return err
		}
		if present {
			r.invite = &inv
		}
		r.owner, err = optional32(obj, "owner")
		return err
	case "get":
		after, err := optionalInt(obj, "after", 0)
		if err != nil {
			return err
		}
		if after != nil {
			r.after = *after
		}
		limit, err := optionalInt(obj, "limit", 1)
		if err != nil {
			return err
		}
		r.limit = 100
		if limit != nil {
			r.limit = int(min(*limit, maxGetLimit))
		}
		r.live, _, err = obj.Bool("live")
		return err
	case "del":
		if r.upto, err = optionalInt(obj, "upto", 1); err != nil {
			return err
		}
		r.owner, err = optional32(obj, "owner")
		return err
	case "push":
		ep, present, err := obj.String("endpoint")
		if err != nil || !present {
			return proto.ErrInvalid
		}
		r.endpoint = ep
		r.off, _, err = obj.Bool("off")
		return err
	case "here":
		ep, present, err := obj.String("endpoint")
		if err != nil || !present || !proto.ValidEndpoint(ep) {
			return proto.ErrInvalid
		}
		r.endpoint = ep
		return nil
	}
	return proto.ErrInvalid
}

// logAcceptErr logs a failure of the database that closes a connection as a
// wrong token does: nothing else would tell the owner why.
func (c *conn) logAcceptErr(err error) {
	if c.reqCtx.Err() == nil { // else the connection ended meanwhile
		c.g.log.Error("a first request could not be checked", "err", err)
	}
}

// accept decides whether a connection's first request is accepted
// (protocol draft, section "Silent Server").
func (c *conn) accept(f inFrame) (request, bool) {
	r, status := parse(f)
	if status != 0 || r.err != nil || !r.hasV || r.v < 1 {
		return r, false
	}
	switch r.t {
	case "put":
		if len(r.record) == 0 || len(r.record) > box.MaxRecord {
			return r, false
		}
	case "get", "del":
	case "push":
		if !c.g.push.Acceptable(r.endpoint) {
			return r, false
		}
	default:
		return r, false
	}
	// While the database cannot be reached the request waits, without
	// hi and without a close.
	var a box.Auth
	err := c.db(func(ctx context.Context) (err error) {
		a, err = c.g.box.Authenticate(ctx, r.box, r.token)
		return err
	})
	if err != nil {
		c.logAcceptErr(err)
		return r, false
	}
	if r.t == "put" && !a.Exists {
		if r.invite == nil {
			return r, false
		}
		var ok bool
		err := c.db(func(ctx context.Context) (err error) {
			ok, err = c.g.invites.Valid(ctx, *r.invite)
			return err
		})
		if err != nil {
			c.logAcceptErr(err)
		}
		return r, ok && err == nil
	}
	if !a.Match {
		return r, false
	}
	if r.t == "del" && r.upto != nil && *r.upto > a.Head {
		return r, false
	}
	return r, true
}
