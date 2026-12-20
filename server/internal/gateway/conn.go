package gateway

import (
	"context"
	"errors"
	"io"
	"net/netip"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/gateway/internal/proto"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
)

const (
	maxText   = 65535
	maxBinary = 2 + 65535 + box.MaxRecord

	// The approximate size of the requests read but not yet executed, per
	// connection. The reader stops only beyond it, so that Pongs still
	// arrive while requests wait for the database.
	maxQueuedBytes = 32 << 20
)

type outFrame struct {
	binary bool
	*frame
}

func text(data []byte) outFrame { return outFrame{frame: &frame{data: data}} }

type inFrame struct {
	binary bool
	data   []byte
	held   int // bytes counted for it
}

// sub is a subscription of one connection to one box. While the get that
// made it is being answered it is pending: new records wait in buf. After
// the get's end, only records above its head are sent (protocol draft,
// section "Subscriptions"): a record stored just before the get can have
// its event arrive after the end.
type sub struct {
	pending bool
	head    int64
	buf     []pendingRec
	bufSize int
}

type pendingRec struct {
	seq   int64
	frame *frame
}

type conn struct {
	g      *Gateway
	ws     *websocket.Conn
	ip     netip.Addr
	ctx    context.Context // the WebSocket's reads, writes and Pings; cancelled last
	cancel context.CancelFunc
	reqCtx context.Context // the execution of requests; cancelled when the connection ends
	reqEnd context.CancelFunc
	done   chan struct{} // closed when the connection has ended

	mu      sync.Mutex
	subs    map[[32]byte]*sub
	queue   []outFrame // to the writer
	queued  int
	wake    chan struct{}
	room    chan struct{} // the writer took a frame: the worker may read more records
	in      []request     // from the reader to the worker, in order
	inBytes int
	inWake  chan struct{} // the worker may have a request
	inRoom  chan struct{} // the reader may queue again
	writing bool          // the writer has a frame in hand
	fullAt  time.Time     // when the socket was last full: the end of a write that had to wait
	closing bool
	hi      bool // hi was sent
	here    string

	pongMu   sync.Mutex
	lastPong time.Time
	lostOnce sync.Once
}

func newConn(g *Gateway, ws *websocket.Conn, ip netip.Addr) *conn {
	ctx, cancel := context.WithCancel(context.Background())
	reqCtx, reqEnd := context.WithCancel(ctx)
	return &conn{g: g, ws: ws, ip: ip, ctx: ctx, cancel: cancel, reqCtx: reqCtx, reqEnd: reqEnd,
		done: make(chan struct{}), subs: map[[32]byte]*sub{}, wake: make(chan struct{}, 1), room: make(chan struct{}, 1),
		inWake: make(chan struct{}, 1), inRoom: make(chan struct{}, 1)}
}

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// read returns the next frame, or an error with the close status to use.
// What it reads is counted as it arrives: a client may send a long frame
// and stop before its end. The first frame does not wait for room, since
// its time is limited.
func (c *conn) read(ctx context.Context, first bool) (inFrame, websocket.StatusCode, error) {
	typ, r, err := c.ws.Reader(ctx)
	if err != nil {
		return inFrame{}, 0, err
	}
	limit := maxText
	if typ == websocket.MessageBinary {
		limit = maxBinary
	}
	f := inFrame{binary: typ == websocket.MessageBinary}
	for {
		if len(f.data) == cap(f.data) {
			// a frame that is not small is a record, and most are as long
			// as a record can be: the rest is made room for at once
			large := len(f.data) >= 64<<10
			size := max(512, 2*cap(f.data))
			if large {
				size = limit + 1
			}
			more := false
			if held := size + frameExtra; large && !first {
				if more = c.g.mem.reserve(c, held-f.held); more {
					f.held = held
				}
			} else {
				more = c.g.mem.hold(c, held-f.held)
				f.held = held
			}
			if !more {
				f.data = nil
				c.g.mem.hold(c, -f.held)
				<-c.ctx.Done() // after the close frame: run would end without it
				return inFrame{}, 0, c.ctx.Err()
			}
			f.data = append(make([]byte, 0, size), f.data...)
		}
		// in pieces: the library returns only when all it was asked for is here
		n, err := r.Read(f.data[len(f.data):min(cap(f.data), len(f.data)+writeChunk)])
		if (len(f.data)+n)/writeChunk > len(f.data)/writeChunk {
			c.g.mem.moved(c)
		}
		f.data = f.data[:len(f.data)+n]
		if len(f.data) > limit {
			c.g.mem.hold(c, -f.held)
			return inFrame{}, websocket.StatusMessageTooBig, errors.New("frame too large")
		}
		if err == io.EOF {
			return f, 0, nil
		}
		if err != nil {
			c.g.mem.hold(c, -f.held)
			return inFrame{}, 0, err
		}
	}
}

