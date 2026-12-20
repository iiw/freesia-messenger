package wire

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// Version is the highest protocol version this client implements.
const Version = 1

// Errors of a connection.
var (
	// ErrNotAccepted: the connection closed before hi arrived.
	ErrNotAccepted = errors.New("the server did not accept the request")
	// ErrLost: the connection was lost after hi.
	ErrLost = errors.New("connection lost")
	// errTooMuch and errFlood: the server broke the rules on what it sends
	// (sections "get: Read Records" and "Subscriptions").
	errTooMuch = fmt.Errorf("%w: the server sent records that were not asked for", ErrLost)
	errFlood   = fmt.Errorf("%w: too many new records arrived at once", ErrLost)
	// ErrRateLimited: the server answered the upgrade with HTTP 429.
	ErrRateLimited = errors.New("the server refused a new connection for now (HTTP 429)")
)

// ServerError is an err frame.
type ServerError struct {
	Code     string
	Retry    uint64
	HasRetry bool
}

func (e *ServerError) Error() string {
	if e.HasRetry {
		return fmt.Sprintf("server error %s (retry after %d ms)", e.Code, e.Retry)
	}
	return "server error " + e.Code
}

// Code returns the error code of err, or "" when err is not a server
// error. A code this client does not know is reported as "bad".
func Code(err error) string {
	var se *ServerError
	if !errors.As(err, &se) {
		return ""
	}
	switch se.Code {
	case "bad", "denied", "notfound", "conflict", "toolarge", "limit", "invite":
		return se.Code
	}
	return "bad"
}

// RetryAfter returns the time after which a request refused with limit may
// be sent again; ok is false for any other error, and for a limit that
// names no time (the quota).
func RetryAfter(err error) (ms uint64, ok bool) {
	var se *ServerError
	if !errors.As(err, &se) || se.Code != "limit" || !se.HasRetry {
		return 0, false
	}
	return se.Retry, true
}

// Rec is a record delivered by the server.
type Rec struct {
	Box    [32]byte
	Seq    uint64
	TS     uint64
	Record []byte
}

// Event is something a connection delivers outside a response.
type Event struct {
	Kind string // "rec", "gone" or "closed"
	Rec  Rec    // rec
	Box  [32]byte
}

// PutReq is a put request.
type PutReq struct {
	Box    [32]byte
	Token  [32]byte
	Expect *uint64
	Invite string
	Owner  []byte
	Record []byte
}

// GetReq is a get request.
type GetReq struct {
	Box   [32]byte
	Token [32]byte
	After uint64
	Limit uint64 // 0: server default
	Live  bool
	// Quiet is how long the answer may bring no further record before the
	// connection is taken for lost (0: for as long as the context lasts).
	Quiet time.Duration
	// Patience, unless it is 0, is how long the answer may take as a whole:
	// this time and, for what has arrived, the time Pace gives it.
	Patience time.Duration
}

// Pace is how many bytes a second a server must deliver, so that reading
// from it goes on however long it takes.
const Pace = 16 << 10

// PaceTime is how long n bytes take at Pace.
func PaceTime(n int) time.Duration { return time.Duration(n) * time.Second / Pace }

// RecordCost is what a record costs besides its content: its frame on the
// way here, and its place in memory.
const RecordCost = 512

// DefaultLimit is how many records a get without limit asks for (the
// draft's default for `limit`).
const DefaultLimit = 100

// maxQueued is how much the subscription events that wait for TakeEvents
// may take up. A connection with more is closed, and what it brought is
// read again in portions.
const maxQueued = 64 << 20

// DelReq is a del request.
type DelReq struct {
	Box   [32]byte
	Token [32]byte
	Upto  uint64 // 0: delete the box
	Owner []byte
}

// Conn is a connection to one server, as the engine sees it.
type Conn interface {
	// Put stores a record and returns the ok frame.
	Put(ctx context.Context, r PutReq) (*Frame, error)
	// Get reads records and returns them with the end frame.
	Get(ctx context.Context, r GetReq) ([]Rec, *Frame, error)
	// Del deletes records or a box.
	Del(ctx context.Context, r DelReq) error
	// TakeEvents returns and clears the queued subscription events.
	TakeEvents() []Event
	// Hi returns the hi frame, or nil before it arrived.
	Hi() *Frame
	// Alive reports whether the connection is open.
	Alive() bool
	// Idle returns how long nothing has arrived (frames or pings).
	Idle() time.Duration
	// Close closes the connection.
	Close()
}

// Dialer opens connections. wake receives a value whenever events are
// queued on a connection.
type Dialer interface {
	Dial(ctx context.Context, server string, wake chan<- struct{}) (Conn, error)
}

// WSDialer dials real WebSocket connections.
type WSDialer struct{}

type call struct {
	// box, seq and left tell which records a get may still get: of this box,
	// above seq, and at most left of them.
	box  [32]byte
	seq  uint64
	left uint64
	size int // of recs, with RecordCost for each
	recs []Rec
	more chan struct{} // receives a value when a record of the answer came
	done chan struct{}
	end  *Frame
	err  error
}

