package gateway

import (
	"net/netip"
	"sync"
)

// seats bounds what the WebSocket connections take while they are open,
// apart from their frames (memory): each connection itself, and its
// subscriptions, which last as long as it does. No network address has a
// number of connections of its own: many users can share one (a carrier's
// NAT, a proxy). When the budget is full, a connection of the address that
// takes most is closed with 1013 to make room, and its client reconnects
// later; so one address can take everything only while nobody else needs
// it.
//
// A new connection counts apart (waiting) until its first request is
// accepted (seated): only then does it make room, and only what is seated
// is weighed when room is made, so strangers without a token, however
// many, close nobody, not even through the room an honest newcomer needs.
// It is refused with 429 when the budget is full and its own address would
// take as much as the one that takes most (of two addresses alike, the one
// that asks gives way), or, when only the waiting ones fill it, when its
// own address has as many waiting as any other: then strangers wait, not
// a user who reconnects. The waiting ones go over the budget for the few
// seconds the draft gives them, bounded by the per-address rate limits. A subscription within the
// 1000 that the draft lets every connection count on (section
// "Subscriptions") always makes room, from its own address if that one
// takes most; beyond them, it is refused with `limit` when the budget is
// full.
type seats struct {
	limit int

	mu      sync.Mutex
	used    int // bytes counted for every connection and its subscriptions
	subs    int // the part of used that subscriptions take
	ending  int // the part of used held by the connections chosen to be closed
	waiting int // bytes of the connections not seated yet, apart from used
	addrs   map[netip.Addr]*addrSeats

	// close closes a connection chosen to make room; the caller may hold
	// the lock of a connection, so it must not wait for it
	close func(*conn)
}

// addrSeats is what one network address takes.
type addrSeats struct {
	used    int // bytes of its seated connections and their subscriptions
	ending  int
	waiting int // bytes of its connections not seated yet
	conns   map[*conn]*seat
}

// seat is what one connection takes.
type seat struct {
	used    int
	chosen  bool // to be closed
	waiting bool // its first request is not accepted yet
}

const (
	// connCost is what an idle connection takes of the process's memory:
	// its goroutines, its TLS and WebSocket buffers, and the garbage they
	// leave. Measured with 10 000 connections: 48 KiB live without TLS, 61
	// KiB with it, and 84 KiB of resident memory with TLS
	// (knowledge/server-memory-bound.md); the budget bounds the latter.
	connCost = 96 << 10
	// subCost is what a subscription takes, about: its entries in the
	// connection's and the gateway's maps (about 420 bytes measured, for a
	// box that only this connection follows).
	subCost = 512
	// minSubscriptions is what the draft lets no connection be refused
	// (section "Subscriptions": at least 1000 per connection).
	minSubscriptions = 1000
)

func newSeats(limit int) *seats {
	return &seats{limit: limit, addrs: map[netip.Addr]*addrSeats{}, close: func(c *conn) { go c.evict() }}
}

// defaultSeats is half of the memory of the machine or of the container,
// at least 128 MiB; 1 GiB where that cannot be told.
func defaultSeats() int {
	total := machineMemory()
	if total == 0 {
		return 1 << 30
	}
	return int(max(total/2, 128<<20))
}

// admit counts a connection that an address opens; false when there is no
// room for it.
func (s *seats) admit(ip netip.Addr) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.used-s.ending+s.waiting+connCost > s.limit {
		waits := 0
		if a := s.addrs[ip]; a != nil {
			waits = a.waiting
		}
		if s.used-s.ending+connCost > s.limit {
			// full of seated connections: the address that takes most
			// gives way, so an address that would take as much waits
			if top, most := s.topLocked(ip); top == ip || most <= s.takenLocked(ip)+waits+connCost {
				return false
			}
		} else if waits > 0 && waits >= s.mostWaitingLocked(ip) {
			// full only of connections that have not shown a token yet:
			// the address that has most of them waits, not those seated
			return false
		}
	}
	a := s.addrLocked(ip)
	a.waiting += connCost
	s.waiting += connCost
	return true
}

// join gives an admitted connection its conn; it waits until seated.
func (s *seats) join(ip netip.Addr, c *conn) {
	s.mu.Lock()
	s.addrs[ip].conns[c] = &seat{used: connCost, waiting: true}
	s.mu.Unlock()
}

