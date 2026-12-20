// Package fakeserver is an in-memory Freesia server for tests. It
// implements the box model and the commands of the draft closely
// enough to test the client's receiving rules, send queue and blob
// updates without a network.
package fakeserver

import (
	"bytes"
	"context"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

type rec struct {
	seq  uint64
	ts   uint64
	data []byte
}

type box struct {
	gen       uint64
	head      uint64
	tokenHash [32]byte
	ownerHash *[32]byte
	invite    string
	recs      []rec
	subs      map[*Conn]bool
}

// Server is an in-memory server.
type Server struct {
	mu      sync.Mutex
	boxes   map[[32]byte]*box
	invites map[string]bool // code -> enabled
	conns   map[*Conn]bool

	// boxLimit holds per-code limits on the number of boxes.
	boxLimit map[string]int

	// DropOK makes the server store the next put and then close the
	// connection without answering (a lost ok).
	DropOK int
	// Puts counts stored records.
	Puts int
	// Version is the protocol version hi announces; 0 means 1.
	Version uint64
	// GetsBeforeDrop, when above 0, counts get requests down: the one
	// that brings it to 0 loses its connection instead of an answer.
	GetsBeforeDrop int
	// RefusePut, when set, is asked before a put is stored; a code it
	// returns refuses the put with that code ("limit": a quota used up).
	RefusePut func(box [32]byte) string
	// RefuseDel, while set, answers a del of that box with bad: a
	// deletion that is interrupted halfway.
	RefuseDel *[32]byte

	// refuseFirst closes every connection at its first request, before
	// hi, as a server or a proxy in the way might while it is unwell.
	refuseFirst bool
}

// RefuseFirst makes the server close every new connection before hi
// (on) or behave normally again (off).
func (s *Server) RefuseFirst(on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refuseFirst = on
}

// New returns a server that accepts the given invite codes.
func New(invites ...string) *Server {
	s := &Server{boxes: map[[32]byte]*box{}, invites: map[string]bool{}, conns: map[*Conn]bool{}}
	for _, c := range invites {
		n, ok := proto.NormalizeInvite(c)
		if !ok {
			panic("bad invite code " + c)
		}
		s.invites[n] = true
	}
	return s
}

// AddInvite makes the server accept another invite code.
func (s *Server) AddInvite(code string) {
	n, ok := proto.NormalizeInvite(code)
	if !ok {
		panic("bad invite code " + code)
	}
	s.mu.Lock()
	s.invites[n] = true
	s.mu.Unlock()
}

// DisableInvite disables a code: its boxes can be read and deleted, but
// no box can be created with it and no record written to its boxes.
func (s *Server) DisableInvite(code string) {
	n, _ := proto.NormalizeInvite(code)
	s.mu.Lock()
	s.invites[n] = false
	s.mu.Unlock()
}

// SetBoxLimit limits the number of boxes a code may create; a put that
// would create one more is refused with limit.
func (s *Server) SetBoxLimit(code string, n int) {
	c, _ := proto.NormalizeInvite(code)
	s.mu.Lock()
	if s.boxLimit == nil {
		s.boxLimit = map[string]int{}
	}
	s.boxLimit[c] = n
	s.mu.Unlock()
}

func (s *Server) boxesOf(code string) int {
	n := 0
	for _, b := range s.boxes {
		if b.invite == code {
			n++
		}
	}
	return n
}

// Dial implements wire.Dialer.
func (s *Server) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	c := &Conn{srv: s, wake: wake}
	s.mu.Lock()
	s.conns[c] = true
	s.mu.Unlock()
	return c, nil
}

// Kill closes every connection, as a network failure would.
func (s *Server) Kill() {
	s.mu.Lock()
	conns := make([]*Conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()
	for _, c := range conns {
		c.Close()
	}
}

// Inject stores a record in an existing box, as another client would.
func (s *Server) Inject(id [32]byte, data []byte) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.boxes[id]
	if b == nil {
		panic("inject into missing box")
	}
	return s.store(nil, id, b, data)
}

// DeleteBox deletes a box as a del without upto would.
func (s *Server) DeleteBox(id [32]byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deleteBox(id)
}

// DeleteRecords deletes the records up to seq, keeping the head.
func (s *Server) DeleteRecords(id [32]byte, upto uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.boxes[id]
	var keep []rec
	for _, r := range b.recs {
		if r.seq > upto {
			keep = append(keep, r)
		}
	}
	b.recs = keep
}

