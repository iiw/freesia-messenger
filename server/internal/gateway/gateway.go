// Package gateway serves the Freesia transport: the WebSocket endpoint on
// the secret path, the silent first request, commands, subscriptions,
// keepalive and the `here` command. Every other HTTP request gets an
// ordinary web response.
package gateway

import (
	"context"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/gateway/internal/proto"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
)

// Version is the highest protocol version this server implements.
const Version = 1

const (
	sendQueueBytes = 32 << 20 // outgoing frames held per connection (draft, section "Limits")
	getQueueBytes  = 8 << 20  // a get waits while more than this is queued
	writeChunk     = 32 << 10 // a longer message goes out in fragments, with room for Pings between them
	maxGetLimit    = 1000     // records in one answer to get

	defaultMaxSubscriptions = 5000 // per connection

	// Draft, section "Keepalive and Reconnection".
	defaultPingInterval = 30 * time.Second
	defaultPongTimeout  = 60 * time.Second // after the Ping
)

// Options configure the gateway.
type Options struct {
	SecretPath       string
	RootPage         []byte // nil: an empty page at "/"
	Network          platform.Network
	MaxSubscriptions int           // per connection; 0: defaultMaxSubscriptions
	MaxQueued        int           // bytes of frames that all connections together hold; 0: defaultMemory
	MaxSeats         int           // bytes counted for the connections and their subscriptions (seats); 0: defaultSeats
	FirstTimeout     time.Duration // for the first request; 0: 10 s
	PingInterval     time.Duration // 0: 30 s
	PongTimeout      time.Duration // for the answer to a Ping; 0: 60 s
	WriteTimeout     time.Duration // a client that takes nothing of a frame for so long is dropped; 0: 60 s
	Limits           Limits        // fields left at 0: DefaultLimits
}

// Limits are the limits per network address: so many events per minute
// (per second for puts), with bursts. How many connections an address
// has open is not limited: seats. A field left at 0 takes its value from
// DefaultLimits.
type Limits = platform.RateLimits

// DefaultLimits are used for limits left at 0.
var DefaultLimits = Limits{ConnPerMinute: 60, ConnBurst: 30, FailPerMinute: 10, FailBurst: 20,
	PutPerSecond: 100, PutBurst: 500}

// Gateway is the WebSocket front end.
type Gateway struct {
	opt     Options
	box     *box.Service
	invites *invite.Service
	push    *push.Service
	log     *slog.Logger

	connLimit *platform.IPLimiter // new connections
	putLimit  *platform.IPLimiter // put requests
	failLimit *platform.IPLimiter // failed token and invite code checks

	mem    *memory
	seats  *seats
	closes closeLog // connections closed with 1013, for the log

	mu     sync.RWMutex
	subs   map[[32]byte]map[*conn]struct{}
	open   map[*conn]struct{} // every WebSocket connection
	conns  map[*conn]struct{} // the connections that got hi
	online map[string]int     // endpoint → open connections that sent here
	shut   bool               // Shutdown was called
	dels   sync.WaitGroup     // deletions running, also of clients that left
}

// New creates the gateway. Its RecordAppended and BoxesDeleted handle the
// box module's events.
func New(opt Options, boxes *box.Service, invites *invite.Service, pushes *push.Service, log *slog.Logger) *Gateway {
	if opt.MaxSubscriptions == 0 {
		opt.MaxSubscriptions = defaultMaxSubscriptions
	}
	if opt.MaxQueued == 0 {
		opt.MaxQueued = defaultMemory()
	}
	if opt.MaxSeats == 0 {
		opt.MaxSeats = defaultSeats()
	}
	if opt.FirstTimeout == 0 {
		opt.FirstTimeout = 10 * time.Second
	}
	if opt.PingInterval == 0 {
		opt.PingInterval = defaultPingInterval
	}
	if opt.PongTimeout == 0 {
		opt.PongTimeout = defaultPongTimeout
	}
	if opt.WriteTimeout == 0 {
		opt.WriteTimeout = time.Minute
	}
	opt.Limits = opt.Limits.Or(DefaultLimits)
	l := opt.Limits
	return &Gateway{
		opt:       opt,
		box:       boxes,
		invites:   invites,
		push:      pushes,
		log:       log,
		connLimit: platform.NewLimiter[netip.Addr](l.ConnPerMinute, time.Minute, l.ConnBurst),
		putLimit:  platform.NewLimiter[netip.Addr](l.PutPerSecond, time.Second, l.PutBurst),
		failLimit: platform.NewLimiter[netip.Addr](l.FailPerMinute, time.Minute, l.FailBurst),
		mem:       newMemory(opt.MaxQueued),
		seats:     newSeats(opt.MaxSeats),
		subs:      map[[32]byte]map[*conn]struct{}{},
		open:      map[*conn]struct{}{},
		conns:     map[*conn]struct{}{},
		online:    map[string]int{},
	}
}

