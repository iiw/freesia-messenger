package engine

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"sort"
	"sync/atomic"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// Connections to servers (sections "Silent Server" and "Keepalive and
// Reconnection"): one per server, opened with the box most likely to
// exist, reopened with growing delays.

// Reconnection delays (section "Keepalive and Reconnection").
const (
	maxBackoff = 60 * time.Second
	minBackoff = time.Second
)

// How long a server may take to answer a new connection: to open it, and
// then to answer its first request with hi. A server that let the whole
// time pass once, such as one that is down behind a silent firewall, gets
// less for a while, so that one contact's server does not hold up every
// command; the account's own server and one the user is joining a chat on
// always get the whole time.
const (
	answerWithin      = 15 * time.Second
	answerWithinShort = 5 * time.Second
	silentFor         = time.Hour
)

// patience returns how long a server may take to answer.
func (e *Engine) patience(server string) time.Duration {
	cs := e.st.Chats[e.joining]
	if proto.SameServer(e.acct().Server, server) || cs != nil && proto.SameServer(cs.Server, server) {
		return e.answer
	}
	since := e.now().UnixMilli() - e.acct().Silent[proto.ServerKey(server)]
	if since < 0 || since >= silentFor.Milliseconds() {
		return e.answer
	}
	return min(e.answer, e.answerShort)
}

// silent records that a server did not answer within limit and returns
// the error for it.
func (e *Engine) silent(server string, limit time.Duration) error {
	if limit == e.answer { // a shorter wait proves less: it does not prolong itself
		if e.acct().Silent == nil {
			e.acct().Silent = map[string]int64{}
		}
		e.acct().Silent[proto.ServerKey(server)] = e.now().UnixMilli()
	}
	return fmt.Errorf("%w: no answer within %v", wire.ErrLost, limit)
}

// untilHi gives a request on a connection without hi the time of
// patience: after it, cancel ends the request. The returned function
// ends the wait; it takes the request's error and returns the one to use.
func (e *Engine) untilHi(s *srv, cancel func()) func(error) error {
	limit := e.patience(s.server)
	var late atomic.Bool
	timer := time.AfterFunc(limit, func() {
		if s.conn.Hi() == nil {
			late.Store(true)
			cancel()
		}
	})
	return func(err error) error {
		timer.Stop()
		if err == nil || !late.Load() {
			return err
		}
		return e.silent(s.server, limit)
	}
}

func (e *Engine) accepted(server string) bool {
	return slices.Contains(e.acct().Accepted, proto.ServerKey(server))
}

// Refused reports whether a server stopped accepting this client.
func (e *Engine) Refused(server string) bool {
	return slices.Contains(e.acct().Refused, proto.ServerKey(server))
}

// candidates lists the boxes on a server that the first request may
// name, the most likely to exist first.
func (e *Engine) candidates(server string) []string {
	var out []string
	a := e.acct()
	if cs := e.st.Chats[e.joining]; cs != nil && proto.SameServer(cs.Server, server) {
		out = append(out, e.joining)
	}
	if a.Stopped == "" && proto.SameServer(a.Server, server) {
		out = append(out, "")
	}
	var chats []string
	for k, cs := range e.st.Chats {
		if k != e.joining && cs.Following && cs.Deleted == "" && proto.SameServer(cs.Server, server) {
			chats = append(chats, k)
		}
	}
	sort.Slice(chats, func(i, j int) bool {
		a, b := e.st.Chats[chats[i]], e.st.Chats[chats[j]]
		if a.LastUsed != b.LastUsed {
			return a.LastUsed > b.LastUsed
		}
		return chats[i] < chats[j]
	})
	return append(out, chats...)
}

// stoppedRefused is why the account stops when its server refuses every
// box; sync --retry takes it back, since the server may only have been
// unwell.
const stoppedRefused = "the account's server refused the account box"

// ErrRefused is returned when a server closed the connection before hi.
var ErrRefused = errors.New("the server did not accept the address, the invite code or the key")

var errWaiting = errors.New("waiting before reconnecting")

// ErrNoLongerAccepted is returned when a server that accepted this
// client before refuses every box.
var ErrNoLongerAccepted = errors.New("the server no longer accepts this client")

func (e *Engine) dial(server string) (*srv, error) {
	delay := e.retryDelay
	for attempt := 0; ; attempt++ {
		limit := e.patience(server)
		if left, _, ok := e.timeLeft(server); ok {
			limit = min(limit, left)
		}
		if limit <= 0 {
			return nil, errTooLong
		}
		ctx, cancel := context.WithTimeout(context.Background(), limit)
		start := time.Now()
		c, err := e.dialer.Dial(ctx, server, e.wake)
		late := err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded)
		cancel()
		e.spend(server, time.Since(start), false, 0)
		if late {
			return nil, e.silent(server, limit)
		}
		if errors.Is(err, wire.ErrRateLimited) && attempt < 5 {
			// Retried with the reconnection delay (section "Silent Server").
			d := jitter(delay) + delay/2
			time.Sleep(d)
			e.spend(server, d, false, 0)
			delay = min(delay*2, maxBackoff)
			continue
		}
		if err != nil {
			return nil, err
		}
		return &srv{server: server, conn: &retryConn{Conn: c, e: e, server: server}, aside: map[[32]byte]map[uint64]wire.Rec{}, subscribed: map[[32]byte]bool{}}, nil
	}
}