type wsConn struct {
	ws     *websocket.Conn
	wake   chan<- struct{}
	ctx    context.Context
	cancel context.CancelFunc

	mu       sync.Mutex
	nextN    uint64
	sentAny  bool
	pending  map[uint64]*call
	events   []Event
	queued   int // size of events, with RecordCost for each
	hi       *Frame
	closed   bool
	closeErr error

	last atomic.Int64 // unix nanos of the last frame or ping
}

// Dial opens a WebSocket connection to the server address. Nothing is
// sent until the first request.
func (WSDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (Conn, error) {
	c := &wsConn{wake: wake, pending: map[uint64]*call{}}
	c.touch()
	ws, resp, err := websocket.Dial(ctx, server, &websocket.DialOptions{
		HTTPClient: &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
		OnPingReceived: func(context.Context, []byte) bool { c.touch(); return true },
		OnPongReceived: func(context.Context, []byte) { c.touch() },
	})
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusTooManyRequests {
			return nil, ErrRateLimited
		}
		return nil, fmt.Errorf("%w: %v", ErrLost, err)
	}
	ws.SetReadLimit(2 + MaxText + fcrypto.MaxRecord + 4096)
	c.ws = ws
	c.ctx, c.cancel = context.WithCancel(context.Background())
	go c.readLoop()
	return c, nil
}

func (c *wsConn) touch() { c.last.Store(time.Now().UnixNano()) }

func (c *wsConn) Idle() time.Duration { return time.Since(time.Unix(0, c.last.Load())) }

func (c *wsConn) Hi() *Frame {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hi
}

func (c *wsConn) Alive() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.closed
}

func (c *wsConn) TakeEvents() []Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	ev := c.events
	c.events = nil
	c.queued = 0
	return ev
}

func (c *wsConn) Close() {
	c.ws.Close(websocket.StatusNormalClosure, "")
	c.shutdown(ErrLost)
}

func (c *wsConn) notify() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *wsConn) shutdown(err error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	if c.hi == nil {
		err = ErrNotAccepted
	}
	c.closeErr = err
	for n, cl := range c.pending {
		cl.err = err
		close(cl.done)
		delete(c.pending, n)
	}
	c.events = append(c.events, Event{Kind: "closed"})
	c.mu.Unlock()
	if c.cancel != nil {
		c.cancel()
	}
	c.notify()
}

func (c *wsConn) readLoop() {
	for {
		typ, data, err := c.ws.Read(c.ctx)
		if err != nil {
			c.shutdown(ErrLost)
			return
		}
		c.touch()
		var h *ijson.Value
		var record []byte
		if typ == websocket.MessageBinary {
			h, record, err = DecodeBinary(data)
		} else {
			h, err = ijson.ParseObject(data)
		}
		var f *Frame
		if err == nil {
			f, err = ParseFrame(h, record, typ == websocket.MessageBinary)
		}
		if err != nil {
			err = ErrLost
		} else {
			err = c.dispatch(f)
		}
		if err != nil {
			// first the requests, which must not wait for the server to
			// agree to the close
			c.shutdown(err)
			c.ws.Close(websocket.StatusPolicyViolation, "")
			return
		}
	}
}

// dispatch hands a frame to the request it answers or to the events. An
// error means that the server sent what nobody asked for, and the
// connection must be closed: everything kept here is bounded by what this
// client asked, never by what the server likes to send.
func (c *wsConn) dispatch(f *Frame) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch f.T {
	case "hi":
		if c.hi == nil {
			c.hi = f
		}
	case "rec":
		var box [32]byte
		copy(box[:], f.Box)
		r := Rec{Box: box, Seq: f.Seq, TS: f.TS, Record: f.Record}
		if f.HasN {
			if cl := c.pending[f.N]; cl != nil {
				if cl.left == 0 || box != cl.box || r.Seq <= cl.seq {
					return errTooMuch
				}
				cl.left--
				cl.seq = r.Seq
				cl.size += len(r.Record) + RecordCost
				cl.recs = append(cl.recs, r)
				select {
				case cl.more <- struct{}{}:
				default:
				}
			}
			return nil
		}
		return c.queue(Event{Kind: "rec", Rec: r})
	case "gone":
		var box [32]byte
		copy(box[:], f.Box)
		return c.queue(Event{Kind: "gone", Box: box})
	case "ok", "end", "err":
		cl := c.pending[f.N]
		if cl == nil {
			return nil
		}
		delete(c.pending, f.N)
		if f.T == "err" {
			cl.err = &ServerError{Code: f.Code, Retry: f.Retry, HasRetry: f.HasRetry}
		}
		cl.end = f
		close(cl.done)
	}
	return nil
}

// queue keeps an event for TakeEvents. c.mu is held.
func (c *wsConn) queue(ev Event) error {
	c.queued += len(ev.Rec.Record) + RecordCost
	if c.queued > maxQueued {
		return errFlood
	}
	c.events = append(c.events, ev)
	c.notify()
	return nil
}