// RestoreBackup acts out a server restored from a backup taken when the
// head of box id was upto, then raised as freesia restored 1 does: the
// later records are lost and the head goes up by 2^32.
func (s *Server) RestoreBackup(id [32]byte, upto uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.boxes[id]
	var keep []rec
	for _, r := range b.recs {
		if r.seq <= upto {
			keep = append(keep, r)
		}
	}
	b.recs = keep
	b.head = upto + 1<<32
}

// Head returns the head of a box, or 0.
func (s *Server) Head(id [32]byte) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if b := s.boxes[id]; b != nil {
		return b.head
	}
	return 0
}

// Exists reports whether a box exists.
func (s *Server) Exists(id [32]byte) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.boxes[id] != nil
}

// Records returns the stored records of a box.
func (s *Server) Records(id [32]byte) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out [][]byte
	if b := s.boxes[id]; b != nil {
		for _, r := range b.recs {
			out = append(out, r.data)
		}
	}
	return out
}

func (s *Server) deleteBox(id [32]byte) {
	b := s.boxes[id]
	if b == nil {
		return
	}
	delete(s.boxes, id)
	for c := range b.subs {
		c.push(wire.Event{Kind: "gone", Box: id})
	}
}

func (s *Server) store(from *Conn, id [32]byte, b *box, data []byte) uint64 {
	b.head++
	r := rec{seq: b.head, ts: uint64(time.Now().UnixMilli()), data: bytes.Clone(data)}
	b.recs = append(b.recs, r)
	s.Puts++
	for c := range b.subs {
		if c != from {
			c.push(wire.Event{Kind: "rec", Rec: wire.Rec{Box: id, Seq: r.seq, TS: r.ts, Record: r.data}})
		}
	}
	return r.seq
}

// Conn is a connection to the fake server.
type Conn struct {
	srv    *Server
	wake   chan<- struct{}
	mu     sync.Mutex
	events []wire.Event
	hi     bool
	closed bool
}

func (c *Conn) push(ev wire.Event) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.events = append(c.events, ev)
	c.mu.Unlock()
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// TakeEvents implements wire.Conn.
func (c *Conn) TakeEvents() []wire.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	ev := c.events
	c.events = nil
	return ev
}

// Hi implements wire.Conn.
func (c *Conn) Hi() *wire.Frame {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.hi {
		return nil
	}
	v := c.srv.Version
	if v == 0 {
		v = 1
	}
	return &wire.Frame{T: "hi", V: v, MaxRecord: fcrypto.MaxRecord}
}

// Alive implements wire.Conn.
func (c *Conn) Alive() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.closed
}

// Idle implements wire.Conn.
func (c *Conn) Idle() time.Duration { return 0 }

// Close implements wire.Conn.
func (c *Conn) Close() {
	c.srv.mu.Lock()
	delete(c.srv.conns, c)
	for _, b := range c.srv.boxes {
		delete(b.subs, c)
	}
	c.srv.mu.Unlock()
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		c.events = append(c.events, wire.Event{Kind: "closed"})
	}
	c.mu.Unlock()
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *Conn) state() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		if c.hi {
			return wire.ErrLost
		}
		return wire.ErrNotAccepted
	}
	return nil
}

func srvErr(code string) error { return &wire.ServerError{Code: code} }

// admit applies the first-request rule of section "Silent Server". The
// server lock is held.
func (c *Conn) admit(id, token [32]byte, put bool, invite string) error {
	c.mu.Lock()
	hi := c.hi
	c.mu.Unlock()
	if hi {
		return nil
	}
	ok := false
	if c.srv.refuseFirst {
		// closed before hi whatever the request
	} else if b := c.srv.boxes[id]; b != nil {
		th := fcrypto.TokenHash(token[:])
		ok = fcrypto.Equal(th[:], b.tokenHash[:])
	} else if put && invite != "" {
		n, valid := proto.NormalizeInvite(invite)
		ok = valid && c.srv.invites[n]
	}
	if !ok {
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		delete(c.srv.conns, c)
		return wire.ErrNotAccepted
	}
	c.mu.Lock()
	c.hi = true
	c.mu.Unlock()
	return nil
}