// leave gives back what admit and join counted; c is nil when the
// connection got none.
func (s *seats) leave(ip netip.Addr, c *conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := s.addrs[ip]
	st := a.conns[c]
	if c != nil {
		delete(a.conns, c)
	}
	if st == nil || st.waiting {
		a.waiting -= connCost
		s.waiting -= connCost
	} else {
		n := st.used
		if st.chosen {
			a.ending -= n
			s.ending -= n
		}
		a.used -= n
		s.used -= n
		s.subs -= n - connCost
	}
	if a.used == 0 && a.waiting == 0 {
		delete(s.addrs, ip)
	}
}

// subscribe counts a new subscription of a connection that has `have`
// already; false when it is refused. Within the 1000 it is never refused,
// and room is made for it by fit once its get has succeeded: a get with a
// wrong token must close nobody.
func (s *seats) subscribe(c *conn, have int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if have >= minSubscriptions && s.used-s.ending+subCost > s.limit {
		return false
	}
	s.addLocked(c, subCost)
	s.subs += subCost
	return true
}

// seated makes room for a connection whose first request was accepted,
// from an address that takes more than c's; over the budget if there is
// none (admit refuses the next one of c's address then).
func (s *seats) seated(c *conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := s.addrs[c.ip]
	st := a.conns[c]
	if st == nil || !st.waiting {
		return
	}
	st.waiting = false
	a.waiting -= connCost
	s.waiting -= connCost
	a.used += connCost
	s.used += connCost
	s.roomLocked(c.ip, 0, c, false)
}

// fit brings what is counted back within the budget, after c got a
// subscription the draft requires, by closing connections of the address
// that takes most (c's own included); over the budget if nobody can go.
func (s *seats) fit(c *conn) {
	s.mu.Lock()
	s.roomLocked(c.ip, 0, c, true)
	s.mu.Unlock()
}

// unsubscribed gives back n subscriptions of a connection.
func (s *seats) unsubscribed(c *conn, n int) {
	s.mu.Lock()
	s.addLocked(c, -n*subCost)
	s.subs -= n * subCost
	s.mu.Unlock()
}

func (s *seats) addLocked(c *conn, n int) {
	a := s.addrs[c.ip]
	st := a.conns[c]
	st.used += n
	a.used += n
	s.used += n
	if st.chosen {
		a.ending += n
		s.ending += n
	}
}

func (s *seats) addrLocked(ip netip.Addr) *addrSeats {
	a := s.addrs[ip]
	if a == nil {
		a = &addrSeats{conns: map[*conn]*seat{}}
		s.addrs[ip] = a
	}
	return a
}

// roomLocked makes room for n more bytes of ip by closing connections of
// the address that takes most, not self; false when it cannot. With
// must, the address that takes most gives way even when ip takes as much
// (ip itself included): what the draft requires is not refused.
func (s *seats) roomLocked(ip netip.Addr, n int, self *conn, must bool) bool {
	for s.used-s.ending+n > s.limit {
		top, most := s.topLocked(ip)
		if !must && (top == ip || most <= s.takenLocked(ip)+n) {
			return false
		}
		var victim *conn
		var vs *seat
		for c, st := range s.addrs[top].conns {
			if c != self && !st.chosen && !st.waiting && (vs == nil || st.used > vs.used) {
				victim, vs = c, st
			}
		}
		if victim == nil {
			return false
		}
		vs.chosen = true
		s.addrs[top].ending += vs.used
		s.ending += vs.used
		s.close(victim)
	}
	return true
}

// topLocked is the address that takes most, and how much; ip of those
// alike.
func (s *seats) topLocked(ip netip.Addr) (netip.Addr, int) {
	var top netip.Addr
	most := -1
	for x, a := range s.addrs {
		if u := a.used - a.ending; u > most || (u == most && x == ip) {
			top, most = x, u
		}
	}
	return top, most
}

// takenLocked is what ip takes, apart from its connections being closed.
func (s *seats) takenLocked(ip netip.Addr) int {
	if a := s.addrs[ip]; a != nil {
		return a.used - a.ending
	}
	return 0
}

// mostWaitingLocked is the most bytes another address than ip has
// waiting.
func (s *seats) mostWaitingLocked(ip netip.Addr) int {
	most := 0
	for x, a := range s.addrs {
		if x != ip {
			most = max(most, a.waiting)
		}
	}
	return most
}