// refuse closes a connection whose first request was not accepted. The
// closure is the same whatever the reason.
func (c *conn) refuse() {
	c.g.failLimit.Take(c.ip)
	c.ws.Close(websocket.StatusPolicyViolation, "")
}

// run serves the connection. After the first frame, run reads and queues
// requests, while a worker accepts the first request, sends hi and
// executes the requests in order. Waiting for the database stops only the
// worker: the reader goes on, so Pongs arrive and a client that leaves is
// noticed.
func (c *conn) run() {
	// A context deadline on a read would drop the connection without a
	// close frame, so the first-request timeout closes it with a timer,
	// the same way as a refused request. It ends with the first frame: a
	// first request that waits for the database is not refused.
	var once sync.Once
	refuse := func() { once.Do(c.refuse) }
	timer := time.AfterFunc(c.g.opt.FirstTimeout, refuse)
	f, _, err := c.read(c.ctx, true)
	if err != nil || !timer.Stop() {
		c.g.mem.hold(c, -f.held)
		refuse()
		c.cancel()
		return
	}
	done := make(chan struct{})
	go func() {
		c.work(f)
		close(done)
	}()
	c.readRequests(done)
	// Queued requests are dropped, and the one the worker is executing
	// ends before cleanup: otherwise it could add a subscription or a here
	// that cleanup has already passed, and they would stay forever.
	c.mu.Lock()
	c.closing = true
	c.mu.Unlock()
	signal(c.inWake)
	c.reqEnd()
	<-done
	c.cleanup()
	c.cancel()
}

// readRequests reads and queues requests until the connection ends.
func (c *conn) readRequests(done <-chan struct{}) {
	for {
		f, status, err := c.read(c.ctx, false)
		if err == nil {
			var r request
			if r, status = parse(f); status == 0 {
				if !c.enqueue(r, done) {
					c.g.mem.hold(c, -f.held)
					return
				}
				continue
			}
			c.g.mem.hold(c, -f.held)
		}
		if status != 0 {
			c.mu.Lock()
			hi := c.hi
			c.mu.Unlock()
			if !hi {
				// A bad frame after a first request that waits for the
				// database: the closure before hi is always the same.
				status = websocket.StatusPolicyViolation
			}
			c.closeWith(status)
		}
		return
	}
}

// enqueue queues a request for the worker, waiting while the queue is
// full; false if the connection ends meanwhile.
func (c *conn) enqueue(r request, done <-chan struct{}) bool {
	for {
		c.mu.Lock()
		if c.closing {
			c.mu.Unlock()
			return false
		}
		if len(c.in) == 0 || c.inBytes+r.size <= maxQueuedBytes {
			c.in = append(c.in, r)
			c.inBytes += r.size
			c.mu.Unlock()
			signal(c.inWake)
			return true
		}
		c.mu.Unlock()
		select {
		case <-c.inRoom:
		case <-done:
			return false
		case <-c.ctx.Done():
			return false
		}
	}
}

// next takes the next queued request; false when the connection ends.
func (c *conn) next() (request, bool) {
	for {
		c.mu.Lock()
		if c.closing {
			c.mu.Unlock()
			return request{}, false
		}
		if len(c.in) > 0 {
			r := c.in[0]
			c.in[0] = request{}
			c.in = c.in[1:]
			if len(c.in) == 0 {
				c.in = nil
			}
			c.inBytes -= r.size
			c.mu.Unlock()
			signal(c.inRoom)
			return r, true
		}
		c.mu.Unlock()
		select {
		case <-c.inWake:
		case <-c.reqCtx.Done():
			return request{}, false
		}
	}
}