// Put implements wire.Conn.
func (c *Conn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	if err := c.state(); err != nil {
		return nil, err
	}
	s := c.srv
	s.mu.Lock()
	if err := c.admit(r.Box, r.Token, true, r.Invite); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	if len(r.Record) == 0 {
		s.mu.Unlock()
		return nil, srvErr("bad")
	}
	if len(r.Record) > fcrypto.MaxRecord {
		s.mu.Unlock()
		return nil, srvErr("toolarge")
	}
	if s.RefusePut != nil {
		// before a new box is made: a refused put leaves nothing
		if code := s.RefusePut(r.Box); code != "" {
			s.mu.Unlock()
			return nil, srvErr(code)
		}
	}
	b := s.boxes[r.Box]
	if b != nil {
		th := fcrypto.TokenHash(r.Token[:])
		if !fcrypto.Equal(th[:], b.tokenHash[:]) {
			s.mu.Unlock()
			return nil, srvErr("denied")
		}
		if !s.invites[b.invite] {
			s.mu.Unlock()
			return nil, srvErr("invite")
		}
		if r.Expect != nil && *r.Expect != b.head {
			s.mu.Unlock()
			return nil, srvErr("conflict")
		}
	} else {
		if r.Invite == "" {
			s.mu.Unlock()
			return nil, srvErr("notfound")
		}
		n, ok := proto.NormalizeInvite(r.Invite)
		if !ok || !s.invites[n] {
			s.mu.Unlock()
			return nil, srvErr("invite")
		}
		if r.Expect != nil && *r.Expect != 0 {
			s.mu.Unlock()
			return nil, srvErr("conflict")
		}
		if lim, ok := s.boxLimit[n]; ok && s.boxesOf(n) >= lim {
			s.mu.Unlock()
			return nil, srvErr("limit")
		}
		b = &box{gen: 1 + rand.Uint64N(1<<52), tokenHash: fcrypto.TokenHash(r.Token[:]), invite: n, subs: map[*Conn]bool{}}
		if r.Owner != nil {
			oh := fcrypto.TokenHash(r.Owner)
			b.ownerHash = &oh
		}
		s.boxes[r.Box] = b
	}
	seq := s.store(c, r.Box, b, r.Record)
	gen := b.gen
	drop := s.DropOK > 0
	if drop {
		s.DropOK--
	}
	s.mu.Unlock()
	if drop {
		c.Close()
		return nil, wire.ErrLost
	}
	return &wire.Frame{T: "ok", Seq: seq, HasSeq: true, Gen: gen, HasGen: true}, nil
}

// Get implements wire.Conn.
func (c *Conn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	if err := c.state(); err != nil {
		return nil, nil, err
	}
	s := c.srv
	s.mu.Lock()
	if s.GetsBeforeDrop > 0 {
		s.GetsBeforeDrop--
		if s.GetsBeforeDrop == 0 {
			s.mu.Unlock()
			c.Close()
			return nil, nil, wire.ErrLost
		}
	}
	defer s.mu.Unlock()
	if err := c.admit(r.Box, r.Token, false, ""); err != nil {
		return nil, nil, err
	}
	b := s.boxes[r.Box]
	if b == nil {
		return nil, nil, srvErr("notfound")
	}
	th := fcrypto.TokenHash(r.Token[:])
	if !fcrypto.Equal(th[:], b.tokenHash[:]) {
		return nil, nil, srvErr("denied")
	}
	limit := r.Limit
	if limit == 0 {
		limit = 100
	}
	var out []wire.Rec
	more := false
	for _, x := range b.recs {
		if x.seq <= r.After {
			continue
		}
		if uint64(len(out)) == limit {
			more = true
			break
		}
		out = append(out, wire.Rec{Box: r.Box, Seq: x.seq, TS: x.ts, Record: bytes.Clone(x.data)})
	}
	if r.Live {
		b.subs[c] = true
	}
	return out, &wire.Frame{T: "end", Head: b.head, More: more, Gen: b.gen, HasGen: true}, nil
}

// Del implements wire.Conn.
func (c *Conn) Del(ctx context.Context, r wire.DelReq) error {
	if err := c.state(); err != nil {
		return err
	}
	s := c.srv
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := c.admit(r.Box, r.Token, false, ""); err != nil {
		return err
	}
	b := s.boxes[r.Box]
	if b == nil {
		return srvErr("notfound")
	}
	if s.RefuseDel != nil && *s.RefuseDel == r.Box {
		return srvErr("bad")
	}
	th := fcrypto.TokenHash(r.Token[:])
	if !fcrypto.Equal(th[:], b.tokenHash[:]) {
		return srvErr("denied")
	}
	if b.ownerHash != nil {
		if r.Owner == nil {
			return srvErr("denied")
		}
		oh := fcrypto.TokenHash(r.Owner)
		if !fcrypto.Equal(oh[:], b.ownerHash[:]) {
			return srvErr("denied")
		}
	}
	if r.Upto == 0 {
		s.deleteBox(r.Box)
		return nil
	}
	if r.Upto > b.head {
		return srvErr("bad")
	}
	var keep []rec
	for _, x := range b.recs {
		if x.seq > r.Upto {
			keep = append(keep, x)
		}
	}
	b.recs = keep
	return nil
}