// conn returns an open connection to a server. When it dials, the first
// request is a get with live for the most likely box, as the draft's
// section "Keepalive and Reconnection" says. With no box on that server
// yet, the connection is returned with nothing sent, and the caller's
// request is the first.
func (e *Engine) conn(server string) (*srv, error) {
	sk := proto.ServerKey(server)
	if e.timeIsUp(server) {
		return nil, errTooLong
	}
	if s := e.conns[sk]; s != nil && s.conn.Alive() {
		return s, nil
	}
	delete(e.conns, sk)
	if e.waiting(server) {
		return nil, errWaiting
	}
	cands := e.candidates(server)
	if len(cands) == 0 {
		s, err := e.dial(server)
		if err != nil {
			e.scheduleRetry(server)
			return nil, err
		}
		e.conns[sk] = s
		return s, nil
	}
	// Once every box is refused, the server is given up, unless a key or an
	// address entered just now may be wrong. A connection lost before hi
	// looks like a refusal, so a single box is tried twice.
	giveUp := e.joining == "" && (e.accepted(server) || !slices.Contains(cands, ""))
	if giveUp && len(cands) == 1 {
		cands = append(cands, cands[0])
	}
	delay := e.retryDelay
	for i, key := range cands {
		if i > 0 {
			if i == 1 && key != cands[0] {
				e.warnf("the server %s closed the connection at the first of %d boxes; trying the others, which can take minutes", server, len(cands))
			}
			time.Sleep(delay)
			e.spend(server, delay, false, 0)
			delay = min(delay*2, maxBackoff)
		}
		if !e.alive(key) {
			continue
		}
		s, err := e.dial(server)
		if err != nil {
			e.scheduleRetry(server)
			return nil, err
		}
		e.conns[sk] = s
		err = e.syncBox(s, key)
		if errors.Is(err, wire.ErrNotAccepted) {
			delete(e.conns, sk)
			continue // this box may be deleted; the others may not be
		}
		if err != nil {
			e.dropConn(s) // an error answer leaves it open
			e.scheduleRetry(server)
			return nil, err
		}
		e.connected(server) // syncBox has marked the server as accepting
		return s, nil
	}
	if !giveUp {
		return nil, ErrRefused
	}
	// Every box was refused by a server that accepted us before, on this
	// device or on the one the chats come from. It is remembered: trying
	// them all again takes long, and every command would wait for it.
	e.toldRefused[sk] = true
	e.acct().Refused = addUnique(e.acct().Refused, sk)
	e.warnf("the server %s no longer accepts this client; it is not contacted again until you add a chat there or run sync --retry", server)
	if slices.Contains(cands, "") {
		e.stopAccount(stoppedRefused)
	}
	return nil, ErrNoLongerAccepted
}

// markAccepted records that a server sent hi.
func (e *Engine) markAccepted(s *srv) {
	if hi := s.conn.Hi(); hi != nil && hi.V > wire.Version {
		e.newerVersion(fmt.Sprintf("a server speaks protocol version %d", hi.V))
	}
	if s.conn.Hi() != nil {
		sk := proto.ServerKey(s.server)
		e.acct().Accepted = addUnique(e.acct().Accepted, sk)
		e.acct().Refused = remove(e.acct().Refused, sk)
		delete(e.acct().Silent, sk)
	}
}

func (e *Engine) dropConn(s *srv) {
	sk := proto.ServerKey(s.server)
	if e.conns[sk] == s {
		delete(e.conns, sk)
	}
	s.conn.Close()
}

// scheduleRetry delays the next connection to a server.
func (e *Engine) scheduleRetry(server string) {
	if e.retryAt == nil {
		e.retryAt = map[string]time.Time{}
		e.backoff = map[string]time.Duration{}
	}
	sk := proto.ServerKey(server)
	d := e.backoff[sk]
	if d == 0 {
		d = minBackoff
	}
	e.retryAt[sk] = e.now().Add(jitter(d))
	e.backoff[sk] = min(d*2, maxBackoff)
}

// waiting reports whether a server's reconnection delay is running.
func (e *Engine) waiting(server string) bool {
	if e.retryAt == nil {
		return false
	}
	t, ok := e.retryAt[proto.ServerKey(server)]
	return ok && e.now().Before(t)
}

// tellRefused says, once per command, that something waits for a server
// that is not contacted any more.
func (e *Engine) tellRefused(server string) {
	if sk := proto.ServerKey(server); !e.toldRefused[sk] {
		e.toldRefused[sk] = true
		e.warnf("the server %s no longer accepts this client, so what you write there waits on this device: run sync --retry to try it again", server)
	}
}

// connected resets the reconnection delay of a server and tries again
// what it refused to store (section "Sending": after reconnecting and
// otherwise once an hour).
func (e *Engine) connected(server string) {
	e.retryHeld(func(it *OutItem) bool { return proto.SameServer(it.Server, server) })
	e.retryUploads(func(s string) bool { return proto.SameServer(s, server) })
	if e.retryAt != nil {
		sk := proto.ServerKey(server)
		delete(e.retryAt, sk)
		delete(e.backoff, sk)
	}
}

func jitter(d time.Duration) time.Duration {
	return d/2 + time.Duration(rand.Int64N(int64(d/2)+1))
}
