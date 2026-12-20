package gateway

import (
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/box"
)

// memory bounds the frames that all connections together hold: those
// being read, the requests that wait, and what waits for the writers.
// Connections and their subscriptions have a budget of their own (seats).
// The limits per connection do not bound frames: a few dozen connections
// that do not read their answers would take all the memory of a small
// server.
//
// Above half of the limit a connection gets room for one record in each
// direction, and waits for it a while, so that slow clients take turns.
// At the limit a connection is closed, with 1013: its client reconnects
// and continues from its cursors. It is one of those that hold most, at
// least half as much as the first of them, and of these the one whose
// client has taken or sent nothing for the longest time, so that a client
// that stopped goes before one that is only slow. While others wait for
// room, those that stopped are closed below the limit too.
type memory struct {
	limit int

	mu     sync.Mutex
	used   int // a frame that waits for several connections counts once
	ending int // held by the connections chosen to be closed
	conns  map[*conn]*holding
	freed  chan struct{} // closed when half of the limit is free again; nil: nobody waits
}

const (
	// roomWait is how long a connection waits for half of the limit to be
	// free; then it takes what is left of the rest.
	roomWait = 5 * time.Second
	// stalledAfter is how long a client may take or send nothing while
	// others wait for the room it uses. It is measured in pieces of
	// writeChunk bytes, so a slow link is not taken for a stop.
	stalledAfter = 10 * time.Second
	// waitMost is how long a connection waits before another is closed for
	// it although its client is only slow: else a few that send a little
	// now and then would keep everyone waiting. Shorter than the 45 s after
	// which a browser takes the connection for lost.
	waitMost = 30 * time.Second
	// shortGet is the answer to get that does not wait for room: nothing
	// new, or short messages.
	shortGet = 16 << 10
)

// holding is what one connection holds.
type holding struct {
	n      int       // its shared frames in full
	since  time.Time // when its client last took or sent a piece, or it began
	chosen bool      // to be closed
}

// frameExtra is what a frame takes besides its bytes, about.
const frameExtra = 256

// frame is an outgoing frame and the number of connections that hold it.
type frame struct {
	data []byte
	refs int // guarded by memory.mu
}

func newMemory(limit int) *memory {
	return &memory{limit: limit, conns: map[*conn]*holding{}}
}

// defaultMemory is an eighth of the memory of the machine or of the
// container, at least 64 MiB; 128 MiB where that cannot be told.
func defaultMemory() int {
	total := machineMemory()
	if total == 0 {
		return 128 << 20
	}
	return int(max(total/8, 64<<20))
}

// machineMemory is the memory of the machine, or of the container when it
// has less; 0 where that cannot be told.
func machineMemory() uint64 {
	var total uint64
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		for line := range strings.Lines(string(b)) {
			if f := strings.Fields(line); len(f) >= 2 && f[0] == "MemTotal:" {
				kb, _ := strconv.ParseUint(f[1], 10, 54)
				total = kb << 10
			}
		}
	}
	if b, err := os.ReadFile("/sys/fs/cgroup/memory.max"); err == nil {
		// "max" where the container has no limit
		if n, err := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64); err == nil && (total == 0 || n < total) {
			total = n
		}
	}
	return total
}

// tight reports whether more than half of the limit is used.
func (m *memory) tight() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.used > m.limit/2
}

// hold counts n bytes of incoming frames for a connection; a negative n
// gives them back. False tells that the connection is being closed for
// what it holds and should read no more.
func (m *memory) hold(c *conn, n int) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.used += n
	m.addLocked(c, n)
	h := m.conns[c]
	return h == nil || !h.chosen
}

// reserve is hold for a large part of the limit: it waits for room first.
// It returns false, with nothing held, when the connection ends meanwhile.
func (m *memory) reserve(c *conn, n int) bool {
	began := time.Now()
	for {
		m.mu.Lock()
		limit, waited := m.limit/2, time.Since(began)
		if waited >= roomWait {
			limit = m.limit
		}
		for m.used+n-m.ending > m.limit/2 {
			end := m.worstLocked()
			if end == nil {
				break
			}
			noRoom := waited >= waitMost && m.used+n-m.ending > m.limit
			if time.Since(m.conns[end].since) < stalledAfter && !noRoom {
				break
			}
			m.endLocked(end)
		}
		if m.used+n <= limit || m.used == 0 {
			m.used += n
			if h := m.conns[c]; h != nil {
				h.since = time.Now() // the client did not stop: it waited
			}
			m.addLocked(c, n)
			m.mu.Unlock()
			return true
		}
		if m.freed == nil {
			m.freed = make(chan struct{})
		}
		freed := m.freed
		m.mu.Unlock()
		timer := time.NewTimer(time.Second)
		select {
		case <-freed:
		case <-timer.C:
		case <-c.reqCtx.Done():
			timer.Stop()
			return false
		}
		timer.Stop()
	}
}

// reserveGet makes room for an answer to get, without waiting, and returns
// its size: the less is used, the more records fit.
func (m *memory) reserveGet(c *conn) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := shortGet
	if m.used+box.MaxGetBytes <= m.limit/4 {
		n = box.MaxGetBytes
	} else if m.used+box.MaxRecord <= m.limit/2 {
		n = box.MaxRecord
	}
	m.used += n
	m.addLocked(c, n)
	return n
}

// moved tells that the client took a frame, or took or sent a piece of one.
func (m *memory) moved(c *conn) {
	m.mu.Lock()
	if h := m.conns[c]; h != nil {
		h.since = time.Now()
	}
	m.mu.Unlock()
}

// take counts an outgoing frame that a connection begins to hold.
func (m *memory) take(c *conn, f *frame) {
	m.mu.Lock()
	if f.refs++; f.refs == 1 {
		m.used += len(f.data) + frameExtra
	}
	m.addLocked(c, len(f.data)+frameExtra)
	m.mu.Unlock()
}

// give ends what take began.
func (m *memory) give(c *conn, f *frame) {
	m.mu.Lock()
	if f.refs--; f.refs == 0 {
		m.used -= len(f.data) + frameExtra
	}
	m.addLocked(c, -len(f.data)-frameExtra)
	m.mu.Unlock()
}

func (m *memory) addLocked(c *conn, n int) {
	h := m.conns[c]
	if h == nil {
		h = &holding{since: time.Now()}
		m.conns[c] = h
	}
	h.n += n
	if h.chosen {
		m.ending += n
	}
	if h.n == 0 {
		delete(m.conns, c)
	}
	if m.freed != nil && m.used < m.limit/2 {
		close(m.freed)
		m.freed = nil
	}
	for n > 0 && m.used-m.ending > m.limit {
		end := m.worstLocked()
		if end == nil {
			return
		}
		m.endLocked(end)
	}
}

// worstLocked returns the connection to close first, or nil.
func (m *memory) worstLocked() *conn {
	most := 0
	for _, h := range m.conns {
		if !h.chosen {
			most = max(most, h.n)
		}
	}
	var end *conn
	for c, h := range m.conns {
		if !h.chosen && 2*h.n >= most && (end == nil || h.since.Before(m.conns[end].since)) {
			end = c
		}
	}
	return end
}

func (m *memory) endLocked(c *conn) {
	m.conns[c].chosen = true
	m.ending += m.conns[c].n
	go c.overflow() // the caller may hold the lock of this connection or another
}
