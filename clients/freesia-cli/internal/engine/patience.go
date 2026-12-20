package engine

import (
	"context"
	"errors"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// How long a sync waits for one server that is not the account's own. Any
// contact chooses the server of the chat they offer, and one that is slow,
// or wants this client to wait, must not hold up what the user does on the
// others. Time in which the server delivers at wire.Pace is free: a long
// history on a slow link is read to its end.
const (
	foreignWait = 60 * time.Second
	// foreignLongest limits the whole time, however much arrives.
	foreignLongest = 10 * time.Minute
	// A server that used up its time gets less for a while.
	foreignWaitShort    = 15 * time.Second
	foreignLongestShort = 2 * time.Minute
)

// errTooLong is returned for a request to a server whose time in this
// sync is used up, whether it was sent or not. Callers treat it like a
// lost connection.
var errTooLong error = tooLong{}

type tooLong struct{}

func (tooLong) Error() string {
	return "the server takes too long to answer; what is left waits for the next sync"
}

func (tooLong) Is(target error) bool { return target == wire.ErrLost }

// used is what a sync has waited for one server.
type used struct {
	waited  time.Duration
	reading time.Duration // the part of waited that gets took
	free    time.Duration // for what was delivered
	told    bool
}

// beginSync starts the time of a sync; the function it returns ends the
// limits. Within a sync nothing changes.
func (e *Engine) beginSync() func() {
	if e.waited != nil {
		return func() {}
	}
	e.waited = map[string]*used{}
	return func() { e.waited = nil }
}

// limited reports whether a sync limits its time with a server: not the
// account's own, nor the one where the user waits for a chat being joined
// or for a file being sent.
func (e *Engine) limited(server string) bool {
	if e.waited == nil || proto.SameServer(e.acct().Server, server) {
		return false
	}
	cs := e.st.Chats[e.joining]
	return (cs == nil || !proto.SameServer(cs.Server, server)) && (e.sendingTo == "" || !proto.SameServer(e.sendingTo, server))
}

// slow reports whether a server used up its time a short while ago.
func (e *Engine) slow(server string) bool {
	since := e.now().UnixMilli() - e.acct().Slow[proto.ServerKey(server)]
	return since >= 0 && since < silentFor.Milliseconds()
}

// timeLeft returns how long this sync may still wait for a server, and how
// long at most for records, whatever it delivers; ok is false when that is
// not limited.
func (e *Engine) timeLeft(server string) (left, longest time.Duration, ok bool) {
	if !e.limited(server) {
		return 0, 0, false
	}
	left, longest = e.foreignWait, e.foreignLongest
	if e.slow(server) {
		left, longest = min(left, foreignWaitShort), min(longest, foreignLongestShort)
	}
	if u := e.waited[proto.ServerKey(server)]; u != nil {
		left += u.free - u.waited
		longest -= u.reading
	}
	return left, longest, true
}

// timeIsUp reports whether this sync waits for a server no longer.
func (e *Engine) timeIsUp(server string) bool {
	left, longest, ok := e.timeLeft(server)
	return ok && min(left, longest) <= 0
}

// spend notes that a sync waited for a server for d, for records if
// reading, and got or handed over n bytes.
func (e *Engine) spend(server string, d time.Duration, reading bool, n int) {
	if !e.limited(server) {
		return
	}
	sk := proto.ServerKey(server)
	u := e.waited[sk]
	if u == nil {
		u = &used{}
		e.waited[sk] = u
	}
	u.waited += d
	if reading {
		u.reading += d
	}
	u.free += wire.PaceTime(n)
	if e.timeIsUp(server) && !e.slow(server) {
		if e.acct().Slow == nil {
			e.acct().Slow = map[string]int64{}
		}
		e.acct().Slow[sk] = e.now().UnixMilli()
	}
}

// warnServer tells the user that a server failed with err; that it takes
// too long only once per sync, which meets it several times.
func (e *Engine) warnServer(server string, err error) {
	if u := e.waited[proto.ServerKey(server)]; u != nil && err == errTooLong {
		if u.told {
			return
		}
		u.told = true
	}
	// listen says an outage once, and when the server is back (review 16:
	// "waiting before reconnecting" came every 5 s, 17,000 lines a day)
	if e.lostSaid != nil && (errors.Is(err, errWaiting) || errors.Is(err, wire.ErrLost)) {
		sk := proto.ServerKey(server)
		if _, said := e.lostSaid[sk]; said {
			return
		}
		e.lostSaid[sk] = server
	}
	e.warnf("%s: %v", server, err)
}

// retryConn sends a request again after the time an err frame with
// limit and retry names (section "err"), and keeps the time of a sync with
// a server that is not the account's own.
type retryConn struct {
	wire.Conn
	e      *Engine
	server string
}

const maxRetryWait = 60 * time.Second

// again waits as long as a server asked for and reports whether the
// request is to be sent again.
func (c *retryConn) again(err error, attempt int) bool {
	ms, ok := wire.RetryAfter(err)
	if attempt >= 8 || !ok || ms > uint64(maxRetryWait.Milliseconds()) {
		return false
	}
	d := time.Duration(ms) * time.Millisecond
	if left, _, ok := c.e.timeLeft(c.server); ok && d >= left {
		// the rest of the time would pass with nothing to show for it
		c.e.spend(c.server, left, false, 0)
		return false
	}
	time.Sleep(d)
	c.e.spend(c.server, d, false, 0)
	return true
}

// within makes a request that hands over n bytes, limited to the time
// left.
func (c *retryConn) within(ctx context.Context, n int, request func(context.Context) error) error {
	left, _, ok := c.e.timeLeft(c.server)
	if !ok {
		return request(ctx)
	}
	if left <= 0 {
		return errTooLong
	}
	ctx, cancel := context.WithTimeout(ctx, left+wire.PaceTime(n))
	defer cancel()
	start := time.Now()
	err := request(ctx)
	if err != nil {
		n = 0
	}
	c.e.spend(c.server, time.Since(start), false, n)
	return c.late(err)
}

// late names the reason when a connection was lost because the time was
// used up.
func (c *retryConn) late(err error) error {
	if errors.Is(err, wire.ErrLost) && c.e.timeIsUp(c.server) {
		return errTooLong
	}
	return err
}

func (c *retryConn) Put(ctx context.Context, r wire.PutReq) (f *wire.Frame, err error) {
	for i := 0; ; i++ {
		err = c.within(ctx, len(r.Record)+wire.RecordCost, func(ctx context.Context) (err error) {
			f, err = c.Conn.Put(ctx, r)
			return err
		})
		if !c.again(err, i) {
			return f, err
		}
	}
}

// Get limits how long an answer may bring nothing to Timeout, and starts no
// new try after that time.
func (c *retryConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	r.Quiet = c.e.Timeout
	first := time.Now()
	for i := 0; ; i++ {
		recs, f, err := c.get(ctx, r)
		if time.Since(first) > r.Quiet || !c.again(err, i) {
			return recs, f, err
		}
	}
}

func (c *retryConn) get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	left, longest, ok := c.e.timeLeft(c.server)
	if !ok {
		return c.Conn.Get(ctx, r)
	}
	if min(left, longest) <= 0 {
		return nil, nil, errTooLong
	}
	ctx, cancel := context.WithTimeout(ctx, longest)
	defer cancel()
	r.Patience = left
	start := time.Now()
	recs, f, err := c.Conn.Get(ctx, r)
	n := 0
	for _, x := range recs {
		n += len(x.Record) + wire.RecordCost
	}
	c.e.spend(c.server, time.Since(start), true, n)
	return recs, f, c.late(err)
}

func (c *retryConn) Del(ctx context.Context, r wire.DelReq) error {
	for i := 0; ; i++ {
		err := c.within(ctx, 0, func(ctx context.Context) error { return c.Conn.Del(ctx, r) })
		if !c.again(err, i) {
			return err
		}
	}
}
