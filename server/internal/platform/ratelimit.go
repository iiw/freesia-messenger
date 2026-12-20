package platform

import (
	"net/netip"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// Limiter keeps one token bucket per key, usually a network address.
type Limiter[K comparable] struct {
	mu      sync.Mutex
	r       rate.Limit
	burst   int
	buckets map[K]*bucket
	last    time.Time
	full    time.Duration // time for an empty bucket to fill again
}

// IPLimiter limits events per network address.
type IPLimiter = Limiter[netip.Addr]

type bucket struct {
	l    *rate.Limiter
	seen time.Time
}

// NewLimiter allows `burst` events at once and then `per` events every
// `interval`, per key.
func NewLimiter[K comparable](per int, interval time.Duration, burst int) *Limiter[K] {
	return &Limiter[K]{
		r:       rate.Every(interval / time.Duration(per)),
		burst:   burst,
		buckets: map[K]*bucket{},
		full:    interval / time.Duration(per) * time.Duration(burst),
	}
}

func (l *Limiter[K]) get(a K) *rate.Limiter {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.last) > time.Minute {
		// Forget buckets that are full again.
		for k, b := range l.buckets {
			if now.Sub(b.seen) > l.full {
				delete(l.buckets, k)
			}
		}
		l.last = now
	}
	b := l.buckets[a]
	if b == nil {
		b = &bucket{l: rate.NewLimiter(l.r, l.burst)}
		l.buckets[a] = b
	}
	b.seen = now
	return b.l
}

// Allow takes one token for the key, if there is one.
func (l *Limiter[K]) Allow(a K) bool { return l.get(a).Allow() }

// Wait returns how long the key must wait for one token, without
// taking it; 0 if a token is available.
//
// It only reads the bucket: a reservation cancelled at once would not give
// its token back (rate.Reservation.Cancel restores tokens only for a
// reservation still in the future), so every check would count as an event.
func (l *Limiter[K]) Wait(a K) time.Duration {
	lim := l.get(a)
	tokens := lim.Tokens()
	if tokens >= 1 {
		return 0
	}
	return time.Duration((1 - tokens) / float64(lim.Limit()) * float64(time.Second))
}

// Take takes one token for the key and returns 0, or, if none is
// available, takes nothing and returns how long to wait.
func (l *Limiter[K]) Take(a K) time.Duration {
	lim := l.get(a)
	r := lim.Reserve()
	if d := r.Delay(); d > 0 {
		r.Cancel()
		return d
	}
	return 0
}
