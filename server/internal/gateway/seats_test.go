package gateway

import (
	"net/netip"
	"testing"
)

// testSeats is a budget whose victims are recorded, not closed.
func testSeats(limit int) (*seats, *[]*conn) {
	s := newSeats(limit)
	var closed []*conn
	s.close = func(c *conn) { closed = append(closed, c) }
	return s, &closed
}

func ip(t *testing.T, a string) netip.Addr {
	t.Helper()
	return netip.MustParseAddr(a)
}

// waiting opens a connection that has sent no first request.
func waiting(t *testing.T, s *seats, a netip.Addr) *conn {
	t.Helper()
	if !s.admit(a) {
		t.Fatalf("%s refused", a)
	}
	c := &conn{ip: a}
	s.join(a, c)
	return c
}

// seatedConn opens a connection whose first request was accepted.
func seatedConn(t *testing.T, s *seats, a netip.Addr) *conn {
	t.Helper()
	c := waiting(t, s, a)
	s.seated(c)
	return c
}

// A connection waiting for its first request is never closed to make room:
// it is not counted in what is weighed, and closing it would count its
// bytes as freed although they never were in the sum (review 13).
func TestSeatsWaitingNeverChosen(t *testing.T) {
	for range 50 { // the victim is taken from a map: try many orders
		s, closed := testSeats(3 * connCost)
		x, y := ip(t, "192.0.2.1"), ip(t, "198.51.100.1")
		seatedConn(t, s, x)
		seatedConn(t, s, x)
		w := waiting(t, s, x) // takes as much as each seated one
		c := seatedConn(t, s, y)
		s.subscribe(c, 0) // over the budget by a subscription the draft requires
		s.fit(c)
		if len(*closed) != 1 {
			t.Fatalf("%d closed, want 1", len(*closed))
		}
		if v := (*closed)[0]; v == w || v.ip != x {
			t.Fatalf("closed the waiting one (%v) or one of another address (%v)", v == w, v.ip)
		}
		if s.ending != connCost || s.used-s.ending > s.limit {
			t.Fatalf("ending %d, used %d of %d", s.ending, s.used, s.limit)
		}
	}
}

// Strangers' waiting connections count toward a full budget, and the
// address that has most of them is refused; an address that waits for
// none is not, so a user who reconnects or opens a second device gets in
// while strangers fill the budget (review 13).
func TestSeatsWaitingFillTheBudget(t *testing.T) {
	s, closed := testSeats(4 * connCost)
	a, b, z := ip(t, "192.0.2.1"), ip(t, "192.0.2.2"), ip(t, "203.0.113.1")
	seatedConn(t, s, a)
	n := 0
	for range 10 {
		if s.admit(z) {
			n++
		}
	}
	if n != 3 {
		t.Errorf("one address of strangers got %d waiting connections, want 3 (the budget's room)", n)
	}
	for i := range 6 { // one stranger each from more addresses
		s.admit(netip.AddrFrom4([4]byte{203, 0, 113, byte(10 + i)}))
	}
	if !s.admit(a) || !s.admit(b) {
		t.Error("users were refused while only strangers wait")
	}
	if len(*closed) != 0 {
		t.Errorf("%d closed", len(*closed))
	}
}

// When the budget is full of seated connections, an address's waiting ones
// count as its own: it may not open more until it would take less than the
// address that takes most.
func TestSeatsWaitingCountAsTheAddresss(t *testing.T) {
	s, _ := testSeats(4 * connCost)
	x, y := ip(t, "192.0.2.1"), ip(t, "198.51.100.1")
	for range 3 {
		seatedConn(t, s, x)
	}
	seatedConn(t, s, y)
	if !s.admit(y) {
		t.Fatal("y's second connection refused: y takes less than x")
	}
	if s.admit(y) {
		t.Error("y's third connection admitted: with the waiting one, y would take as much as x")
	}
}

// What admit, join, seated and leave count returns to zero in every order.
func TestSeatsBackToZero(t *testing.T) {
	s, _ := testSeats(10 * connCost)
	a := ip(t, "192.0.2.1")
	s.admit(a)
	s.leave(a, nil) // the upgrade failed
	c1 := waiting(t, s, a)
	s.leave(a, c1) // refused before its first request
	c2 := seatedConn(t, s, a)
	s.subscribe(c2, 0)
	s.unsubscribed(c2, 1)
	s.subscribe(c2, 0)
	s.leave(a, c2) // closed with a subscription
	if s.used != 0 || s.waiting != 0 || s.subs != 0 || s.ending != 0 || len(s.addrs) != 0 {
		t.Errorf("used %d, waiting %d, subs %d, ending %d, addresses %d", s.used, s.waiting, s.subs, s.ending, len(s.addrs))
	}
}