// work accepts or refuses the first request, then executes the queued
// requests one after another (draft, section "Requests and Responses").
func (c *conn) work(first inFrame) {
	req, ok := c.accept(first)
	if !ok {
		c.g.mem.hold(c, -first.held)
		if c.reqCtx.Err() == nil {
			c.refuse()
		}
		return
	}
	c.g.register(c)
	// Nothing, not even a Ping, goes out before hi (draft, section "Silent
	// Server"). A client that leaves meanwhile is noticed by the reader.
	c.lastPong = time.Now()
	c.mu.Lock()
	c.hi = true
	c.sendLocked(text(proto.Hi(Version, box.MaxRecord, c.g.push.PublicKey())))
	c.mu.Unlock()
	// after hi: a seated connection closed for room gets 1013, never the
	// 1008 a client takes for a refusal of its box
	c.g.seats.seated(c)
	go c.writer()
	go c.pinger()
	for ok {
		c.execute(req)
		c.g.mem.hold(c, -req.size)
		req, ok = c.next()
	}
}

func (c *conn) cleanup() {
	c.mu.Lock()
	boxes := make([][32]byte, 0, len(c.subs))
	for b := range c.subs {
		boxes = append(boxes, b)
	}
	here := c.here
	c.dropQueuesLocked() // it gives back the frames that subscriptions hold
	// none is delivered or ended any more: each is given back once
	clear(c.subs)
	c.g.seats.unsubscribed(c, len(boxes))
	c.mu.Unlock()
	c.g.forget(c, boxes, here)
	c.ws.CloseNow()
}

// closeWith closes the connection with a status, unless it is closing
// already. Only the reader calls it, before run's cleanup: a close started
// in another goroutine would race with the CloseNow of cleanup, which then
// drops the close frame.
func (c *conn) closeWith(status websocket.StatusCode) {
	c.mu.Lock()
	closing := c.closing
	c.closing = true
	c.mu.Unlock()
	if !closing {
		c.ws.Close(status, "")
	}
}

// closeLocked starts closing the connection with a status, once, from any
// goroutine; the reader then sees the read fail and returns.
func (c *conn) closeLocked(status websocket.StatusCode) {
	if c.closing {
		return
	}
	c.closing = true
	c.dropQueuesLocked()
	go func() {
		c.ws.Close(status, "")
		c.cancel()
	}()
}

// overflow closes the connection that holds most when all of them hold
// too much. The client reconnects and continues from its cursors. Before
// hi it looks like any first request that is not accepted.
func (c *conn) overflow() {
	c.mu.Lock()
	status := websocket.StatusTryAgainLater
	if !c.hi {
		status = websocket.StatusPolicyViolation
	}
	c.closeLocked(status)
	c.mu.Unlock()
	c.g.noteClose(closeFrames)
	// The memory is needed now. The close frame has left by then, unless
	// the client does not read; it would take no close frame either.
	time.AfterFunc(250*time.Millisecond, c.cancel)
}

// evict closes a connection of the address that takes most room, for the
// connections and subscriptions of others (seats). The client reconnects
// later, with growing delays.
func (c *conn) evict() {
	c.mu.Lock()
	status := websocket.StatusTryAgainLater
	if !c.hi {
		status = websocket.StatusPolicyViolation
	}
	c.closeLocked(status)
	c.mu.Unlock()
	c.g.noteClose(closeSeats)
	time.AfterFunc(250*time.Millisecond, c.cancel)
}

// dropQueuesLocked gives up what waits on a connection that is closing.
func (c *conn) dropQueuesLocked() {
	for _, f := range c.queue {
		c.g.mem.give(c, f.frame)
	}
	for _, r := range c.in {
		c.g.mem.hold(c, -r.size)
	}
	for _, s := range c.subs {
		for _, p := range s.buf {
			c.g.mem.give(c, p.frame)
		}
		s.buf, s.bufSize = nil, 0
	}
	c.queue, c.queued, c.in, c.inBytes = nil, 0, nil, 0
}