// closeLog counts the connections closed to bound memory, and says so in
// the log at once and then at most once a minute, with how many since the
// last line: the operator sees it happen, a flood of closes does not
// flood the log.
type closeLog struct {
	mu               sync.Mutex
	last             time.Time
	all, full, seats int // since the last line: closed for the frames of all connections, for one queue, for room
}

// Why a connection is closed to bound memory.
const (
	closeFrames = iota // the frames of all connections (memory)
	closeQueue         // its own send queue
	closeSeats         // room for the connections and subscriptions of others (seats)
)

func (g *Gateway) noteClose(why int) {
	g.closes.mu.Lock()
	defer g.closes.mu.Unlock()
	switch why {
	case closeFrames:
		g.closes.all++
	case closeQueue:
		g.closes.full++
	default:
		g.closes.seats++
	}
	if time.Since(g.closes.last) < time.Minute {
		return
	}
	g.log.Warn("connections closed to bound memory (status 1013; clients reconnect)",
		"for_all_connections", g.closes.all, "queue_of_one_full", g.closes.full,
		"for_room_of_others", g.closes.seats,
		"memory_limit_mib", g.opt.MaxQueued>>20, "connection_memory_mib", g.opt.MaxSeats>>20)
	g.closes.last, g.closes.all, g.closes.full, g.closes.seats = time.Now(), 0, 0, 0
}

// Queued returns the bytes of the frames that the connections hold.
func (g *Gateway) Queued() int {
	g.mem.mu.Lock()
	defer g.mem.mu.Unlock()
	return g.mem.used
}

// Subscribed returns the bytes counted for the subscriptions of all
// connections.
func (g *Gateway) Subscribed() int {
	g.seats.mu.Lock()
	defer g.seats.mu.Unlock()
	return g.seats.subs
}

// Seated returns the bytes counted for the connections and their
// subscriptions, those waiting for their first request included.
func (g *Gateway) Seated() int {
	g.seats.mu.Lock()
	defer g.seats.mu.Unlock()
	return g.seats.used + g.seats.waiting
}

// Connections returns the number of open WebSocket connections that got
// hi.
func (g *Gateway) Connections() int {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return len(g.conns)
}

// Shutdown closes every WebSocket connection and waits until they and the
// deletions they began have ended or ctx is done. A connection that got hi is closed with status
// 1001; one that did not is dropped without a close frame, since the
// server says nothing before hi. Connections that arrive later are dropped
// the same way.
func (g *Gateway) Shutdown(ctx context.Context) {
	g.mu.Lock()
	g.shut = true
	open := make([]*conn, 0, len(g.open))
	for c := range g.open {
		open = append(open, c)
	}
	g.mu.Unlock()
	for _, c := range open {
		c.goAway()
	}
	for _, c := range open {
		select {
		case <-c.done:
		case <-ctx.Done():
			return
		}
	}
	// what follows a deletion (push subscriptions, gone) needs the database
	ended := make(chan struct{})
	go func() {
		g.dels.Wait()
		close(ended)
	}()
	select {
	case <-ended:
	case <-ctx.Done():
	}
}

// track adds a new connection to the open ones; false after Shutdown.
func (g *Gateway) track(c *conn) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.shut {
		return false
	}
	g.open[c] = struct{}{}
	return true
}