// request sends one request and waits for its final frame, for as long as
// want (zero for a put or a del, which no record answers) allows.
func (c *wsConn) request(ctx context.Context, t string, members []ijson.Member, record []byte, want GetReq) (*call, error) {
	c.mu.Lock()
	if c.closed {
		err := c.closeErr
		c.mu.Unlock()
		return nil, err
	}
	c.nextN++
	n := c.nextN
	first := !c.sentAny
	c.sentAny = true
	cl := &call{box: want.Box, seq: want.After, left: want.Limit, more: make(chan struct{}, 1), done: make(chan struct{})}
	c.pending[n] = cl
	c.mu.Unlock()

	h := RequestHeader(t, first, n, members)
	var err error
	if record != nil {
		err = c.ws.Write(ctx, websocket.MessageBinary, EncodeBinary(h, record))
	} else {
		err = c.ws.Write(ctx, websocket.MessageText, h)
	}
	if err != nil {
		c.shutdown(ErrLost)
		c.mu.Lock()
		e := c.closeErr
		c.mu.Unlock()
		return nil, e
	}
	var silent <-chan time.Time
	var timer *time.Timer
	start := time.Now()
	// wait is how long the next record or the end may take
	wait := func() time.Duration {
		d := want.Quiet
		if want.Patience > 0 {
			c.mu.Lock()
			left := want.Patience + PaceTime(cl.size) - time.Since(start)
			c.mu.Unlock()
			if d == 0 || left < d {
				d = max(left, 1)
			}
		}
		return d
	}
	if d := wait(); d > 0 {
		timer = time.NewTimer(d)
		defer timer.Stop()
		silent = timer.C
	}
waiting:
	for {
		select {
		case <-cl.done:
			return cl, cl.err
		case <-cl.more:
			if timer != nil {
				timer.Reset(wait())
			}
		case <-silent:
			break waiting
		case <-ctx.Done():
			break waiting
		}
	}
	// A response that never comes leaves the connection unusable for
	// ordering; treat it as lost, without waiting for the server to agree
	// to the close.
	c.ws.CloseNow()
	c.shutdown(ErrLost)
	return nil, ErrLost
}

// RequestHeader builds the JSON of a request: t, then v on the first
// request of a connection, then n and the members.
func RequestHeader(t string, first bool, n uint64, members []ijson.Member) []byte {
	h := ijson.Obj().Set("t", ijson.S(t))
	if first {
		h.Set("v", ijson.N(Version))
	}
	h.Set("n", ijson.N(n))
	h.O = append(h.O, members...)
	return h.Encode()
}

// BoxMembers returns the box and token members of a request.
func BoxMembers(box, token [32]byte) []ijson.Member {
	return []ijson.Member{
		{Name: "box", Value: ijson.Bin(box[:])},
		{Name: "token", Value: ijson.Bin(token[:])},
	}
}

func (c *wsConn) Put(ctx context.Context, r PutReq) (*Frame, error) {
	m := BoxMembers(r.Box, r.Token)
	if r.Expect != nil {
		m = append(m, ijson.Member{Name: "expect", Value: ijson.N(*r.Expect)})
	}
	if r.Invite != "" {
		m = append(m, ijson.Member{Name: "invite", Value: ijson.S(r.Invite)})
	}
	if r.Owner != nil {
		m = append(m, ijson.Member{Name: "owner", Value: ijson.Bin(r.Owner)})
	}
	cl, err := c.request(ctx, "put", m, r.Record, GetReq{})
	if err != nil {
		return nil, err
	}
	if !cl.end.HasSeq || cl.end.T != "ok" {
		return nil, ErrLost
	}
	return cl.end, nil
}

func (c *wsConn) Get(ctx context.Context, r GetReq) ([]Rec, *Frame, error) {
	m := BoxMembers(r.Box, r.Token)
	if r.After > 0 {
		m = append(m, ijson.Member{Name: "after", Value: ijson.N(r.After)})
	}
	if r.Limit > 0 {
		m = append(m, ijson.Member{Name: "limit", Value: ijson.N(r.Limit)})
	}
	if r.Live {
		m = append(m, ijson.Member{Name: "live", Value: ijson.True()})
	}
	if r.Limit == 0 {
		r.Limit = DefaultLimit // the server's default too
	}
	cl, err := c.request(ctx, "get", m, nil, r)
	if err != nil {
		return nil, nil, err
	}
	if cl.end.T != "end" {
		return nil, nil, ErrLost
	}
	return cl.recs, cl.end, nil
}

func (c *wsConn) Del(ctx context.Context, r DelReq) error {
	m := BoxMembers(r.Box, r.Token)
	if r.Upto > 0 {
		m = append(m, ijson.Member{Name: "upto", Value: ijson.N(r.Upto)})
	}
	if r.Owner != nil {
		m = append(m, ijson.Member{Name: "owner", Value: ijson.Bin(r.Owner)})
	}
	_, err := c.request(ctx, "del", m, nil, GetReq{})
	return err
}