// goAway closes the connection for a server shutdown: with status 1001
// after hi, without a close frame before it. The reader then sees the read
// fail and run ends the connection as usual.
func (c *conn) goAway() {
	c.mu.Lock()
	if c.hi {
		c.closeLocked(websocket.StatusGoingAway)
		c.mu.Unlock()
		return
	}
	closing := c.closing
	c.closing = true
	c.mu.Unlock()
	if !closing {
		c.ws.CloseNow()
	}
}

// send queues a frame for the writer; it closes the connection with 1013
// when the queue is over its byte limit.
func (c *conn) send(f outFrame) {
	c.mu.Lock()
	c.sendLocked(f)
	c.mu.Unlock()
}

func (c *conn) sendLocked(f outFrame) {
	if c.closing {
		return
	}
	if c.queued+len(f.data) > sendQueueBytes {
		// The client reconnects and continues from its cursors.
		c.closeLocked(websocket.StatusTryAgainLater)
		go c.g.noteClose(closeQueue) // c.mu is held
		return
	}
	c.g.mem.take(c, f.frame)
	c.queue = append(c.queue, f)
	c.queued += len(f.data)
	signal(c.wake)
}

func (c *conn) writer() {
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-c.wake:
		}
		for {
			c.mu.Lock()
			c.writing = len(c.queue) > 0
			if !c.writing {
				c.mu.Unlock()
				break
			}
			f := c.queue[0]
			c.queue[0] = outFrame{}
			c.queue = c.queue[1:]
			c.queued -= len(f.data)
			c.mu.Unlock()
			signal(c.room)
			// the time runs from the last fragment the client took, not
			// from the start: a 1 MiB record takes longer than a minute
			// below about 17 KB/s, and would be cut at every try
			wctx, cancel := context.WithCancelCause(c.ctx)
			stall := time.AfterFunc(c.g.opt.WriteTimeout, func() { cancel(errStalled) })
			began := time.Now()
			err := c.write(wctx, f, func() { stall.Reset(c.g.opt.WriteTimeout) })
			if now := time.Now(); now.Sub(began) > slowWrite {
				c.mu.Lock()
				c.fullAt = now
				c.mu.Unlock()
			}
			stall.Stop()
			timedOut := errors.Is(context.Cause(wctx), errStalled)
			cancel(nil)
			c.g.mem.moved(c)
			c.g.mem.give(c, f.frame)
			if err != nil {
				if timedOut {
					c.lost()
				}
				c.cancel()
				return
			}
		}
	}
}

// write sends one message. A long one goes out in fragments: the library
// gives a Ping that began just before, or the answer to the client's own,
// 5 seconds to get its turn, and on a slow link a message sent whole keeps
// it waiting for longer. Each fragment also shows that the client takes
// what it is sent (memory.moved, and took for the writer's timeout).
func (c *conn) write(ctx context.Context, f outFrame, took func()) error {
	typ := websocket.MessageText
	if f.binary {
		typ = websocket.MessageBinary
	}
	if len(f.data) <= writeChunk {
		return c.ws.Write(ctx, typ, f.data)
	}
	w, err := c.ws.Writer(ctx, typ)
	if err != nil {
		return err
	}
	for p := range slices.Chunk(f.data, writeChunk) {
		if _, err := w.Write(p); err != nil {
			return err
		}
		c.g.mem.moved(c)
		took()
	}
	return w.Close()
}

// errStalled ends a write whose client took nothing for WriteTimeout.
var errStalled = errors.New("the client takes nothing")

// slowWrite is how long a write takes at least that had to wait for room in
// the socket's buffer.
const slowWrite = 100 * time.Millisecond