// untrack removes a connection that has ended.
func (g *Gateway) untrack(c *conn) {
	g.mu.Lock()
	delete(g.open, c)
	g.mu.Unlock()
	close(c.done)
}

// ServeHTTP answers every request: the WebSocket endpoint on the secret
// path, the operator's page at "/", 404 elsewhere (draft, section "Silent
// Server").
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == g.opt.SecretPath && isUpgrade(r) {
		ip := g.opt.Network.ClientIP(r)
		if !g.connLimit.Allow(ip) || g.failLimit.Wait(ip) > 0 || !g.seats.admit(ip) {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		var joined *conn
		defer func() { g.seats.leave(ip, joined) }()
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true, // any Origin: anyone may host a client
			CompressionMode:    websocket.CompressionDisabled,
		})
		if err != nil {
			return
		}
		ws.SetReadLimit(-1) // frames are limited by the gateway itself
		c := newConn(g, ws, ip)
		g.seats.join(ip, c)
		joined = c
		if !g.track(c) {
			ws.CloseNow()
			return
		}
		defer g.untrack(c)
		c.run()
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if r.URL.Path == "/" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			w.Write(g.opt.RootPage)
		}
		return
	}
	w.WriteHeader(http.StatusNotFound)
}

func headerHasToken(r *http.Request, name, token string) bool {
	for _, v := range r.Header.Values(name) {
		for _, t := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(t), token) {
				return true
			}
		}
	}
	return false
}

func isUpgrade(r *http.Request) bool {
	if r.Method != http.MethodGet || r.ProtoMajor != 1 || r.ProtoMinor < 1 {
		return false
	}
	if !headerHasToken(r, "Connection", "upgrade") || !headerHasToken(r, "Upgrade", "websocket") {
		return false
	}
	if r.Header.Get("Sec-WebSocket-Version") != "13" {
		return false
	}
	_, err := proto.DecodeStd(r.Header.Get("Sec-WebSocket-Key"), 16)
	return err == nil
}

func (g *Gateway) isOnline(endpoint string) bool {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.online[endpoint] > 0
}

// RecordAppended sends a new record to the subscribers of its box, then
// asks push to notify the devices that are not online.
func (g *Gateway) RecordAppended(e box.RecordAppended) {
	var f *frame
	g.mu.RLock()
	for c := range g.subs[e.Box] {
		if c == e.Origin {
			continue
		}
		if f == nil {
			f = &frame{data: proto.Rec(0, e.Box[:], e.Seq, e.TS, e.Data)}
		}
		c.deliver(e.Box, e.Seq, f)
	}
	g.mu.RUnlock()
	g.push.OnRecord(e.Box, g.isOnline)
}

// BoxesDeleted sends gone to the subscribers of deleted boxes and ends
// their subscriptions.
func (g *Gateway) BoxesDeleted(e box.BoxesDeleted) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, b := range e.Boxes {
		for c := range g.subs[b] {
			c.gone(b)
		}
		delete(g.subs, b)
	}
}

// subscribe registers c for a box.
func (g *Gateway) subscribe(c *conn, b [32]byte) {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.subs[b]
	if m == nil {
		m = map[*conn]struct{}{}
		g.subs[b] = m
	}
	m[c] = struct{}{}
}

func (g *Gateway) unsubscribe(c *conn, b [32]byte) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.unsubscribeLocked(c, b)
}

func (g *Gateway) unsubscribeLocked(c *conn, b [32]byte) {
	if m := g.subs[b]; m != nil {
		delete(m, c)
		if len(m) == 0 {
			delete(g.subs, b)
		}
	}
}

func (g *Gateway) register(c *conn) {
	g.mu.Lock()
	g.conns[c] = struct{}{}
	g.mu.Unlock()
}

func (g *Gateway) forget(c *conn, boxes [][32]byte, here string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.conns, c)
	for _, b := range boxes {
		g.unsubscribeLocked(c, b)
	}
	if here != "" {
		if g.online[here]--; g.online[here] <= 0 {
			delete(g.online, here)
		}
	}
}

func (g *Gateway) setOnline(endpoint string) {
	g.mu.Lock()
	g.online[endpoint]++
	g.mu.Unlock()
}