// flowing reports whether the client is still taking what it was sent: the
// writer is at work, or the socket was full less than a Ping interval ago.
// A Ping sent then can do harm. The system lets a full buffer empty by a
// good part before it takes more, for many seconds on a slow link, and the
// library closes the connection when a Ping waits for longer than 5. It
// would tell nothing either: the writer itself notices a client that takes
// nothing, and the client sees that the server is there.
func (c *conn) flowing() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.writing || len(c.queue) > 0 || time.Since(c.fullAt) < c.g.opt.PingInterval
}

// pinger sends a Ping every interval, unless a long answer is under way,
// and closes a connection that does not answer in time (draft, section
// "Keepalive and Reconnection").
func (c *conn) pinger() {
	t := time.NewTicker(c.g.opt.PingInterval)
	defer t.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-t.C:
		}
		if c.flowing() {
			continue
		}
		silent, err := c.ping()
		if err != nil {
			if silent && c.ctx.Err() == nil {
				c.lost()
			}
			c.cancel()
			return
		}
		c.pongMu.Lock()
		c.lastPong = time.Now()
		c.pongMu.Unlock()
	}
}

// ping sends a Ping and waits for its Pong; silent tells that the client
// did not take the Ping or did not answer it in time, and did not leave.
func (c *conn) ping() (silent bool, err error) {
	for {
		ctx, cancel := context.WithTimeout(c.ctx, c.g.opt.PongTimeout)
		err = c.ws.Ping(ctx)
		timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
		cancel()
		if timedOut {
			return true, err
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			return silent, err
		}
		// The library's own 5 seconds passed. Either the Ping has not had
		// its turn yet, behind a message the client is still receiving:
		// the writer notices when that takes too long. Or the Ping got
		// stuck on its way, the library closed the connection, and the
		// next try says so.
		silent = true
	}
}

// lost drops a connection whose client has stopped answering. For a
// device that sent here it then asks push to notify it of records it may
// have missed (draft, section "Server" of "Push Notifications").
func (c *conn) lost() {
	c.mu.Lock()
	here := c.here
	c.mu.Unlock()
	c.lostOnce.Do(func() {
		if here != "" {
			c.pongMu.Lock()
			since := c.lastPong
			c.pongMu.Unlock()
			c.g.push.NotifyIfMissed(here, since)
		}
		c.ws.CloseNow()
	})
}

// deliver sends a record of a subscribed box, or keeps it while the
// subscription is pending.
func (c *conn) deliver(b [32]byte, seq int64, f *frame) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.subs[b]
	if s == nil || c.closing {
		return
	}
	if s.pending {
		c.g.mem.take(c, f)
		s.buf = append(s.buf, pendingRec{seq: seq, frame: f})
		s.bufSize += len(f.data)
		if s.bufSize > sendQueueBytes {
			c.closeLocked(websocket.StatusTryAgainLater)
			go c.g.noteClose(closeQueue) // c.mu is held
		}
		return
	}
	if seq > s.head {
		c.sendLocked(outFrame{binary: true, frame: f})
	}
}

// gone ends the subscription to a deleted box.
func (c *conn) gone(b [32]byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.subs[b]; !ok {
		return
	}
	for _, p := range c.subs[b].buf {
		c.g.mem.give(c, p.frame)
	}
	delete(c.subs, b)
	c.g.seats.unsubscribed(c, 1)
	c.sendLocked(text(proto.Gone(b[:])))
}

// db runs f with the request context, waiting while the database cannot
// be reached: the request gets no answer until it can.
func (c *conn) db(f func(ctx context.Context) error) error {
	return platform.WaitDB(c.reqCtx, c.g.log, func() error { return f(c.reqCtx) })
}

// drop closes the connection without a close frame, as a network failure
// would, when a write may or may not have been stored: the client
// reconnects, reads the box and resends only what it does not find (draft,
// section "Keepalive and Reconnection").
func (c *conn) drop(err error) {
	c.g.log.Warn("connection dropped: " + err.Error())
	c.mu.Lock()
	c.closing = true
	c.mu.Unlock()
	c.ws.CloseNow()
}

func (c *conn) answerErr(n int64, err error) {
	var code box.Error
	var retry int64
	switch {
	case c.reqCtx.Err() != nil:
		return // the connection ends
	case errors.Is(err, platform.ErrOutcomeUnknown):
		c.drop(err)
		return
	case errors.Is(err, box.ErrBusy):
		code, retry = box.ErrLimit, box.BusyRetry.Milliseconds()
	case errors.As(err, &code):
	case errors.Is(err, push.ErrBad):
		code = box.ErrBad
	case errors.Is(err, push.ErrFull):
		code = box.ErrLimit
	default:
		var re push.RetryError
		if errors.As(err, &re) {
			code, retry = box.ErrLimit, max(re.Retry.Milliseconds(), 1)
		} else {
			// A database or other internal failure: the request may be
			// sent again later.
			c.g.log.Error("request failed", "err", err)
			code, retry = box.ErrLimit, 1000
		}
	}
	if code == box.ErrDenied {
		c.g.failLimit.Take(c.ip)
	}
	c.send(text(proto.Err(n, string(code), retry)))
}

func (c *conn) limited(n int64, d time.Duration) bool {
	if d <= 0 {
		return false
	}
	c.send(text(proto.Err(n, string(box.ErrLimit), max(d.Milliseconds(), 1))))
	return true
}

func (c *conn) execute(r request) {
	if r.err != nil {
		c.send(text(proto.Err(r.n, string(box.ErrBad), 0)))
		return
	}
	if r.t != "here" && c.limited(r.n, c.g.failLimit.Wait(c.ip)) {
		return
	}
	switch r.t {
	case "put":
		c.execPut(r)
	case "get":
		c.execGet(r)
	case "del":
		c.execDel(r)
	case "push":
		c.execPush(r)
	case "here":
		c.execHere(r)
	default:
		c.answerErr(r.n, box.ErrBad)
	}
}

func (c *conn) execPut(r request) {
	if c.limited(r.n, c.g.putLimit.Take(c.ip)) {
		return
	}
	var res box.PutResult
	err := c.db(func(ctx context.Context) (err error) {
		res, err = c.g.box.Put(ctx, box.PutRequest{Box: r.box, Token: r.token, Expect: r.expect,
			Invite: r.invite, Owner: r.owner, Record: r.record, Origin: c})
		return err
	})
	if err != nil {
		// invite is a failed code check only when the request carried a
		// code; for an existing box it means that its code is disabled,
		// and the client, which holds the right token, may still read and
		// delete.
		if r.invite != nil && errors.Is(err, box.ErrInvite) {
			c.g.failLimit.Take(c.ip)
		}
		c.answerErr(r.n, err)
		return
	}
	c.send(text(proto.OK(r.n, res.Seq, res.Gen)))
}

// waitRoom waits until the writer has sent most of the queued frames;
// false when the connection ends. The records of a get are read no faster
// than the client takes them: a client may ask for many boxes at once, and
// their answers together can be far larger than the send queue.
func (c *conn) waitRoom() bool {
	for {
		c.mu.Lock()
		closing, queued := c.closing, c.queued
		c.mu.Unlock()
		if closing {
			return false
		}
		if queued <= getQueueBytes && (queued == 0 || !c.g.mem.tight()) {
			return true
		}
		select {
		case <-c.room:
		case <-c.reqCtx.Done():
			return false
		}
	}
}

func (c *conn) execGet(r request) {
	if !c.waitRoom() {
		return
	}
	created := false
	if r.live {
		var ok bool
		if created, ok = c.addSub(r.box); !ok {
			c.answerErr(r.n, box.ErrLimit)
			return
		}
	}
	var res box.GetResult
	size := 0 // the room held for the answer
	release := func() { c.g.mem.hold(c, -size); size = 0 }
	get := func(ctx context.Context) (err error) {
		if size == 0 {
			size = c.g.mem.reserveGet(c)
		}
		if res, err = c.g.box.Get(ctx, r.box, r.token, r.after, r.limit, size); err != nil {
			release() // no room is kept while the database is away
		}
		return err
	}
	err := c.db(get)
	for err == nil && res.Need > 0 {
		release()
		if !c.g.mem.reserve(c, res.Need) {
			err = c.reqCtx.Err()
			break
		}
		size = res.Need
		err = c.db(get)
	}
	if err != nil {
		if created {
			c.mu.Lock()
			if s := c.subs[r.box]; s != nil {
				for _, p := range s.buf {
					c.g.mem.give(c, p.frame)
				}
				delete(c.subs, r.box)
				c.g.seats.unsubscribed(c, 1)
			}
			c.mu.Unlock()
			c.g.unsubscribe(c, r.box)
		}
		c.answerErr(r.n, err)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	release() // from here on the frames count: not both, which could pass the limit
	if created {
		c.g.seats.fit(c)
	}
	for _, rec := range res.Records {
		c.sendLocked(outFrame{binary: true, frame: &frame{data: proto.Rec(r.n, r.box[:], rec.Seq, rec.TS, rec.Data)}})
	}
	c.sendLocked(text(proto.End(r.n, res.Head, res.More, res.Gen)))
	if s := c.subs[r.box]; created && s != nil {
		buf := s.buf
		s.pending, s.head, s.buf, s.bufSize = false, res.Head, nil, 0
		for _, p := range buf {
			if p.seq > s.head {
				c.sendLocked(outFrame{binary: true, frame: p.frame})
			}
			c.g.mem.give(c, p.frame)
		}
	}
}

// addSub adds a pending subscription to a box for a get with live, unless
// the connection has one already (created is false then); false when the
// connection holds as many subscriptions as it may.
func (c *conn) addSub(b [32]byte) (created, ok bool) {
	c.mu.Lock()
	if _, ok := c.subs[b]; ok {
		c.mu.Unlock()
		return false, true
	}
	if len(c.subs) >= c.g.opt.MaxSubscriptions || !c.g.seats.subscribe(c, len(c.subs)) {
		c.mu.Unlock()
		return false, false
	}
	c.subs[b] = &sub{pending: true} // given back where it ends: gone, execGet, cleanup
	c.mu.Unlock()
	c.g.subscribe(c, b)
	return true, true
}

func (c *conn) execDel(r request) {
	// A deletion goes on when its client leaves (box.Del), for minutes if
	// it is large. The connection must not wait for it: until cleanup the
	// device counts as online and gets no notifications.
	res := make(chan error, 1)
	c.g.dels.Add(1)
	go func() {
		defer c.g.dels.Done()
		res <- c.db(func(ctx context.Context) error { return c.g.box.Del(ctx, r.box, r.token, r.upto, r.owner) })
	}()
	var err error
	select {
	case err = <-res:
	case <-c.reqCtx.Done():
		return
	}
	if err != nil {
		c.answerErr(r.n, err)
		return
	}
	c.send(text(proto.OK(r.n, 0, 0)))
}

func (c *conn) execPush(r request) {
	if !c.g.push.Acceptable(r.endpoint) {
		c.answerErr(r.n, box.ErrBad)
		return
	}
	// Both steps can be repeated: adding an existing pair and removing an
	// absent one succeed. So a write whose connection broke needs no
	// platform.ErrOutcomeUnknown: like a read, it is tried again once the
	// database can be reached.
	err := c.db(func(ctx context.Context) error {
		a, err := c.g.box.Authenticate(ctx, r.box, r.token)
		switch {
		case err != nil:
			return err
		case !a.Exists:
			return box.ErrNotFound
		case !a.Match:
			return box.ErrDenied
		}
		if r.off {
			return c.g.push.Unsubscribe(ctx, r.box, r.endpoint)
		}
		return c.g.push.Subscribe(ctx, r.box, r.endpoint, c.ip)
	})
	if err != nil {
		c.answerErr(r.n, err)
		return
	}
	c.send(text(proto.OK(r.n, 0, 0)))
}

func (c *conn) execHere(r request) {
	c.mu.Lock()
	ok := c.here == "" && c.g.push.Enabled()
	if ok {
		c.here = r.endpoint
	}
	c.mu.Unlock()
	if !ok {
		c.answerErr(r.n, box.ErrBad)
		return
	}
	c.g.setOnline(r.endpoint)
	c.send(text(proto.OK(r.n, 0, 0)))
}
